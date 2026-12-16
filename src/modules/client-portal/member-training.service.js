'use strict';
// Guided workout: a member logs a workout they did on their own.
//
// ── One request, one finished session ─────────────────────────────────────
//
// The trainer's workout log builds a session up set by set, and a session the
// trainer never taps Finish on stays `in_progress` forever — 78 of 133 in
// production. The member app does not repeat that: the workout is kept on the
// phone while it happens and arrives here once, finished, in one transaction.
// There is no half-logged member session for anybody to forget.
//
// A phone on gym wifi retries. `request_id` (the app's idempotency key) makes
// a retry return the session the first attempt created.
//
// ── The same rules as the trainer's log ───────────────────────────────────
//
// Personal bests and plan progress come from pt-os/workout-log.service, the
// code the trainer's log uses, so a PR means one thing whoever logged it.
// Sessions are marked source = 'member' so the trainer can tell them apart.
//
// Same identity rule as the rest of client-portal: clientId/orgId are the
// session's, never the request's.

const pool = require('../../db/pool');
const { today } = require('../../lib/appTime');
const logger = require('../../lib/logger');
const feedback = require('../session-feedback/feedback.service');
const { computePrFlags, recomputeAssignmentProgress, exerciseProgress } = require('../pt-os/workout-log.service');
const sessionBalance = require('../pt-os/session-balance.service');
const { findVisibleExercise } = require('../../lib/exercise-access');

class TrainingInputError extends Error {
  constructor(message, status = 400, code = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const MAX_EXERCISES = 30;
const MAX_SETS = 20;
const DAILY_LIMIT = 4;
const NAME_MAX = 120;
const DRAFT_MAX_BYTES = 100 * 1024;
const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

const key = (name) => String(name).trim().toLowerCase();

function boundedNumber(v, min, max, field, { integer = false } = {}) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) {
    throw new TrainingInputError(`${field} must be ${integer ? 'a whole number' : 'a number'} between ${min} and ${max}`);
  }
  return n;
}

/** Validate and trim the finished workout. Throws TrainingInputError. */
function normaliseWorkout(body = {}) {
  const requestId = typeof body.request_id === 'string' ? body.request_id.trim() : '';
  if (!/^[A-Za-z0-9-]{8,64}$/.test(requestId)) throw new TrainingInputError('request_id is required');

  const text = (v, max) => {
    if (v === null || v === undefined) return null;
    const t = String(v).trim().slice(0, max);
    return t || null;
  };

  if (!Array.isArray(body.exercises) || body.exercises.length === 0) {
    throw new TrainingInputError('Log at least one exercise');
  }
  if (body.exercises.length > MAX_EXERCISES) throw new TrainingInputError(`At most ${MAX_EXERCISES} exercises`);

  const exercises = body.exercises.map((x, i) => {
    const name = text(x?.name, NAME_MAX);
    if (!name) throw new TrainingInputError(`Exercise ${i + 1} needs a name`);
    const rawSets = Array.isArray(x.sets) ? x.sets : [];
    if (rawSets.length > MAX_SETS) throw new TrainingInputError(`At most ${MAX_SETS} sets per exercise`);
    const sets = rawSets.map((s) => ({
      weight_kg: boundedNumber(s?.weight_kg, 0, 1000, 'Weight'),
      reps: boundedNumber(s?.reps, 0, 1000, 'Reps', { integer: true }),
      duration_seconds: boundedNumber(s?.duration_seconds, 0, 6 * 3600, 'Duration', { integer: true }),
      // Carries, sled work and cardio are logged in metres; stored with its
      // unit because workout_sets refuses a distance without one.
      distance_m: boundedNumber(s?.distance_m, 0, 100000, 'Distance'),
      // Effort and rest are what make a logged set comparable to the
      // prescription. The trainer's log has always written them; this path
      // dropped them, so an autoregulated set arrived as weight × reps only.
      rpe: boundedNumber(s?.rpe, 0, 10, 'RPE'),
      rir: boundedNumber(s?.rir, 0, 10, 'RIR', { integer: true }),
      tempo: text(s?.tempo, 20),
      rest_seconds: boundedNumber(s?.rest_seconds, 0, 3600, 'Rest', { integer: true }),
      // Warm-up sets are a fact about the set, not a note. Before this the
      // log had one kind of set, so a logged warm-up counted toward volume,
      // weekly muscle sets and PRs exactly like a working set.
      set_type: ['warmup', 'working', 'dropset', 'amrap'].includes(s?.set_type)
        ? s.set_type : 'working',
      notes: text(s?.notes, 1000),
    })).filter((s) => (s.reps !== null && s.reps > 0)
      || (s.duration_seconds !== null && s.duration_seconds > 0)
      || (s.distance_m !== null && s.distance_m > 0));
    const prescribedIndex = boundedNumber(x?.prescribed_index, 0, 999, 'Prescribed index', { integer: true });
    return {
      name,
      // A swapped or added exercise carries the library id the member picked.
      // Checked against the studio's visible library in writeSessionSets, not
      // trusted into the foreign key.
      exerciseId: text(x?.exercise_id, 64),
      notes: text(x?.notes, 1000),
      // Only when the app sends it: the key is absent otherwise, so the shape
      // of a legacy log is unchanged.
      ...(prescribedIndex != null ? { prescribedIndex } : {}),
      sets,
    };
  }).filter((x) => x.sets.length > 0);

  if (exercises.length === 0) throw new TrainingInputError('Log at least one set');

  return {
    requestId,
    exercises,
    assignmentId: text(body.assignment_id, 64),
    programName: text(body.program_name, 255),
    workoutDay: text(body.workout_day, 255),
    durationMinutes: boundedNumber(body.duration_minutes, 1, 300, 'Duration', { integer: true }),
  };
}

