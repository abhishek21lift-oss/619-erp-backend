-- 317_trainer_personal_workout_log.sql
--
-- A trainer can log their own workouts without inventing a client record.
-- Personal sessions reuse the canonical workout_sessions / exercises / sets
-- tables so the set logger, PR rule and stale-session sweep behave the same.
--
-- Additive: client_id becomes nullable only because a personal row has no
-- client; the subject check guarantees every row has exactly one of a client
-- or an owner user, and source='personal' is the only shape with an owner.
--
-- No BEGIN/COMMIT: migrate.js wraps the file with the _migrations insert.
-- See migrations.transactionControl.test.js.

ALTER TABLE workout_sessions
  ALTER COLUMN client_id DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS owner_user_id TEXT REFERENCES users(id) ON DELETE CASCADE;

ALTER TABLE workout_sessions DROP CONSTRAINT IF EXISTS workout_sessions_subject_check;
ALTER TABLE workout_sessions ADD CONSTRAINT workout_sessions_subject_check
  CHECK ((client_id IS NOT NULL) <> (owner_user_id IS NOT NULL));

ALTER TABLE workout_sessions DROP CONSTRAINT IF EXISTS workout_sessions_source_check;
ALTER TABLE workout_sessions ADD CONSTRAINT workout_sessions_source_check
  CHECK (source IN ('studio', 'member', 'personal'));

ALTER TABLE workout_sessions DROP CONSTRAINT IF EXISTS workout_sessions_personal_owner_check;
ALTER TABLE workout_sessions ADD CONSTRAINT workout_sessions_personal_owner_check
  CHECK ((source = 'personal') = (owner_user_id IS NOT NULL));

-- One open personal session per trainer. A double-tap on Start resumes the
-- row already open instead of filing two workouts.
CREATE UNIQUE INDEX IF NOT EXISTS workout_sessions_one_open_personal_idx
  ON workout_sessions (owner_user_id)
  WHERE source = 'personal' AND status = 'in_progress';

CREATE INDEX IF NOT EXISTS workout_sessions_owner_date_idx
  ON workout_sessions (owner_user_id, session_date DESC)
  WHERE owner_user_id IS NOT NULL;

COMMENT ON COLUMN workout_sessions.owner_user_id IS
  'Set only on trainer personal workouts (source = personal); client_id is NULL there.';
COMMENT ON COLUMN workout_sessions.source IS
  'studio: trainer-logged client session. member: member self-logged. personal: trainer own workout.';
