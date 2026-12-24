'use strict';
// Trainer personal workout log.
//
// The trainer's own workouts are canonical workout_sessions rows with
// source = 'personal', owner_user_id = the trainer's user id and client_id
// NULL. They never touch a client, screening, session balance or feedback;
// every query here scopes by organization, owner and source so one trainer
// cannot read or edit another's log.

const pool = require('../../db/pool');
const { today: studioToday } = require('../../lib/appTime');
const { computePrFlags, SessionStartError, requestDate } = require('./workout-log.service');

const CARDIO_COLUMNS = [
  'duration_seconds', 'distance', 'distance_unit', 'average_speed', 'speed_unit',
  'calories_burned', 'average_heart_rate', 'cadence', 'steps_completed',
  'floors_completed', 'rounds_completed',
];

const SESSION_UPDATE_COLUMNS = [
  'session_date', 'program_name', 'workout_day', 'notes', 'duration_minutes', 'status',
];

const SET_UPDATE_COLUMNS = [
  'weight_kg', 'reps', 'rpe', 'rir', 'tempo', 'rest_seconds', 'completed', 'set_type', 'notes',
  ...CARDIO_COLUMNS,
];

const NO_PR = { is_pr_weight: false, is_pr_reps: false, is_pr_volume: false };

async function listMySessions({ orgId, ownerUserId, limit = 50, offset = 0 }) {
  const { rows } = await pool.query(
    `SELECT ws.*,
            (SELECT COUNT(*)::int FROM workout_session_exercises wse
              WHERE wse.session_id = ws.id) AS exercise_count,
            (SELECT COUNT(*)::int FROM workout_sets s
               JOIN workout_session_exercises wse ON wse.id = s.session_exercise_id
              WHERE wse.session_id = ws.id AND s.completed = true
                AND s.set_type <> 'warmup') AS completed_set_count,
            COALESCE((SELECT SUM(s.weight_kg * s.reps)
                        FROM workout_sets s
                        JOIN workout_session_exercises wse ON wse.id = s.session_exercise_id
                       WHERE wse.session_id = ws.id AND s.completed = true
                         AND s.set_type <> 'warmup'), 0) AS volume
       FROM workout_sessions ws
      WHERE ws.organization_id = $1 AND ws.owner_user_id = $2
        AND ws.source = 'personal'
      ORDER BY ws.session_date DESC, ws.created_at DESC
      LIMIT $3 OFFSET $4`,
    [orgId, ownerUserId, limit, offset],
  );
  return rows;
}

async function startMySession({ orgId, ownerUserId, sessionDate, programName, notes }) {
  const date = requestDate(sessionDate);
  if (date === undefined) throw new SessionStartError('session_date must be a date (YYYY-MM-DD).');
  const day = date || studioToday();

  const tx = await pool.connect();
  try {
    await tx.query('BEGIN');
    await tx.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`personal-workout-session:${ownerUserId}`]);

    const { rows: open } = await tx.query(
      `SELECT * FROM workout_sessions
        WHERE organization_id = $1 AND owner_user_id = $2
          AND source = 'personal' AND status = 'in_progress'
        ORDER BY created_at DESC
        LIMIT 1`,
      [orgId, ownerUserId],
    );
    if (open[0]) {
      await tx.query('COMMIT');
      return { session: open[0], resumed: true };
    }

    const { rows } = await tx.query(
      `INSERT INTO workout_sessions (
         client_id, owner_user_id, trainer_id, session_date, program_name, notes,
         created_by, organization_id, source, started_at
       ) VALUES (
         NULL, $1,
         (SELECT trainer_id FROM users WHERE id = $1 AND organization_id = $2),
         $3::date, $4, $5, $1, $2, 'personal', NOW()
       )
       RETURNING *`,
      [ownerUserId, orgId, day, programName || null, notes || null],
    );
    await tx.query('COMMIT');
    return { session: rows[0], resumed: false };
  } catch (err) {
    await tx.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    tx.release();
  }
}

