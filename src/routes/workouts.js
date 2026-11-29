// src/routes/workouts.js — Exercise library + Workout Plans
const router = require('express').Router();
const { randomUUID } = require('crypto');
const pool = require('../db/pool');
const { auth, requireTrainer } = require('../middleware/auth');
const { checkTrainingEligibility } = require('../lib/screeningGate');
const { tenantScope, orgIdOf } = require('../lib/tenant-db');
const { resolveWeek, previewWeeks, phaseOf, programmeWeek, MAX_WEEKS } = require('../modules/pt-os/progression');
const { acceptGeneration } = require('../modules/pt-os/programming-memory');
const { duplicatePlan } = require('../modules/pt-os/plan-duplicate');
const { validateCardioPlanConfig } = require('../modules/pt-os/cardio');
const logger = require('../lib/logger');
const { today: studioToday } = require('../lib/appTime');
const { shapeError, syncAssignmentEnds } = require('../lib/workoutPlanShape');
const { retireOthers, retireAssignment, patchAssignment } = require('../modules/pt-os/assignment-lifecycle');
const { classifyGoal } = require('../modules/pt-os/goal-classification');
const { findVisibleExercise } = require('../lib/exercise-access');

// '/api/workouts/exercises' and '/exercises/meta' were here: read-only
// duplicates of /api/exercises kept for older clients. There are none — the
// web app calls /api/exercises everywhere and the WhatsApp service calls
// neither — so they were two more list endpoints over the same table, free to
// drift from the library that owns it. The Exercise Library is routes/exercises.js.


// ─── WORKOUT PLANS ────────────────────────────────────────────
//
// ── Tenant scoping, and the one asymmetry in it ─────────────────────────────
//
// Until now none of the five plan endpoints filtered by organization, while the
// assignment endpoints in this same file did. Any authenticated user could
// read, edit or delete another studio's plan by guessing or leaking an id.
//
// Reads and writes are scoped differently, on purpose:
//
//   READ   organization_id = mine OR organization_id IS NULL
//   WRITE  organization_id = mine
//
// A NULL organization_id means a platform-authored template every studio can
// see — the meaning POST /plans already documents and the seeded rows carry.
// Studios must be able to READ those, or the shared library disappears. They
// must not be able to EDIT them, or one studio's change rewrites the template
// for everyone. Hence the asymmetry rather than one shared condition.

/**
 * SQL fragment restricting a SELECT to plans this caller may read.
 *
 * @param {object} req
 * @param {number} nextParam  1-based index of the next free $n placeholder
 * @returns {{ sql: string, params: any[] }}
 */
function planReadFilter(req, nextParam) {
  const scope = tenantScope(req);
  // Shared platform templates (organization_id IS NULL) stay visible.
  return {
    sql: `(wp.organization_id = $${nextParam} OR wp.organization_id IS NULL)`,
    params: [scope.orgId],
  };
}

/**
 * Load a plan the caller is allowed to MODIFY, or explain why not.
 *
 * The plan must belong to the caller's studio outright. A NULL
 * organization_id (the shared platform library) is readable by every studio
 * and writable by none. Within the studio there is no further check: the
 * trainer owns every plan in it.
 *
 * Failure returns 404 rather than 403. A 403 on a plan in another studio
 * confirms that the id exists, which is exactly the fact the tenant boundary is
 * meant to hide.
 *
 * @returns {Promise<object|null>} the plan row, or null if not found/allowed
 */
async function loadEditablePlan(req, planId, client = pool) {
  const scope = tenantScope(req);
  const conds = ['wp.id = $1', 'wp.deleted_at IS NULL'];
  const params = [planId];

  conds.push(`wp.organization_id = $${params.length + 1}`);
  params.push(scope.orgId);

  const { rows } = await client.query(
    `SELECT wp.* FROM workout_plans wp WHERE ${conds.join(' AND ')}`,
    params
  );
  return rows[0] || null;
}

/**
 * Numeric body field, preserving a legitimate zero.
 *
 * The previous handlers used `parseInt(x) || fallback`, which silently turned
 * `sets: 0` into 3 and `rest_seconds: 0` into 60 — so a trainer could not
 * prescribe a superset with no rest, and the value they saved was not the value
 * they typed.
 */
function num(value, fallback = null) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

/** The prescription columns the builder and the AI save both write. */
function exerciseParams(ex) {
  return [
    num(ex.target_weight), ex.tempo ?? null, num(ex.rpe), num(ex.rir),
    num(ex.warmup_sets), ex.superset_group ?? null,
    ex.alternatives ? JSON.stringify(ex.alternatives) : null,
    ex.cues ? JSON.stringify(ex.cues) : null,
    ex.config ? JSON.stringify(ex.config) : null,
  ];
}

/**
 * A session protocol is JSONB: an array or object is stored as written, and a
 * plain string becomes a one-line array. Empty means "not recorded", never an
 * empty block the UI has to special-case.
 */
function protocolJson(value) {
  // An EXPLICIT empty array/object is a value: it clears the protocol on PUT,
  // whose COALESCE treats SQL NULL as "leave it alone". It used to collapse
  // to null, so a trainer could add a warm-up but never remove one.
  if (Array.isArray(value)) return JSON.stringify(value);
  if (value && typeof value === 'object') return JSON.stringify(value);
  const s = typeof value === 'string' ? value.trim() : '';
  return s ? JSON.stringify([s]) : null;
}

/**
 * Cardio prescriptions travel inside `config`. Validate the K11 keys at the
 * write boundary so a caller cannot persist NaN, infinity, negatives, a decimal
 * heart rate or an out-of-range frequency by skipping the calculator UI.
 * Configs without `cardio_source` are legacy/other and pass through untouched.
 */
function cardioConfigErrors(config) {
  const check = validateCardioPlanConfig(config);
  return check.ok ? null : check.errors;
}

/**
 * The same check for a plan body that carries exercises inline. The create and
 * whole-plan replace paths write `config` the same way the granular endpoints
 * do, so they must not be a way around the calculator's validation.
 */
function nestedCardioErrors(exercises) {
  if (!Array.isArray(exercises)) return null;
  for (let i = 0; i < exercises.length; i++) {
    const errors = cardioConfigErrors(exercises[i]?.config);
    if (errors) return { index: i, errors };
  }
  return null;
}

/**
 * Columns selected for a planned exercise, everywhere. One list, one source.
 *
 * The prescription modes say what the exercise is measured in (load × reps,
 * a hold, a carry, time/distance — migration 221), so the builder asks for the
 * right numbers. Time and distance targets live in `config`
 * (duration_seconds, distance, distance_unit), as migration 136 planned.
 */
// movement_pattern and mechanic are the library metadata the builder's
// auto-sequence orders by; they ride the same projection as every other field
// the plan card renders, so one refetch is still enough.
const EXERCISE_SELECT = `
  we.id, we.exercise_id, e.name, e.muscle_group, e.video_url, e.gif_url,
  e.exercise_type, e.prescription_mode_primary, e.prescription_mode_allowed,
  e.movement_pattern, e.mechanic,
  we.day_of_week, we.week_number, we.sort_order, we.sets, we.reps, we.rest_seconds, we.notes,
  we.target_weight, we.tempo, we.rpe, we.rir, we.warmup_sets, we.superset_group,
  we.alternatives, we.cues, we.config`;

