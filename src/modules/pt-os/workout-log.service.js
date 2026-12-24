'use strict';
// The workout-log rules that more than one writer needs.
//
// The trainer's workout log (workout-log.routes.js) and the member app's
// self-logged workouts (client-portal/member-training.service.js) both write
// sets and complete sessions. A personal best, and a plan's progress, must
// mean the same thing whichever of them wrote the row — so the rules live
// here, once.

const pool = require('../../db/pool');
const { today: studioToday, dbDate } = require('../../lib/appTime');
const { calc1RM } = require('../progress/fitness-scoring');

const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

class SessionStartError extends Error {
  constructor(message, status = 400, code = 'BAD_REQUEST') { super(message); this.status = status; this.code = code; }
}

/** 'YYYY-MM-DD' from a request value, or null when it is not one. */
function requestDate(value) {
  if (value === undefined || value === null || value === '') return null;
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(String(value));
  if (!m || Number.isNaN(Date.parse(`${m[1]}T00:00:00Z`))) return undefined;
  return m[1];
}

/** 'Monday' … 'Sunday' for a 'YYYY-MM-DD'. */
function weekdayOf(ymd) {
  const dow = (new Date(`${ymd}T00:00:00Z`).getUTCDay() + 6) % 7; // 0 = Monday
  return WEEKDAYS[dow];
}

/**
 * Start a trainer-logged session, or hand back the one already open.
 *
 * The date is the STUDIO's today, not the database server's CURRENT_DATE:
 * the server runs in UTC, so a 5 am session in India was filed under the day
 * before — and landed in last week's adherence when that day was a Sunday.
 *
 * Starting is idempotent per client, day and programme. Two taps on Start, or
 * the Today list and the schedule both open on the gym floor, used to create
 * two logs for one workout; production had sixteen client-days like that. An
 * open (in_progress) log for the same client, date and assignment is resumed
 * instead, under a per-client lock so two concurrent starts cannot both
 * insert.
 *
 * `assignmentId`:
 *   undefined → link the programme the client is on for that day
 *   null      → freestyle, deliberately unlinked
 *   string    → that assignment, which must be this client's, in this studio
 *
 * @returns {Promise<{ session: object, resumed: boolean }>}
 */
