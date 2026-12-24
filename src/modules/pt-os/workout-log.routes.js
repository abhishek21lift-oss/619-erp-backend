// src/modules/pt-os/workout-log.routes.js
// Workout Log — logging what a client actually performed in a session
// (as opposed to workout_plans/workout_exercises, which are prescribed
// templates, or workout_assignments, which just tracks which plan a
// client is on). See migration 068 for the schema rationale.
//
// Mounted at /api/pt-os, so final paths are /api/pt-os/workout-log/...
// Conventions follow informed-consent.routes.js / parq.routes.js: a
// shared wrap() for async error handling, auth + requireRole on writes
// (staff-operated app, no separate client login), logActivity for the
// audit trail, and server-computed derived fields never trusted from
// the client (here: PR flags and workout summary totals).
const router = require('express').Router();
const { randomUUID } = require('crypto');
const pool = require('../../db/pool');
const { auth, requireTrainer } = require('../../middleware/auth');
const { validate } = require('../../middleware/validate');
const { z } = require('../../lib/validation');
const { logActivity } = require('../../lib/activityLog');
const { checkTrainingEligibility } = require('../../lib/screeningGate');
const { tenantScope, orgIdOf } = require('../../lib/tenant-db');
const feedback = require('../session-feedback/feedback.service');
const sessionBalance = require('./session-balance.service');
const ledger = require('./pt-ledger.service');
// The canonical Today rule. This adapter serialises it; it does not
// re-implement it — see pt-os.service.getTodayRoster.
const svc = require('./pt-os.service');
const { clientInOrg } = require('../../lib/orgGuard');
const memberTraining = require('../client-portal/member-training.service');
const { today: studioToday } = require('../../lib/appTime');
const { programmeWeek, resolveWeek } = require('./progression');
const { adherence, muscleWeek, prTimeline, missedDays, weekStart } = require('./training-analytics');
const { generateWeeklyProgressPdf } = require('../../lib/weeklyProgressPdf');
// Shared with the member app's self-logged workouts (client-portal).
const {
  recomputeAssignmentProgress, computePrFlags, startSession, getSessionState, ensureSessionWritable,
  exerciseProgress,
  savePrescriptionSnapshot, SessionStartError, pendingMemberReviews, reviewMemberSession,
  memberSessionReviewState, voidSession,
  resolvePtLinkForWorkout, reopenCompletedStudioSession,
} = require('./workout-log.service');

// The studio trainer only. server.js mounts this router behind requireTrainer
// too; declaring it here as well means the guard travels with the router and
// cannot be lost if the mount is edited or the router is mounted again.
router.use(auth, requireTrainer);

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/**
 * Refuse a write to a member's submitted session. Returns true when the
 * response has already been sent. Trainer-led sessions never hit this.
 */
async function refuseIfLocked(req, res, sessionId) {
  const writable = await ensureSessionWritable(pool, {
    orgId: tenantScope(req).orgId,
    sessionId,
  });
  if (writable.ok) return false;
  res.status(writable.status).json({ error: { code: writable.code, message: writable.message } });
  return true;
}

const numOpt = () => z.coerce.number().optional().nullable();

const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

// ─── Schemas ────────────────────────────────────────────────

const sessionCreateSchema = {
  body: z.object({
    client_id: z.string(),
    session_date: z.string().optional().nullable(),
    program_name: z.string().max(255).optional().nullable(),
    workout_day: z.string().max(255).optional().nullable(),
    workout_assignment_id: z.string().optional().nullable(),
    pt_session_id: z.string().optional().nullable(),
    pt_billable: z.boolean().optional(),
    notes: z.string().max(2000).optional().nullable(),
  }),
};

const sessionUpdateSchema = {
  body: z.object({
    session_date: z.string().optional(),
    program_name: z.string().max(255).optional().nullable(),
    workout_day: z.string().max(255).optional().nullable(),
    notes: z.string().max(2000).optional().nullable(),
    duration_minutes: numOpt(),
    status: z.enum(['in_progress', 'completed']).optional(),
    pt_session_id: z.string().optional().nullable(),
    pt_billable: z.boolean().optional(),
  }),
};

const exerciseAddSchema = {
  body: z.object({
    exercise_id: z.string().optional().nullable(),
    exercise_name: z.string().min(1).max(255),
    notes: z.string().max(1000).optional().nullable(),
  }),
};

// Cardio actuals, mirroring the Training OS cardio_performances vocabulary
// (migrations 165/175/179). Nullable everywhere: a strength set leaves them
// all NULL and a cardio set may fill only the fields its modality publishes.
// PR flags stay weight/reps-based — a cardio set has no volume to beat.
const cardioSetFields = {
  duration_seconds: z.coerce.number().int().min(0).optional().nullable(),
  distance: numOpt(),
  distance_unit: z.enum(['m', 'km', 'mile']).optional().nullable(),
  average_speed: numOpt(),
  speed_unit: z.enum(['kmh', 'mph']).optional().nullable(),
  calories_burned: z.coerce.number().int().min(0).optional().nullable(),
  average_heart_rate: z.coerce.number().int().min(20).max(250).optional().nullable(),
  cadence: z.coerce.number().int().min(0).optional().nullable(),
  steps_completed: z.coerce.number().int().min(0).optional().nullable(),
  floors_completed: z.coerce.number().int().min(0).optional().nullable(),
  rounds_completed: z.coerce.number().int().min(0).optional().nullable(),
};
const CARDIO_SET_COLUMNS = Object.keys(cardioSetFields);

const setCreateSchema = {
  body: z.object({
    set_number: z.coerce.number().int().min(1),
    weight_kg: numOpt(),
    reps: z.coerce.number().int().optional().nullable(),
    rpe: numOpt(),
    rir: z.coerce.number().int().optional().nullable(),
    tempo: z.string().max(20).optional().nullable(),
    rest_seconds: z.coerce.number().int().optional().nullable(),
    completed: z.boolean().optional(),
    set_type: z.enum(['warmup', 'working', 'dropset', 'amrap']).optional(),
    notes: z.string().max(500).optional().nullable(),
    ...cardioSetFields,
  }),
};

const setUpdateSchema = {
  body: z.object({
    weight_kg: numOpt(),
    reps: z.coerce.number().int().optional().nullable(),
    rpe: numOpt(),
    rir: z.coerce.number().int().optional().nullable(),
    tempo: z.string().max(20).optional().nullable(),
    rest_seconds: z.coerce.number().int().optional().nullable(),
    completed: z.boolean().optional(),
    set_type: z.enum(['warmup', 'working', 'dropset', 'amrap']).optional(),
    notes: z.string().max(500).optional().nullable(),
    ...cardioSetFields,
  }),
};

// ─── Helpers ────────────────────────────────────────────────

// ─── Sessions ───────────────────────────────────────────────