// GET /api/workouts/plans
//
// Staff-only. The payload carries an `assignments` aggregate — every active
// client's id, name, progress, dates and status — so `auth` alone (plus the
// mount's feature gate, which a member satisfies) let a member enumerate the
// studio's roster. Members read their own programme through /api/me/workout.
router.get('/plans', auth, requireTrainer, async (req, res, next) => {
  try {
    const { goal, client_id } = req.query;
    // Archived plans are hidden by default but still listable, because the
    // only way back from an archive is a list that can show one.
    const conds = ['wp.deleted_at IS NULL'];
    if (req.query.include_archived !== '1') conds.push('wp.is_active = true');
    const params = [];
    let p = 1;

    if (goal)      { conds.push(`wp.goal = $${p++}`);           params.push(goal); }
    // workout_assignments carries organization_id (migration 086) and the join
    // below filtered only on client_id, so a caller passing another studio's
    // client id read that client's assignment and progress. workout_plans
    // itself stays global — 086 says so explicitly — but which client was
    // ASSIGNED a plan is tenant data.
    // The placeholder the client's own progress is read through. Named rather
    // than assumed: this was a hard-coded $1 and a join on $${p-1}, which
    // pointed at the ORGANIZATION id — so asking for a client's plans matched
    // nothing, and the client's "Their plans" screen was always empty.
    let clientParam = null;
    if (client_id) {
      // Which client was assigned a plan, and their progress on it, is the
      // trainer's view. The library itself stays readable to a member; naming a
      // client does not.
      if (req.user.role !== 'trainer') {
        return res.status(403).json({ error: 'This area is for the studio trainer.' });
      }
      clientParam = `$${p++}`; params.push(client_id);
      const wscope = tenantScope(req);
      conds.push(`EXISTS (SELECT 1 FROM workout_assignments wa
                           WHERE wa.workout_plan_id = wp.id AND wa.client_id = ${clientParam}
                             AND wa.organization_id = $${p++})`);
      params.push(wscope.orgId);
    }


    const tenant = planReadFilter(req, p);
    if (tenant.sql) { conds.push(tenant.sql); params.push(...tenant.params); p += tenant.params.length; }

    // ── Who is actually running each programme ──
    //
    // The list returned a plan's shape and nothing about its use: no assigned
    // client, and `progress` was the literal 0 whenever the caller did not
    // name a client. Every card on the studio-wide Workout Plans screen
    // therefore read "0% complete" — not because nobody had trained, but
    // because the query never asked.
    //
    // Restricted to the organization: workout_assignments is tenant data
    // (086), and without this one studio's plan card would name another
    // studio's clients.
    //
    // Shared platform templates (organization_id IS NULL) stay readable by
    // everyone, but their assignments are still filtered to the caller's own
    // studio — the template is shared, the roster on it is not.
    const scope = tenantScope(req);
    const assignConds = ["wa.status = 'active'", 'pc.deleted_at IS NULL'];
    assignConds.push(`wa.organization_id = $${p++}`);
    params.push(scope.orgId);

    const limit  = Math.min(Math.max(parseInt(req.query.limit, 10) || 200, 1), 500);
    const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
    params.push(limit, offset);
    const { rows } = await pool.query(`
      SELECT wp.*,
        COALESCE((SELECT COUNT(*) FROM workout_exercises we WHERE we.workout_plan_id = wp.id), 0)::int AS exercise_count,
        ${clientParam ? `(SELECT wa2.progress_pct FROM workout_assignments wa2 WHERE wa2.workout_plan_id = wp.id AND wa2.client_id = ${clientParam} AND wa2.status = 'active' LIMIT 1)::int AS progress,` : '0 AS progress,'}
        COALESCE((SELECT json_agg(json_build_object(
          'id', we.id, 'exercise_id', we.exercise_id, 'name', e.name,
          'muscle_group', e.muscle_group, 'sets', we.sets, 'reps', we.reps,
          'prescription_mode_primary', e.prescription_mode_primary,
          'rest_seconds', we.rest_seconds,
          'day_of_week', we.day_of_week, 'sort_order', we.sort_order, 'notes', we.notes,
          'target_weight', we.target_weight, 'tempo', we.tempo, 'rpe', we.rpe,
          'rir', we.rir, 'warmup_sets', we.warmup_sets, 'superset_group', we.superset_group,
          'alternatives', we.alternatives, 'cues', we.cues, 'config', we.config
        ) ORDER BY we.day_of_week, we.sort_order)
        FROM workout_exercises we
        LEFT JOIN exercises e ON e.id = we.exercise_id
        WHERE we.workout_plan_id = wp.id), '[]'::json) AS exercises,
        COALESCE((SELECT json_agg(json_build_object(
          'client_id',    pc.id,
          'client_name',  pc.name,
          'progress_pct', COALESCE(wa_r.progress_pct, 0),
          'start_date',   wa_r.start_date,
          -- The client's own status, so the page can leave an expired
          -- client's programme out of the studio's numbers (training audit
          -- T-6) while still showing who was on it.
          'client_status', pc.status,
          'end_date',     wa_r.end_date
        ) ORDER BY pc.name)
        FROM workout_assignments wa_r
        JOIN pt_clients pc ON pc.id = wa_r.client_id AND pc.organization_id = wa_r.organization_id
        WHERE wa_r.workout_plan_id = wp.id
          AND ${assignConds.join(' AND ').replace(/\bwa\./g, 'wa_r.')}), '[]'::json) AS assignments
      FROM workout_plans wp
      WHERE ${conds.join(' AND ')}
      ORDER BY wp.created_at DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );
    // `progress` keeps meaning "how far along is this plan". Named a client,
    // that is their own figure, as before. Studio-wide it is the mean across
    // the clients actually running it — which is a number, where the old
    // hardcoded 0 was a placeholder wearing a percentage sign. A plan nobody
    // is running is still 0, and now that is true rather than incidental.
    res.json(rows.map((row) => ({
      ...row,
      progress: client_id
        ? row.progress
        : (row.assignments.length
          ? Math.round(
            row.assignments.reduce((sum, a) => sum + (Number(a.progress_pct) || 0), 0)
              / row.assignments.length,
          )
          : 0),
    })));
  } catch (err) {
    if (err.message?.includes('does not exist')) return res.json([]);
    next(err);
  }
});

// GET /api/workouts/plans/:id — full detail, exercises ordered by day then slot.
// ─── WEEKS ────────────────────────────────────────────────────
//
// A programme stores week 1 and a rule; weeks 2..N are computed. But every
// week is EDITABLE, and an edit has to land somewhere — so the first edit to
// a computed week writes that week out as real rows. From then on the week is
// its own prescription, and the weeks after it derive from it rather than
// from week 1.
//
// Two things make this harder than it looks:
//
//   · A week is materialised a DAY AT A TIME, and the whole day at once.
//     resolveWeek treats a week's own rows as the complete answer for that
//     day, so writing one row and leaving its four neighbours computed would
//     delete them from that week — the trainer edits Monday's squat and the
//     rest of Monday vanishes.
//
//   · The row id the client is holding may not be the row that ends up being
//     edited. A card shown in week 6 carries week 1's id until the moment
//     week 6 becomes real, and an autosave queued a keystroke earlier still
//     carries it afterwards. So a week-scoped write RESOLVES the id to that
//     week's counterpart instead of trusting it — otherwise a late-arriving
//     save silently rewrites week 1.

/** The week a request is addressing, or 1. Clamped to what a plan can run for. */
function weekParam(source) {
  const n = parseInt(source, 10);
  if (!Number.isFinite(n) || n < 1) return 1;
  return Math.min(MAX_WEEKS, n);
}

/**
 * Give a computed week real rows of its own, if it has none yet.
 *
 * Caller must hold the plan lock and be inside a transaction: two trainers
 * editing week 6 at the same moment would otherwise both find it computed and
 * both write it, leaving the day duplicated.
 *
 * @returns {boolean} whether rows were written
 */
async function materialiseWeek(client, planId, plan, day, week) {
  if (week <= 1) return false;

  const { rows: already } = await client.query(
    `SELECT 1 FROM workout_exercises
      WHERE workout_plan_id = $1 AND day_of_week = $2 AND week_number = $3 LIMIT 1`,
    [planId, day, week]
  );
  if (already.length) return false;

  const { rows: allWeeks } = await client.query(
    `SELECT id, exercise_id, day_of_week, week_number, sort_order, sets, reps,
            rest_seconds, notes, target_weight, tempo, rpe, rir, warmup_sets,
            superset_group, alternatives, cues, config
       FROM workout_exercises
      WHERE workout_plan_id = $1 AND day_of_week = $2
      ORDER BY sort_order`,
    [planId, day]
  );
  const { exercises } = resolveWeek(allWeeks, plan, week);
  if (!exercises.length) return false;

  // One statement, not a loop: a half-written week is a day with some
  // exercises missing, and resolveWeek would report it as complete.
  await client.query(
    `INSERT INTO workout_exercises (id, workout_plan_id, exercise_id, day_of_week,
       week_number, sort_order, sets, reps, rest_seconds, notes,
       target_weight, tempo, rpe, rir, warmup_sets, superset_group,
       alternatives, cues, config)
     SELECT gen_random_uuid()::text, $1, r.exercise_id, $2, $3, r.sort_order,
            r.sets, r.reps, r.rest_seconds, r.notes, r.target_weight, r.tempo,
            r.rpe, r.rir, r.warmup_sets, r.superset_group, r.alternatives, r.cues, r.config
       FROM jsonb_to_recordset($4::jsonb) AS r(
         exercise_id text, sort_order int, sets int, reps int, rest_seconds int,
         notes text, target_weight numeric, tempo text, rpe numeric, rir numeric,
         warmup_sets int, superset_group text, alternatives jsonb, cues jsonb, config jsonb)`,
    [planId, day, week, JSON.stringify(exercises.map((ex) => ({
      exercise_id: ex.exercise_id,
      sort_order: ex.sort_order,
      sets: ex.sets,
      reps: ex.reps,
      rest_seconds: ex.rest_seconds,
      notes: ex.notes,
      target_weight: ex.target_weight,
      tempo: ex.tempo,
      rpe: ex.rpe,
      rir: ex.rir,
      warmup_sets: ex.warmup_sets,
      superset_group: ex.superset_group,
      alternatives: ex.alternatives ?? null,
      cues: ex.cues ?? null,
      config: ex.config ?? null,
    })))]
  );
  return true;
}

/**
 * The row a week-scoped write should actually touch.
 *
 * `rowId` identifies the CARD, which may be any week's copy of it — most often
 * the anchor week's, because that is the id the client was handed. Position in
 * the day is what survives materialisation, so that is the identity; the
 * exercise itself is the fallback for a week whose order has since changed.
 */
async function rowForWeek(client, planId, rowId, week) {
  const { rows } = await client.query(
    `SELECT id, day_of_week, week_number, sort_order, exercise_id
       FROM workout_exercises WHERE id = $1 AND workout_plan_id = $2`,
    [rowId, planId]
  );
  const row = rows[0];
  if (!row) return null;
  if (Number(row.week_number) === week) return row;

  const { rows: sameWeek } = await client.query(
    `SELECT id, day_of_week, week_number, sort_order, exercise_id
       FROM workout_exercises
      WHERE workout_plan_id = $1 AND day_of_week = $2 AND week_number = $3`,
    [planId, row.day_of_week, week]
  );
  return sameWeek.find((r) => Number(r.sort_order) === Number(row.sort_order))
    || sameWeek.find((r) => r.exercise_id && r.exercise_id === row.exercise_id)
    || null;
}

/** Lock the plan so concurrent week writes cannot both materialise it. */
async function lockPlan(client, planId) {
  await client.query('SELECT id FROM workout_plans WHERE id = $1 FOR UPDATE', [planId]);
}

// requireTrainer. planReadFilter() is org-scoped (plus the shared NULL-org
// library), so `auth` alone exposed every plan the studio has authored to any
// member who guessed an id. A member reaches their own programme through
// /api/me and the assignment routes, never here.
router.get('/plans/:id', auth, requireTrainer, async (req, res, next) => {
  try {
    const tenant = planReadFilter(req, 2);
    const { rows: planRows } = await pool.query(
      `SELECT wp.* FROM workout_plans wp
        WHERE wp.id = $1 AND wp.deleted_at IS NULL
          -- Archived plans stay readable: the list hides them, but a trainer
          -- must be able to open one to unarchive it. Assignment refuses
          -- is_active = false, so readable does not mean usable.
        ${tenant.sql ? `AND ${tenant.sql}` : ''}`,
      [req.params.id, ...tenant.params]
    );
    const plan = planRows[0];
    if (!plan) return res.status(404).json({ error: 'Workout plan not found' });

    const { rows: exercises } = await pool.query(
      `SELECT ${EXERCISE_SELECT}
         FROM workout_exercises we
         LEFT JOIN exercises e ON e.id = we.exercise_id
        WHERE we.workout_plan_id = $1
        ORDER BY we.day_of_week, we.sort_order`,
      [req.params.id]
    );

    // Which weeks the trainer has edited. The builder marks those tabs and
    // offers to put them back on the rule, and it cannot work that out from
    // one week's rows.
    const overrideWeeks = [...new Set(
      exercises.map((ex) => Number(ex.week_number) || 1).filter((w) => w > 1)
    )].sort((a, b) => a - b);

    const byDay = new Map();
    for (const ex of exercises) {
      if (!byDay.has(ex.day_of_week)) byDay.set(ex.day_of_week, []);
      byDay.get(ex.day_of_week).push(ex);
    }

    // ?week=N returns the prescription for that week rather than the stored
    // week-1 rows — the same resolution the client's log uses, so the builder
    // and the gym floor cannot disagree about what week 6 says.
    const requestedWeek = parseInt(req.query.week, 10);
    if (Number.isFinite(requestedWeek) && requestedWeek > 1) {
      const resolved = [];
      let source = 'derived';
      let anchor = 1;
      for (const rows of byDay.values()) {
        const r = resolveWeek(rows, plan, requestedWeek);
        if (r.source === 'override') source = 'override';
        if (r.anchor_week > anchor) anchor = r.anchor_week;
        resolved.push(...r.exercises);
      }
      return res.json({
        ...plan,
        week: requestedWeek,
        phase: phaseOf(plan, requestedWeek),
        week_source: source,
        anchor_week: anchor,
        override_weeks: overrideWeeks,
        exercises: resolved,
      });
    }

    // Where the rule lands, per exercise, without an extra round trip and
    // without reimplementing the arithmetic in TypeScript where it could drift
    // from the server's. A rule is abstract until you see that +2.5kg/week
    // turns 60 into 87.5 by week 12 — which a trainer may well decide is too
    // much, and that is cheaper to learn here than in week 9.
    //
    // Built from the day's real rows, not from the rule alone: once a trainer
    // has edited week 9, "where the rule lands in week 12" is no longer where
    // week 12 actually lands, and the number a trainer plans against has to be
    // the one their client will be handed.
    const weekOne = exercises.filter((ex) => (Number(ex.week_number) || 1) === 1);
    const preview = plan.progression_type === 'none' && overrideWeeks.length === 0
      ? null
      : weekOne.map((ex) => {
        const weeks = previewWeeks(ex, plan, plan.duration_weeks, byDay.get(ex.day_of_week));
        return { id: ex.id, first: weeks[0], last: weeks[weeks.length - 1] };
      });

    // Week 1's rows only. Without the filter, every week a trainer has edited
    // would also appear here — the same exercise listed twice on the same day,
    // one copy carrying week 6's numbers.
    res.json({
      ...plan,
      week: 1,
      phase: phaseOf(plan, 1),
      week_source: 'base',
      anchor_week: 1,
      override_weeks: overrideWeeks,
      exercises: weekOne,
      progression_preview: preview,
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/workouts/plans/:id/duplicate
//
// A reusable copy: same prescription, new plan id, nobody assigned. Training
// use is "write a block once, run it for the next client" — before this the
// only way to reuse one was to assign the same plan to another client, which
// coupled their prescriptions (editing it for one edited it for everyone).
//
// Deliberately NOT a version snapshot: version/parent_plan_id describe one
// plan's history, and a duplicate is a new programme. It copies every stored
// field, including the protocol blocks and block metadata.
router.post('/plans/:id/duplicate', auth, requireTrainer, async (req, res, next) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const source = await loadEditablePlan(req, req.params.id, client);
    if (!source) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Workout plan not found' });
    }

    const requested = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const name = (requested || `${source.name} (copy)`).slice(0, 200);

    // The source was read in this transaction, but a concurrent delete can
    // still land between the SELECT and the copy's INSERT. null means the copy
    // did not happen, and returning 201 with no plan would strand the caller.
    const copy = await duplicatePlan(client, { source, name, createdBy: req.user.id });
    if (!copy) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Workout plan not found' });
    }

    await client.query('COMMIT');
    logger.info({ source_plan_id: source.id, plan_id: copy.plan.id, exercises: copy.copied_exercises }, 'workout_plan_duplicated');
    res.status(201).json({
      message: 'Workout plan duplicated',
      plan: copy.plan,
      copied_exercises: copy.copied_exercises,
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    next(err);
  } finally {
    client.release();
  }
});

// POST /api/workouts/plans
// POST /api/workouts/plans/from-generation
//
// Save an AI proposal as a real programme.
//
// ── What this closes ───────────────────────────────────────────────────────
//
// The generator has never been able to save. Every consumer of a generated
// plan renders it — the client card's preview says "nothing has been saved" in
// so many words — and the one dialog that creates a plan creates an empty one
// for the builder to fill by hand. Production: 95 generations, 9 live plans,
// and the nine were typed.
//
// So stages 4 and 5 had nothing to attach to. The audit judged plans nobody
// could keep, and the memory could never see a trainer's edits because there
// was never an accepted proposal to diff against.
//
// ── It takes an id, not a plan ─────────────────────────────────────────────
//
// The plan is read back from the ledger rather than accepted from the body.
// A body-shaped API would let any caller post any plan and have it filed as an
// accepted AI proposal — including exercises the safety screen excluded, with
// that screen's own record attached saying they were not. See acceptGeneration.
router.post('/plans/from-generation', auth, requireTrainer, async (req, res, next) => {
  const { generation_id: generationId, name } = req.body || {};
  if (!generationId) return res.status(400).json({ error: 'generation_id is required' });

  try {
    const out = await acceptGeneration({
      generationId: String(generationId),
      orgId: orgIdOf(req),
      userId: req.user.id,
      name: typeof name === 'string' && name.trim() ? name.trim() : null,
      // The default is one current programme: accepting a proposal retires
      // whatever the client was on. `keep_existing` is the trainer's explicit
      // "run both".
      keepExisting: req.body?.keep_existing === true,
      // `assign: false` saves the proposal as an unassigned draft so it can be
      // edited in the builder before it reaches the client. The screening gate
      // is the assignment gate, so it runs when the assignment happens, not
      // when the rows are written.
      assign: req.body?.assign !== false,
      // Accepting assigns the plan, so it passes the same gate as /assign.
      gate: (clientId) => checkTrainingEligibility(req, clientId, { action: 'accept_plan', allowUnenrolled: true }),
    });

    if (!out.ok) {
      if (out.reason === 'screening_blocked') {
        return res.status(out.blocked.status).json(out.blocked.body);
      }
      // 409 for "already accepted" rather than 400: the caller did nothing
      // wrong, the state moved. The existing plan id comes back so the UI can
      // navigate to it instead of showing a failure for work that succeeded.
      if (out.reason === 'already_accepted') {
        return res.status(409).json({
          error: 'This proposal has already been saved',
          code: 'ALREADY_ACCEPTED',
          plan_id: out.plan_id ?? null,
        });
      }
      if (out.reason === 'nothing_resolved') {
        return res.status(422).json({
          error: 'None of the exercises in this plan are in the library',
          code: 'NOTHING_RESOLVED',
          unresolved: out.unresolved,
        });
      }
      if (out.reason === 'critical_violations') {
        // The audit found a blocked exercise (or nothing prescribed at all).
        // Saving would put it on the client's Today screen regardless of what
        // the generation screen said.
        return res.status(422).json({
          error: 'This proposal has a critical safety finding and cannot be saved',
          code: 'CRITICAL_VIOLATIONS',
          violations: out.violations,
        });
      }
      if (out.reason === 'invalid_plan') {
        // The proposal is not structurally a workout. Saving it would produce
        // a plan that silently holds fewer days than it claims.
        return res.status(422).json({
          error: 'This proposal is not a valid workout and cannot be saved',
          code: 'INVALID_PLAN',
          errors: out.errors,
        });
      }
      return res.status(404).json({ error: 'Generation not found' });
    }

    logger.info({
      generation_id: generationId, plan_id: out.plan_id,
      saved: out.saved, unresolved: out.unresolved.length,
      alternatives_dropped: out.dropped_alternatives.length,
      assigned: out.assigned, other_active: out.other_active_assignments,
      retired: out.retired_assignments,
    }, 'workout_plan_saved_from_generation');

    // `unresolved` is part of the success payload, not an error. About one
    // exercise name in eight does not resolve — measured on what trainers
    // themselves have logged — so the trainer is told which ones to add in the
    // builder rather than left to notice a short session.
    res.status(201).json({
      message: `Saved ${out.saved} exercise${out.saved === 1 ? '' : 's'}`,
      plan_id: out.plan_id,
      client_id: out.client_id,
      name: out.name,
      saved: out.saved,
      unresolved: out.unresolved,
      // Substitutions that could not be stored, with the reason. Part of the
      // success payload for the same reason as `unresolved`: the trainer should
      // not discover a missing option by opening the plan.
      dropped_alternatives: out.dropped_alternatives,
      unknown_days: out.unknown_days,
      // Whether it is LIVE, and what else is. A saved plan that is not
      // assigned never reaches Today and no session can ever be attributed
      // back to it — the bug acceptGeneration now fixes — so the answer is
      // reported rather than assumed. `other_active_assignments` above zero
      // means the trainer has more than one programme to choose between; the
      // session log still picks the one scheduled for the day.
      assigned: out.assigned,
      assignment_id: out.assignment_id,
      // How many earlier programmes this save retired so the new one is the
      // client's current block. Non-zero is normal; the UI says so instead of
      // leaving the trainer to wonder where the old plan went.
      retired_assignments: out.retired_assignments,
      other_active_assignments: out.other_active_assignments,
      screening_warnings: out.screening_warnings,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/plans', auth, requireTrainer, async (req, res, next) => {
  const d = req.body;
  if (!d.name?.trim())
    return res.status(400).json({ error: 'Plan name required' });

  // A generation id names ONE client's proposal, and this endpoint does not
  // know which client the plan will be assigned to — assignment is a separate
  // call made later. Stamping the ledger here could file client A's proposal
  // as accepted by client B's plan, which silently poisons the trainer-edit
  // signal the ledger exists to measure. The atomic path knows the client and
  // writes the plan, assignment and stamp together: POST /plans/from-generation.
  if (d.generation_id) {
    return res.status(400).json({
      error: 'generation_id is not accepted here — save an AI proposal with POST /api/workouts/plans/from-generation',
      code: 'USE_FROM_GENERATION',
    });
  }
  const badShape = shapeError(d);
  if (badShape) return res.status(400).json({ error: badShape });
  const badCardio = nestedCardioErrors(d.exercises);
  if (badCardio) {
    return res.status(400).json({
      error: 'Invalid cardio prescription',
      details: badCardio.errors,
      exercise_index: badCardio.index,
    });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Validate every exercise before writing anything. The id is
    // client-supplied: a row from another studio, or an archived movement,
    // is a 404 here exactly as it is on the granular add. Doing it inside the
    // transaction also means a bad id halfway down the list leaves no
    // half-built plan behind.
    if (Array.isArray(d.exercises)) {
      for (const ex of d.exercises) {
        if (!(await findVisibleExercise(ex.exercise_id, orgIdOf(req), client))) {
          await client.query('ROLLBACK');
          return res.status(404).json({ error: 'Exercise not found' });
        }
      }
    }

    const id = randomUUID();
    const { rows } = await client.query(`
      INSERT INTO workout_plans (id, name, description, goal, difficulty,
        duration_weeks, sessions_per_week, is_template, created_by, organization_id,
        warmup_protocol, mobility_protocol, cooldown_protocol,
        periodization_model, split_name, block_phases,
        deload_every_weeks, deload_intensity_pct)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING *`,
      [id, d.name.trim(), d.description || null, classifyGoal(d.goal) || 'general_fitness',
       d.difficulty || 'beginner', parseInt(d.duration_weeks) || 4,
       // is_template is TRUE only when asked for. Absent used to mean TRUE, and
       // the New programme sheet never sent it — so every client programme a
       // studio wrote was stored as a template (migration 219 has the count).
       parseInt(d.sessions_per_week) || 3, d.is_template === true, req.user.id,
       // Stamps the owning studio (migration 106). NULL only for a platform
       // operator authoring a template that every studio should see — the same
       // meaning the seeded rows carry.
       orgIdOf(req),
       protocolJson(d.warmup_protocol ?? d.warm_up),
       protocolJson(d.mobility_protocol ?? d.mobility),
       protocolJson(d.cooldown_protocol ?? d.cool_down),
       d.periodization_model === 'powerlifting_block' ? 'powerlifting_block' : null,
       d.split_name || null,
       Array.isArray(d.block_phases) && d.block_phases.length ? JSON.stringify(d.block_phases) : null,
       num(d.deload_every_weeks), num(d.deload_intensity_pct)]
    );

    // Add exercises if provided
    if (Array.isArray(d.exercises)) {
      for (const ex of d.exercises) {
        await client.query(`
          INSERT INTO workout_exercises (id, workout_plan_id, exercise_id, day_of_week,
            week_number, sort_order, sets, reps, rest_seconds, notes,
            target_weight, tempo, rpe, rir, warmup_sets, superset_group,
            alternatives, cues, config)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
          [randomUUID(), id, ex.exercise_id, num(ex.day_of_week, 1),
           num(ex.week_number, 1), num(ex.sort_order, 0), num(ex.sets, 3), num(ex.reps, 12),
           num(ex.rest_seconds, 60), ex.notes || null, ...exerciseParams(ex)]
        );
      }
    }

    await client.query('COMMIT');
    res.status(201).json({ message: 'Workout plan created', plan: rows[0] });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.message?.includes('does not exist')) return res.status(400).json({ error: 'Tables not ready. Run migrations.' });
    next(err);
  } finally {
    client.release();
  }
});

