// src/modules/pt-os/my-workout-log.routes.js
// Trainer personal workout log — logging the trainer's own workouts without
// a client record. Thin HTTP adapter: all SQL lives in the service.

const router = require('express').Router();
const { auth, requireTrainer } = require('../../middleware/auth');
const { validate } = require('../../middleware/validate');
const { z } = require('../../lib/validation');
const { logActivity } = require('../../lib/activityLog');
const { tenantScope, orgIdOf } = require('../../lib/tenant-db');
const { SessionStartError } = require('./workout-log.service');
const svc = require('./my-workout-log.service');

router.use(auth, requireTrainer);

const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const sendError = (res, status, code, message) => res.status(status).json({ error: { code, message } });
const numOpt = () => z.coerce.number().optional().nullable();

const sessionCreateSchema = {
  body: z.object({
    session_date: z.string().optional().nullable(),
    program_name: z.string().max(255).optional().nullable(),
    notes: z.string().max(2000).optional().nullable(),
  }),
};

const sessionUpdateSchema = {
  body: z.object({
    session_date: z.string().optional(),
    program_name: z.string().max(255).optional().nullable(),
    workout_day: z.string().max(255).optional().nullable(),
    notes: z.string().max(2000).optional().nullable(),
    duration_minutes: z.coerce.number().int().min(0).max(1440).optional().nullable(),
    status: z.enum(['in_progress', 'completed']).optional(),
  }),
};

const exerciseAddSchema = {
  body: z.object({
    exercise_id: z.string().optional().nullable(),
    exercise_name: z.string().min(1).max(255),
    notes: z.string().max(1000).optional().nullable(),
  }),
};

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

function summarise(exercises) {
  let totalSets = 0, totalReps = 0, totalVolume = 0, rpeSum = 0, rpeCount = 0;
  let plannedSets = 0, prs = 0;
  for (const ex of exercises) {
    for (const s of ex.sets || []) {
      plannedSets += 1;
      if (s.is_pr_weight || s.is_pr_reps || s.is_pr_volume) prs += 1;
      if (!s.completed) continue;
      totalSets += 1;
      if (s.reps) totalReps += Number(s.reps);
      if (s.weight_kg != null && s.reps) totalVolume += Number(s.weight_kg) * Number(s.reps);
      if (s.rpe != null) { rpeSum += Number(s.rpe); rpeCount += 1; }
    }
  }
  return {
    total_sets: totalSets,
    total_reps: totalReps,
    total_volume: Math.round(totalVolume * 100) / 100,
    exercises_completed: exercises.filter((ex) => (ex.sets || []).some((s) => s.completed)).length,
    exercises_total: exercises.length,
    avg_rpe: rpeCount ? Math.round((rpeSum / rpeCount) * 10) / 10 : null,
    planned_sets: plannedSets,
    completion_pct: plannedSets ? Math.round((totalSets / plannedSets) * 100) : null,
    prs,
  };
}

router.get('/my-workout-log/sessions', auth, wrap(async (req, res) => {
  const lim = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 400);
  const off = Math.max(parseInt(req.query.offset, 10) || 0, 0);
  const scope = tenantScope(req);
  const rows = await svc.listMySessions({
    orgId: scope.orgId,
    ownerUserId: req.user.id,
    limit: lim,
    offset: off,
  });
  res.json({ data: rows });
}));

router.post('/my-workout-log/sessions', auth, validate(sessionCreateSchema), wrap(async (req, res) => {
  const b = req.body || {};
  try {
    const started = await svc.startMySession({
      orgId: orgIdOf(req),
      ownerUserId: req.user.id,
      sessionDate: b.session_date,
      programName: b.program_name,
      notes: b.notes,
    });
    if (started.resumed) {
      return res.json({ data: started.session, resumed: true });
    }
    await logActivity(req, 'workout_log.personal.create', 'workout_sessions', started.session.id, {
      source: 'personal',
    });
    res.status(201).json({ data: started.session, resumed: false });
  } catch (err) {
    if (err instanceof SessionStartError) {
      return sendError(res, err.status, err.code, err.message);
    }
    throw err;
  }
}));

