-- 285_workout_sets_type_and_completion.sql
--
-- Two additive columns the workout log needed:
--
--   workout_sets.set_type   Warm-up sets were prescribed (workout_exercises.
--                           warmup_sets) but the log had no way to record one,
--                           so a member who logged their warm-ups inflated
--                           volume, weekly muscle sets and PRs. Existing rows
--                           are working sets; 'working' is the default.
--
--   workout_sessions.completed_at
--                           The moment a session finished. started_at existed
--                           and submitted_at existed, but nothing said when a
--                           completed session actually ended, so duration and
--                           ordering fell back to session_date.
--
-- No BEGIN/COMMIT: migrate.js wraps this with the _migrations insert. See
-- migrations.transactionControl.test.js.

ALTER TABLE workout_sets
  ADD COLUMN IF NOT EXISTS set_type TEXT NOT NULL DEFAULT 'working';

ALTER TABLE workout_sets DROP CONSTRAINT IF EXISTS workout_sets_set_type_check;
ALTER TABLE workout_sets ADD CONSTRAINT workout_sets_set_type_check
  CHECK (set_type IN ('warmup', 'working', 'dropset', 'amrap'));

ALTER TABLE workout_sessions
  ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ;

-- Backfill: a completed row's last write is the best available estimate of
-- when it finished, which is exactly what the old read paths used.
UPDATE workout_sessions
   SET completed_at = COALESCE(updated_at, created_at)
 WHERE status = 'completed' AND completed_at IS NULL;

CREATE INDEX IF NOT EXISTS wsets_type_idx
  ON workout_sets (session_exercise_id, set_type);

-- A session of nothing but warm-ups is not a workout. The progress rule
-- counted any completed set, so once warm-ups can be recorded they must not
-- tick an assignment forward on their own. Same body as migration 220 with
-- the one predicate added.
CREATE OR REPLACE FUNCTION recompute_assignment_progress(p_assignment_id TEXT)
RETURNS INT LANGUAGE plpgsql AS $$
DECLARE
  target INT;
  done   INT;
  pct    INT;
BEGIN
  IF p_assignment_id IS NULL THEN RETURN NULL; END IF;

  SELECT COALESCE(wp.sessions_per_week, 0) * COALESCE(wp.duration_weeks, 0)
    INTO target
    FROM workout_assignments wa
    JOIN workout_plans wp ON wp.id = wa.workout_plan_id
   WHERE wa.id = p_assignment_id;
  IF NOT FOUND THEN RETURN NULL; END IF;

  SELECT COUNT(DISTINCT ws.id) INTO done
    FROM workout_sessions ws
   WHERE ws.workout_assignment_id = p_assignment_id
     AND ws.status = 'completed'
     AND EXISTS (SELECT 1 FROM workout_session_exercises wse
                   JOIN workout_sets s ON s.session_exercise_id = wse.id
                  WHERE wse.session_id = ws.id AND s.completed = TRUE
                    AND s.set_type <> 'warmup');

  pct := CASE WHEN target > 0 THEN LEAST(100, ROUND(done * 100.0 / target)::INT) ELSE 0 END;

  UPDATE workout_assignments
     SET progress_pct = pct, updated_at = NOW()
   WHERE id = p_assignment_id AND progress_pct IS DISTINCT FROM pct;
  RETURN pct;
END;
$$;