async function startSession({
  orgId, userId, clientId, sessionDate, programName, workoutDay, notes, assignmentId,
  ptSessionId = null, ptBillable = false,
}) {
  const date = requestDate(sessionDate);
  if (date === undefined) throw new SessionStartError('session_date must be a date (YYYY-MM-DD).');
  const day = date || studioToday();

  const tx = await pool.connect();
  try {
    await tx.query('BEGIN');
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`workout-session:${clientId}:${day}`]);

    let linkedPt = null;
    if (ptSessionId) {
      const { rows: ptRows } = await tx.query(
        `SELECT id FROM pt_sessions
          WHERE id = $1 AND client_id = $2 AND organization_id = $3 AND deleted_at IS NULL`,
        [ptSessionId, clientId, orgId]
      );
      if (!ptRows[0]) {
        throw new SessionStartError('That PT appointment is not this client\'s.', 404, 'PT_SESSION_NOT_FOUND');
      }
      linkedPt = ptRows[0].id;
    }
    const billable = Boolean(ptBillable || linkedPt);

    let linked = null;
    if (typeof assignmentId === 'string' && assignmentId) {
      // An explicit id was trusted as sent. It is what the session detail then
      // reads a plan through, so an id from another client — or another studio
      // — put that programme on this client's log.
      const { rows } = await tx.query(
        `SELECT id FROM workout_assignments WHERE id = $1 AND client_id = $2 AND organization_id = $3`,
        [assignmentId, clientId, orgId]
      );
      if (!rows[0]) throw new SessionStartError('That programme is not assigned to this client.', 404, 'NOT_FOUND');
      linked = rows[0].id;
    } else if (assignmentId === undefined) {
      // The same choice the Today roster makes: an assignment live on this
      // date, preferring one that prescribes this weekday, then the newest.
      // "Exactly one active, else nothing" left a client on an upper/lower
      // split with an unlinked log — no planned workout, no progress.
      const { rows } = await tx.query(
        `SELECT a.id
           FROM workout_assignments a
          WHERE a.client_id = $1 AND a.organization_id = $2 AND a.status = 'active'
            AND a.start_date <= $3::date AND (a.end_date IS NULL OR a.end_date >= $3::date)
          ORDER BY (EXISTS (SELECT 1 FROM workout_exercises we
                             WHERE we.workout_plan_id = a.workout_plan_id
                               AND we.day_of_week = EXTRACT(ISODOW FROM $3::date)::int)) DESC,
                   a.start_date DESC, a.created_at DESC
          LIMIT 1`,
        [clientId, orgId, day]
      );
      linked = rows[0]?.id ?? null;
    }

    // Resume rather than fork. When the caller named nothing — the Today
    // list's Start — ANY log already open for this client today is the one to
    // go back to, preferring one on the same programme: a freestyle log and a
    // programme log opened from two screens used to become two sessions for
    // one workout (36 production sessions sat on such a day). An explicit
    // choice — a named programme, or freestyle — is still honoured as asked.
    const { rows: open } = await tx.query(
      `SELECT * FROM workout_sessions
        WHERE client_id = $1 AND organization_id = $2 AND session_date = $3::date
          AND status = 'in_progress'
          AND (
            ($4::text IS NOT NULL AND pt_session_id = $4)
            OR ($4::text IS NULL AND (workout_assignment_id IS NOT DISTINCT FROM $5 OR $6::boolean))
          )
        ORDER BY (workout_assignment_id IS NOT DISTINCT FROM $5) DESC, created_at DESC
        LIMIT 1`,
      [clientId, orgId, day, linkedPt, linked, assignmentId === undefined && !linkedPt]
    );
    if (open[0]) {
      await tx.query('COMMIT');
      return { session: open[0], resumed: true };
    }

    // A linked session with no day named gets the date's weekday, so the log
    // opens on that day's planned workout instead of an empty one.
    const dayName = workoutDay || (linked ? weekdayOf(day) : null);
    const { rows } = await tx.query(
      `INSERT INTO workout_sessions (
         client_id, trainer_id, workout_assignment_id, session_date, program_name, workout_day, notes, created_by, organization_id,
         pt_session_id, pt_billable
       ) VALUES ($1, COALESCE(
           -- Who ran the session, not who is assigned to the client. A
           -- studio with more than one coach used to attribute every session
           -- to the client's default trainer.
           (SELECT trainer_id FROM users WHERE id = $7),
           (SELECT trainer_id FROM pt_clients WHERE id = $1 AND organization_id = $8)
         ), $2, $3::date, $4, $5, $6, $7, $8, $9, $10)
       RETURNING *`,
      [clientId, linked, day, programName || null, dayName, notes || null, userId, orgId, linkedPt, billable]
    );
    await tx.query('COMMIT');
    return { session: rows[0], resumed: false };
  } catch (err) {
    await tx.query('ROLLBACK').catch(() => {});
    if (err && err.code === '23505' && /pt_session/i.test(err.message || '')) {
      throw new SessionStartError('That PT appointment is already linked to another workout.', 409, 'PT_SESSION_ALREADY_LINKED');
    }
    throw err;
  } finally {
    tx.release();
  }
}

/** Validate a pt_session link supplied on a workout PATCH. */
async function resolvePtLink(db, { orgId, clientId, ptSessionId }) {
  if (!ptSessionId) return null;
  const { rows } = await db.query(
    `SELECT id FROM pt_sessions
      WHERE id = $1 AND client_id = $2 AND organization_id = $3 AND deleted_at IS NULL`,
    [ptSessionId, clientId, orgId]
  );
  if (!rows[0]) {
    throw new SessionStartError('That PT appointment is not this client\'s.', 404, 'PT_SESSION_NOT_FOUND');
  }
  return rows[0].id;
}