// PUT /api/workouts/plans/:id
//
// Whole-plan replace. Kept exactly as it was for the clients that already use
// it, but note what it does: if `exercises` is present it deletes EVERY row for
// the plan and re-inserts, minting new ids. That is why the builder does not
// autosave through here — a save of one day would delete the other six, and
// every save would invalidate the ids the UI is dragging. Use the granular
// endpoints below for incremental edits.
router.put('/plans/:id', auth, requireTrainer, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const d = req.body;
    const badShape = shapeError(d);
    if (badShape) return res.status(400).json({ error: badShape });
    const badCardio = nestedCardioErrors(d.exercises);
    if (badCardio) {
      return res.status(400).json({
        error: 'Invalid cardio prescription',
        details: badCardio.errors,
        exercise_index: badCardio.index,
      });
    }
    await client.query('BEGIN');

    const existing = await loadEditablePlan(req, req.params.id, client);
    if (!existing) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Workout plan not found' }); }

    // Whole-plan replace deletes every row before re-inserting, so a bad
    // exercise id has to be caught before the DELETE. Otherwise the plan is
    // emptied and the replacement is refused, all inside the same
    // transaction — a rollback would save it, but there is no reason to do
    // the destructive work first.
    if (Array.isArray(d.exercises)) {
      for (const ex of d.exercises) {
        if (!(await findVisibleExercise(ex.exercise_id, orgIdOf(req), client))) {
          await client.query('ROLLBACK');
          return res.status(404).json({ error: 'Exercise not found' });
        }
      }
    }

    const { rows } = await client.query(`
      UPDATE workout_plans SET
        name = COALESCE($1, name),
        description = COALESCE($2, description),
        goal = COALESCE($3, goal),
        difficulty = COALESCE($4, difficulty),
        duration_weeks = COALESCE($5, duration_weeks),
        sessions_per_week = COALESCE($6, sessions_per_week),
        progression_type = COALESCE($8, progression_type),
        -- Not COALESCE: clearing the amount is a real edit, and the pair moves
        -- together. When a type is sent, the amount sent with it wins —
        -- including null, which the CHECK then rejects unless the type is
        -- 'none'. That is the point: a rule with no amount cannot be stored.
        progression_amount = CASE WHEN $8::text IS NULL THEN progression_amount ELSE $9 END,
        progression_every_weeks = COALESCE($10, progression_every_weeks),
        warmup_protocol = COALESCE($11::jsonb, warmup_protocol),
        mobility_protocol = COALESCE($12::jsonb, mobility_protocol),
        cooldown_protocol = COALESCE($13::jsonb, cooldown_protocol),
        periodization_model = COALESCE($14, periodization_model),
        split_name = COALESCE($15, split_name),
        block_phases = COALESCE($16::jsonb, block_phases),
        -- Not COALESCE: turning an automatic deload off is a real edit, and
        -- NULL is how it is off. The flag says the caller sent the field at
        -- all, so a rename cannot silently clear the cadence.
        deload_every_weeks = CASE WHEN $19::boolean THEN $17 ELSE deload_every_weeks END,
        deload_intensity_pct = CASE WHEN $19::boolean THEN $18 ELSE deload_intensity_pct END,
        updated_at = NOW()
      WHERE id = $7 RETURNING *`,
      [d.name || null, d.description ?? null, d.goal ? classifyGoal(d.goal) : null, d.difficulty || null,
       d.duration_weeks ? parseInt(d.duration_weeks) : null,
       d.sessions_per_week ? parseInt(d.sessions_per_week) : null, req.params.id,
       d.progression_type || null,
       d.progression_amount === undefined || d.progression_amount === null || d.progression_amount === ''
         ? null : Number(d.progression_amount),
       d.progression_every_weeks ? parseInt(d.progression_every_weeks) : null,
       protocolJson(d.warmup_protocol ?? d.warm_up),
       protocolJson(d.mobility_protocol ?? d.mobility),
       protocolJson(d.cooldown_protocol ?? d.cool_down),
       d.periodization_model === 'powerlifting_block' ? 'powerlifting_block' : null,
       d.split_name || null,
       Array.isArray(d.block_phases) && d.block_phases.length ? JSON.stringify(d.block_phases) : null,
       num(d.deload_every_weeks), num(d.deload_intensity_pct),
       Object.prototype.hasOwnProperty.call(d, 'deload_every_weeks')]
    );

    if (Array.isArray(d.exercises)) {
      await client.query('DELETE FROM workout_exercises WHERE workout_plan_id = $1', [req.params.id]);
      for (const ex of d.exercises) {
        await client.query(`
          INSERT INTO workout_exercises (id, workout_plan_id, exercise_id, day_of_week,
            week_number, sort_order, sets, reps, rest_seconds, notes,
            target_weight, tempo, rpe, rir, warmup_sets, superset_group,
            alternatives, cues, config)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`,
          [randomUUID(), req.params.id, ex.exercise_id, num(ex.day_of_week, 1),
           num(ex.week_number, 1), num(ex.sort_order, 0), num(ex.sets, 3), num(ex.reps, 12),
           num(ex.rest_seconds, 60), ex.notes || null, ...exerciseParams(ex)]
        );
      }
    }

    // A programme that got longer or shorter moves the end date of every
    // client currently running it — see syncAssignmentEnds for which rows.
    if (d.duration_weeks && Number(existing.duration_weeks) !== Number(rows[0].duration_weeks)) {
      await syncAssignmentEnds(client, req.params.id, existing.duration_weeks, rows[0].duration_weeks, orgIdOf(req));
    }

    await client.query('COMMIT');
    res.json({ message: 'Plan updated', plan: rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    next(err);
  } finally {
    client.release();
  }
});

