'use strict';
// Archived plan snapshots, and the archive flag that hides a plan.
//
// A version is a workout_plans row whose parent_plan_id points at the live
// plan. The adapter decides who may ask; these queries own the rows.

const pool = require('../../db/pool');

const EXERCISE_SELECT = `
  we.id, we.exercise_id, e.name, e.muscle_group, e.video_url, e.gif_url,
  e.exercise_type, e.prescription_mode_primary, e.prescription_mode_allowed,
  e.movement_pattern, e.mechanic,
  we.day_of_week, we.week_number, we.sort_order, we.sets, we.reps, we.rest_seconds, we.notes,
  we.target_weight, we.tempo, we.rpe, we.rir, we.warmup_sets, we.superset_group,
  we.alternatives, we.cues, we.config`;

/**
 * The parent (tenant-scoped) and then the snapshot with its exercises.
 * Returns `{ missing: 'plan' | 'version' }` so the adapter can pick the 404.
 */
async function findVersion(planId, versionId, orgId) {
  // Shared platform templates (organization_id IS NULL) stay readable.
  const { rows: parent } = await pool.query(
    `SELECT wp.id FROM workout_plans wp
      WHERE wp.id = $1 AND wp.deleted_at IS NULL
        AND (wp.organization_id = $2 OR wp.organization_id IS NULL)`,
    [planId, orgId]
  );
  if (!parent[0]) return { missing: 'plan' };

  const { rows } = await pool.query(
    `SELECT wp.* FROM workout_plans wp
      WHERE wp.id = $2 AND wp.parent_plan_id = $1 AND wp.deleted_at IS NULL
        AND (wp.organization_id = $3 OR wp.organization_id IS NULL)`,
    [planId, versionId, orgId]
  );
  const snapshot = rows[0];
  if (!snapshot) return { missing: 'version' };

  const { rows: exercises } = await pool.query(
    `SELECT ${EXERCISE_SELECT}
       FROM workout_exercises we
       LEFT JOIN exercises e ON e.id = we.exercise_id
      WHERE we.workout_plan_id = $1
      ORDER BY we.day_of_week, we.sort_order`,
    [snapshot.id]
  );
  return { snapshot, exercises };
}

/** One snapshot row, inside the caller's transaction. */
async function findSnapshot(db, planId, versionId) {
  const { rows } = await db.query(
    `SELECT * FROM workout_plans
      WHERE id = $1 AND parent_plan_id = $2 AND deleted_at IS NULL`,
    [versionId, planId]
  );
  return rows[0] || null;
}

/**
 * Replace the live prescription with the snapshot's, inside the caller's
 * transaction. A half-restored plan would mix two blocks and is worse than
 * either, so the caller commits or rolls back the whole set.
 */
async function restoreSnapshot(db, planId, snapshot) {
  await db.query('DELETE FROM workout_exercises WHERE workout_plan_id = $1', [planId]);
  await db.query(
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
    [planId, snapshot.id]
  );

  const { rows } = await db.query(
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
      planId, snapshot.description, snapshot.goal, snapshot.difficulty,
      snapshot.duration_weeks, snapshot.sessions_per_week,
      snapshot.progression_type, snapshot.progression_amount, snapshot.progression_every_weeks,
      snapshot.warmup_protocol, snapshot.mobility_protocol, snapshot.cooldown_protocol,
      snapshot.periodization_model, snapshot.split_name, snapshot.block_phases,
      snapshot.deload_every_weeks, snapshot.deload_intensity_pct,
    ]
  );
  return rows[0];
}

/** Hide (`archived`) or show a plan in the library. */
async function setArchived(planId, orgId, archived) {
  await pool.query(
    `UPDATE workout_plans SET is_active = $3, updated_at = NOW()
      WHERE id = $1 AND organization_id = $2`,
    [planId, orgId, archived]
  );
}

module.exports = { findVersion, findSnapshot, restoreSnapshot, setArchived };