/**
 * What the member did last time for each named exercise: the sets of the most
 * recent session that had any, and the heaviest completed set ever.
 * Keyed by the lower-cased, trimmed name, the way the app looks them up.
 */
async function lastPerformance(clientId, orgId, names) {
  const keys = [...new Set((names || []).map(key).filter(Boolean))].slice(0, MAX_EXERCISES);
  if (keys.length === 0) return {};

  const { rows } = await pool.query(
    `SELECT lower(btrim(e.exercise_name)) AS k, ws.id AS session_id, ws.session_date,
            s.set_number, s.weight_kg, s.reps, s.duration_seconds
       FROM workout_sets s
       JOIN workout_session_exercises e ON e.id = s.session_exercise_id
       JOIN workout_sessions ws ON ws.id = e.session_id
      WHERE ws.client_id = $1 AND ws.organization_id = $2
        AND lower(btrim(e.exercise_name)) = ANY($3::text[])
        AND s.completed IS NOT FALSE
      ORDER BY ws.session_date DESC, ws.created_at DESC, s.set_number NULLS LAST
      LIMIT 3000`,
    [clientId, orgId, keys],
  );

  const out = {};
  for (const r of rows) {
    let entry = out[r.k];
    if (!entry) {
      entry = { date: r.session_date, session_id: r.session_id, sets: [], best_kg: null };
      out[r.k] = entry;
    }
    if (r.session_id === entry.session_id) {
      entry.sets.push({
        weight_kg: r.weight_kg === null ? null : Number(r.weight_kg),
        reps: r.reps,
        duration_seconds: r.duration_seconds,
      });
    }
    if (r.weight_kg !== null && (entry.best_kg === null || Number(r.weight_kg) > entry.best_kg)) {
      entry.best_kg = Number(r.weight_kg);
    }
  }
  for (const entry of Object.values(out)) delete entry.session_id;
  return out;
}