// ─── VERSION SNAPSHOTS ────────────────────────────────────────
//
// What is at risk here is the PRESCRIPTION, not the history. What a client
// actually did is in workout_sessions and workout_sets, recorded independently
// and unaffected by any edit. What an edit destroys is what the plan SAID —
// the March programme, once April's numbers are typed over it.
//
// So a snapshot ARCHIVES the current state and leaves the live plan alone:
// same id, same assignments, same clients. The alternative — minting a new
// plan and repointing assignments — would move every client on a shared
// template at once, which is not what "keep a copy of what I had" means.
//
// Not automatic. The builder autosaves on every field blur, so versioning on
// write would mint a snapshot per keystroke. This is the deliberate action.

// POST /api/workouts/plans/:id/versions — freeze the current state as history.
router.post('/plans/:id/versions', auth, requireTrainer, async (req, res, next) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const plan = await loadEditablePlan(req, req.params.id, client);
    if (!plan) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Workout plan not found' }); }
    // Snapshotting a snapshot would build a chain nothing can render and
    // nothing asked for. A snapshot's parent is always the live plan.
    if (plan.parent_plan_id) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'This is already an archived version' });
    }

    const snapshotId = randomUUID();
    // is_active = false and is_template = false keep it out of every list: an
    // archived version is history to read, never a plan to assign.
    await client.query(
      `INSERT INTO workout_plans (
         id, name, description, goal, difficulty, duration_weeks, sessions_per_week,
         is_template, is_active, created_by, organization_id,
         progression_type, progression_amount, progression_every_weeks,
         warmup_protocol, mobility_protocol, cooldown_protocol,
         periodization_model, split_name, block_phases,
         deload_every_weeks, deload_intensity_pct,
         version, parent_plan_id)
       SELECT $1, name, description, goal, difficulty, duration_weeks, sessions_per_week,
              false, false, $2, organization_id,
              progression_type, progression_amount, progression_every_weeks,
              warmup_protocol, mobility_protocol, cooldown_protocol,
              periodization_model, split_name, block_phases,
              deload_every_weeks, deload_intensity_pct,
              version, id
         FROM workout_plans WHERE id = $3`,
      [snapshotId, req.user.id, req.params.id]
    );

    // INSERT ... SELECT rather than a read-then-loop: the copy is one
    // statement inside the same transaction, so a concurrent edit cannot land
    // between reading an exercise and writing it.
    const { rowCount } = await client.query(
      `INSERT INTO workout_exercises (
         id, workout_plan_id, exercise_id, day_of_week, week_number, sort_order,
         sets, reps, rest_seconds, notes,
         target_weight, tempo, rpe, rir, warmup_sets, superset_group,
         alternatives, cues, config)
       SELECT gen_random_uuid()::text, $1, exercise_id, day_of_week, week_number, sort_order,
              sets, reps, rest_seconds, notes,
              target_weight, tempo, rpe, rir, warmup_sets, superset_group,
              alternatives, cues, config
         FROM workout_exercises WHERE workout_plan_id = $2`,
      [snapshotId, req.params.id]
    );

    // The LIVE plan moves forward. The snapshot keeps the number it was.
    const { rows } = await client.query(
      'UPDATE workout_plans SET version = version + 1, updated_at = NOW() WHERE id = $1 RETURNING *',
      [req.params.id]
    );

    await client.query('COMMIT');
    res.status(201).json({
      message: `Saved version ${plan.version}`,
      plan: rows[0],
      snapshot: { id: snapshotId, version: plan.version, exercise_count: rowCount },
    });
  } catch (err) {
    await client.query('ROLLBACK');
    next(err);
  } finally {
    client.release();
  }
});

