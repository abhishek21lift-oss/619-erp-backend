'use strict';
// The morning nudge: "you have a workout today".
//
// Session reminders cover booked PT slots. A member following a programme has
// no booking — the plan prescribes a weekday and nothing ever told them it was
// today. This pass fills that gap with one in-app notification per member per
// day, and only when the day actually prescribes something.
//
// Idempotent by construction: the INSERT uses NOT EXISTS on
// (user_id, type, ref_id), and ref_id carries the date. Re-running the job
// after a deploy therefore costs one indexed query and sends nothing.

const pool = require('../../db/pool');
const { today: studioToday } = require('../../lib/appTime');

const TODAYS_WORKOUTS_SQL = `
  SELECT DISTINCT ON (u.id)
         u.id AS user_id, wa.organization_id, wa.client_id, wp.name AS plan_name
    FROM workout_assignments wa
    JOIN workout_plans wp ON wp.id = wa.workout_plan_id AND wp.deleted_at IS NULL
    JOIN pt_clients c ON c.id = wa.client_id AND c.deleted_at IS NULL
    JOIN users u ON u.pt_client_id = c.id
                AND u.is_active = TRUE AND u.deleted_at IS NULL
   WHERE wa.status = 'active'
     AND wa.start_date <= $1::date
     AND (wa.end_date IS NULL OR wa.end_date >= $1::date)
     AND EXISTS (
       SELECT 1 FROM workout_exercises we
        WHERE we.workout_plan_id = wp.id
          AND we.day_of_week = EXTRACT(ISODOW FROM $1::date)::int
     )
     AND NOT EXISTS (
       SELECT 1 FROM workout_sessions ws
        WHERE ws.client_id = wa.client_id
          AND ws.session_date = $1::date
          AND ws.status IN ('in_progress', 'completed')
     )
   ORDER BY u.id, wa.start_date DESC`;

const NOTIFY_SQL = `
  INSERT INTO notifications (user_id, type, title, body, link, ref_id)
  SELECT $1, 'workout_reminder', 'Workout day', $2, '/member', $3
   WHERE NOT EXISTS (
     SELECT 1 FROM notifications
      WHERE user_id = $1 AND type = 'workout_reminder' AND ref_id = $3
   )`;

async function runWorkoutReminders({ today = studioToday() } = {}) {
  const { rows } = await pool.query(TODAYS_WORKOUTS_SQL, [today]);
  let sent = 0;
  let skipped = 0;

  for (const row of rows) {
    const refId = `workout:${today}`;
    const body = `Your programme ${row.plan_name} has a workout for you today.`;
    const { rowCount } = await pool.query(NOTIFY_SQL, [row.user_id, body, refId]);
    if (rowCount === 0) skipped += 1;
    else sent += 1;
  }

  return { scanned: rows.length, sent, skipped };
}

module.exports = { runWorkoutReminders };