/** Resolve and validate a pt_session link for an existing workout row. */
async function resolvePtLinkForWorkout(db, { orgId, workoutSessionId, ptSessionId }) {
  if (!ptSessionId) return null;
  const { rows } = await db.query(
    `SELECT client_id FROM workout_sessions WHERE id = $1 AND organization_id = $2`,
    [workoutSessionId, orgId]
  );
  if (!rows[0]) throw new SessionStartError('Workout session not found.', 404, 'NOT_FOUND');
  return resolvePtLink(db, { orgId, clientId: rows[0].client_id, ptSessionId });
}

/**
 * Reverse the credit consumed by a completed trainer-led workout and put the
 * log back in progress. A member workout or a non-billable log has nothing to
 * reverse and is refused by the route layer.
 */
async function reopenCompletedStudioSession(db, { orgId, sessionId, actorId = null, reason = null }) {
  const ledger = require('./pt-ledger.service');
  const { rows } = await db.query(
    `SELECT id, client_id, status, source, pt_session_id
       FROM workout_sessions
      WHERE id = $1 AND organization_id = $2 AND source <> 'personal'
      FOR UPDATE`,
    [sessionId, orgId]
  );
  const session = rows[0];
  if (!session) throw new SessionStartError('Workout session not found.', 404, 'NOT_FOUND');
  if (session.source !== 'studio') {
    throw new SessionStartError('Only a trainer-led workout can be reopened here.', 409, 'NOT_REVERSIBLE');
  }
  if (session.status !== 'completed') {
    throw new SessionStartError('Only a completed workout can be reopened.', 409, 'NOT_COMPLETED');
  }
  const authority = await ledger.authorityFor(db, { orgId, clientId: session.client_id });
  if (authority === 'ledger') {
    const sourceType = session.pt_session_id ? 'pt_session' : 'workout_session';
    const sourceId = session.pt_session_id || session.id;
    try {
      await ledger.reverseEvent(db, {
        orgId, clientId: session.client_id, sourceType, sourceId,
        reason: reason || 'Workout completion reopened', actorId,
      });
    } catch (err) {
      if (!(err instanceof ledger.LedgerError) || !['NOT_FOUND', 'NOT_CONSUMED'].includes(err.code)) {
        throw err;
      }
    }
  }
  const { rows: updated } = await db.query(
    `UPDATE workout_sessions
        SET status = 'in_progress', completed_at = NULL, updated_at = NOW()
      WHERE id = $1 AND organization_id = $2 AND status = 'completed'
      RETURNING *`,
    [sessionId, orgId]
  );
  return updated[0] || null;
}

/**
 * Finish the sessions a trainer left open.
 *
 * "Finish workout" is the only thing that completes a trainer-logged session,
 * and it is easy to walk away from: production had 78 of 133 sessions still
 * in progress, days or weeks later. A programme's progress and a client's
 * adherence count COMPLETED sessions only, so every one of those was a workout
 * the client did that the app said they had missed.
 *
 * A log from an earlier day with at least one set marked done is a workout
 * that happened, so it is completed. A log with nothing done is left alone —
 * that is the trainer's to delete, not ours to count.
 *
 * @returns {Promise<number>} sessions closed
 */
async function closeStaleSessions(orgId = null, db = pool) {
  const { rows } = await db.query(
    `UPDATE workout_sessions ws
        SET status = 'completed',
            completed_at = COALESCE(completed_at, NOW()),
            updated_at = NOW()
      WHERE ws.status = 'in_progress'
        AND ws.session_date < $1::date
        AND ($2::uuid IS NULL OR ws.organization_id = $2::uuid)
        AND EXISTS (SELECT 1 FROM workout_session_exercises wse
                      JOIN workout_sets s ON s.session_exercise_id = wse.id
                     WHERE wse.session_id = ws.id AND s.completed = true
                       AND s.set_type <> 'warmup')
      RETURNING ws.id, ws.client_id, ws.workout_assignment_id, ws.organization_id`,
    [studioToday(), orgId]
  );
  const touched = new Map();
  for (const r of rows) {
    if (r.workout_assignment_id) touched.set(r.workout_assignment_id, r.organization_id);
  }
  for (const [assignmentId, org] of touched) await recomputeAssignmentProgress(assignmentId, org, db);
  return rows.length;
}