/** Member-source sessions for this client today — the member's daily cap. */
async function memberSessionsToday(clientId, orgId) {
  // The cap is about workouts, not taps. An empty session the member opened
  // and closed is 'abandoned' and has no sets — counting it locked someone out
  // after four accidental starts. An abandoned session that DID record sets
  // still counts, so abandoning is not a way around the cap.
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS n
       FROM workout_sessions s
      WHERE s.client_id = $1 AND s.organization_id = $2
        AND s.source = 'member' AND s.session_date = $3
        AND (
          s.status <> 'abandoned'
          OR EXISTS (
            SELECT 1 FROM workout_sets ws
              JOIN workout_session_exercises wse ON wse.id = ws.session_exercise_id
             WHERE wse.session_id = s.id
          )
        )`,
    [clientId, orgId, today()],
  );
  return rows[0].n;
}

/** The session a request id already produced, with its summary — or null. */
async function existingByRequest(clientId, orgId, requestId) {
  const { rows } = await pool.query(
    `SELECT id FROM workout_sessions
      WHERE client_id = $1 AND organization_id = $2 AND client_request_id = $3`,
    [clientId, orgId, requestId],
  );
  return rows[0] ? summary(rows[0].id) : null;
}

/**
 * Totals and personal bests for one session, as the finish screen shows them.
 *
 * A PR here is a record BROKEN: the set carries a PR flag AND the member had
 * logged that exercise in an earlier session. The log flags a first-ever set
 * as a PR (there was nothing to beat), and "2 personal bests!" for trying a
 * new exercise would be noise — the same rule the monthly recap applies.
 */
async function summary(sessionId, db = pool) {
  const { rows } = await db.query(
    `SELECT e.exercise_name, s.weight_kg, s.reps,
            (s.is_pr_weight OR s.is_pr_reps OR s.is_pr_volume) AND EXISTS (
              SELECT 1
                FROM workout_session_exercises pe
                JOIN workout_sessions pws ON pws.id = pe.session_id
                JOIN workout_sets ps ON ps.session_exercise_id = pe.id AND ps.completed IS NOT FALSE
                                     AND ps.set_type <> 'warmup'
               WHERE pws.client_id = ws.client_id AND pws.organization_id = ws.organization_id
                 AND pws.id <> ws.id
                 AND (pws.session_date, pws.created_at) < (ws.session_date, ws.created_at)
                 AND lower(btrim(pe.exercise_name)) = lower(btrim(e.exercise_name))
            ) AS broke_record,
            s.is_pr_weight, s.is_pr_reps
       FROM workout_session_exercises e
       JOIN workout_sessions ws ON ws.id = e.session_id
       JOIN workout_sets s ON s.session_exercise_id = e.id
      WHERE e.session_id = $1 AND s.set_type <> 'warmup'
      ORDER BY e.sort_order, s.set_number`,
    [sessionId],
  );
  const prs = [];
  let volume = 0;
  for (const r of rows) {
    if (r.weight_kg !== null && r.reps !== null) volume += Number(r.weight_kg) * r.reps;
    if (r.broke_record) {
      prs.push({
        exercise: r.exercise_name,
        weight_kg: r.weight_kg === null ? null : Number(r.weight_kg),
        reps: r.reps,
        kind: r.is_pr_weight ? 'weight' : r.is_pr_reps ? 'reps' : 'volume',
      });
    }
  }
  return {
    session_id: sessionId,
    sets: rows.length,
    exercises: new Set(rows.map((r) => r.exercise_name)).size,
    volume_kg: Math.round(volume),
    prs,
  };
}

/**
 * The plan day a member's finished workout belongs to, as a snapshot.
 *
 * Used by the legacy one-shot log, which does not start a session first: it
 * finds the prescribed day by weekday name or assignment and keeps what the
 * member was shown beside what they did.
 */
function prescriptionFromPlans(plans, { assignmentId, workoutDay } = {}) {
  const plan = assignmentId
    ? (plans || []).find((p) => p.assignment_id === assignmentId)
    : (plans || [])[0];
  if (!plan) return null;

  let day = null;
  if (workoutDay) {
    const at = WEEKDAYS.findIndex((name) => name.toLowerCase() === String(workoutDay).trim().toLowerCase());
    if (at >= 0) day = (plan.days || []).find((d) => Number(d.day_of_week) === at + 1) || null;
  }
  day = day || (plan.days || [])[0];
  if (!day || !Array.isArray(day.exercises) || day.exercises.length === 0) return null;

  return {
    plan_name: plan.name,
    current_week: plan.current_week,
    day_of_week: day.day_of_week,
    exercises: day.exercises,
  };
}

/**
 * Write the performed exercises and sets of one session.
 *
 * Shared by the legacy one-shot log and the start→submit flow so a PR and a
 * prescribed_index mean the same thing whichever path wrote the row. Sets are
 * inserted sequentially: each is compared with the ones before it, including
 * earlier sets of the same workout.
 */
async function writeSessionSets(tx, { clientId, orgId, sessionId, exercises, prescribed }) {
  // Library ids for exercises this client has logged before, so a PR is
  // matched the way the trainer's log matches it (by id when there is one).
  // Read before the delete below: a retried submit can still learn the id
  // from the rows it is about to replace.
  const { rows: known } = await tx.query(
    `SELECT DISTINCT ON (lower(btrim(e.exercise_name))) lower(btrim(e.exercise_name)) AS k, e.exercise_id
       FROM workout_session_exercises e
       JOIN workout_sessions ws ON ws.id = e.session_id
      WHERE ws.client_id = $1 AND ws.organization_id = $2 AND e.exercise_id IS NOT NULL
        AND lower(btrim(e.exercise_name)) = ANY($3::text[])
      ORDER BY lower(btrim(e.exercise_name)), ws.session_date DESC`,
    [clientId, orgId, exercises.map((x) => key(x.name))],
  );
  const idOf = new Map(known.map((r) => [r.k, r.exercise_id]));

  // The prescription snapshot carries the library id the member was shown.
  // It is the authoritative match for this session: history only knows what
  // the member logged before, so the FIRST log of an exercise used to write
  // exercise_id NULL even though the plan named it.
  const prescribedIds = new Map(
    (Array.isArray(prescribed?.exercises) ? prescribed.exercises : [])
      .filter((x) => x?.exercise_id)
      .map((x) => [key(x.name), x.exercise_id]),
  );

  // The member's submitted draft is the canonical record of this session.
  // Clear anything already attached — an in-progress session edited before
  // the trainer lock existed, or a retried submit — so the rows below are
  // exactly what the member submitted, never a duplicate.
  await tx.query('DELETE FROM workout_session_exercises WHERE session_id = $1', [sessionId]);
  const prescribedNames = Array.isArray(prescribed?.exercises)
    ? prescribed.exercises.map((x) => key(x.name))
    : [];

  for (const [i, x] of exercises.entries()) {
    let exerciseId = prescribedIds.get(key(x.name)) ?? idOf.get(key(x.name)) ?? null;
    // A swap names an exercise the prescription never did, so the name cannot
    // resolve it. The id is client-supplied, so it is checked like every other
    // exercise id at a trust boundary: shared or this studio, not archived.
    if (x.exerciseId) {
      const visible = await findVisibleExercise(x.exerciseId, orgId, tx);
      if (!visible) throw new TrainingInputError('That exercise is not in your library.', 400, 'UNKNOWN_EXERCISE');
      exerciseId = visible.id;
    }
    // The draft carries the position when the app knows it; otherwise the
    // name is matched against the snapshot. An exercise the member added on
    // the day has no prescribed row, which is a fact, not an error.
    const at = prescribedNames.indexOf(key(x.name));
    const prescribedIndex = x.prescribedIndex ?? (at >= 0 ? at : null);
    const { rows: ex } = await tx.query(
      `INSERT INTO workout_session_exercises
         (session_id, exercise_id, exercise_name, sort_order, notes, prescribed_index)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [sessionId, exerciseId, x.name, i, x.notes, prescribedIndex],
    );
    for (const [j, s] of x.sets.entries()) {
      const flags = await computePrFlags(tx, {
        clientId, orgId, exerciseId, exerciseName: x.name, weight: s.weight_kg, reps: s.reps,
        sessionId, setType: s.set_type,
      });
      await tx.query(
        `INSERT INTO workout_sets (
           session_exercise_id, set_number, weight_kg, reps, duration_seconds, completed,
           is_pr_weight, is_pr_reps, is_pr_volume, distance, distance_unit,
           rpe, rir, tempo, rest_seconds, set_type, notes
         ) VALUES ($1, $2, $3, $4, $5, TRUE, $6, $7, $8, $9, $10,
                   $11, $12, $13, $14, $15, $16)`,
        [ex[0].id, j + 1, s.weight_kg, s.reps, s.duration_seconds,
          flags.is_pr_weight, flags.is_pr_reps, flags.is_pr_volume,
          s.distance_m ?? null, s.distance_m != null ? 'm' : null,
          s.rpe, s.rir, s.tempo, s.rest_seconds, s.set_type, s.notes],
      );
    }
  }
}