// GET /api/workouts/plans/:id/versions — the archived states, newest first.
router.get('/plans/:id/versions', auth, requireTrainer, async (req, res, next) => {
  try {
    // Scoped through the PARENT, so a caller who cannot read the plan cannot
    // read its history either — the snapshots carry the same organization_id,
    // but checking the parent means one rule to keep right instead of two.
    const tenant = planReadFilter(req, 2);
    const { rows: parent } = await pool.query(
      `SELECT wp.id FROM workout_plans wp
        WHERE wp.id = $1 AND wp.deleted_at IS NULL
        ${tenant.sql ? `AND ${tenant.sql}` : ''}`,
      [req.params.id, ...tenant.params]
    );
    if (!parent[0]) return res.status(404).json({ error: 'Workout plan not found' });

    const { rows } = await pool.query(
      `SELECT wp.id, wp.version, wp.created_at, wp.progression_type,
              wp.progression_amount, wp.progression_every_weeks, wp.duration_weeks,
              u.name AS created_by_name,
              (SELECT COUNT(*) FROM workout_exercises we WHERE we.workout_plan_id = wp.id)::int AS exercise_count
         FROM workout_plans wp
         LEFT JOIN users u ON u.id = wp.created_by
        WHERE wp.parent_plan_id = $1 AND wp.deleted_at IS NULL
        ORDER BY wp.version DESC`,
      [req.params.id]
    );
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

// GET /api/workouts/plans/:id/versions/:versionId — read one archived state.
//
// The list has always been readable; without this a trainer could see that a
// version existed but not what it said. Scoped through the parent exactly like
// the list, so a snapshot id from another studio is a 404.
router.get('/plans/:id/versions/:versionId', auth, requireTrainer, async (req, res, next) => {
  try {
    const tenant = planReadFilter(req, 2);
    const { rows: parent } = await pool.query(
      `SELECT wp.id FROM workout_plans wp
        WHERE wp.id = $1 AND wp.deleted_at IS NULL
        ${tenant.sql ? `AND ${tenant.sql}` : ''}`,
      [req.params.id, ...tenant.params]
    );
    if (!parent[0]) return res.status(404).json({ error: 'Workout plan not found' });

    const { rows } = await pool.query(
      `SELECT wp.* FROM workout_plans wp
        WHERE wp.id = $2 AND wp.parent_plan_id = $1 AND wp.deleted_at IS NULL`,
      [req.params.id, req.params.versionId]
    );
    const snapshot = rows[0];
    if (!snapshot) return res.status(404).json({ error: 'Version not found' });

    const { rows: exercises } = await pool.query(
      `SELECT ${EXERCISE_SELECT}
         FROM workout_exercises we
         LEFT JOIN exercises e ON e.id = we.exercise_id
        WHERE we.workout_plan_id = $1
        ORDER BY we.day_of_week, we.sort_order`,
      [snapshot.id]
    );

    res.json({ ...snapshot, week: 1, exercises });
  } catch (err) {
    next(err);
  }
});

// POST /api/workouts/plans/:id/versions/:versionId/restore — put an archived
// prescription back on the live plan.
//
// The live plan keeps its id, assignments and clients. Only the prescription
// moves: header fields that describe the block and the exercise rows. Name,
// visibility, creator and organization are deliberately left alone — restore
// is "make the programme say this again", not "undo the plan's identity".
router.post('/plans/:id/versions/:versionId/restore', auth, requireTrainer, async (req, res, next) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const live = await loadEditablePlan(req, req.params.id, client);
    if (!live || live.parent_plan_id) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Workout plan not found' });
    }

    const { rows: snapRows } = await client.query(
      `SELECT * FROM workout_plans
        WHERE id = $1 AND parent_plan_id = $2 AND deleted_at IS NULL`,
      [req.params.versionId, req.params.id]
    );
    const snapshot = snapRows[0];
    if (!snapshot) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Version not found' });
    }

    // Replace the whole prescription in one transaction. A half-restored plan
    // would mix two blocks and is worse than either.
    await client.query('DELETE FROM workout_exercises WHERE workout_plan_id = $1', [req.params.id]);
    await client.query(
      `INSERT INTO workout_exercises (
         id, workout_plan_id, exercise_id, day_of_week, week_number, sort_order,
         sets, reps, rest_seconds, notes,
         target_weight, tempo, rpe, rir, warmup_sets, superset_group,
         alternatives, cues, config)
       SELECT gen_random_uuid()::text, $1, exercise_id, day_of_week, week_number, sort_order,
              sets, reps, rest_seconds, notes,
              target_weight, tempo, rpe, rir, warmup_sets, superset_group,
              alternatives, cues, config
         FROM workout_exercises WHERE workout_plan_id = $2`,
      [req.params.id, snapshot.id]
    );

    const { rows } = await client.query(
      `UPDATE workout_plans SET
         description = $2,
         goal = $3,
         difficulty = $4,
         duration_weeks = $5,
         sessions_per_week = $6,
         progression_type = $7,
         progression_amount = $8,
         progression_every_weeks = $9,
         warmup_protocol = $10::jsonb,
         mobility_protocol = $11::jsonb,
         cooldown_protocol = $12::jsonb,
         periodization_model = $13,
         split_name = $14,
         block_phases = $15::jsonb,
         deload_every_weeks = $16,
         deload_intensity_pct = $17,
         version = version + 1,
         updated_at = NOW()
       WHERE id = $1 RETURNING *`,
      [
        req.params.id, snapshot.description, snapshot.goal, snapshot.difficulty,
        snapshot.duration_weeks, snapshot.sessions_per_week,
        snapshot.progression_type, snapshot.progression_amount, snapshot.progression_every_weeks,
        snapshot.warmup_protocol, snapshot.mobility_protocol, snapshot.cooldown_protocol,
        snapshot.periodization_model, snapshot.split_name, snapshot.block_phases,
        snapshot.deload_every_weeks, snapshot.deload_intensity_pct,
      ]
    );

    if (Number(live.duration_weeks) !== Number(rows[0].duration_weeks)) {
      await syncAssignmentEnds(client, req.params.id, live.duration_weeks, rows[0].duration_weeks, orgIdOf(req));
    }

    await client.query('COMMIT');
    res.json({ message: `Restored version ${snapshot.version}`, plan: rows[0] });
  } catch (err) {
    await client.query('ROLLBACK');
    next(err);
  } finally {
    client.release();
  }
});

