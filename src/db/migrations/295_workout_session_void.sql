-- 295_workout_session_void.sql
--
-- A submitted member workout was final: `ensureSessionWritable` refuses every
-- trainer write to a session with source = 'member', and DELETE uses the same
-- guard. A duplicate or bogus submission therefore stayed in the client's
-- history and in every volume/PR query forever. The only alternative was to
-- leave the record in place and let the numbers be wrong.
--
-- Void is the missing state. It is not a delete: the row, its sets and the
-- trainer's reason stay for the audit trail, and reads that count work exclude
-- it. `status` gains the value rather than a parallel boolean so every query
-- that already filters `status = 'completed'` is correct without changing.
--
-- Additive only. No BEGIN/COMMIT: migrate.js wraps this. See
-- migrations.transactionControl.test.js.

ALTER TABLE workout_sessions
  ADD COLUMN IF NOT EXISTS voided_at   TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS voided_by   TEXT REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS void_reason TEXT;

ALTER TABLE workout_sessions DROP CONSTRAINT IF EXISTS workout_sessions_status_check;
ALTER TABLE workout_sessions
  ADD CONSTRAINT workout_sessions_status_check
  CHECK (status IN ('in_progress', 'completed', 'abandoned', 'voided'));

COMMENT ON COLUMN workout_sessions.status IS
  'in_progress | completed | abandoned | voided. Voided keeps the record but excludes it from progress, PRs and history.';