/**
 * Save a finished member workout. Returns { created, summary }.
 * `created` is false when the request id was already used (a retry).
 */
async function logMyWorkout(clientId, orgId, userId, body, plans = []) {
  if (!(await selfWorkoutPermission(clientId, orgId))) {
    throw new TrainingInputError('Your trainer has not enabled self workouts.', 403, 'SELF_WORKOUT_NOT_ALLOWED');
  }
  const w = normaliseWorkout(body);

  const prior = await existingByRequest(clientId, orgId, w.requestId);
  if (prior) return { created: false, summary: prior };

  if (await memberSessionsToday(clientId, orgId) >= DAILY_LIMIT) {
    throw new TrainingInputError('You have already logged several workouts today. Talk to your trainer if this one is missing.', 429);
  }

  const tx = await pool.connect();
  let sessionId;
  let assignmentId = null;
  try {
    await tx.query('BEGIN');

    if (w.assignmentId) {
      const { rows } = await tx.query(
        `SELECT id FROM workout_assignments
          WHERE id = $1 AND client_id = $2 AND organization_id = $3 AND status = 'active'
            AND (end_date IS NULL OR end_date >= CURRENT_DATE)`,
        [w.assignmentId, clientId, orgId],
      );
      assignmentId = rows[0]?.id ?? null;
    }

    const prescribed = prescriptionFromPlans(plans, {
      assignmentId: w.assignmentId,
      workoutDay: w.workoutDay,
    });

    const { rows: created } = await tx.query(
      `INSERT INTO workout_sessions (
         client_id, trainer_id, workout_assignment_id, session_date, program_name, workout_day,
         duration_minutes, status, source, client_request_id, created_by, organization_id,
         started_at, submitted_at, completed_at, review_status, prescribed
       ) VALUES ($1, (SELECT trainer_id FROM pt_clients WHERE id = $1 AND organization_id = $2),
                 $3, $4, $5, $6, $7, 'completed', 'member', $8, $9, $2,
                 NOW() - COALESCE($7, 0) * INTERVAL '1 minute', NOW(), NOW(), 'pending', $10::jsonb)
       ON CONFLICT (client_id, client_request_id) WHERE client_request_id IS NOT NULL DO NOTHING
       RETURNING id`,
      [clientId, orgId, assignmentId, today(), w.programName, w.workoutDay, w.durationMinutes,
        w.requestId, userId, prescribed ? JSON.stringify(prescribed) : null],
    );
    if (!created[0]) {
      // A concurrent retry won the race; hand back what it created.
      await tx.query('ROLLBACK');
      return { created: false, summary: await existingByRequest(clientId, orgId, w.requestId) };
    }
    sessionId = created[0].id;

    await writeSessionSets(tx, {
      clientId, orgId, sessionId, exercises: w.exercises, prescribed,
    });

    await sessionBalance.consumeSession(tx, {
      orgId,
      clientId,
      sourceType: 'workout_session',
      sourceId: sessionId,
    });

    await recomputeAssignmentProgress(assignmentId, orgId, tx);
    await tx.query('COMMIT');
  } catch (err) {
    await tx.query('ROLLBACK').catch(() => {});
    if (err.code === '23505') {
      return { created: false, summary: await existingByRequest(clientId, orgId, w.requestId) };
    }
    throw err;
  } finally {
    tx.release();
  }

  const result = await summary(sessionId);
  await notifyTrainer(clientId, orgId, result, sessionId).catch((err) =>
    logger.warn({ err: err.message, clientId }, 'member workout: trainer notification failed'));
  await requestWorkoutFeedback(sessionId).catch((err) =>
    logger.warn({ err: err.message, clientId }, 'member workout: feedback request failed'));
  return { created: true, summary: result };
}

/**
 * Submit the session the member has been autosaving.
 *
 * The draft is materialised into the canonical exercise/set rows exactly once,
 * in one transaction, and the session is stamped submitted + pending review.
 * A second submit — or an autosave after it — is refused; the record is what
 * the member confirmed, not something that can drift afterwards.
 *
 * The permission is deliberately NOT re-checked here: a trainer who revokes it
 * while the member is mid-workout must not cost them the session.
 */