// ─── PLANNED EXERCISES: granular, id-stable edits ─────────────
//
// These exist so the builder can autosave. Each one touches exactly the rows it
// names, so editing Monday cannot disturb Tuesday, and an exercise keeps its id
// for its whole life — which is what makes drag-reorder and per-card state
// possible at all.

// POST /api/workouts/plans/:id/exercises — append one exercise to a day
router.post('/plans/:id/exercises', auth, requireTrainer, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const plan = await loadEditablePlan(req, req.params.id, client);
    if (!plan) return res.status(404).json({ error: 'Workout plan not found' });

    const ex = req.body;
    if (!ex.exercise_id) return res.status(400).json({ error: 'exercise_id required' });
    // The id is client-supplied: it must name an exercise this studio can see,
    // not merely one that exists. Archived and other tenants' rows are both a
    // 404 here, because neither is programable by this caller.
    if (!(await findVisibleExercise(ex.exercise_id, orgIdOf(req), client))) {
      return res.status(404).json({ error: 'Exercise not found' });
    }
    const configErrors = cardioConfigErrors(ex.config);
    if (configErrors) {
      return res.status(400).json({ error: 'Invalid cardio prescription', details: configErrors });
    }
    const day = num(ex.day_of_week, 1);
    // Adding to a computed week has to write that week out first. Otherwise
    // the row lands in week 1 and appears in every week — the trainer adds a
    // movement to week 6 and finds it in week 1's Monday.
    const week = weekParam(ex.week_number ?? req.query.week);

    await client.query('BEGIN');
    await lockPlan(client, req.params.id);
    await materialiseWeek(client, req.params.id, plan, day, week);

    // Append: one past the current last slot for that day and week. Computed
    // in SQL so two trainers adding at once cannot both claim the same
    // sort_order.
    const { rows } = await client.query(`
      INSERT INTO workout_exercises (id, workout_plan_id, exercise_id, day_of_week,
        week_number, sort_order, sets, reps, rest_seconds, notes,
        target_weight, tempo, rpe, rir, warmup_sets, superset_group,
        alternatives, cues, config)
      VALUES ($1,$2,$3,$4,$18,
        COALESCE((SELECT MAX(sort_order) + 1 FROM workout_exercises
                   WHERE workout_plan_id = $2 AND day_of_week = $4 AND week_number = $18), 0),
        $5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
      RETURNING id`,
      [randomUUID(), req.params.id, ex.exercise_id, day,
       num(ex.sets, 3), num(ex.reps, 12), num(ex.rest_seconds, 60), ex.notes || null,
       ...exerciseParams(ex), week]
    );
    await client.query('COMMIT');

    // Re-read through the same projection every other endpoint uses, so the
    // card the UI renders from this response is identical to the one it would
    // get from a reload.
    const { rows: full } = await client.query(
      `SELECT ${EXERCISE_SELECT} FROM workout_exercises we
         LEFT JOIN exercises e ON e.id = we.exercise_id WHERE we.id = $1`,
      [rows[0].id]
    );
    res.status(201).json({ message: 'Exercise added', exercise: full[0] });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    next(err);
  } finally {
    client.release();
  }
});

// PATCH /api/workouts/plans/:id/exercises/:rowId — edit fields in place
router.patch('/plans/:id/exercises/:rowId', auth, requireTrainer, async (req, res, next) => {
  const client = await pool.connect();
  try {
    // Whitelist. A blind loop over req.body would let a caller rewrite id,
    // workout_plan_id or created_at — the same reason the billing settings
    // endpoint enumerates its fields.
    if ('config' in req.body) {
      const configErrors = cardioConfigErrors(req.body.config);
      if (configErrors) {
        return res.status(400).json({ error: 'Invalid cardio prescription', details: configErrors });
      }
    }
    const EDITABLE = {
      exercise_id: (v) => v,
      day_of_week: (v) => num(v),
      sort_order: (v) => num(v),
      sets: (v) => num(v),
      reps: (v) => num(v),
      rest_seconds: (v) => num(v),
      notes: (v) => v ?? null,
      target_weight: (v) => num(v),
      tempo: (v) => v ?? null,
      rpe: (v) => num(v),
      rir: (v) => num(v),
      warmup_sets: (v) => num(v),
      superset_group: (v) => v ?? null,
      alternatives: (v) => (v == null ? null : JSON.stringify(v)),
      cues: (v) => (v == null ? null : JSON.stringify(v)),
      config: (v) => (v == null ? null : JSON.stringify(v)),
    };

    const sets = [];
    const values = [];
    for (const [key, coerce] of Object.entries(EDITABLE)) {
      // `in` rather than a truthiness test: clearing a field to null and
      // setting a number to 0 are both legitimate edits.
      if (key in req.body) {
        values.push(coerce(req.body[key]));
        sets.push(`${key} = $${values.length + 2}`);
      }
    }
    if (!sets.length) return res.status(400).json({ error: 'No editable fields supplied' });

    // The week being edited. Editing a computed week writes it out first, and
    // the edit lands on the new row rather than on the one the client named —
    // which is week 1's, and rewriting that would move every week at once.
    const week = weekParam(req.body.week_number ?? req.query.week);

    // BEGIN first: pool.connect() scopes app.org_id to the transaction, so a
    // plan read before this sees no rows once the API runs as app_tenant.
    await client.query('BEGIN');
    const plan = await loadEditablePlan(req, req.params.id, client);
    if (!plan) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Workout plan not found' });
    }
    // Changing which exercise a row points at is the same trust boundary as
    // adding one: the new id must be visible to this studio.
    if ('exercise_id' in req.body
      && !(await findVisibleExercise(req.body.exercise_id, orgIdOf(req), client))) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Exercise not found' });
    }
    await lockPlan(client, req.params.id);

    let targetId = req.params.rowId;
    if (week > 1) {
      const { rows: found } = await client.query(
        'SELECT day_of_week FROM workout_exercises WHERE id = $1 AND workout_plan_id = $2',
        [req.params.rowId, req.params.id]
      );
      if (!found[0]) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Exercise not found in this plan' });
      }
      await materialiseWeek(client, req.params.id, plan, found[0].day_of_week, week);
      const target = await rowForWeek(client, req.params.id, req.params.rowId, week);
      if (!target) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Exercise not found in this week' });
      }
      targetId = target.id;
    }

    const { rows } = await client.query(
      `UPDATE workout_exercises SET ${sets.join(', ')}
        WHERE id = $1 AND workout_plan_id = $2 RETURNING id`,
      [targetId, req.params.id, ...values]
    );
    if (!rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Exercise not found in this plan' });
    }

    // Read the saved row before COMMIT: after it the transaction-local
    // app.org_id is gone and RLS would hide the row again.
    const { rows: full } = await client.query(
      `SELECT ${EXERCISE_SELECT} FROM workout_exercises we
         LEFT JOIN exercises e ON e.id = we.exercise_id WHERE we.id = $1`,
      [targetId]
    );
    await client.query('COMMIT');
    res.json({ message: 'Exercise updated', exercise: full[0] });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    next(err);
  } finally {
    client.release();
  }
});

// DELETE /api/workouts/plans/:id/exercises/:rowId
router.delete('/plans/:id/exercises/:rowId', auth, requireTrainer, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const plan = await loadEditablePlan(req, req.params.id, client);
    if (!plan) return res.status(404).json({ error: 'Workout plan not found' });

    // Removing a movement from week 6 removes it from week 6 onwards, not from
    // the whole programme. So the week is written out first and the deletion
    // happens there; weeks 1-5 keep the exercise.
    const week = weekParam(req.query.week ?? req.body?.week_number);

    await client.query('BEGIN');
    await lockPlan(client, req.params.id);

    let targetId = req.params.rowId;
    if (week > 1) {
      const { rows: found } = await client.query(
        'SELECT day_of_week FROM workout_exercises WHERE id = $1 AND workout_plan_id = $2',
        [req.params.rowId, req.params.id]
      );
      if (!found[0]) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Exercise not found in this plan' });
      }
      await materialiseWeek(client, req.params.id, plan, found[0].day_of_week, week);
      const target = await rowForWeek(client, req.params.id, req.params.rowId, week);
      if (!target) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Exercise not found in this week' });
      }
      targetId = target.id;
    }

    // A hard delete: a planned exercise is an editing artefact, not a record of
    // anything that happened. What the client actually performed lives in
    // workout_sessions and is untouched by this.
    const { rows } = await client.query(
      'DELETE FROM workout_exercises WHERE id = $1 AND workout_plan_id = $2 RETURNING id',
      [targetId, req.params.id]
    );
    if (!rows[0]) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Exercise not found in this plan' });
    }
    await client.query('COMMIT');
    res.json({ message: 'Exercise removed' });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    next(err);
  } finally {
    client.release();
  }
});