async function getMySession({ orgId, ownerUserId, sessionId }) {
  const { rows } = await pool.query(
    `SELECT * FROM workout_sessions
      WHERE id = $1 AND organization_id = $2 AND owner_user_id = $3
        AND source = 'personal'`,
    [sessionId, orgId, ownerUserId],
  );
  const session = rows[0];
  if (!session) return null;

  const { rows: exercises } = await pool.query(
    `SELECT wse.*,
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
    [sessionId],
  );
  return { session, exercises };
}

async function updateMySession({ orgId, ownerUserId, sessionId, patch }) {
  const params = [sessionId, orgId, ownerUserId];
  const sets = [];

  for (const key of SESSION_UPDATE_COLUMNS) {
    if (patch[key] === undefined) continue;
    if (key === 'session_date') {
      const date = requestDate(patch[key]);
      if (!date) throw new SessionStartError('session_date must be a date (YYYY-MM-DD).');
      params.push(date);
      sets.push(`session_date = $${params.length}::date`);
    } else {
      params.push(patch[key]);
      sets.push(`${key} = $${params.length}`);
    }
  }
  if (!sets.length) return null;

  if (patch.status === 'completed') sets.push('completed_at = COALESCE(completed_at, NOW())');
  if (patch.status === 'in_progress') sets.push('completed_at = NULL');
  sets.push('updated_at = NOW()');

  const { rows } = await pool.query(
    `UPDATE workout_sessions
        SET ${sets.join(', ')}
      WHERE id = $1 AND organization_id = $2 AND owner_user_id = $3
        AND source = 'personal'
      RETURNING *`,
    params,
  );
  return rows[0] || null;
}

async function deleteMySession({ orgId, ownerUserId, sessionId }) {
  const { rows } = await pool.query(
    `DELETE FROM workout_sessions
      WHERE id = $1 AND organization_id = $2 AND owner_user_id = $3
        AND source = 'personal'
      RETURNING id`,
    [sessionId, orgId, ownerUserId],
  );
  return rows[0] || null;
}

async function addMyExercise({ orgId, ownerUserId, sessionId, exerciseId, exerciseName, notes }) {
  const { rows } = await pool.query(
    `INSERT INTO workout_session_exercises (session_id, exercise_id, exercise_name, sort_order, notes)
     SELECT $1, $2, $3,
            COALESCE((SELECT MAX(sort_order) FROM workout_session_exercises WHERE session_id = $1), -1) + 1,
            $4
       FROM workout_sessions ws
      WHERE ws.id = $1 AND ws.organization_id = $5 AND ws.owner_user_id = $6
        AND ws.source = 'personal'
     RETURNING *, '[]'::json AS sets`,
    [sessionId, exerciseId || null, exerciseName, notes || null, orgId, ownerUserId],
  );
  return rows[0] || null;
}

async function removeMyExercise({ orgId, ownerUserId, exerciseId }) {
  const { rows } = await pool.query(
    `DELETE FROM workout_session_exercises wse
           USING workout_sessions ws
          WHERE wse.id = $1 AND ws.id = wse.session_id
            AND ws.organization_id = $2 AND ws.owner_user_id = $3
            AND ws.source = 'personal'
          RETURNING wse.id`,
    [exerciseId, orgId, ownerUserId],
  );
  return rows[0] || null;
}

async function addMySet({ orgId, ownerUserId, sessionExerciseId, body }) {
  const { rows: exRows } = await pool.query(
    `SELECT wse.exercise_id, wse.exercise_name, ws.id AS session_id
       FROM workout_session_exercises wse
       JOIN workout_sessions ws ON ws.id = wse.session_id
      WHERE wse.id = $1 AND ws.organization_id = $2 AND ws.owner_user_id = $3
        AND ws.source = 'personal'`,
    [sessionExerciseId, orgId, ownerUserId],
  );
  const ex = exRows[0];
  if (!ex) return { found: false, duplicate: false, set: null };

  let prFlags = NO_PR;
  if (body.completed && body.weight_kg != null && body.reps != null) {
    prFlags = await computePrFlags(pool, {
      ownerUserId,
      orgId,
      exerciseId: ex.exercise_id,
      exerciseName: ex.exercise_name,
      weight: body.weight_kg,
      reps: body.reps,
      sessionId: ex.session_id,
      setType: body.set_type ?? 'working',
    });
  }

  const { rows } = await pool.query(
    `INSERT INTO workout_sets (
       session_exercise_id, set_number, weight_kg, reps, rpe, rir, tempo, rest_seconds, completed, notes,
       duration_seconds, distance, distance_unit, average_speed, speed_unit,
       calories_burned, average_heart_rate, cadence, steps_completed, floors_completed, rounds_completed,
       is_pr_weight, is_pr_reps, is_pr_volume, set_type
     )
     SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25
      WHERE EXISTS (
        SELECT 1 FROM workout_session_exercises wse
          JOIN workout_sessions ws ON ws.id = wse.session_id
         WHERE wse.id = $1 AND ws.organization_id = $26 AND ws.owner_user_id = $27
           AND ws.source = 'personal'
      )
        AND NOT EXISTS (
          SELECT 1 FROM workout_sets
           WHERE session_exercise_id = $1 AND set_number = $2
        )
     RETURNING *`,
    [
      sessionExerciseId, body.set_number, body.weight_kg ?? null, body.reps ?? null,
      body.rpe ?? null, body.rir ?? null, body.tempo || null, body.rest_seconds ?? null,
      body.completed ?? false, body.notes || null,
      ...CARDIO_COLUMNS.map((key) => body[key] ?? null),
      prFlags.is_pr_weight, prFlags.is_pr_reps, prFlags.is_pr_volume,
      body.set_type ?? 'working',
      orgId, ownerUserId,
    ],
  );
  if (rows[0]) return { found: true, duplicate: false, set: rows[0] };
  return { found: true, duplicate: true, set: null };
}

async function updateMySet({ orgId, ownerUserId, setId, body }) {
  const { rows: existingRows } = await pool.query(
    `SELECT s.*, wse.exercise_id, wse.exercise_name, ws.id AS session_id
       FROM workout_sets s
       JOIN workout_session_exercises wse ON wse.id = s.session_exercise_id
       JOIN workout_sessions ws ON ws.id = wse.session_id
      WHERE s.id = $1 AND ws.organization_id = $2 AND ws.owner_user_id = $3
        AND ws.source = 'personal'`,
    [setId, orgId, ownerUserId],
  );
  const existing = existingRows[0];
  if (!existing) return null;

  const merged = {
    weight_kg: body.weight_kg !== undefined ? body.weight_kg : existing.weight_kg,
    reps: body.reps !== undefined ? body.reps : existing.reps,
    completed: body.completed !== undefined ? body.completed : existing.completed,
    set_type: body.set_type !== undefined ? body.set_type : existing.set_type,
  };

  let prFlags = NO_PR;
  if (merged.completed && merged.weight_kg != null && merged.reps != null) {
    prFlags = await computePrFlags(pool, {
      ownerUserId,
      orgId,
      exerciseId: existing.exercise_id,
      exerciseName: existing.exercise_name,
      weight: merged.weight_kg,
      reps: merged.reps,
      excludeSetId: setId,
      sessionId: existing.session_id,
      setType: merged.set_type ?? 'working',
    });
  }

  const params = [setId, orgId, ownerUserId];
  const sets = [];
  for (const key of SET_UPDATE_COLUMNS) {
    if (body[key] === undefined) continue;
    params.push(body[key]);
    sets.push(`${key} = $${params.length}`);
  }
  for (const [col, val] of Object.entries(prFlags)) {
    params.push(val);
    sets.push(`${col} = $${params.length}`);
  }
  sets.push('updated_at = NOW()');

  const { rows } = await pool.query(
    `UPDATE workout_sets s
        SET ${sets.join(', ')}
       FROM workout_session_exercises wse, workout_sessions ws
      WHERE s.id = $1 AND wse.id = s.session_exercise_id AND ws.id = wse.session_id
        AND ws.organization_id = $2 AND ws.owner_user_id = $3
        AND ws.source = 'personal'
      RETURNING s.*`,
    params,
  );
  return rows[0] || null;
}

async function deleteMySet({ orgId, ownerUserId, setId }) {
  const { rows } = await pool.query(
    `DELETE FROM workout_sets s
           USING workout_session_exercises wse, workout_sessions ws
          WHERE s.id = $1 AND wse.id = s.session_exercise_id AND ws.id = wse.session_id
            AND ws.organization_id = $2 AND ws.owner_user_id = $3
            AND ws.source = 'personal'
          RETURNING s.id`,
    [setId, orgId, ownerUserId],
  );
  return rows[0] || null;
}

module.exports = {
  listMySessions, startMySession, getMySession, updateMySession, deleteMySession,
  addMyExercise, removeMyExercise, addMySet, updateMySet, deleteMySet,
};