/**
 * Mark the empty logs left open on an earlier day as abandoned.
 *
 * closeStaleSessions completes an old log that has sets done and, on
 * purpose, leaves one with nothing done alone — it was not a workout. Left
 * alone they piled up: 56 of production's 136 sessions were empty logs still
 * "in progress" weeks later, and every screen that counted sessions counted
 * them. 'abandoned' keeps the row (a trainer can still open it, log sets and
 * finish it) while nothing counts it as a session.
 *
 * Run after closeStaleSessions, so a log with sets is completed first.
 *
 * @returns {Promise<number>} sessions abandoned
 */
async function abandonEmptyStaleSessions(orgId = null, db = pool) {
  const { rowCount } = await db.query(
    `UPDATE workout_sessions ws
        SET status = 'abandoned', updated_at = NOW()
      WHERE ws.status = 'in_progress'
        AND ws.session_date < $1::date
        AND ($2::uuid IS NULL OR ws.organization_id = $2::uuid)
        AND NOT EXISTS (SELECT 1 FROM workout_session_exercises wse
                          JOIN workout_sets s ON s.session_exercise_id = wse.id
                         WHERE wse.session_id = ws.id AND s.completed = true
                           AND s.set_type <> 'warmup')`,
    [studioToday(), orgId]
  );
  return rowCount || 0;
}

// Recomputes a linked assignment's progress_pct from how many distinct
// completed sessions — with at least one set done — have been logged against
// it, relative to the plan's target (sessions_per_week * duration_weeks).
//
// Scoped to the studio as well as the id: the callers have already checked
// the assignment is theirs, and this keeps it that way if one ever does not.
/**
 * Freeze the prescription a trainer-led session opened on.
 *
 * Kept here rather than in the route so the HTTP adapter's SQL count does not
 * grow (architecture.layering.convention): the query is data access, and the
 * adapter should not own it.
 */
async function savePrescriptionSnapshot(sessionId, prescribed, db = pool) {
  await db.query(
    'UPDATE workout_sessions SET prescribed = $2::jsonb WHERE id = $1',
    [sessionId, JSON.stringify(prescribed)],
  );
}

async function recomputeAssignmentProgress(assignmentId, orgId, db = pool) {
  if (!assignmentId) return;
  // The rule itself lives in the database (recompute_assignment_progress,
  // migration 220) so the plan-size trigger and this path cannot drift:
  // completed sessions with at least one set done, over sessions a week ×
  // weeks, capped at 100. The org predicate keeps a caller from recomputing
  // another studio's row.
  await db.query(
    `SELECT recompute_assignment_progress(wa.id)
       FROM workout_assignments wa
      WHERE wa.id = $1 AND wa.organization_id = $2`,
    [assignmentId, orgId]
  );
}