// DELETE /api/workouts/plans/:id/weeks/:week — put an edited week back on the rule
//
// The way out of an edit. Deleting a week's own rows makes it computed again,
// so it goes back to following the nearest earlier anchor — and so do the
// weeks after it, unless they have edits of their own.
router.delete('/plans/:id/weeks/:week', auth, requireTrainer, async (req, res, next) => {
  try {
    const plan = await loadEditablePlan(req, req.params.id);
    if (!plan) return res.status(404).json({ error: 'Workout plan not found' });

    const week = weekParam(req.params.week);
    // Week 1 is the programme itself, not an edit of it. Deleting its rows
    // here would empty the plan through an endpoint named "reset a week".
    if (week <= 1) return res.status(400).json({ error: 'Week 1 is the programme itself and cannot be reset' });

    const { rowCount } = await pool.query(
      'DELETE FROM workout_exercises WHERE workout_plan_id = $1 AND week_number = $2',
      [req.params.id, week]
    );
    res.json({ message: 'Week reset to the progression rule', week, removed: rowCount });
  } catch (err) {
    next(err);
  }
});

// PUT /api/workouts/plans/:id/days/:day/order — reorder one day, ids preserved
router.put('/plans/:id/days/:day/order', auth, requireTrainer, async (req, res, next) => {
  const client = await pool.connect();
  try {
    const plan = await loadEditablePlan(req, req.params.id, client);
    if (!plan) return res.status(404).json({ error: 'Workout plan not found' });

    const ids = req.body?.exercise_ids;
    if (!Array.isArray(ids) || !ids.length) {
      return res.status(400).json({ error: 'exercise_ids array required' });
    }

    const day = num(req.params.day);
    if (day === null) return res.status(400).json({ error: 'Invalid day' });
    // Reordering week 6's Monday reorders week 6 onwards. Weeks 1-5 keep the
    // order they had, so the week has to be real before anything moves.
    const week = weekParam(req.query.week ?? req.body?.week_number);

    await client.query('BEGIN');
    await lockPlan(client, req.params.id);
    await materialiseWeek(client, req.params.id, plan, day, week);

    // Every id must already belong to this plan, this day AND this week.
    // Without the check, a caller could pass an id from another day — or
    // another week, or another plan — and the UPDATE would silently move it
    // here. After materialising, the ids the client is holding are the
    // anchor's, so they are mapped to this week's rows first.
    const { rows: owned } = await client.query(
      `SELECT id FROM workout_exercises
        WHERE workout_plan_id = $1 AND day_of_week = $2 AND week_number = $3`,
      [req.params.id, day, week]
    );
    const ownedIds = new Set(owned.map((r) => r.id));
    const mapped = [];
    for (const id of ids) {
      if (ownedIds.has(id)) { mapped.push(id); continue; }
      const target = week > 1 ? await rowForWeek(client, req.params.id, id, week) : null;
      if (target) mapped.push(target.id);
    }
    if (mapped.length !== ownedIds.size || new Set(mapped).size !== ownedIds.size) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: 'exercise_ids must list exactly the exercises already on this day',
      });
    }

    // Single statement rather than a loop: the whole reorder lands at once, so
    // there is no window in which two rows share a sort_order.
    await client.query(
      `UPDATE workout_exercises AS we
          SET sort_order = v.ord
         FROM (SELECT unnest($1::text[]) AS id,
                      generate_series(0, array_length($1::text[], 1) - 1) AS ord) AS v
        WHERE we.id = v.id AND we.workout_plan_id = $2`,
      [mapped, req.params.id]
    );

    await client.query('COMMIT');
    res.json({ message: 'Order updated', count: mapped.length, week });
  } catch (err) {
    await client.query('ROLLBACK');
    next(err);
  } finally {
    client.release();
  }
});

// DELETE /api/workouts/plans/:id
// POST /api/workouts/plans/:id/archive — hide a programme from the library
// without ending the clients running it. Delete is the destructive action;
// archive is the reversible one.
router.post('/plans/:id/archive', auth, requireTrainer, async (req, res, next) => {
  try {
    const plan = await loadEditablePlan(req, req.params.id);
    if (!plan || plan.parent_plan_id) {
      return res.status(404).json({ error: 'Workout plan not found' });
    }
    await pool.query(
      `UPDATE workout_plans SET is_active = false, updated_at = NOW() WHERE id = $1`,
      [req.params.id]
    );
    res.json({ message: 'Workout plan archived' });
  } catch (err) {
    next(err);
  }
});

// POST /api/workouts/plans/:id/unarchive — put it back in the library.
router.post('/plans/:id/unarchive', auth, requireTrainer, async (req, res, next) => {
  try {
    const plan = await loadEditablePlan(req, req.params.id);
    if (!plan || plan.parent_plan_id) {
      return res.status(404).json({ error: 'Workout plan not found' });
    }
    await pool.query(
      `UPDATE workout_plans SET is_active = true, updated_at = NOW() WHERE id = $1`,
      [req.params.id]
    );
    res.json({ message: 'Workout plan restored' });
  } catch (err) {
    next(err);
  }
});

router.delete('/plans/:id', auth, requireTrainer, async (req, res, next) => {
  try {
    const plan = await loadEditablePlan(req, req.params.id);
    if (!plan) return res.status(404).json({ error: 'Workout plan not found' });

    // One statement: delete the plan AND end every live assignment of it.
    // Deleting only the plan left its assignments 'active' — the trainer's
    // client screen kept counting programmes the member could no longer see
    // (the member app joins on live plans), and 38 such rows had built up.
    // 'cancelled' rather than 'completed': the client did not finish it.
    const { rows } = await pool.query(
      `WITH p AS (
         UPDATE workout_plans SET deleted_at = NOW(), is_active = false
          WHERE id = $1 AND deleted_at IS NULL
          RETURNING id
       ), a AS (
         UPDATE workout_assignments SET status = 'cancelled', updated_at = NOW()
          WHERE workout_plan_id IN (SELECT id FROM p) AND status IN ('active', 'paused')
       )
       SELECT id FROM p`,
      [req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: 'Workout plan not found' });
    res.json({ message: 'Workout plan deleted' });
  } catch (err) {
    next(err);
  }
});
// ─── WORKOUT ASSIGNMENTS ──────────────────────────────────────

// GET /api/workouts/assignments?client_id=&status=
// requireTrainer. Same shape as GET /assignments/:id below: the org filter
// bounds the studio, not the client, and client_id comes from the query — so a
// member could list any other client's assignments and progress.
router.get('/assignments', auth, requireTrainer, async (req, res, next) => {
  try {
    const { client_id, status } = req.query;
    if (!client_id) return res.status(400).json({ error: 'client_id required' });
    const conds = ['wa.client_id = $1'];
    const params = [client_id];
    let p = 2;
    if (status) { conds.push(`wa.status = $${p++}`); params.push(status); }
    const scope = tenantScope(req);
    conds.push(`wa.organization_id = $${p++}`); params.push(scope.orgId);

    const { rows } = await pool.query(`
      SELECT wa.*, wp.name AS plan_name, wp.goal AS plan_goal,
             wp.duration_weeks, wp.sessions_per_week
        FROM workout_assignments wa
        JOIN workout_plans wp ON wp.id = wa.workout_plan_id
       WHERE ${conds.join(' AND ')}
       ORDER BY wa.created_at DESC`,
      params
    );
    // Which week each programme is on, from the same arithmetic the session
    // engine and the member app use. Screens that show a week's prescription
    // ask the plan API for `?week=`, and they must not work the number out
    // themselves: a second implementation of "what week is this client on"
    // drifts, and the trainer ends up editing a different week than the one
    // the member is training.
    const today = studioToday();
    res.json(rows.map((a) => ({
      ...a,
      current_week: programmeWeek(a.start_date, today, a.duration_weeks),
    })));
  } catch (err) {
    if (err.message?.includes('does not exist')) return res.json([]);
    next(err);
  }
});

// GET /api/workouts/assignments/:id — single assignment + its plan's full
// prescribed exercises (feeds "today's prescribed exercises" in the log).
// requireTrainer. tenantScope() below bounds the studio and says nothing about
// which client inside it, so `auth` alone let any member read any assignment
// in their studio by id — the plan, its goal and every exercise on it.
router.get('/assignments/:id', auth, requireTrainer, async (req, res, next) => {
  try {
    const scope = tenantScope(req);
    const guard = ' AND wa.organization_id = $2';
    const { rows: assignRows } = await pool.query(`
      SELECT wa.*, wp.name AS plan_name, wp.goal AS plan_goal,
             wp.duration_weeks, wp.sessions_per_week,
             wp.progression_type, wp.progression_amount, wp.progression_every_weeks,
             wp.periodization_model, wp.block_phases,
             wp.deload_every_weeks, wp.deload_intensity_pct
        FROM workout_assignments wa
        JOIN workout_plans wp ON wp.id = wa.workout_plan_id
       WHERE wa.id = $1${guard}`,
      [req.params.id, scope.orgId]
    );
    const assignment = assignRows[0];
    if (!assignment) return res.status(404).json({ error: 'Assignment not found' });

    const { rows: exercises } = await pool.query(
      `SELECT we.id, we.exercise_id, e.name, e.muscle_group, we.sets, we.reps,
              we.rest_seconds, we.day_of_week, we.week_number, we.sort_order,
              we.notes, we.target_weight, we.tempo, we.rpe, we.rir,
              we.warmup_sets, we.superset_group, we.config,
              e.prescription_mode_primary, e.exercise_type
         FROM workout_exercises we
         LEFT JOIN exercises e ON e.id = we.exercise_id
        WHERE we.workout_plan_id = $1
        ORDER BY we.day_of_week, we.sort_order`,
      [assignment.workout_plan_id]
    );

    // The week this assignment is on NOW, resolved the same way the member
    // app and the trainer's session resolve it. Returning the stored week-1
    // rows while labelling them with current_week made the two disagree.
    const week = programmeWeek(assignment.start_date, studioToday(), assignment.duration_weeks);
    const byDay = new Map();
    for (const ex of exercises) {
      const day = ex.day_of_week ?? 0;
      if (!byDay.has(day)) byDay.set(day, []);
      byDay.get(day).push(ex);
    }
    const resolved = [];
    for (const rows of byDay.values()) resolved.push(...resolveWeek(rows, assignment, week).exercises);
    resolved.sort((a, b) => (a.day_of_week ?? 0) - (b.day_of_week ?? 0)
      || (a.sort_order ?? 0) - (b.sort_order ?? 0));

    res.json({
      ...assignment,
      current_week: week,
      week,
      exercises: resolved,
    });
  } catch (err) {
    next(err);
  }
});