async function submitMyWorkout({ clientId, orgId, sessionId, draft }) {
  const tx = await pool.connect();
  try {
    await tx.query('BEGIN');
    const { rows } = await tx.query(
      `SELECT id, client_request_id, status, submitted_at, started_at,
              workout_assignment_id, prescribed
         FROM workout_sessions
        WHERE id = $1 AND client_id = $2 AND organization_id = $3 AND source = 'member'
        FOR UPDATE`,
      [sessionId, clientId, orgId],
    );
    const session = rows[0];
    if (!session) {
      await tx.query('ROLLBACK');
      throw new TrainingInputError('Workout session not found.', 404, 'NOT_FOUND');
    }
    if (session.status !== 'in_progress' || session.submitted_at) {
      await tx.query('ROLLBACK');
      throw new TrainingInputError('This workout has already been submitted.', 409, 'WORKOUT_SUBMITTED');
    }

    // The body is the canonical log input, converted by the app's one mapper
    // (`toLogInput`) from the UI draft. The autosaved `session.draft` is that
    // UI shape — weight/time/distance strings and a `done` flag — and reading
    // it here as canonical would drop every weight silently. A bodyless submit
    // is refused so the client retries with its local draft intact.
    const source = draft && typeof draft === 'object' && !Array.isArray(draft) ? draft : null;
    if (!source || !Array.isArray(source.exercises)) {
      await tx.query('ROLLBACK');
      throw new TrainingInputError('Log at least one set before submitting.', 400, 'EMPTY_WORKOUT');
    }
    const w = normaliseWorkout({ ...source, request_id: session.client_request_id || `submit-${session.id}` });

    await writeSessionSets(tx, {
      clientId, orgId, sessionId, exercises: w.exercises, prescribed: session.prescribed,
    });

    const { rows: done } = await tx.query(
      `UPDATE workout_sessions
          SET status = 'completed',
              submitted_at = NOW(),
              duration_minutes = COALESCE(
                $2,
                GREATEST(1, ROUND(EXTRACT(EPOCH FROM (NOW() - COALESCE(started_at, created_at))) / 60)::int)
              ),
              completed_at = NOW(),
              review_status = 'pending',
              draft = NULL,
              updated_at = NOW()
        WHERE id = $1 AND status = 'in_progress'
        RETURNING id`,
      [sessionId, w.durationMinutes],
    );
    if (!done[0]) {
      await tx.query('ROLLBACK');
      throw new TrainingInputError('This workout has already been submitted.', 409, 'WORKOUT_SUBMITTED');
    }

    await sessionBalance.consumeSession(tx, {
      orgId,
      clientId,
      sourceType: 'workout_session',
      sourceId: sessionId,
    });

    await recomputeAssignmentProgress(session.workout_assignment_id, orgId, tx);
    await tx.query('COMMIT');
  } catch (err) {
    await tx.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    tx.release();
  }

  const result = await summary(sessionId);
  await notifyTrainer(clientId, orgId, result, sessionId).catch((err) =>
    logger.warn({ err: err.message, clientId }, 'member workout: trainer notification failed'));
  await requestWorkoutFeedback(sessionId).catch((err) =>
    logger.warn({ err: err.message, clientId }, 'member workout: feedback request failed'));
  return { created: true, session_id: sessionId, summary: result };
}

/**
 * Tell the studio's trainer the member trained on their own, with what they
 * did. Same recipient rule as progress photos: the studio's active trainer
 * login(s).
 */
async function notifyTrainer(clientId, orgId, s, sessionId = null) {
  const prs = s.prs.length ? `, ${s.prs.length} personal best${s.prs.length === 1 ? '' : 's'}` : '';
  const body = `${s.exercises} exercise${s.exercises === 1 ? '' : 's'}, ${s.sets} set${s.sets === 1 ? '' : 's'}${prs}.`;
  await pool.query(
    `INSERT INTO notifications (user_id, type, title, body, link)
     SELECT u.id, 'member_workout', COALESCE(c.name, 'A member') || ' logged a workout', $3,
            CASE WHEN $4::text IS NULL
                 THEN '/pt-os/clients/' || c.id || '/workout-log'
                 ELSE '/pt-os/clients/' || c.id || '/workout-log/' || $4
            END
       FROM pt_clients c
       JOIN users u ON u.organization_id = c.organization_id AND u.role = 'trainer'
                   AND u.is_active = TRUE AND u.deleted_at IS NULL
      WHERE c.id = $1 AND c.organization_id = $2`,
    [clientId, orgId, body, sessionId],
  );
}

/**
 * Ask the member how the session went, once.
 *
 * The trainer's Finish Workout has always done this; the member's own submit
 * did not, so a self-workout got a review but never the four-tap feedback
 * prompt. Deduped by the service (one request per workout session, and none
 * when a PT session on the same day already asked).
 */
async function requestWorkoutFeedback(sessionId) {
  const { rows } = await pool.query(
    `SELECT id, client_id, organization_id, trainer_id, session_date, program_name
       FROM workout_sessions WHERE id = $1`,
    [sessionId],
  );
  const session = rows[0];
  if (!session) return;
  const request = await feedback.createWorkoutRequest(pool, {
    orgId: session.organization_id,
    workoutSessionId: session.id,
    clientId: session.client_id,
    trainerId: session.trainer_id,
    completedAt: new Date(),
    sessionDate: session.session_date,
  });
  if (request) {
    await feedback.notifyMemberOfRequest(pool, {
      clientId: session.client_id,
      orgId: session.organization_id,
      feedbackId: request.id,
      sessionTitle: session.program_name,
    });
  }
}