router.get('/my-workout-log/sessions/:id', auth, wrap(async (req, res) => {
  const scope = tenantScope(req);
  const detail = await svc.getMySession({
    orgId: scope.orgId,
    ownerUserId: req.user.id,
    sessionId: req.params.id,
  });
  if (!detail) return sendError(res, 404, 'NOT_FOUND', 'Session not found');
  res.json({
    data: {
      ...detail.session,
      exercises: detail.exercises,
      summary: summarise(detail.exercises),
    },
  });
}));

router.patch('/my-workout-log/sessions/:id', auth, validate(sessionUpdateSchema), wrap(async (req, res) => {
  const b = req.body || {};
  if (!Object.keys(b).length) return sendError(res, 400, 'NO_FIELDS', 'No fields to update');
  try {
    const session = await svc.updateMySession({
      orgId: tenantScope(req).orgId,
      ownerUserId: req.user.id,
      sessionId: req.params.id,
      patch: b,
    });
    if (!session) return sendError(res, 404, 'NOT_FOUND', 'Session not found');
    if (b.status === 'completed') {
      await logActivity(req, 'workout_log.personal.complete', 'workout_sessions', session.id, {
        source: 'personal',
      });
    }
    res.json({ data: session });
  } catch (err) {
    if (err instanceof SessionStartError) {
      return sendError(res, err.status, err.code, err.message);
    }
    throw err;
  }
}));

router.delete('/my-workout-log/sessions/:id', auth, wrap(async (req, res) => {
  const deleted = await svc.deleteMySession({
    orgId: tenantScope(req).orgId,
    ownerUserId: req.user.id,
    sessionId: req.params.id,
  });
  if (!deleted) return sendError(res, 404, 'NOT_FOUND', 'Session not found');
  await logActivity(req, 'workout_log.personal.delete', 'workout_sessions', deleted.id, {
    source: 'personal',
  });
  res.json({ message: 'Session deleted' });
}));

router.post('/my-workout-log/sessions/:sessionId/exercises', auth, validate(exerciseAddSchema), wrap(async (req, res) => {
  const b = req.body;
  const exercise = await svc.addMyExercise({
    orgId: tenantScope(req).orgId,
    ownerUserId: req.user.id,
    sessionId: req.params.sessionId,
    exerciseId: b.exercise_id,
    exerciseName: b.exercise_name,
    notes: b.notes,
  });
  if (!exercise) return sendError(res, 404, 'NOT_FOUND', 'Session not found');
  res.status(201).json({ data: exercise });
}));

router.delete('/my-workout-log/exercises/:id', auth, wrap(async (req, res) => {
  const removed = await svc.removeMyExercise({
    orgId: tenantScope(req).orgId,
    ownerUserId: req.user.id,
    exerciseId: req.params.id,
  });
  if (!removed) return sendError(res, 404, 'NOT_FOUND', 'Exercise not found');
  res.json({ message: 'Exercise removed' });
}));

router.post('/my-workout-log/exercises/:sessionExerciseId/sets', auth, validate(setCreateSchema), wrap(async (req, res) => {
  const result = await svc.addMySet({
    orgId: tenantScope(req).orgId,
    ownerUserId: req.user.id,
    sessionExerciseId: req.params.sessionExerciseId,
    body: req.body,
  });
  if (!result.found) return sendError(res, 404, 'NOT_FOUND', 'Exercise not found');
  if (result.duplicate) {
    return sendError(res, 409, 'DUPLICATE_SET_NUMBER', `Set ${req.body.set_number} already exists for this exercise.`);
  }
  res.status(201).json({ data: result.set });
}));

router.patch('/my-workout-log/sets/:id', auth, validate(setUpdateSchema), wrap(async (req, res) => {
  const b = req.body || {};
  if (!Object.keys(b).length) return sendError(res, 400, 'NO_FIELDS', 'No fields to update');
  const set = await svc.updateMySet({
    orgId: tenantScope(req).orgId,
    ownerUserId: req.user.id,
    setId: req.params.id,
    body: b,
  });
  if (!set) return sendError(res, 404, 'NOT_FOUND', 'Set not found');
  res.json({ data: set });
}));

router.delete('/my-workout-log/sets/:id', auth, wrap(async (req, res) => {
  const removed = await svc.deleteMySet({
    orgId: tenantScope(req).orgId,
    ownerUserId: req.user.id,
    setId: req.params.id,
  });
  if (!removed) return sendError(res, 404, 'NOT_FOUND', 'Set not found');
  res.json({ message: 'Set deleted' });
}));

module.exports = router;