// POST /api/workouts/assign
router.post('/assign', auth, requireTrainer, async (req, res, next) => {
  try {
    const d = req.body;
    if (!d.workout_plan_id || !d.client_id)
      return res.status(400).json({ error: 'workout_plan_id and client_id required' });

    // Assigning is part of a trainer's job, so this is no longer admin-only.
    // Two things have to hold, and neither was checked before:
    //
    //   1. The plan must be one this caller can see — including a shared
    //      platform template, which is legitimate to assign even though it
    //      cannot be edited. planReadFilter, not loadEditablePlan, for exactly
    //      that reason.
    //   2. The client must be a live client of THIS studio. The upsert below
    //      is keyed on (plan, client) with no organization, and a shared
    //      platform template is assignable by every studio — so without this
    //      a studio could revive or rewrite another studio's assignment.
    const tenant = planReadFilter(req, 2);
    const { rows: planRows } = await pool.query(
      `SELECT wp.id, wp.duration_weeks FROM workout_plans wp
        WHERE wp.id = $1 AND wp.deleted_at IS NULL AND wp.is_active = TRUE
        ${tenant.sql ? `AND ${tenant.sql}` : ''}`,
      [d.workout_plan_id, ...tenant.params]
    );
    if (!planRows[0]) return res.status(404).json({ error: 'Workout plan not found' });

    const { rows: mine } = await pool.query(
      'SELECT 1 FROM pt_clients WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL',
      [d.client_id, orgIdOf(req)]
    );
    // 404, not 403: a 403 would confirm the client exists.
    if (!mine[0]) return res.status(404).json({ error: 'Client not found' });

    // Training eligibility — shared with plan acceptance, PT sessions and
    // Workout Log (src/lib/screeningGate.js). A plan may be given before
    // enrolment: a pending client who never enrolled (or is awaiting
    // activation) passes with complete screening. Booking and logging still
    // need the term. The PAR-Q + Informed Consent medical stops always apply;
    // missing paperwork on an enrolled client proceeds with warnings.
    const { blocked, warnings } = await checkTrainingEligibility(req, d.client_id, { action: 'assign_plan', allowUnenrolled: true });
    if (blocked) return res.status(blocked.status).json(blocked.body);

    // One live programme per client. Until this, assigning a new block left
    // the previous one `active` too, and every read that asked "which
    // programme is this client on" had to guess. The insert and the retirement
    // are one transaction: a retirement that lands without the new assignment
    // would leave the client with nothing.
    //
    // `keep_existing: true` is the deliberate escape hatch for a trainer who
    // really is running two blocks side by side. It is opt-in because the
    // accidental second assignment was the common case, not the exception.
    const client = await pool.connect();
    let rows;
    let retired = 0;
    try {
      await client.query('BEGIN');
      ({ rows } = await client.query(`
        INSERT INTO workout_assignments (id, workout_plan_id, client_id, trainer_id,
          start_date, end_date, status, notes, organization_id)
        -- The end date is the programme's own length unless the caller set one:
        -- start + weeks − 1 day. It was always NULL, so a 4-week plan stayed
        -- "active" — on the Today roster, linked by every logged session —
        -- for as long as nobody remembered to retire it.
        VALUES ($1,$2,$3,$4,$5,
                COALESCE($6::date, $5::date + ($10::int * 7 - 1)),
                $7,$8,$9)
        -- Keyed on (plan, client) since 197. It used to include status, which
        -- made status part of row identity: re-assigning a plan to a client
        -- whose row had been paused found no conflict and inserted a SECOND
        -- row, leaving one client holding two assignments for one plan. That is
        -- the condition that made a programme invisible on the dashboard (#127),
        -- so the key had to narrow before status could ever move.
        --
        -- Re-assigning therefore REVIVES the existing row rather than forking
        -- it: a client who lapsed and came back gets their programme, its
        -- progress and its notes, not a blank second copy.
        ON CONFLICT (workout_plan_id, client_id)
        DO UPDATE SET status = 'active', start_date = EXCLUDED.start_date,
          end_date = EXCLUDED.end_date,
          retired_at = NULL, retire_reason = NULL,
          organization_id = COALESCE(workout_assignments.organization_id, EXCLUDED.organization_id), updated_at = NOW()
        WHERE workout_assignments.organization_id IS NULL
           OR workout_assignments.organization_id = EXCLUDED.organization_id
        RETURNING *`,
        [randomUUID(), d.workout_plan_id, d.client_id, req.user.trainer_id || null,
         // The studio's today, not UTC's: before 05:30 in India that was
         // yesterday, and the programme's week 1 began a day early.
         d.start_date || studioToday(),
         d.end_date || null, 'active', d.notes || null, orgIdOf(req),
         Number(planRows[0].duration_weeks) || null]
      ));
      if (!rows[0]) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'Assignment belongs to another studio' });
      }
      if (d.keep_existing !== true) {
        ({ retired } = await retireOthers(client, {
          clientId: d.client_id,
          orgId: orgIdOf(req),
          exceptId: rows[0].id,
          reason: 'replaced',
        }));
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    res.status(201).json({
      message: 'Plan assigned',
      assignment: rows[0],
      retired_assignments: retired,
      screening_warnings: warnings,
    });
  } catch (err) {
    if (err.message?.includes('does not exist')) return res.status(400).json({ error: 'Tables not ready. Run migrations.' });
    next(err);
  }
});

// POST /api/workouts/assignments/:id/retire
//
// End a programme without deleting it. The row keeps its plan, dates, progress
// and notes; `retired_at` records when it stopped and `retire_reason` records
// why, which is the difference between "finished the block" and "replaced by
// the next one" that the history was previously unable to tell apart.
router.post('/assignments/:id/retire', auth, requireTrainer, async (req, res, next) => {
  try {
    const status = req.body?.status || 'completed';
    if (!['completed', 'cancelled', 'paused'].includes(status)) {
      return res.status(400).json({ error: 'status must be completed, cancelled or paused' });
    }
    const scope = tenantScope(req);
    const row = await retireAssignment(pool, {
      id: req.params.id,
      orgId: scope.orgId,
      status,
      reason: req.body?.reason || null,
    });
    if (!row) return res.status(404).json({ error: 'Assignment not found' });
    res.json({ message: 'Assignment retired', assignment: row });
  } catch (err) {
    next(err);
  }
});

// PATCH /api/workouts/assignments/:id
//
// Edit the lifecycle fields a trainer actually changes: dates, notes and
// status. Re-activating a programme makes it current again, so it retires the
// client's other live assignments unless `keep_existing` says otherwise —
// the same rule POST /assign applies, in the same transaction.
router.patch('/assignments/:id', auth, requireTrainer, async (req, res, next) => {
  const d = req.body || {};
  const allowed = ['active', 'completed', 'paused', 'cancelled'];
  if (d.status !== undefined && !allowed.includes(d.status)) {
    return res.status(400).json({ error: `status must be one of ${allowed.join(', ')}` });
  }
  const fields = ['status', 'start_date', 'end_date', 'notes'];
  if (!fields.some((k) => d[k] !== undefined)) {
    return res.status(400).json({ error: 'Nothing to update' });
  }

  const reactivating = d.status === 'active';
  const scope = tenantScope(req);
  const client = await pool.connect();
  let row;
  let retired = 0;
  try {
    await client.query('BEGIN');
    row = await patchAssignment(client, { id: req.params.id, orgId: scope.orgId, fields: d });
    if (!row) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Assignment not found' });
    }
    if (reactivating && d.keep_existing !== true) {
      ({ retired } = await retireOthers(client, {
        clientId: row.client_id,
        orgId: scope.orgId,
        exceptId: row.id,
        reason: 'replaced',
      }));
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    next(err);
    return;
  } finally {
    client.release();
  }
  res.json({ message: 'Assignment updated', assignment: row, retired_assignments: retired });
});

// PUT /api/workouts/assignments/:id/progress
// requireTrainer. Same org-not-role gap as the read above, but a WRITE: a member
// could set any other client's progress_pct, which is what the roster and the
// client's own portal display back as their completion.
router.put('/assignments/:id/progress', auth, requireTrainer, async (req, res, next) => {
  try {
    // progress_pct is derived, not typed. Migration 220 recomputes it from
    // completed sessions on every set and plan change; a value written here
    // used to survive until the next logged set and then silently revert.
    // The route stays for older clients, but it now asks the database for the
    // same number every other writer uses.
    const scope = tenantScope(req);
    // One statement: recompute the derived value, then return the row with
    // that value. Two statements put the adapter one over its SQL budget.
    const { rows } = await pool.query(
      `WITH recomputed AS (
         SELECT recompute_assignment_progress(wa.id) AS progress_pct
           FROM workout_assignments wa
          WHERE wa.id = $1 AND wa.organization_id = $2
       )
       SELECT wa.*, recomputed.progress_pct
         FROM workout_assignments wa
         CROSS JOIN recomputed
        WHERE wa.id = $1 AND wa.organization_id = $2`,
      [req.params.id, scope.orgId],
    );
    if (!rows[0]) return res.status(404).json({ error: 'Assignment not found' });
    res.json({ message: 'Progress recomputed', assignment: rows[0] });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