/** One stored set as the guided workout's draft shape, in the exercise's units. */
function draftSetFromRow(row, kind) {
  const seconds = row.duration_seconds != null ? Number(row.duration_seconds) : null;
  const out = {
    weight: row.weight_kg != null ? String(Number(row.weight_kg)) : '',
    reps: row.reps != null ? String(row.reps) : '',
    rpe: row.rpe != null ? String(Number(row.rpe)) : '',
    rir: row.rir != null ? String(row.rir) : '',
    notes: row.notes || '',
    done: row.completed === true,
  };
  // Reopening rebuilds the draft from the logged rows; a warm-up that came
  // back as a working set would start counting toward volume on resubmit.
  if (row.set_type === 'warmup') out.set_type = 'warmup';
  if (kind === 'cardio') {
    out.time = seconds != null ? String(Math.round(seconds / 60)) : '';
    if (row.distance != null) {
      const metres = row.distance_unit === 'm' ? Number(row.distance)
        : row.distance_unit === 'mile' ? Number(row.distance) * 1609.34
          : Number(row.distance) * 1000;
      out.distance = String(Math.round((metres / 1000) * 100) / 100);
    } else {
      out.distance = '';
    }
  } else if (kind === 'hold' || kind === 'time') {
    out.time = seconds != null ? String(Math.round(seconds)) : '';
  } else if (kind === 'carry') {
    out.distance = row.distance != null ? String(Number(row.distance)) : '';
  }
  return out;
}

/**
 * Reopen a workout the trainer asked changes on.
 *
 * A submitted session is immutable by design, which left `changes_requested`
 * with no path to the change: the member saw the note and could only start a
 * different workout. Reopening keeps the same record (and the trainer's note
 * is replaced by the resubmission) and rebuilds the draft from the sets that
 * were actually logged, so the member corrects the work rather than retyping
 * it.
 */
async function reopenMyWorkout({ clientId, orgId, sessionId, allowAnySubmitted = false }) {
  const tx = await pool.connect();
  try {
    await tx.query('BEGIN');
    const { rows } = await tx.query(
      `SELECT * FROM workout_sessions
        WHERE id = $1 AND client_id = $2 AND organization_id = $3 AND source = 'member'
          AND status = 'completed'
          AND ($4::boolean OR review_status = 'changes_requested')
        FOR UPDATE`,
      [sessionId, clientId, orgId, allowAnySubmitted],
    );
    const session = rows[0];
    if (!session) {
      await tx.query('ROLLBACK');
      throw new TrainingInputError(
        'This workout is not open for changes.',
        409,
        'NOT_REOPENABLE',
      );
    }

    const { rows: exerciseRows } = await tx.query(
      `SELECT wse.id, wse.exercise_name, wse.notes, wse.prescribed_index,
              COALESCE(json_agg(s.* ORDER BY s.set_number) FILTER (WHERE s.id IS NOT NULL), '[]') AS sets
         FROM workout_session_exercises wse
         LEFT JOIN workout_sets s ON s.session_exercise_id = wse.id
        WHERE wse.session_id = $1
        GROUP BY wse.id
        ORDER BY wse.sort_order`,
      [sessionId],
    );

    const prescribed = session.prescribed && typeof session.prescribed === 'object'
      ? session.prescribed : {};
    const prescribedByName = new Map(
      (Array.isArray(prescribed.exercises) ? prescribed.exercises : [])
        .map((x) => [key(x.name), x]),
    );

    const draft = {
      version: 1,
      request_id: session.client_request_id || `reopen-${session.id}`,
      session_id: session.id,
      started_at: new Date().toISOString(),
      title: [session.workout_day, session.program_name].filter(Boolean).join(' · ') || 'Workout',
      assignment_id: session.workout_assignment_id,
      program_name: session.program_name,
      workout_day: session.workout_day,
      current: 0,
      exercises: exerciseRows.map((row) => {
        const planned = prescribedByName.get(key(row.exercise_name));
        const kind = planned?.tracking_mode || 'load_reps';
        return {
          name: row.exercise_name,
          kind,
          notes: row.notes ?? '',
          ...(row.prescribed_index != null ? { prescribed_index: row.prescribed_index } : {}),
          sets: (Array.isArray(row.sets) ? row.sets : []).map((s) => draftSetFromRow(s, kind)),
        };
      }),
    };

    await tx.query(
      `UPDATE workout_sessions
          SET status = 'in_progress',
              submitted_at = NULL,
              completed_at = NULL,
              review_status = NULL,
              reviewed_by = NULL,
              reviewed_at = NULL,
              review_feedback = NULL,
              duration_minutes = NULL,
              started_at = NOW(),
              draft = $2::jsonb,
              updated_at = NOW()
        WHERE id = $1`,
      [sessionId, JSON.stringify(draft)],
    );
    await tx.query('COMMIT');
    return { session_id: sessionId, draft };
  } catch (err) {
    await tx.query('ROLLBACK').catch(() => {});
    if (err.code === '23505') {
      throw new TrainingInputError(
        'Finish or discard the workout you already have open first.',
        409,
        'OPEN_WORKOUT_EXISTS',
      );
    }
    throw err;
  } finally {
    tx.release();
  }
}

