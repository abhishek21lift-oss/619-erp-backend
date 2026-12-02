-- 299_exercise_master_schema.sql
-- Schema the 592-record Global Exercise Master import needs.
--
-- The import reuses the classification columns 297 added. Three additions are
-- genuinely new:
--
--   1. `body_group` — the supplied nine-group taxonomy (Chest … Power &
--      Athletic, Mobility & Recovery). It is editorial grouping, separate from
--      `muscle_group`, which stays the anatomical region the programming
--      engine reads. Full Body remains for older rows.
--   2. `stretched` — the fourth muscle role. 298 modelled a stretched muscle
--      as `primary` because the role check could not hold the distinction;
--      this migration makes the distinction explicit.
--   3. `cardio-machine` — the supplied equipment category has no existing row.
--
-- Forward-only and additive: no column, row or exercise is dropped.

ALTER TABLE exercises ADD COLUMN IF NOT EXISTS body_group TEXT;

DO $$ BEGIN
  ALTER TABLE exercises ADD CONSTRAINT exercises_body_group_check
    CHECK (body_group IS NULL OR body_group IN (
      'Chest', 'Back', 'Shoulders', 'Arms', 'Legs', 'Core', 'Cardio',
      'Power & Athletic', 'Mobility & Recovery', 'Full Body'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS exercises_body_group_idx
  ON exercises (body_group)
  WHERE deleted_at IS NULL AND archived_at IS NULL;

ALTER TABLE exercise_muscles DROP CONSTRAINT IF EXISTS exercise_muscles_role_check;
ALTER TABLE exercise_muscles ADD CONSTRAINT exercise_muscles_role_check
  CHECK (role IN ('primary', 'secondary', 'stabilizer', 'stretched'));

INSERT INTO equipment_types (slug, name, sort_order)
VALUES ('cardio-machine', 'Cardio Machine', 16)
ON CONFLICT (slug) DO NOTHING;