// Never trust a client-submitted "is this a PR" flag — always recompute
// against the client's prior completed sets for the same exercise
// (matched by exercise_id when the exercise is in the library, else by
// name for ad-hoc entries). The name match ignores case and surrounding
// spaces, the way records and streaks group exercises: "Back Squat" and
// "back squat " are one lift, and an exact match made the second spelling
// read as a first-ever set — a personal best on every set.
//
// A record needs a history to break. The first time a client does a lift —
// every set of that first session — is their baseline, not a personal best:
// flagging it made 31% of all logged sets in production "PRs", so a trainer's
// PR timeline was mostly first attempts. With `sessionId`, a set is a record
// only when this lift was also done in an EARLIER session; later sets in the
// same session can still beat that history and are flagged as they do.
async function computePrFlags(client, { clientId, ownerUserId = null, orgId, exerciseId, exerciseName, weight, reps, excludeSetId = null, sessionId = null, setType = 'working' }) {
  const none = { is_pr_weight: false, is_pr_reps: false, is_pr_volume: false };
  // A warm-up is never a record, however heavy it is. Without this a heavy
  // warm-up single would flag as a PR and then be filtered out of every list
  // that reads the flag, which reads as a missing record rather than a
  // deliberate exclusion.
  if (setType === 'warmup') return none;
  if (weight == null || reps == null) return none;

  const matchClause = exerciseId ? 'wse.exercise_id = $3' : 'lower(btrim(wse.exercise_name)) = lower(btrim($3))';
  const matchParam = exerciseId || exerciseName;
  // A trainer's personal session has no client; compare against the owner's
  // own history so their records do not leak into or from a client's log.
  const subjectColumn = ownerUserId ? 'ws.owner_user_id' : 'ws.client_id';
  const params = [ownerUserId || clientId, orgId, matchParam];
  let excludeClause = '';
  if (excludeSetId) { params.push(excludeSetId); excludeClause = `AND s.id != $${params.length}`; }
  params.push(sessionId);
  const sessionParam = `$${params.length}`;

  const { rows } = await client.query(
    `SELECT MAX(s.weight_kg) AS max_weight, MAX(s.reps) AS max_reps, MAX(s.weight_kg * s.reps) AS max_volume,
            COALESCE(bool_or(${sessionParam}::text IS NULL OR ws.id::text <> ${sessionParam}::text), false) AS has_history
       FROM workout_sets s
       JOIN workout_session_exercises wse ON wse.id = s.session_exercise_id
       JOIN workout_sessions ws ON ws.id = wse.session_id
      WHERE ${subjectColumn} = $1 AND ws.organization_id = $2 AND ${matchClause}
        AND s.completed = true AND s.set_type <> 'warmup' AND ws.status <> 'voided' ${excludeClause}`,
    params
  );
  const prev = rows[0] || {};
  if (!prev.has_history) return none;
  const volume = weight * reps;
  return {
    is_pr_weight: prev.max_weight == null || weight > Number(prev.max_weight),
    is_pr_reps: prev.max_reps == null || reps > Number(prev.max_reps),
    is_pr_volume: prev.max_volume == null || volume > Number(prev.max_volume),
  };
}

/** Current status/source of a workout-log session in this studio, or null. */
async function getSessionState(db, { orgId, sessionId }) {
  const { rows } = await db.query(
    `SELECT status, source FROM workout_sessions
      WHERE id = $1 AND organization_id = $2 AND source <> 'personal'`,
    [sessionId, orgId]
  );
  return rows[0] || null;
}

/**
 * May this session still be edited in the trainer's log?
 *
 * A member's workout is the member's record from the moment it starts. The
 * trainer reads and reviews it but never edits it: editing an in-progress
 * session races the member's autosave and submit, and editing a submitted one
 * would silently rewrite what they confirmed. Trainer-led sessions are
 * unaffected.
 *
 * @returns {{ok: true} | {ok: false, status: number, code: string, message: string}}
 */
async function ensureSessionWritable(db, { orgId, sessionId }) {
  const { rows } = await db.query(
    `SELECT source, status, submitted_at FROM workout_sessions
      WHERE id = $1 AND organization_id = $2 AND source <> 'personal'`,
    [sessionId, orgId],
  );
  const session = rows[0];
  if (!session) {
    return { ok: false, status: 404, code: 'NOT_FOUND', message: 'Session not found' };
  }
  if (session.source === 'member') {
    const submitted = session.status === 'completed' || session.submitted_at != null;
    return {
      ok: false,
      status: 409,
      code: submitted ? 'SUBMITTED_WORKOUT_LOCKED' : 'MEMBER_WORKOUT_LOCKED',
      message: submitted
        ? 'This workout was submitted by the member and can no longer be edited.'
        : 'This workout is still in progress in the member app and cannot be edited here.',
    };
  }
  return { ok: true };
}

/**
 * The trainer's queue: member sessions submitted and not yet reviewed.
 * Org-scoped; `clientId` narrows it, it never widens it.
 */