/**
 * May this client start a workout without their trainer?
 *
 * OFF until a trainer turns it on. Read from the client row, never from the
 * request; a missing/deleted client is a refusal, not an allow.
 */
async function selfWorkoutPermission(clientId, orgId, db = pool) {
  const { rows } = await db.query(
    `SELECT allow_self_workout FROM pt_clients
      WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL`,
    [clientId, orgId],
  );
  return rows[0]?.allow_self_workout === true;
}

/**
 * The member's open self-workout session, if it is still resumable.
 *
 * A session left open for more than a day is not offered for resume — starting
 * again retires it as 'abandoned' rather than resuming yesterday's draft.
 * Revoking the permission does not affect this read: a member may always
 * finish a session they already started.
 */
async function openSessionFor(clientId, orgId, db = pool) {
  const { rows } = await db.query(
    `SELECT id, started_at, draft, prescribed,
            workout_assignment_id, program_name, workout_day
       FROM workout_sessions
      WHERE client_id = $1 AND organization_id = $2
        AND source = 'member' AND status = 'in_progress'
        AND started_at > NOW() - INTERVAL '24 hours'
      ORDER BY started_at DESC, created_at DESC
      LIMIT 1`,
    [clientId, orgId],
  );
  return rows[0] || null;
}

/**
 * Hand back an already-open session, flagging a request that asked for a
 * different workout.
 *
 * A request that names a day or a programme is a request for THAT workout.
 * Handing back an open session from another day used to happen silently, and
 * the app then built the tapped day's draft on the old session's prescription:
 * every planned exercise looked skipped and every new one looked added on the
 * day. The flag lets the member choose between finishing the open workout and
 * discarding it. A snapshot from before day_of_week was recorded cannot prove
 * a mismatch; only a known different day is a conflict.
 */
function resumeResult(open, day, dayOfWeek, assignmentId) {
  const requestedDay = dayOfWeek != null ? Number(day.day_of_week) : null;
  const openDay = Number(open.prescribed?.day_of_week);
  const sameDay = requestedDay === null || !Number.isFinite(openDay) || openDay === requestedDay;
  const sameAssignment = !assignmentId || open.workout_assignment_id === assignmentId;
  return sameDay && sameAssignment
    ? { session: open, resumed: true }
    : { session: open, resumed: true, conflict: true };
}

/**
 * Start a workout, or hand back the one already open.
 *
 * The prescription is snapshotted from exactly what the member was shown
 * (`portal.myWorkout`), so planned-vs-actual can never drift when the plan is
 * edited later. The permission is checked here — the route cannot start a
 * session without it — and an older open session is retired, never deleted.
 */
async function startMyWorkout({ clientId, orgId, userId, plans, dayOfWeek, assignmentId }) {
  if (!(await selfWorkoutPermission(clientId, orgId))) {
    throw new TrainingInputError(
      'Your trainer has not enabled self workouts.',
      403,
      'SELF_WORKOUT_NOT_ALLOWED',
    );
  }

  const plan = assignmentId
    ? (plans || []).find((p) => p.assignment_id === assignmentId)
    : (plans || [])[0];
  if (!plan) {
    throw new TrainingInputError('You have no active workout programme.', 400, 'NO_PROGRAMME');
  }

  const day = dayOfWeek != null
    ? (plan.days || []).find((d) => Number(d.day_of_week) === Number(dayOfWeek))
    : (plan.days || [])[0];
  if (!day || !Array.isArray(day.exercises) || day.exercises.length === 0) {
    throw new TrainingInputError('That workout day has no exercises.', 400, 'NO_EXERCISES');
  }

  // Yesterday's unfinished draft is not today's workout.
  await pool.query(
    `UPDATE workout_sessions
        SET status = 'abandoned', draft = NULL, updated_at = NOW()
      WHERE client_id = $1 AND organization_id = $2
        AND source = 'member' AND status = 'in_progress'
        AND started_at <= NOW() - INTERVAL '24 hours'`,
    [clientId, orgId],
  );

  const open = await openSessionFor(clientId, orgId);
  if (open) return resumeResult(open, day, dayOfWeek, assignmentId);

  // The same cap the one-shot path has always applied. Checked after resume:
  // a member who already has a session open may always finish it, even if
  // today's count has reached the limit.
  if (await memberSessionsToday(clientId, orgId) >= DAILY_LIMIT) {
    throw new TrainingInputError(
      'You have already logged several workouts today. Talk to your trainer if this one is missing.',
      429,
      'DAILY_LIMIT_REACHED',
    );
  }

  const prescribed = {
    plan_name: plan.name,
    current_week: plan.current_week,
    day_of_week: day.day_of_week,
    exercises: day.exercises,
  };
  const draft = { version: 1, current: 0, exercises: [] };
  const dow = Number(day.day_of_week);
  const workoutDay = dow >= 1 && dow <= 7 ? WEEKDAYS[dow - 1] : null;

  let result;
  try {
    const { rows } = await pool.query(
      `INSERT INTO workout_sessions (
         client_id, trainer_id, workout_assignment_id, session_date, program_name, workout_day,
         status, source, started_at, prescribed, draft, created_by, organization_id
       ) VALUES ($1, (SELECT trainer_id FROM pt_clients WHERE id = $1 AND organization_id = $9),
                 $2, $3::date, $4, $5, 'in_progress', 'member', NOW(),
                 $6::jsonb, $7::jsonb, $8, $9)
       RETURNING *`,
      [
        clientId, plan.assignment_id, today(), plan.name, workoutDay,
        JSON.stringify(prescribed), JSON.stringify(draft), userId, orgId,
      ],
    );
    result = { session: rows[0], resumed: false };
  } catch (err) {
    // Two starts can both see no open session; the partial unique index lets
    // exactly one insert. Hand back the winner instead of failing the tap.
    if (err.code !== '23505') throw err;
    const winner = await openSessionFor(clientId, orgId);
    if (!winner) throw err;
    result = resumeResult(winner, day, dayOfWeek, assignmentId);
  }
  return result;
}