// GET /workout-log/sessions?client_id=&limit=&offset=&from=&to=
// from/to are inclusive ISO dates. The workout log's range filter asks for a
// year at a time; the cap bounds the payload, and the UI states when it was
// hit rather than pretending the range held exactly that many sessions.
router.get('/workout-log/sessions', auth, wrap(async (req, res) => {
  const { client_id, limit, offset } = req.query;
  if (!client_id) return res.status(400).json({ error: { code: 'MISSING_CLIENT_ID' } });
  const lim = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 400);
  const off = Math.max(parseInt(offset, 10) || 0, 0);

  const isoDate = (value) => {
    if (value == null || value === '') return null;
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
    const parsed = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
      ? value
      : undefined;
  };
  const from = isoDate(req.query.from);
  const to = isoDate(req.query.to);
  if (from === undefined || to === undefined) {
    return res.status(400).json({ error: { code: 'INVALID_DATE', message: 'from and to must be ISO dates' } });
  }
  if (from && to && from > to) {
    return res.status(400).json({ error: { code: 'INVALID_DATE_RANGE', message: 'from must not be after to' } });
  }

  const scope = tenantScope(req);
  const params = [client_id];
  let orgClause = '';
  params.push(scope.orgId); orgClause = ` AND ws.organization_id = $${params.length}`;
  let rangeClause = '';
  if (from) { params.push(from); rangeClause += ` AND ws.session_date >= $${params.length}::date`; }
  if (to) { params.push(to); rangeClause += ` AND ws.session_date <= $${params.length}::date`; }
  params.push(lim, off);
  const { rows } = await pool.query(
    `SELECT ws.*,
            (SELECT COUNT(*) FROM workout_session_exercises wse WHERE wse.session_id = ws.id) AS exercise_count,
            (SELECT COUNT(*) FROM workout_sets s
               JOIN workout_session_exercises wse ON wse.id = s.session_exercise_id
              WHERE wse.session_id = ws.id AND s.completed = true
                AND s.set_type <> 'warmup') AS completed_set_count,
            -- Volume for THIS session, so a date range's total is measured
            -- from exactly the rows it returned rather than from volume-summary
            -- buckets whose week may start before the range.
            COALESCE((SELECT SUM(s.weight_kg * s.reps)
                        FROM workout_sets s
                        JOIN workout_session_exercises wse ON wse.id = s.session_exercise_id
                       WHERE wse.session_id = ws.id AND s.completed = true
                         AND s.set_type <> 'warmup'), 0) AS volume
       FROM workout_sessions ws
      WHERE ws.client_id = $1${orgClause}${rangeClause}
      ORDER BY ws.session_date DESC, ws.created_at DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  res.json({ data: rows });
}));

/**
 * The LIVE programme day behind a session, for editing from the session screen.
 *
 * `planned` answers "what was this member prescribed?" and is deliberately a
 * snapshot for a member session. This answers "what does the plan say now?" —
 * the plan, weekday and week the plan API needs, with the row ids the builder
 * would hold. It reads the prescription only; the member's session exercises
 * and sets are never part of it, which is what keeps a programme edit from
 * becoming a log edit.
 *
 * A freestyle session (no assignment) has no programme day.
 */
async function resolveSessionProgramme(session, orgId) {
  if (!session.workout_assignment_id) return null;

  const { rows: planRows } = await pool.query(
    `SELECT wp.id AS plan_id, wp.name AS plan_name, wp.duration_weeks,
            wp.progression_type, wp.progression_amount, wp.progression_every_weeks,
            wp.periodization_model, wp.block_phases,
            wp.deload_every_weeks, wp.deload_intensity_pct,
            wp.organization_id AS plan_org, wa.start_date
       FROM workout_assignments wa
       JOIN workout_plans wp ON wp.id = wa.workout_plan_id AND wp.deleted_at IS NULL
      WHERE wa.id = $1 AND wa.client_id = $2 AND wa.organization_id = $3`,
    [session.workout_assignment_id, session.client_id, orgId]
  );
  const plan = planRows[0];
  if (!plan) return null;

  // The session's own weekday wins. A member session started from a plan day
  // carries it; the prescription snapshot is the fallback for an older row.
  let dayIndex = session.workout_day ? WEEKDAYS.indexOf(session.workout_day) : -1;
  if (dayIndex < 0 && session.prescribed?.day_of_week != null) {
    const n = Number(session.prescribed.day_of_week);
    if (Number.isInteger(n) && n >= 1 && n <= 7) dayIndex = n - 1;
  }
  if (dayIndex < 0) return null;

  // Every week's rows for this weekday, not just week 1: resolveWeek needs
  // the overrides as well as the base to decide which wins.
  const { rows: allWeeks } = await pool.query(
    `SELECT we.id AS row_id, we.exercise_id, e.name, e.prescription_mode_primary,
            we.week_number, we.sets, we.reps, we.rest_seconds,
            we.sort_order, we.notes, we.target_weight, we.tempo, we.rpe, we.rir,
            we.warmup_sets, we.superset_group, we.config
       FROM workout_exercises we
       LEFT JOIN exercises e ON e.id = we.exercise_id
      WHERE we.workout_plan_id = $1 AND we.day_of_week = $2
      ORDER BY we.sort_order`,
    [plan.plan_id, dayIndex + 1]
  );
  // The week of THIS session, not today: back-filling last Tuesday's workout
  // must edit the week the client was actually in.
  const week = programmeWeek(plan.start_date, session.session_date, plan.duration_weeks);
  const resolved = resolveWeek(allWeeks, plan, week);

  return {
    plan_id: plan.plan_id,
    plan_name: plan.plan_name,
    assignment_id: session.workout_assignment_id,
    day_of_week: dayIndex + 1,
    week,
    duration_weeks: plan.duration_weeks,
    progression_type: plan.progression_type,
    source: resolved.source,
    // A shared platform template is readable by every studio and writable by
    // none. The screen offers edit controls only when this is true; the plan
    // API enforces the same rule server-side.
    editable: plan.plan_org === orgId,
    exercises: resolved.exercises,
  };
}

// GET /workout-log/sessions/:id — full detail with exercises + sets + computed summary.
router.get('/workout-log/sessions/:id', auth, wrap(async (req, res) => {
  const { id } = req.params;
  const scope = tenantScope(req);
  const sessGuard = ' AND organization_id = $2';
  const sessParams = [id, scope.orgId];
  const [sessionRes, exercisesRes] = await Promise.all([
    pool.query(`SELECT * FROM workout_sessions WHERE id = $1${sessGuard} AND client_id IS NOT NULL`, sessParams),
    pool.query(
      `SELECT wse.*,
              -- What this exercise can be logged AS: the legacy logger renders
              -- cardio actuals only when the exercise itself is Cardio, and
              -- which of those fields show is the prescription vocabulary
              -- published by /api/training/meta. NULL for ad-hoc rows whose
              -- library exercise went away — the UI falls back to strength.
              e.exercise_type,
              e.prescription_mode_primary,
              e.prescription_mode_allowed,
              COALESCE(
                (SELECT json_agg(s.* ORDER BY s.set_number)
                   FROM workout_sets s WHERE s.session_exercise_id = wse.id),
                '[]'
              ) AS sets
         FROM workout_session_exercises wse
    LEFT JOIN exercises e ON e.id = wse.exercise_id
        WHERE wse.session_id = $1
        ORDER BY wse.sort_order, wse.created_at`,
      [id]
    ),
  ]);
  const session = sessionRes.rows[0];
  if (!session) return res.status(404).json({ error: { code: 'NOT_FOUND' } });
  const exercises = exercisesRes.rows;

  // The live prescription is what a trainer edits from this screen. It is
  // resolved even for a member session, whose `planned` below is the snapshot
  // they were shown: the programme can change without rewriting their log.
  const programme = await resolveSessionProgramme(session, scope.orgId);

  // "Planned for today": a member's submitted session carries the exact plan
  // day they were shown, snapshotted at start. Prefer that over recomputing
  // from the assignment — the plan may have been edited since, and the
  // trainer is reviewing what the member was actually prescribed. The live
  // programme beside it is what the edit controls write to.
  let planned = null;
  if (session.prescribed && Array.isArray(session.prescribed.exercises)) {
    planned = {
      plan_name: session.prescribed.plan_name,
      day_of_week: session.prescribed.day_of_week,
      week: session.prescribed.current_week,
      source: 'snapshot',
      exercises: session.prescribed.exercises,
    };
  } else if (programme) {
    // `editable` belongs to the edit surface, not to the prescription the
    // session card renders.
    const { editable, ...prescription } = programme;
    planned = prescription;
  }

  let totalSets = 0, totalReps = 0, totalVolume = 0, rpeSum = 0, rpeCount = 0;
  // plannedSets counts every set the trainer laid out, completed or not — it
  // is the denominator for completion. prs counts SETS that beat a previous
  // best, not exercises: three PRs on one lift is three PRs.
  let plannedSets = 0, prs = 0;
  for (const ex of exercises) {
    for (const s of ex.sets) {
      plannedSets += 1;
      if (s.is_pr_weight || s.is_pr_reps || s.is_pr_volume) prs += 1;
      if (!s.completed) continue;
      totalSets += 1;
      if (s.reps) totalReps += s.reps;
      if (s.weight_kg != null && s.reps) totalVolume += Number(s.weight_kg) * s.reps;
      if (s.rpe != null) { rpeSum += Number(s.rpe); rpeCount += 1; }
    }
  }

  res.json({
    data: {
      ...session,
      exercises,
      planned,
      programme,
      summary: {
        total_sets: totalSets,
        total_reps: totalReps,
        total_volume: Math.round(totalVolume * 100) / 100,
        exercises_completed: exercises.filter((ex) => ex.sets.some((s) => s.completed)).length,
        exercises_total: exercises.length,
        avg_rpe: rpeCount ? Math.round((rpeSum / rpeCount) * 10) / 10 : null,
        planned_sets: plannedSets,
        // null, not 0, when nothing was laid out: "no plan" and "none of the
        // plan done" are different things and the UI must not show 0% for a
        // session that was logged freestyle.
        completion_pct: plannedSets ? Math.round((totalSets / plannedSets) * 100) : null,
        prs,
      },
    },
  });
}));

// GET /workout-log/pending-review?client_id=
//
// The trainer's queue: member sessions that were submitted and not yet
// reviewed. Org-scoped like every read here; a client_id narrows it, it never
// widens it.
router.get('/workout-log/pending-review', auth, wrap(async (req, res) => {
  const scope = tenantScope(req);
  const rows = await pendingMemberReviews({
    orgId: scope.orgId,
    clientId: req.query.client_id || null,
  });
  res.json({ data: rows });
}));

// POST /workout-log/sessions/:id/review — approve or ask for changes
//
// The only write allowed on a submitted member session. The member is told
// the outcome and sees the feedback in their workout history.
router.post('/workout-log/sessions/:id/review', auth, requireTrainer, wrap(async (req, res) => {
  const decision = req.body?.decision;
  const feedback = typeof req.body?.feedback === 'string' ? req.body.feedback.trim() : '';
  if (!['approved', 'changes_requested'].includes(decision)) {
    return res.status(400).json({ error: {
      code: 'INVALID_DECISION',
      message: 'decision must be approved or changes_requested.',
    } });
  }
  if (feedback.length > 2000) {
    return res.status(400).json({ error: {
      code: 'FEEDBACK_TOO_LONG',
      message: 'Keep feedback to 2000 characters.',
    } });
  }

  const scope = tenantScope(req);
  const reviewed = await reviewMemberSession({
    sessionId: req.params.id,
    orgId: scope.orgId,
    reviewerId: req.user.id,
    decision,
    feedback: feedback || null,
  });
  if (!reviewed) {
    // The update is guarded on review_status = 'pending', so null means one
    // of three things. Read the row once on this failure path to answer
    // honestly instead of calling an already-reviewed workout "not found".
    const state = await memberSessionReviewState({
      sessionId: req.params.id,
      orgId: scope.orgId,
    });
    if (!state) return res.status(404).json({ error: { code: 'NOT_FOUND' } });
    if (state.status !== 'completed') {
      return res.status(409).json({ error: {
        code: 'WORKOUT_NOT_SUBMITTED',
        message: 'The member has not submitted this workout yet.',
      } });
    }
    return res.status(409).json({ error: {
      code: 'ALREADY_REVIEWED',
      message: 'This workout has already been reviewed.',
    } });
  }

  await logActivity(req, 'workout_log.member.review', 'workout_session', reviewed.id, {
    decision,
    feedback: Boolean(feedback),
  });
  res.json({ data: reviewed });
}));

// POST /workout-log/sessions/:id/void — retire a submitted workout without
// deleting it.
//
// A submitted member session is immutable by design, and DELETE shares the
// same guard, so a duplicate or bogus submission stayed in volume, PRs and
// history forever. Voiding keeps the row and its sets for the audit trail and
// moves it out of every query that counts work.
router.post('/workout-log/sessions/:id/void', auth, requireTrainer, wrap(async (req, res) => {
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (reason.length > 500) {
    return res.status(400).json({ error: {
      code: 'REASON_TOO_LONG',
      message: 'Keep the reason to 500 characters.',
    } });
  }

  const scope = tenantScope(req);
  const voided = await voidSession({
    sessionId: req.params.id,
    orgId: scope.orgId,
    userId: req.user.id,
    reason,
  });
  if (!voided) {
    const state = await memberSessionReviewState({ sessionId: req.params.id, orgId: scope.orgId });
    if (!state) return res.status(404).json({ error: { code: 'NOT_FOUND' } });
    return res.status(409).json({ error: {
      code: 'NOT_VOIDABLE',
      message: state.status === 'voided'
        ? 'This workout is already voided.'
        : 'Only a finished workout can be voided.',
    } });
  }

  if (voided.workout_assignment_id) {
    await recomputeAssignmentProgress(voided.workout_assignment_id, scope.orgId);
  }
  await logActivity(req, 'workout_log.session.void', 'workout_session', voided.id, {
    client_id: voided.client_id,
    reason: reason || null,
  });
  res.json({ data: voided });
}));

// POST /workout-log/sessions/:id/reopen — send a submitted workout back for
// correction. The member's own reopen path requires changes_requested; a
// trainer who spots a mistake after approving needs the same without first
// pretending to request changes.
router.post('/workout-log/sessions/:id/reopen', auth, requireTrainer, wrap(async (req, res) => {
  const scope = tenantScope(req);
  const { rows } = await pool.query(
    `SELECT client_id FROM workout_sessions
      WHERE id = $1 AND organization_id = $2 AND source = 'member'`,
    [req.params.id, scope.orgId]
  );
  if (!rows[0]) return res.status(404).json({ error: { code: 'NOT_FOUND' } });

  try {
    const result = await memberTraining.reopenMyWorkout({
      clientId: rows[0].client_id,
      orgId: scope.orgId,
      sessionId: req.params.id,
      allowAnySubmitted: true,
    });
    await logActivity(req, 'workout_log.session.reopen', 'workout_session', req.params.id, {
      client_id: rows[0].client_id,
    });
    res.json({ data: result });
  } catch (err) {
    if (err instanceof memberTraining.TrainingInputError) {
      return res.status(err.status).json({ error: { code: err.code, message: err.message } });
    }
    throw err;
  }
}));

// POST /workout-log/sessions
router.post('/workout-log/sessions', auth, requireTrainer, validate(sessionCreateSchema), wrap(async (req, res) => {
  const b = req.body;
  if (!await clientInOrg(req, b.client_id)) return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Client not found' } });

  // Same eligibility as plan assignment — logging a session is training just
  // as much as following an assigned plan: the client must be enrolled with a
  // running term, and the medical stops apply. Missing paperwork on an
  // enrolled client proceeds with warnings for the UI to surface.
  const { blocked, warnings } = await checkTrainingEligibility(req, b.client_id, { action: 'workout_log' });
  if (blocked) return res.status(blocked.status).json(blocked.body);

  // Starting is idempotent, dated in the studio's zone, and links the
  // programme the client is on that day — see startSession. An explicit null
  // (freestyle) or an id is honoured; an id must be this client's.
  let started;
  try {
    started = await startSession({
      orgId: orgIdOf(req),
      userId: req.user.id,
      clientId: b.client_id,
      sessionDate: b.session_date,
      programName: b.program_name,
      workoutDay: b.workout_day,
      notes: b.notes,
      assignmentId: b.workout_assignment_id,
      ptSessionId: b.pt_session_id || null,
      ptBillable: b.pt_billable === true,
    });
  } catch (err) {
    if (err instanceof SessionStartError) {
      return res.status(err.status).json({ error: { code: err.code, message: err.message } });
    }
    throw err;
  }
  // Snapshot the prescription the session opened on. A trainer-led session
  // used to have none, so the "Planned" column and completion percentage were
  // re-resolved from the live plan — editing the plan after the fact rewrote
  // history, and deleting it erased the planned side entirely.
  if (!started.session.prescribed) {
    const programme = await resolveSessionProgramme(started.session, orgIdOf(req));
    if (programme) {
      const prescribed = {
        plan_name: programme.plan_name,
        current_week: programme.week,
        day_of_week: programme.day_of_week,
        exercises: programme.exercises,
      };
      await savePrescriptionSnapshot(started.session.id, prescribed);
      started.session.prescribed = prescribed;
    }
  }

  const rows = [started.session];
  if (started.resumed) {
    return res.status(200).json({ data: rows[0], resumed: true, screening_warnings: warnings });
  }
  await logActivity(req, 'workout_log.session.create', 'workout_sessions', rows[0].id, { client_id: b.client_id });
  res.status(201).json({ data: rows[0], screening_warnings: warnings });
}));

// GET /workout-log/sessions/:sessionId/planned-day-options — the distinct
// weekday names this session's linked plan prescribes exercises for, so
// the frontend can render a constrained day picker instead of free text.
router.get('/workout-log/sessions/:sessionId/planned-day-options', auth, wrap(async (req, res) => {
  const scope = tenantScope(req);
  const guard = ' AND organization_id = $2';
  const { rows: sessionRows } = await pool.query(
    `SELECT workout_assignment_id FROM workout_sessions WHERE id = $1${guard} AND client_id IS NOT NULL`,
    [req.params.sessionId, scope.orgId]
  );
  const session = sessionRows[0];
  if (!session) return res.status(404).json({ error: { code: 'NOT_FOUND' } });
  if (!session.workout_assignment_id) return res.json({ data: [] });

  const { rows: planRows } = await pool.query(
    `SELECT wp.id FROM workout_assignments wa JOIN workout_plans wp ON wp.id = wa.workout_plan_id WHERE wa.id = $1`,
    [session.workout_assignment_id]
  );
  if (!planRows[0]) return res.json({ data: [] });

  const { rows: dayRows } = await pool.query(
    'SELECT DISTINCT day_of_week FROM workout_exercises WHERE workout_plan_id = $1 ORDER BY day_of_week',
    [planRows[0].id]
  );
  res.json({ data: dayRows.map((r) => WEEKDAYS[r.day_of_week - 1]).filter(Boolean) });
}));

// PATCH /workout-log/sessions/:id
router.patch('/workout-log/sessions/:id', auth, requireTrainer, validate(sessionUpdateSchema), wrap(async (req, res) => {
  const { id } = req.params;
  const b = req.body;
  if (await refuseIfLocked(req, res, id)) return;
  const scope = tenantScope(req);
  if (b.pt_session_id !== undefined && b.pt_session_id !== null) {
    try {
      b.pt_session_id = await resolvePtLinkForWorkout(pool, {
        orgId: scope.orgId, workoutSessionId: id, ptSessionId: b.pt_session_id,
      });
    } catch (err) {
      if (err instanceof SessionStartError) {
        return res.status(err.status).json({ error: { code: err.code, message: err.message } });
      }
      throw err;
    }
    if (b.pt_billable === undefined) b.pt_billable = true;
  }
  const allowed = [
    'session_date', 'program_name', 'workout_day', 'notes', 'duration_minutes', 'status',
    'pt_session_id', 'pt_billable',
  ];
  const sets = [];
  const params = [id];
  for (const key of allowed) {
    if (b[key] !== undefined) { params.push(b[key]); sets.push(`${key} = $${params.length}`); }
  }
  if (!sets.length) return res.status(400).json({ error: { code: 'NO_FIELDS' } });
  // The first completion wins: a retried Finish is not a second finish, and
  // the moment the session actually ended is what duration is measured from.
  if (b.status === 'completed') sets.push('completed_at = COALESCE(completed_at, NOW())');
  sets.push('updated_at = NOW()');

  // Completion is the one write that asks the client for feedback. The
  // previous state decides whether this is a real transition: a retried
  // "Finish Workout" is not a second completion.
  let before = null;
  if (b.status === 'completed') {
    before = await getSessionState(pool, { orgId: scope.orgId, sessionId: id });
    if (!before) return res.status(404).json({ error: { code: 'NOT_FOUND' } });
  }
  const createsFeedback = Boolean(
    before && before.status !== 'completed' && before.source === 'studio'
  );

  let whereGuard = '';
  params.push(scope.orgId); whereGuard = ` AND organization_id = $${params.length} AND client_id IS NOT NULL`;

  const applyUpdate = async (tx) => {
    const result = await tx.query(
      `UPDATE workout_sessions SET ${sets.join(', ')} WHERE id = $1${whereGuard} RETURNING *`,
      params
    );
    const session = result.rows[0];
    // D4: only an explicitly trainer-confirmed studio workout consumes; a
    // member self-log, general gym workout or stale auto-closed log never does.
    // A linked studio appointment keeps its pt_session canonical identity so one
    // event cannot be charged twice.
    if (session && createsFeedback) {
      const authority = await ledger.authorityFor(tx, {
        orgId: scope.orgId, clientId: session.client_id,
      });
      if (authority === 'ledger') {
        if (session.pt_session_id || session.pt_billable) {
          const sourceType = session.pt_session_id ? 'pt_session' : 'workout_session';
          const sourceId = session.pt_session_id || session.id;
          await ledger.consumeEvent(tx, {
            orgId: scope.orgId,
            clientId: session.client_id,
            sourceType,
            sourceId,
            actorId: req.user?.id ?? null,
            allowReconsume: true,
          });
        }
      } else {
        await sessionBalance.consumeSession(tx, {
          orgId: scope.orgId,
          clientId: session.client_id,
          sourceType: 'workout_session',
          sourceId: session.id,
        });
      }
    }
    if (!session || !createsFeedback) return result;

    // Same transaction when the tenant session is enforced, so the completion
    // and the client's prompt land together. The request is deduped by
    // UNIQUE(workout_session_id) and the notification by ref_id.
    const request = await feedback.createWorkoutRequest(tx, {
      orgId: scope.orgId,
      workoutSessionId: session.id,
      clientId: session.client_id,
      trainerId: session.trainer_id,
      completedAt: session.updated_at || new Date(),
      sessionDate: session.session_date,
    });
    if (request) {
      await feedback.notifyMemberOfRequest(tx, {
        clientId: session.client_id,
        orgId: scope.orgId,
        feedbackId: request.id,
        sessionTitle: session.program_name,
      });
    }
    return result;
  };

  let result;
  try {
    result = createsFeedback
      ? await ledger.withTransaction(pool, applyUpdate)
      : await applyUpdate(pool);
  } catch (err) {
    if (err && err.code === 'PT_SESSIONS_EXHAUSTED') {
      return res.status(err.status || 409).json({
        error: {
          code: err.code,
          message: err.message,
          current_balance: err.current_balance,
          reason: err.reason,
        },
      });
    }
    if (err && err.code === '23505' && /pt_session/i.test(err.message || '')) {
      return res.status(409).json({
        error: {
          code: 'PT_SESSION_ALREADY_LINKED',
          message: 'That PT appointment is already linked to another workout.',
        },
      });
    }
    throw err;
  }
  const session = result.rows[0];
  if (!session) return res.status(404).json({ error: { code: 'NOT_FOUND' } });
  if (b.status !== undefined && session.workout_assignment_id) {
    await recomputeAssignmentProgress(session.workout_assignment_id, scope.orgId);
  }
  res.json({ data: session });
}));

// POST /workout-log/sessions/:id/reverse-completion — undo a trainer-confirmed
// completion and return the log to in_progress, reversing any ledger credit.
router.post('/workout-log/sessions/:id/reverse-completion', auth, requireTrainer, wrap(async (req, res) => {
  const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
  if (reason.length > 500) {
    return res.status(400).json({ error: { code: 'REASON_TOO_LONG', message: 'Keep the reason to 500 characters.' } });
  }
  const scope = tenantScope(req);
  try {
    const session = await ledger.withTransaction(pool, (tx) => reopenCompletedStudioSession(tx, {
      orgId: scope.orgId,
      sessionId: req.params.id,
      actorId: req.user?.id ?? null,
      reason: reason || null,
    }));
    if (!session) return res.status(404).json({ error: { code: 'NOT_FOUND' } });
    await logActivity(req, 'workout_log.session.reverse_completion', 'workout_session', session.id, {
      client_id: session.client_id,
      reason: reason || null,
    });
    res.json({ data: session });
  } catch (err) {
    if (err instanceof SessionStartError) {
      return res.status(err.status).json({ error: { code: err.code, message: err.message } });
    }
    if (err instanceof ledger.LedgerError) {
      return res.status(err.status || 409).json({ error: { code: err.code, message: err.message } });
    }
    throw err;
  }
}));

// DELETE /workout-log/sessions/:id
router.delete('/workout-log/sessions/:id', auth, requireTrainer, wrap(async (req, res) => {
  const scope = tenantScope(req);
  if (await refuseIfLocked(req, res, req.params.id)) return;
  const guard = ' AND organization_id = $2';
  const { rows } = await pool.query(
    `DELETE FROM workout_sessions WHERE id = $1${guard} AND client_id IS NOT NULL RETURNING id, client_id, workout_assignment_id`,
    [req.params.id, scope.orgId]
  );
  if (!rows[0]) return res.status(404).json({ error: { code: 'NOT_FOUND' } });
  if (rows[0].workout_assignment_id) await recomputeAssignmentProgress(rows[0].workout_assignment_id, scope.orgId);
  await logActivity(req, 'workout_log.session.delete', 'workout_sessions', req.params.id, { client_id: rows[0].client_id });
  res.json({ message: 'Session deleted' });
}));

// ─── Exercises within a session ─────────────────────────────

// POST /workout-log/sessions/:sessionId/exercises
router.post('/workout-log/sessions/:sessionId/exercises', auth, requireTrainer, validate(exerciseAddSchema), wrap(async (req, res) => {
  const { sessionId } = req.params;
  const b = req.body;
  const scope = tenantScope(req);
  if (await refuseIfLocked(req, res, sessionId)) return;
  const guard = ' AND organization_id = $2';
  const { rows: sessionRows } = await pool.query(
    `SELECT id FROM workout_sessions WHERE id = $1${guard} AND client_id IS NOT NULL`,
    [sessionId, scope.orgId]
  );
  if (!sessionRows[0]) return res.status(404).json({ error: { code: 'NOT_FOUND' } });

  const { rows: orderRows } = await pool.query(
    'SELECT COALESCE(MAX(sort_order), -1) + 1 AS next_order FROM workout_session_exercises WHERE session_id = $1',
    [sessionId]
  );

  const { rows } = await pool.query(
    `INSERT INTO workout_session_exercises (session_id, exercise_id, exercise_name, sort_order, notes)
     VALUES ($1,$2,$3,$4,$5) RETURNING *, '[]'::json AS sets`,
    [sessionId, b.exercise_id || null, b.exercise_name, orderRows[0].next_order, b.notes || null]
  );
  res.status(201).json({ data: rows[0] });
}));

// DELETE /workout-log/exercises/:id
router.delete('/workout-log/exercises/:id', auth, requireTrainer, wrap(async (req, res) => {
  const scope = tenantScope(req);
  // Gate on the parent session's org — the leaf table has no org column.
  const { rows: found } = await pool.query(
    `SELECT ws.id AS session_id
       FROM workout_session_exercises wse
       JOIN workout_sessions ws ON ws.id = wse.session_id
      WHERE wse.id = $1 AND ws.organization_id = $2 AND ws.client_id IS NOT NULL`,
    [req.params.id, scope.orgId],
  );
  if (!found[0]) return res.status(404).json({ error: { code: 'NOT_FOUND' } });
  if (await refuseIfLocked(req, res, found[0].session_id)) return;

  const { rows } = await pool.query(
    `DELETE FROM workout_session_exercises wse
           USING workout_sessions ws
          WHERE wse.id = $1 AND ws.id = wse.session_id AND ws.organization_id = $2
            AND ws.client_id IS NOT NULL
          RETURNING wse.id`,
    [req.params.id, scope.orgId],
  );
  if (!rows[0]) return res.status(404).json({ error: { code: 'NOT_FOUND' } });
  res.json({ message: 'Exercise removed' });
}));

// ─── Sets ───────────────────────────────────────────────────

// POST /workout-log/exercises/:sessionExerciseId/sets
router.post('/workout-log/exercises/:sessionExerciseId/sets', auth, requireTrainer, validate(setCreateSchema), wrap(async (req, res) => {
  const { sessionExerciseId } = req.params;
  const b = req.body;

  const scope = tenantScope(req);
  const exGuard = ' AND ws.organization_id = $2';
  const { rows: exRows } = await pool.query(
    `SELECT wse.exercise_id, wse.exercise_name, ws.client_id, ws.id AS session_id
       FROM workout_session_exercises wse
       JOIN workout_sessions ws ON ws.id = wse.session_id
      WHERE wse.id = $1${exGuard} AND ws.client_id IS NOT NULL`,
    [sessionExerciseId, scope.orgId]
  );
  const ex = exRows[0];
  if (!ex) return res.status(404).json({ error: { code: 'NOT_FOUND' } });
  if (await refuseIfLocked(req, res, ex.session_id)) return;

  let prFlags = { is_pr_weight: false, is_pr_reps: false, is_pr_volume: false };
  if (b.completed && b.weight_kg != null && b.reps != null) {
    prFlags = await computePrFlags(pool, {
      clientId: ex.client_id, orgId: scope.orgId, exerciseId: ex.exercise_id, exerciseName: ex.exercise_name,
      weight: b.weight_kg, reps: b.reps, sessionId: ex.session_id, setType: b.set_type ?? 'working',
    });
  }

  const { rows } = await pool.query(
    // INSERT..SELECT so the pair's absence is part of the write: a retry that
    // arrives after a timeout used to file the same set twice, and the unique
    // index added in migration 228 is what catches two racing requests.
    `INSERT INTO workout_sets (
       session_exercise_id, set_number, weight_kg, reps, rpe, rir, tempo, rest_seconds, completed, notes,
       duration_seconds, distance, distance_unit, average_speed, speed_unit,
       calories_burned, average_heart_rate, cadence, steps_completed, floors_completed, rounds_completed,
       is_pr_weight, is_pr_reps, is_pr_volume, set_type
     )
     SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25
      WHERE NOT EXISTS (
        SELECT 1 FROM workout_sets
         WHERE session_exercise_id = $1 AND set_number = $2
      )
     RETURNING *`,
    [
      sessionExerciseId, b.set_number, b.weight_kg ?? null, b.reps ?? null, b.rpe ?? null, b.rir ?? null,
      b.tempo || null, b.rest_seconds ?? null, b.completed ?? false, b.notes || null,
      ...CARDIO_SET_COLUMNS.map((key) => b[key] ?? null),
      prFlags.is_pr_weight, prFlags.is_pr_reps, prFlags.is_pr_volume,
      b.set_type ?? 'working',
    ]
  );
  if (!rows[0]) {
    return res.status(409).json({
      error: { code: 'DUPLICATE_SET_NUMBER', message: `Set ${b.set_number} already exists for this exercise.` },
    });
  }
  res.status(201).json({ data: rows[0] });
}));

// PATCH /workout-log/sets/:id
router.patch('/workout-log/sets/:id', auth, requireTrainer, validate(setUpdateSchema), wrap(async (req, res) => {
  const { id } = req.params;
  const b = req.body;

  const scope = tenantScope(req);
  const setGuard = ' AND ws.organization_id = $2';
  const { rows: existingRows } = await pool.query(
    `SELECT s.*, wse.exercise_id, wse.exercise_name, ws.client_id, ws.id AS session_id
       FROM workout_sets s
       JOIN workout_session_exercises wse ON wse.id = s.session_exercise_id
       JOIN workout_sessions ws ON ws.id = wse.session_id
      WHERE s.id = $1${setGuard} AND ws.client_id IS NOT NULL`,
    [id, scope.orgId]
  );
  const existing = existingRows[0];
  if (!existing) return res.status(404).json({ error: { code: 'NOT_FOUND' } });
  if (await refuseIfLocked(req, res, existing.session_id)) return;

  const merged = {
    weight_kg: b.weight_kg !== undefined ? b.weight_kg : existing.weight_kg,
    reps: b.reps !== undefined ? b.reps : existing.reps,
    completed: b.completed !== undefined ? b.completed : existing.completed,
    set_type: b.set_type !== undefined ? b.set_type : existing.set_type,
  };

  let prFlags = { is_pr_weight: existing.is_pr_weight, is_pr_reps: existing.is_pr_reps, is_pr_volume: existing.is_pr_volume };
  if (merged.completed && merged.weight_kg != null && merged.reps != null) {
    prFlags = await computePrFlags(pool, {
      clientId: existing.client_id, orgId: scope.orgId, exerciseId: existing.exercise_id,
      exerciseName: existing.exercise_name, weight: merged.weight_kg, reps: merged.reps, excludeSetId: id,
      sessionId: existing.session_id, setType: merged.set_type ?? 'working',
    });
  } else {
    // Completed but missing a number, or not completed — either way nothing
    // this set previously claimed can stand, so the flags clear with it.
    prFlags = { is_pr_weight: false, is_pr_reps: false, is_pr_volume: false };
  }

  const allowed = ['weight_kg', 'reps', 'rpe', 'rir', 'tempo', 'rest_seconds', 'completed', 'set_type', 'notes', ...CARDIO_SET_COLUMNS];
  const sets = [];
  const params = [id];
  for (const key of allowed) {
    if (b[key] !== undefined) { params.push(b[key]); sets.push(`${key} = $${params.length}`); }
  }
  for (const [col, val] of Object.entries(prFlags)) { params.push(val); sets.push(`${col} = $${params.length}`); }
  sets.push('updated_at = NOW()');

  const { rows } = await pool.query(`UPDATE workout_sets SET ${sets.join(', ')} WHERE id = $1 RETURNING *`, params);
  res.json({ data: rows[0] });
}));

// DELETE /workout-log/sets/:id
router.delete('/workout-log/sets/:id', auth, requireTrainer, wrap(async (req, res) => {
  const scope = tenantScope(req);
  // Gate on the parent session's org — the leaf table has no org column.
  const { rows: found } = await pool.query(
    `SELECT ws.id AS session_id
       FROM workout_sets s
       JOIN workout_session_exercises wse ON wse.id = s.session_exercise_id
       JOIN workout_sessions ws ON ws.id = wse.session_id
      WHERE s.id = $1 AND ws.organization_id = $2 AND ws.client_id IS NOT NULL`,
    [req.params.id, scope.orgId],
  );
  if (!found[0]) return res.status(404).json({ error: { code: 'NOT_FOUND' } });
  if (await refuseIfLocked(req, res, found[0].session_id)) return;

  const { rows } = await pool.query(
    `DELETE FROM workout_sets s
           USING workout_session_exercises wse, workout_sessions ws
          WHERE s.id = $1 AND wse.id = s.session_exercise_id AND ws.id = wse.session_id
            AND ws.organization_id = $2 AND ws.client_id IS NOT NULL
          RETURNING s.id`,
    [req.params.id, scope.orgId],
  );
  if (!rows[0]) return res.status(404).json({ error: { code: 'NOT_FOUND' } });
  res.json({ message: 'Set deleted' });
}));

// ─── Previous workout + progress ────────────────────────────

// GET /workout-log/previous?client_id=&exercise_id=&exercise_name=&exclude_session_id=
// Powers the "Previous" side-by-side panel and auto-fill.
// GET /workout-log/today — the trainer's roster for one day.
//
// Answers the only question that matters when a trainer opens the app on the
// gym floor: who am I training, what is their workout, and have I started it?
// Before this, that took a client search, then their profile, then Workout
// Log, then New Session, then picking the day from a dropdown — five screens
// to reach the one thing they do every day.
//
// One row per client who has ANYTHING on today, from the three places a
// studio records that a client is coming in:
//
//   booked    — a slot in pt_sessions, which carries a real start time
//   programme — an active assignment whose plan prescribes this weekday
//   enrolled  — pt_clients.preferred_training_days naming this weekday, with
//               preferred_workout_time as the time they usually arrive
//
// This used to be the middle one alone, as an INNER JOIN on
// workout_assignments — so a client with a booked 6am slot and no programme
// yet did not appear at all, and could not be started from here. That is the
// most common state for a new client: enrolled, paid, training tomorrow, plan
// not written yet.
//
// The three are deduplicated to one row per client, keeping the most specific
// answer: a booked slot beats a programme day beats an enrolment habit. The
// time comes from whichever source had one.
//
// ORDER is the point of the whole endpoint now. The trainer works through the
// day in clock order, so: timed rows ascending, untimed rows after them (no
// one has said when, so they cannot be interleaved honestly), rest days last.
// It is done here rather than in each client so the dashboard card and the
// full list cannot disagree about who is next.
//
// `planned_exercises` is what the programme prescribes for that weekday, and
// `session` is the log if one already exists, so a client can be resumed
// rather than double-started.
//
// Scoped like every other read here: to the trainer's studio, all of it.
router.get('/workout-log/today', auth, wrap(async (req, res) => {
  // The rule lives in the service — see svc.getTodayRoster. This adapter
  // shapes the answer, nothing more.
  const { date, dow, rows } = await svc.getTodayRoster({
    date: req.query.date,
    scope: tenantScope(req),
  });

  res.json({
    data: {
      date,
      day_of_week: WEEKDAYS[dow - 1],
      clients: rows.map((r) => {
        const planned = Number(r.planned_exercises);
        // Why this client is on today's list. The UI reads it to label the
        // row, and it is the server's answer rather than something inferred
        // from which fields happen to be null.
        const source = r.source_rank === 1 ? 'booked'
          : r.source_rank === 2 ? 'programme'
          : 'enrolled';
        return {
          assignment_id: r.assignment_id,
          client_id: r.client_id,
          client_name: r.client_name,
          client_photo: r.client_photo,
          plan_id: r.plan_id,
          plan_name: r.plan_name,
          progress_pct: r.progress_pct,
          planned_exercises: planned,
          // 0 means the programme has nothing in it yet — not a rest day.
          plan_exercise_total: r.plan_id ? Number(r.plan_exercise_total) : null,
          // Week of the block, unclamped, beside its length: week 7 of 4 is
          // a programme that ran past its end and nobody renewed.
          programme_week: r.programme_week != null ? Number(r.programme_week) : null,
          duration_weeks: r.duration_weeks != null ? Number(r.duration_weeks) : null,
          // 'HH:MM', or null when nobody has said when. A booked slot carries
          // its own time; a programme day falls back to the client's saved
          // preferred_workout_time, because the programme itself names a
          // weekday and never an hour.
          start_time: r.start_time ? String(r.start_time).slice(0, 5) : null,
          source,
          // A rest day is a real answer, not a missing one: the client is here
          // because a programme covers them, and that programme prescribes
          // nothing for this weekday.
          //
          // Narrowed from `planned === 0`, which was safe while every row came
          // from an assignment and is not now: a client with a booked 6am slot
          // and no plan also has zero planned exercises, and calling that a
          // rest day would grey out and sink the one row with a real
          // appointment on it.
          //
          // And not for a programme with nothing in it at all (audit T-9):
          // that is not a rest day, it is an unfinished programme, and a rest
          // day is hidden from the dashboard card — so the client whose plan
          // needs writing never surfaced anywhere.
          is_rest_day: source === 'programme' && planned === 0
            && Number(r.plan_exercise_total) > 0,
          session_id: r.session_id,
          session_status: r.session_status,
        };
      }),
    },
  });
}));

router.get('/workout-log/previous', auth, wrap(async (req, res) => {
  const { client_id, exercise_id, exercise_name, exclude_session_id } = req.query;
  if (!client_id || (!exercise_id && !exercise_name)) {
    return res.status(400).json({ error: { code: 'MISSING_PARAMS' } });
  }
  // By name, the way PR flags and records match: "Back Squat" and
  // "back squat " are one lift, so last time's numbers must not vanish over a
  // capital letter.
  const matchClause = exercise_id ? 'wse.exercise_id = $2' : 'lower(btrim(wse.exercise_name)) = lower(btrim($2))';
  const matchParam = exercise_id || exercise_name;
  const params = [client_id, matchParam];
  let excludeClause = '';
  if (exclude_session_id) { params.push(exclude_session_id); excludeClause = `AND ws.id != $${params.length}`; }
  const scope = tenantScope(req);
  let orgClause = '';
  params.push(scope.orgId); orgClause = `AND ws.organization_id = $${params.length}`;

  const { rows: exRows } = await pool.query(
    `SELECT wse.id AS session_exercise_id, ws.session_date
       FROM workout_session_exercises wse
       JOIN workout_sessions ws ON ws.id = wse.session_id
      WHERE ws.client_id = $1 AND ${matchClause} ${excludeClause} ${orgClause}
      ORDER BY ws.session_date DESC, wse.created_at DESC
      LIMIT 1`,
    params
  );
  if (!exRows[0]) return res.json({ data: null });

  const { rows: setRows } = await pool.query(
    'SELECT * FROM workout_sets WHERE session_exercise_id = $1 ORDER BY set_number ASC',
    [exRows[0].session_exercise_id]
  );
  res.json({ data: { session_date: exRows[0].session_date, sets: setRows } });
}));

// GET /workout-log/progress?client_id=&exercise_id=&exercise_name=
// Per-session best set + estimated 1RM + volume — feeds the exercise
// progress charts (e.g. Bench/Squat/Deadlift progress).
router.get('/workout-log/progress', auth, wrap(async (req, res) => {
  const { client_id, exercise_id, exercise_name } = req.query;
  if (!client_id || (!exercise_id && !exercise_name)) {
    return res.status(400).json({ error: { code: 'MISSING_PARAMS' } });
  }
  const data = await exerciseProgress({
    clientId: client_id,
    orgId: tenantScope(req).orgId,
    exerciseId: exercise_id || null,
    exerciseName: exercise_name || null,
  });
  res.json({ data });
}));

// GET /workout-log/volume-summary?client_id=&group_by=week|month
// Feeds the Weekly/Monthly Training Volume charts (all exercises combined).
router.get('/workout-log/volume-summary', auth, wrap(async (req, res) => {
  const { client_id, group_by } = req.query;
  if (!client_id) return res.status(400).json({ error: { code: 'MISSING_CLIENT_ID' } });
  const trunc = group_by === 'month' ? 'month' : 'week';
  const scope = tenantScope(req);
  const params = [client_id, trunc];
  let orgClause = '';
  params.push(scope.orgId); orgClause = `AND ws.organization_id = $${params.length}`;

  const { rows } = await pool.query(
    `SELECT date_trunc($2, ws.session_date)::date AS period,
            SUM(s.weight_kg * s.reps) AS volume,
            COUNT(DISTINCT ws.id) AS session_count
       FROM workout_sets s
       JOIN workout_session_exercises wse ON wse.id = s.session_exercise_id
       JOIN workout_sessions ws ON ws.id = wse.session_id
      WHERE ws.client_id = $1 AND s.completed = true
        AND s.set_type <> 'warmup' AND ws.status <> 'voided'
        AND s.weight_kg IS NOT NULL AND s.reps IS NOT NULL ${orgClause}
      GROUP BY period
      ORDER BY period ASC`,
    params
  );
  res.json({ data: rows });
}));

// GET /workout-log/analytics?client_id=&weeks=12
//
// The four questions a trainer asks about a client, answered from the log:
// did they show up, are they getting stronger, am I training everything, and
// is anything overcooked.
//
// One endpoint rather than four, because the screen shows them together and
// four round trips on a phone in a gym is four chances to see a spinner. The
// arithmetic is in ./training-analytics; this assembles the rows it needs.
//
// Everything returned is either MEASURED from the log or a range the studio
// stored. Nothing is modelled. There is deliberately no "fatigue score" and no
// "recovery percentage" — those would be invented numbers printed beside real
// ones in the same typeface, and a trainer would have no way to tell them
// apart. Recovery is reported as days since a muscle was last trained, which
// is a fact.
router.get('/workout-log/analytics', auth, wrap(async (req, res) => {
  const { client_id } = req.query;
  if (!client_id) return res.status(400).json({ error: { code: 'MISSING_CLIENT_ID' } });
  if (!await clientInOrg(req, client_id)) {
    return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Client not found' } });
  }

  const weeks = Math.min(Math.max(parseInt(req.query.weeks, 10) || 12, 1), 52);
  // Shape alone is not enough: '2026-02-30' passes it and Date rolls it
  // forward to March 2 — silently analysing the wrong week — while '2026-13-01'
  // is Invalid, reaches a null weekStart and 500s two lines down. Round-trip
  // the date; anything the calendar rejects falls back like a malformed value.
  const asOfRaw = typeof req.query.as_of === 'string' ? req.query.as_of : '';
  const asOfDay = new Date(`${asOfRaw}T00:00:00Z`);
  const asOf = /^\d{4}-\d{2}-\d{2}$/.test(asOfRaw)
    && !Number.isNaN(asOfDay.getTime())
    && asOfDay.toISOString().slice(0, 10) === asOfRaw
    ? asOfRaw
    : studioToday();

  const scope = tenantScope(req);
  const orgId = scope.orgId;

  // The window. Sets and sessions older than this are not read at all rather
  // than read and filtered — a client two years in should not pay for it.
  const since = new Date(`${weekStart(asOf)}T00:00:00Z`);
  since.setUTCDate(since.getUTCDate() - (weeks - 1) * 7);
  const sinceDate = since.toISOString().slice(0, 10);

  const [sessionRows, setRows, prRows, planRows, landmarkRows] = await Promise.all([
    pool.query(
      `SELECT ws.session_date, ws.status
         FROM workout_sessions ws
        WHERE ws.client_id = $1 AND ws.session_date >= $2::date
          ${orgId ? 'AND ws.organization_id = $3' : ''}
        ORDER BY ws.session_date ASC`,
      orgId ? [client_id, sinceDate, orgId] : [client_id, sinceDate],
    ),

    // Hard sets per muscle over the window, plus the latest date each muscle
    // was worked. GROUP BY in SQL rather than in JS: this is the one query
    // whose row count grows with every set the client has ever logged.
    pool.query(
      `SELECT e.target_muscle,
              COUNT(*)::int      AS sets,
              MAX(ws.session_date) AS last_date
         FROM workout_sets s
         JOIN workout_session_exercises wse ON wse.id = s.session_exercise_id
         JOIN workout_sessions ws ON ws.id = wse.session_id
         LEFT JOIN exercises e ON e.id = wse.exercise_id
        WHERE ws.client_id = $1 AND s.completed = true
          AND s.set_type <> 'warmup'
          AND ws.session_date >= $2::date
          ${orgId ? 'AND ws.organization_id = $3' : ''}
        GROUP BY e.target_muscle`,
      orgId ? [client_id, sinceDate, orgId] : [client_id, sinceDate],
    ),

    pool.query(
      `SELECT ws.session_date, wse.exercise_name, s.weight_kg, s.reps,
              s.is_pr_weight, s.is_pr_reps, s.is_pr_volume
         FROM workout_sets s
         JOIN workout_session_exercises wse ON wse.id = s.session_exercise_id
         JOIN workout_sessions ws ON ws.id = wse.session_id
        WHERE ws.client_id = $1 AND s.completed = true
          AND s.set_type <> 'warmup'
          AND (s.is_pr_weight OR s.is_pr_reps OR s.is_pr_volume)
          ${orgId ? 'AND ws.organization_id = $2' : ''}
        ORDER BY ws.session_date DESC
        LIMIT 200`,
      orgId ? [client_id, orgId] : [client_id],
    ),

    // The active programme, and the days it actually prescribes. Counted from
    // real rows rather than from sessions_per_week, which is a label a trainer
    // typed and can disagree with the programme underneath it.
    pool.query(
      `SELECT wa.start_date, wp.id AS plan_id, wp.name AS plan_name, wp.duration_weeks,
              COALESCE(ARRAY(
                SELECT DISTINCT we.day_of_week FROM workout_exercises we
                 WHERE we.workout_plan_id = wp.id AND we.week_number = 1
                 ORDER BY we.day_of_week
              ), '{}') AS planned_days
         FROM workout_assignments wa
         JOIN workout_plans wp ON wp.id = wa.workout_plan_id
        WHERE wa.client_id = $1 AND wa.status = 'active'
          AND (wa.end_date IS NULL OR wa.end_date >= $${orgId ? 3 : 2}::date)
          ${orgId ? 'AND wa.organization_id = $2' : ''}
        ORDER BY wa.start_date DESC
        LIMIT 1`,
      orgId ? [client_id, orgId, asOf] : [client_id, asOf],
    ),

    // The studio's row wins over the platform default. DISTINCT ON with the
    // NULLs sorted last is what expresses "mine, else the shared one" in a
    // single pass.
    pool.query(
      `SELECT DISTINCT ON (target_muscle) target_muscle, mev_sets, mrv_sets, organization_id
         FROM muscle_volume_landmarks
        WHERE organization_id IS NULL ${orgId ? 'OR organization_id = $1' : ''}
        ORDER BY target_muscle, organization_id NULLS LAST`,
      orgId ? [orgId] : [],
    ),
  ]);

  const landmarks = new Map(landmarkRows.rows.map((r) => [r.target_muscle, r]));
  const plan = planRows.rows[0] || null;
  const plannedDays = plan ? (plan.planned_days || []).map(Number) : [];

  const adherenceOut = plan
    ? adherence(sessionRows.rows, {
      perWeek: plannedDays.length,
      startDate: plan.start_date,
      asOf,
      weeks,
    })
    // No active programme means there is nothing to be adherent TO. Reporting
    // 0% would read as a client who never turns up.
    : { planned: 0, completed: 0, pct: null, weeks: [] };

  res.json({
    data: {
      as_of: asOf,
      weeks,
      plan: plan ? { id: plan.plan_id, name: plan.plan_name, duration_weeks: plan.duration_weeks } : null,
      adherence: adherenceOut,
      this_week: plan ? missedDays(plannedDays, sessionRows.rows, { weekOf: asOf, asOf }) : null,
      prs: prTimeline(prRows.rows),
      ...muscleWeek(setRows.rows, { asOf, landmarks }),
    },
  });
}));

// GET /workout-log/landmarks — the studio's weekly set ranges, resolved.
router.get('/workout-log/landmarks', auth, wrap(async (req, res) => {
  const scope = tenantScope(req);
  const orgId = scope.orgId;
  const { rows } = await pool.query(
    `SELECT DISTINCT ON (target_muscle)
            target_muscle, mev_sets, mrv_sets,
            (organization_id IS NOT NULL) AS is_custom
       FROM muscle_volume_landmarks
      WHERE organization_id IS NULL ${orgId ? 'OR organization_id = $1' : ''}
      ORDER BY target_muscle, organization_id NULLS LAST`,
    orgId ? [orgId] : [],
  );
  res.json({ data: rows });
}));

// PUT /workout-log/landmarks/:muscle — the studio's own range for one muscle.
//
// Writes a studio-owned row rather than editing the shared default, so one
// studio's judgement never becomes another's. Clearing both values is allowed
// and means "no range" — a blank is an honest answer, and better than a pair
// of numbers nobody chose.
router.put('/workout-log/landmarks/:muscle',
  auth, requireTrainer, wrap(async (req, res) => {
    const orgId = orgIdOf(req);
    if (!orgId) {
      // A platform operator editing the shared defaults is a different action
      // with a different blast radius, and it is not this endpoint.
      return res.status(403).json({ error: { code: 'ORG_REQUIRED', message: 'A studio context is required' } });
    }

    const num = (v) => {
      if (v === null || v === undefined || v === '') return null;
      const n = parseInt(v, 10);
      return Number.isFinite(n) ? n : undefined;      // undefined = malformed
    };
    const mev = num(req.body.mev_sets);
    const mrv = num(req.body.mrv_sets);
    if (mev === undefined || mrv === undefined) {
      return res.status(400).json({ error: { code: 'INVALID_SETS', message: 'Sets must be whole numbers or blank' } });
    }
    if (mev != null && mrv != null && mev > mrv) {
      return res.status(400).json({ error: { code: 'INVALID_RANGE', message: 'The minimum cannot exceed the maximum' } });
    }
    if ([mev, mrv].some((v) => v != null && (v < 0 || v > 60))) {
      return res.status(400).json({ error: { code: 'OUT_OF_RANGE', message: 'Sets must be between 0 and 60' } });
    }

    const { rows } = await pool.query(
      `INSERT INTO muscle_volume_landmarks (id, organization_id, target_muscle, mev_sets, mrv_sets, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (COALESCE(organization_id, '00000000-0000-0000-0000-000000000000'::uuid), target_muscle)
       DO UPDATE SET mev_sets = EXCLUDED.mev_sets, mrv_sets = EXCLUDED.mrv_sets,
                     updated_by = EXCLUDED.updated_by, updated_at = NOW()
       RETURNING target_muscle, mev_sets, mrv_sets`,
      [randomUUID(), orgId, String(req.params.muscle).toLowerCase(), mev, mrv, req.user.id],
    );
    res.json({ data: rows[0] });
  }));

// DELETE /workout-log/landmarks/:muscle — drop this studio's override.
//
// Not the same action as clearing the range, and the difference matters. A PUT
// with two nulls stores "this muscle has no range" and the analytics screen
// stops judging it. This removes the studio's row entirely, so the shared
// starting range comes back — which is what a trainer wants after editing one
// by mistake, and there is otherwise no route back to a number they have
// overwritten.
router.delete('/workout-log/landmarks/:muscle',
  auth, requireTrainer, wrap(async (req, res) => {
    const orgId = orgIdOf(req);
    if (!orgId) {
      return res.status(403).json({ error: { code: 'ORG_REQUIRED', message: 'A studio context is required' } });
    }
    // organization_id in the WHERE, not just the id: without it this deletes
    // the shared default row for every studio on the platform.
    await pool.query(
      'DELETE FROM muscle_volume_landmarks WHERE organization_id = $1 AND target_muscle = $2',
      [orgId, String(req.params.muscle).toLowerCase()],
    );

    const { rows } = await pool.query(
      `SELECT target_muscle, mev_sets, mrv_sets, false AS is_custom
         FROM muscle_volume_landmarks
        WHERE organization_id IS NULL AND target_muscle = $1`,
      [String(req.params.muscle).toLowerCase()],
    );
    // No shared default for this muscle is a legitimate outcome — some ship
    // without one on purpose. The row simply has no range now.
    res.json({ data: rows[0] ?? { target_muscle: req.params.muscle, mev_sets: null, mrv_sets: null, is_custom: false } });
  }));

// POST /workout-log/weekly-report — build the PDF a trainer sends a client.
//
// A POST, not a GET, because it writes a file. Keyed by client and week, so
// pressing the button twice overwrites rather than littering storage with a
// file per tap.
//
// The trainer's own note is optional and passed in. Everything else is read
// from the log, and nothing is projected: a progress report is exactly where
// "at this rate you will squat 140 kg by October" wants to appear, and two
// months of extrapolation from four points is not a forecast. Inside a PDF it
// would read as a record rather than as a guess.
router.post('/workout-log/weekly-report',
  auth, requireTrainer, wrap(async (req, res) => {
    const { client_id, week_start, coach_note } = req.body;
    if (!client_id) return res.status(400).json({ error: { code: 'MISSING_CLIENT_ID' } });
    if (!await clientInOrg(req, client_id)) {
      return res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Client not found' } });
    }

    const start = weekStart(week_start || studioToday());
    if (!start) return res.status(400).json({ error: { code: 'INVALID_WEEK' } });
    const endDate = new Date(`${start}T00:00:00Z`);
    endDate.setUTCDate(endDate.getUTCDate() + 6);
    const end = endDate.toISOString().slice(0, 10);

    const scope = tenantScope(req);
    const orgId = scope.orgId;

    const [clientRows, sessionRows, prRows, setRows, planRows, landmarkRows] = await Promise.all([
      pool.query(
        `SELECT c.id, c.name, c.organization_id, o.name AS studio_name
           FROM pt_clients c LEFT JOIN organizations o ON o.id = c.organization_id
          WHERE c.id = $1`,
        [client_id],
      ),
      // Volume and set counts per session come from the sets, not from a
      // stored total — nothing keeps a denormalised total in step with an
      // edited set, and a report that disagrees with the log is worse than none.
      pool.query(
        `SELECT ws.session_date, ws.status, ws.duration_minutes, ws.notes,
                COALESCE(SUM(s.weight_kg * s.reps) FILTER (WHERE s.completed), 0) AS total_volume,
                COUNT(s.id) FILTER (WHERE s.completed)::int AS set_count
           FROM workout_sessions ws
           LEFT JOIN workout_session_exercises wse ON wse.session_id = ws.id
           LEFT JOIN workout_sets s ON s.session_exercise_id = wse.id
          WHERE ws.client_id = $1 AND ws.session_date BETWEEN $2::date AND $3::date
            ${orgId ? 'AND ws.organization_id = $4' : ''}
          GROUP BY ws.id, ws.session_date, ws.status, ws.duration_minutes, ws.notes
          ORDER BY ws.session_date ASC`,
        orgId ? [client_id, start, end, orgId] : [client_id, start, end],
      ),
      pool.query(
        `SELECT ws.session_date, wse.exercise_name, s.weight_kg, s.reps,
                s.is_pr_weight, s.is_pr_reps, s.is_pr_volume
           FROM workout_sets s
           JOIN workout_session_exercises wse ON wse.id = s.session_exercise_id
           JOIN workout_sessions ws ON ws.id = wse.session_id
          WHERE ws.client_id = $1 AND s.completed = true
            AND s.set_type <> 'warmup'
            AND ws.session_date BETWEEN $2::date AND $3::date
            AND (s.is_pr_weight OR s.is_pr_reps OR s.is_pr_volume)
            ${orgId ? 'AND ws.organization_id = $4' : ''}`,
        orgId ? [client_id, start, end, orgId] : [client_id, start, end],
      ),
      pool.query(
        `SELECT e.target_muscle, COUNT(*)::int AS sets, MAX(ws.session_date) AS last_date
           FROM workout_sets s
           JOIN workout_session_exercises wse ON wse.id = s.session_exercise_id
           JOIN workout_sessions ws ON ws.id = wse.session_id
           LEFT JOIN exercises e ON e.id = wse.exercise_id
          WHERE ws.client_id = $1 AND s.completed = true
            AND s.set_type <> 'warmup'
            AND ws.session_date BETWEEN $2::date AND $3::date
            ${orgId ? 'AND ws.organization_id = $4' : ''}
          GROUP BY e.target_muscle`,
        orgId ? [client_id, start, end, orgId] : [client_id, start, end],
      ),
      pool.query(
        `SELECT wa.start_date,
                COALESCE(ARRAY(
                  SELECT DISTINCT we.day_of_week FROM workout_exercises we
                   WHERE we.workout_plan_id = wp.id AND we.week_number = 1
                   ORDER BY we.day_of_week
                ), '{}') AS planned_days
           FROM workout_assignments wa
           JOIN workout_plans wp ON wp.id = wa.workout_plan_id
          WHERE wa.client_id = $1 AND wa.status = 'active'
            AND (wa.end_date IS NULL OR wa.end_date >= $${orgId ? 3 : 2}::date)
            ${orgId ? 'AND wa.organization_id = $2' : ''}
          ORDER BY wa.start_date DESC LIMIT 1`,
        orgId ? [client_id, orgId, end] : [client_id, end],
      ),
      pool.query(
        `SELECT DISTINCT ON (target_muscle) target_muscle, mev_sets, mrv_sets
           FROM muscle_volume_landmarks
          WHERE organization_id IS NULL ${orgId ? 'OR organization_id = $1' : ''}
          ORDER BY target_muscle, organization_id NULLS LAST`,
        orgId ? [orgId] : [],
      ),
    ]);

    const client = clientRows.rows[0];
    if (!client) return res.status(404).json({ error: { code: 'NOT_FOUND' } });

    const plan = planRows.rows[0];
    const landmarks = new Map(landmarkRows.rows.map((r) => [r.target_muscle, r]));
    // Attendance for THIS week only. What actually bounds it is `asOf: end` —
    // adherence counts weeks between startDate and asOf, and those are six
    // days apart, so it yields one row whatever `weeks` says. `weeks: 1` is
    // belt and braces, not the guard; widening the date window is what would
    // print the whole block's attendance under a single week's dates.
    const week = plan
      ? adherence(sessionRows.rows, {
        perWeek: (plan.planned_days || []).length,
        startDate: start,
        asOf: end,
        weeks: 1,
      })
      : null;

    const url = await generateWeeklyProgressPdf({
      client,
      studioName: client.studio_name,
      weekStart: start,
      weekEnd: end,
      sessions: sessionRows.rows,
      adherence: week,
      prs: prTimeline(prRows.rows),
      muscles: muscleWeek(setRows.rows, { asOf: end, landmarks }).muscles,
      coachNote: coach_note,
    });

    logActivity(req, 'weekly_progress_report', 'pt_client', client_id, { week_start: start });
    res.json({ data: { url, week_start: start, week_end: end } });
  }));

module.exports = router;