async function pendingMemberReviews({ orgId, clientId = null }, db = pool) {
  const params = [orgId];
  let clientClause = '';
  if (clientId) {
    params.push(clientId);
    clientClause = ` AND ws.client_id = $${params.length}`;
  }
  const { rows } = await db.query(
    `SELECT ws.id, ws.client_id, c.name AS client_name,
            ws.session_date, ws.submitted_at, ws.program_name, ws.workout_day,
            ws.duration_minutes,
            (SELECT COUNT(*)::int FROM workout_session_exercises wse
              WHERE wse.session_id = ws.id) AS exercise_count,
            (SELECT COUNT(*)::int FROM workout_sets s
               JOIN workout_session_exercises wse ON wse.id = s.session_exercise_id
              WHERE wse.session_id = ws.id AND s.completed = TRUE
                AND s.set_type <> 'warmup') AS set_count,
            COALESCE((SELECT SUM(s.weight_kg * s.reps)
                        FROM workout_sets s
                        JOIN workout_session_exercises wse ON wse.id = s.session_exercise_id
                       WHERE wse.session_id = ws.id AND s.completed = TRUE
                         AND s.set_type <> 'warmup'), 0) AS volume
       FROM workout_sessions ws
       JOIN pt_clients c ON c.id = ws.client_id
      WHERE ws.organization_id = $1
        AND ws.source = 'member' AND ws.status = 'completed'
        AND ws.review_status = 'pending'${clientClause}
      ORDER BY ws.submitted_at DESC NULLS LAST, ws.created_at DESC
      LIMIT 100`,
    params,
  );
  return rows;
}

/**
 * Record the trainer's verdict on a submitted member session and tell the
 * member. Returns the updated row, or null when no such session is in scope.
 */
async function reviewMemberSession({ sessionId, orgId, reviewerId, decision, feedback = null }) {
  const tx = await pool.connect();
  try {
    await tx.query('BEGIN');
    const { rows } = await tx.query(
      `UPDATE workout_sessions
          SET review_status = $3, reviewed_by = $4, reviewed_at = NOW(),
              review_feedback = $5, updated_at = NOW()
        WHERE id = $1 AND organization_id = $2
          AND source = 'member' AND status = 'completed'
          AND review_status = 'pending'
        RETURNING id, client_id, review_status, review_feedback, reviewed_at`,
      [sessionId, orgId, decision, reviewerId, feedback],
    );
    const reviewed = rows[0];
    if (!reviewed) {
      await tx.query('ROLLBACK');
      return null;
    }
    const body = feedback || (decision === 'approved'
      ? 'Your trainer approved this workout.'
      : 'Your trainer reviewed this workout and left notes for next time.');
    await tx.query(
      `INSERT INTO notifications (user_id, type, title, body, link)
       SELECT u.id, 'workout_review', $2, $3, '/member/workout'
         FROM users u
        WHERE u.pt_client_id = $1 AND u.organization_id = $4
          AND u.deleted_at IS NULL`,
      [
        reviewed.client_id,
        decision === 'approved' ? 'Workout approved' : 'Workout feedback',
        body,
        orgId,
      ],
    );
    await tx.query('COMMIT');
    return reviewed;
  } catch (err) {
    await tx.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    tx.release();
  }
}

/**
 * Current review state of a member session in this studio, or null.
 *
 * The review update is guarded on `review_status = 'pending'`, so a null
 * result needs one read to answer honestly: not found, not submitted, or
 * already reviewed. Kept here rather than in the route so the HTTP adapter
 * holds no SQL of its own.
 */
async function memberSessionReviewState({ sessionId, orgId }) {
  const { rows } = await pool.query(
    `SELECT status, review_status FROM workout_sessions
      WHERE id = $1 AND organization_id = $2 AND source = 'member'`,
    [sessionId, orgId],
  );
  return rows[0] || null;
}

/**
 * Void a completed session, keeping the row and its sets for the audit trail.
 * Returns the voided row, or null when the session is not voidable — the
 * caller decides between 404 (not in this org) and 409 (wrong state).
 */