/** Validate an autosaved draft before it reaches the database. */
function normaliseDraft(draft) {
  if (!draft || typeof draft !== 'object' || Array.isArray(draft)) {
    throw new TrainingInputError('draft must be an object', 400, 'INVALID_DRAFT');
  }
  if (Buffer.byteLength(JSON.stringify(draft)) > DRAFT_MAX_BYTES) {
    throw new TrainingInputError('Workout draft is too large.', 413, 'DRAFT_TOO_LARGE');
  }
  return draft;
}

/** The session row this member may still write, or the right refusal. */
async function writableMemberSession(clientId, orgId, sessionId) {
  const { rows } = await pool.query(
    `SELECT status, submitted_at FROM workout_sessions
      WHERE id = $1 AND client_id = $2 AND organization_id = $3 AND source = 'member'`,
    [sessionId, clientId, orgId],
  );
  const session = rows[0];
  if (!session) throw new TrainingInputError('Workout session not found.', 404, 'NOT_FOUND');
  if (session.status !== 'in_progress' || session.submitted_at) {
    throw new TrainingInputError('This workout has already been submitted.', 409, 'WORKOUT_SUBMITTED');
  }
  return session;
}

/** Save the in-progress workout. Safe to call on every change. */
async function autosaveMyWorkout({ clientId, orgId, sessionId, draft }) {
  const body = normaliseDraft(draft);
  await writableMemberSession(clientId, orgId, sessionId);

  const { rows } = await pool.query(
    `UPDATE workout_sessions SET draft = $4::jsonb, updated_at = NOW()
      WHERE id = $1 AND client_id = $2 AND organization_id = $3
        AND source = 'member' AND status = 'in_progress'
      RETURNING updated_at`,
    [sessionId, clientId, orgId, JSON.stringify(body)],
  );
  if (!rows[0]) {
    throw new TrainingInputError('This workout has already been submitted.', 409, 'WORKOUT_SUBMITTED');
  }
  return { saved_at: rows[0].updated_at };
}

/** Abandon an open workout. The row is kept; nothing is deleted. */
async function abandonMyWorkout({ clientId, orgId, sessionId }) {
  const { rows } = await pool.query(
    `SELECT status, submitted_at FROM workout_sessions
      WHERE id = $1 AND client_id = $2 AND organization_id = $3 AND source = 'member'`,
    [sessionId, clientId, orgId],
  );
  const session = rows[0];
  if (!session) throw new TrainingInputError('Workout session not found.', 404, 'NOT_FOUND');
  if (session.status === 'abandoned') return true;
  if (session.status !== 'in_progress' || session.submitted_at) {
    throw new TrainingInputError('This workout has already been submitted.', 409, 'WORKOUT_SUBMITTED');
  }

  await pool.query(
    `UPDATE workout_sessions
        SET status = 'abandoned', draft = NULL, updated_at = NOW()
      WHERE id = $1 AND client_id = $2 AND organization_id = $3
        AND source = 'member' AND status = 'in_progress'`,
    [sessionId, clientId, orgId],
  );
  return true;
}

/**
 * The member's active PT session packages. `session_balance` has no row-level
 * tenancy of its own beyond organization_id, and its client_id once pointed at
 * the dropped legacy `clients` table — migration 174 backfilled org from
 * pt_clients, so an old row that does not resolve simply does not appear.
 * Rows created from the trainer's session-balance page always resolve.
 */
async function mySessionBalance(clientId, orgId) {
  const { rows } = await pool.query(
    `SELECT package_name, total_sessions, used_sessions, remaining_sessions,
            start_date::text AS start_date, end_date::text AS end_date, status
       FROM session_balance
      WHERE client_id = $1 AND organization_id = $2 AND status = 'active'
      ORDER BY end_date NULLS LAST, created_at`,
    [clientId, orgId],
  );
  return rows;
}

module.exports = {
  TrainingInputError,
  normaliseWorkout,
  lastPerformance,
  logMyWorkout,
  selfWorkoutPermission,
  openSessionFor,
  startMyWorkout,
  autosaveMyWorkout,
  abandonMyWorkout,
  submitMyWorkout,
  reopenMyWorkout,
  exerciseProgress,
  DAILY_LIMIT,
  mySessionBalance,
};
