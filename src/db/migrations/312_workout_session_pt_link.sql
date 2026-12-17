-- ============================================================
-- 312_workout_session_pt_link.sql
-- Explicit PT identity for workout-log sessions (D4).
--
-- `pt_session_id` links a trainer-led workout log to its PT appointment so
-- completion consumes the appointment's canonical identity instead of a
-- second source. `pt_billable` explicitly marks a trainer-confirmed standalone
-- PT workout that consumes one credit. Existing rows default to NULL/FALSE so
-- historical and general gym workouts are never charged retroactively.
--
-- Additive only. No BEGIN/COMMIT: migrate.js wraps this.
-- Rollback (manual): drop the index, FK and two columns.
-- ============================================================

ALTER TABLE workout_sessions
  ADD COLUMN IF NOT EXISTS pt_session_id TEXT,
  ADD COLUMN IF NOT EXISTS pt_billable BOOLEAN NOT NULL DEFAULT FALSE;

DO $$ BEGIN
  ALTER TABLE workout_sessions
    ADD CONSTRAINT workout_sessions_pt_session_fk
    FOREIGN KEY (pt_session_id) REFERENCES pt_sessions(id) ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE UNIQUE INDEX IF NOT EXISTS workout_sessions_pt_session_uniq
  ON workout_sessions (pt_session_id)
  WHERE pt_session_id IS NOT NULL;

COMMENT ON COLUMN workout_sessions.pt_session_id IS
  'Linked PT appointment; completion shares the appointment canonical consumption identity.';
COMMENT ON COLUMN workout_sessions.pt_billable IS
  'Trainer-confirmed standalone PT workout that consumes one session credit on completion.';