async function voidSession({ sessionId, orgId, userId, reason }) {
  const { rows } = await pool.query(
    `UPDATE workout_sessions
        SET status = 'voided', voided_at = NOW(), voided_by = $3,
            void_reason = $4, updated_at = NOW()
      WHERE id = $1 AND organization_id = $2 AND status = 'completed'
        AND source <> 'personal'
      RETURNING id, client_id, workout_assignment_id, status, voided_at, void_reason`,
    [sessionId, orgId, userId, reason || null]
  );
  return rows[0] || null;
}

/**
 * Per-session best set + estimated 1RM + volume for one exercise, plus the
 * cardio equivalents when the exercise was a run rather than a lift.
 *
 * Shared by the trainer's analytics screen and the member's progress page so
 * the two cannot disagree about what "best" means. Strength and cardio are
 * different charts: a session carries only the shape it recorded.
 */
async function exerciseProgress({ clientId, orgId, exerciseId = null, exerciseName = null }, db = pool) {
  const matchClause = exerciseId
    ? 'wse.exercise_id = $2'
    : 'lower(btrim(wse.exercise_name)) = lower(btrim($2))';
  const matchParam = exerciseId || exerciseName;

  const { rows } = await db.query(
    `SELECT ws.session_date, s.weight_kg, s.reps,
            s.duration_seconds, s.distance, s.distance_unit
       FROM workout_sets s
       JOIN workout_session_exercises wse ON wse.id = s.session_exercise_id
       JOIN workout_sessions ws ON ws.id = wse.session_id
      WHERE ws.client_id = $1 AND ${matchClause} AND s.completed = true
        AND s.set_type <> 'warmup' AND ws.status <> 'voided'
        AND ws.organization_id = $3
        AND (s.weight_kg IS NOT NULL AND s.reps IS NOT NULL
             OR s.duration_seconds IS NOT NULL
             OR s.distance IS NOT NULL)
      ORDER BY ws.session_date ASC`,
    [clientId, matchParam, orgId]
  );

  const METRES_PER = { m: 1, km: 1000, mile: 1609.344 };
  const bySession = new Map();
  for (const r of rows) {
    // A pg DATE is a Date; String() of it is "Sat Sep 26", which the chart
    // printed as its axis label.
    const key = dbDate(r.session_date);
    if (!bySession.has(key)) bySession.set(key, []);
    bySession.get(key).push(r);
  }

  return Array.from(bySession.entries()).map(([session_date, sets]) => {
    const strength = sets.filter((r) => r.weight_kg != null && r.reps != null);
    const cardio = sets.filter((r) => r.duration_seconds != null || r.distance != null);
    const out = { session_date };

    if (strength.length) {
      const volume = strength.reduce((sum, r) => sum + Number(r.weight_kg) * Number(r.reps), 0);
      const best = strength.reduce((b, r) => (b == null || Number(r.weight_kg) > Number(b.weight_kg) ? r : b), null);
      Object.assign(out, {
        best_weight: Number(best.weight_kg),
        best_reps: Number(best.reps),
        est_1rm: calc1RM(Number(best.weight_kg), Number(best.reps), 'epley'),
        volume: Math.round(volume * 100) / 100,
      });
    }

    if (cardio.length) {
      const bestDuration = Math.max(...cardio.map((r) => Number(r.duration_seconds) || 0));
      const metres = cardio
        .filter((r) => r.distance != null)
        .map((r) => Number(r.distance) * (METRES_PER[r.distance_unit] ?? 1));
      if (bestDuration > 0) out.best_duration_seconds = bestDuration;
      if (metres.length) out.best_distance_m = Math.round(Math.max(...metres));
    }

    return out;
  });
}

module.exports = {
  recomputeAssignmentProgress, computePrFlags, startSession, closeStaleSessions,
  exerciseProgress,
  savePrescriptionSnapshot,
  abandonEmptyStaleSessions, getSessionState, ensureSessionWritable, SessionStartError,
  pendingMemberReviews, reviewMemberSession, memberSessionReviewState, voidSession,
  resolvePtLink, resolvePtLinkForWorkout, reopenCompletedStudioSession,
  // exported for tests
  requestDate, weekdayOf,
};
