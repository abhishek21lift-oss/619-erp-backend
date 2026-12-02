-- 297_leg_exercise_master.sql
-- The curated 132-exercise leg master set, replacing the legacy Quadriceps
-- section without deleting a row or breaking plan/workout history.
--
-- ── Scope ────────────────────────────────────────────────────────────────
--
-- 132 canonical exercises across 16 families. The legacy library held nearly
-- all of them under a different spelling (`Leg Extensions`, `Cable Deadlifts`,
-- `Front Barbell Squat` …), so each canonical row REUSES the existing row and
-- keeps its id, plan references and logged history. Only Quadriceps-primary
-- rows that are not in this set are archived; hamstring, glute, calf and
-- adductor/abductor rows outside the set are untouched.
--
-- ── Rules ────────────────────────────────────────────────────────────────
--
-- · No hard DELETE. Extra legacy rows are archived, never removed.
-- · Every old name is kept as a searchable alias, even after the rename.
-- · Only confirmed aliases are merged. The three uncertain source rows
--   (`Squat`, `Front Squat (Clean Grip)`, `Sit Squats`) stay archived and
--   flagged `duplicate_review`; they are not silently mapped onto a canonical
--   row the source did not prove.
-- · Muscle, equipment and coaching text is never invented. Existing
--   instructions/media stay as they were; every canonical row is marked
--   `needs_review` because the imported prose was never verified.
-- · Idempotent: renames and archives match live rows only, lookups are
--   joined, aliases use ON CONFLICT DO NOTHING, and the muscle map is
--   replaced to a fixed end state. migrate.js owns the transaction.

-- ── 1. Schema: the attributes the master set needs ───────────────────────

ALTER TABLE exercises ADD COLUMN IF NOT EXISTS family TEXT;
ALTER TABLE exercises ADD COLUMN IF NOT EXISTS training_type TEXT;
ALTER TABLE exercises ADD COLUMN IF NOT EXISTS laterality TEXT;
ALTER TABLE exercises ADD COLUMN IF NOT EXISTS verification_status TEXT;
ALTER TABLE exercises ADD COLUMN IF NOT EXISTS equipment_alternatives TEXT[] NOT NULL DEFAULT '{}';

DO $$ BEGIN
  ALTER TABLE exercises ADD CONSTRAINT exercises_training_type_check
    CHECK (training_type IS NULL OR training_type IN (
      'Strength','Hypertrophy','Power','Olympic Weightlifting','Plyometric',
      'Functional Training','Cardiovascular Conditioning','Speed','Agility',
      'Mobility','Flexibility','Recovery'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE exercises ADD CONSTRAINT exercises_laterality_check
    CHECK (laterality IS NULL OR laterality IN ('bilateral','unilateral'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  ALTER TABLE exercises ADD CONSTRAINT exercises_verification_status_check
    CHECK (verification_status IS NULL OR verification_status IN ('verified','needs_review','duplicate_review'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

CREATE INDEX IF NOT EXISTS exercises_family_idx
  ON exercises (family) WHERE deleted_at IS NULL AND archived_at IS NULL;
CREATE INDEX IF NOT EXISTS exercises_training_type_idx
  ON exercises (training_type) WHERE deleted_at IS NULL AND archived_at IS NULL;

-- Stabilizers are a third role in the same map, not a second table.
ALTER TABLE exercise_muscles DROP CONSTRAINT IF EXISTS exercise_muscles_role_check;
ALTER TABLE exercise_muscles ADD CONSTRAINT exercise_muscles_role_check
  CHECK (role IN ('primary','secondary','stabilizer'));

-- `Banded Hip Flexion` needs a muscle the library did not carry.
INSERT INTO muscles (name, slug, body_region, sort_order)
SELECT 'Hip Flexors', 'hip-flexors', 'Legs', 26
WHERE NOT EXISTS (SELECT 1 FROM muscles WHERE slug = 'hip-flexors');

-- ── 2. The master set ────────────────────────────────────────────────────

DROP TABLE IF EXISTS _leg_master;
CREATE TEMP TABLE _leg_master (
  slug TEXT PRIMARY KEY,
  old_slug TEXT NOT NULL,
  old_name TEXT NOT NULL,
  name TEXT NOT NULL,
  family TEXT NOT NULL,
  training_type TEXT NOT NULL,
  category_slug TEXT NOT NULL,
  primary_muscle TEXT NOT NULL,
  secondary_muscles TEXT[] NOT NULL,
  stabilizers TEXT[] NOT NULL,
  equipment TEXT NOT NULL,
  equipment_alternatives TEXT[] NOT NULL,
  difficulty TEXT NOT NULL,
  movement_pattern TEXT NOT NULL,
  mechanic TEXT NOT NULL,
  force TEXT NOT NULL,
  laterality TEXT NOT NULL,
  tracking_mode TEXT NOT NULL,
  allowed_modes TEXT[] NOT NULL,
  merge_aliases TEXT[] NOT NULL
);

INSERT INTO _leg_master (
  slug, old_slug, old_name, name, family, training_type, category_slug,
  primary_muscle, secondary_muscles, stabilizers, equipment,
  equipment_alternatives, difficulty, movement_pattern, mechanic, force,
  laterality, tracking_mode, allowed_modes, merge_aliases
) VALUES
  ('bodyweight-squat', 'bodyweight-squat', 'Bodyweight Squat', 'Bodyweight Squat', 'Squat', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings', 'calves']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'beginner', 'Squat', 'compound', 'push', 'bilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[], ARRAY[]::text[]),
  ('barbell-back-squat', 'barbell-squat', 'Barbell Squat', 'Barbell Back Squat', 'Squat', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings', 'lower-back']::text[], ARRAY['abdominals', 'obliques']::text[], 'barbell', ARRAY[]::text[], 'intermediate', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('barbell-full-squat', 'barbell-full-squat', 'Barbell Full Squat', 'Barbell Full Squat', 'Squat', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings', 'lower-back']::text[], ARRAY['abdominals', 'obliques']::text[], 'barbell', ARRAY[]::text[], 'intermediate', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('olympic-squat', 'olympic-squat', 'Olympic Squat', 'Olympic Squat', 'Squat', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings', 'lower-back']::text[], ARRAY['abdominals']::text[], 'barbell', ARRAY[]::text[], 'advanced', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('dumbbell-squat', 'dumbbell-squat', 'Dumbbell Squat', 'Dumbbell Squat', 'Squat', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'dumbbell', ARRAY[]::text[], 'beginner', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('goblet-squat', 'goblet-squat', 'Goblet Squat', 'Goblet Squat', 'Squat', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'dumbbell', ARRAY['Kettlebell']::text[], 'beginner', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('weighted-squat', 'weighted-squat', 'Weighted Squat', 'Weighted Squat', 'Squat', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY['Barbell', 'Dumbbell']::text[], 'intermediate', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('smith-machine-squat', 'smith-machine-squat', 'Smith Machine Squat', 'Smith Machine Squat', 'Squat', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'smith-machine', ARRAY[]::text[], 'intermediate', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('narrow-stance-squat', 'narrow-stance-squats', 'Narrow Stance Squats', 'Narrow Stance Squat', 'Squat', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'adductors']::text[], ARRAY['abdominals']::text[], 'barbell', ARRAY[]::text[], 'intermediate', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('wide-stance-barbell-squat', 'wide-stance-barbell-squat', 'Wide Stance Barbell Squat', 'Wide Stance Barbell Squat', 'Squat', 'Strength', 'strength', 'quadriceps', ARRAY['adductors', 'glutes']::text[], ARRAY['abdominals']::text[], 'barbell', ARRAY[]::text[], 'intermediate', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('barbell-front-squat', 'front-barbell-squat', 'Front Barbell Squat', 'Barbell Front Squat', 'Squat', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'lower-back']::text[], ARRAY['abdominals', 'obliques']::text[], 'barbell', ARRAY[]::text[], 'intermediate', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('double-kettlebell-front-squat', 'front-squats-with-two-kettlebells', 'Front Squats With Two Kettlebells', 'Double Kettlebell Front Squat', 'Squat', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'lower-back']::text[], ARRAY['abdominals']::text[], 'kettlebell', ARRAY[]::text[], 'intermediate', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('frankenstein-squat', 'frankenstein-squat', 'Frankenstein Squat', 'Frankenstein Squat', 'Squat', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'lower-back']::text[], ARRAY['abdominals']::text[], 'barbell', ARRAY[]::text[], 'advanced', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('zercher-squat', 'zercher-squats', 'Zercher Squats', 'Zercher Squat', 'Squat', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'lower-back']::text[], ARRAY['abdominals', 'obliques']::text[], 'barbell', ARRAY[]::text[], 'advanced', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('jefferson-squat', 'jefferson-squats', 'Jefferson Squats', 'Jefferson Squat', 'Squat', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings', 'lower-back']::text[], ARRAY['obliques']::text[], 'barbell', ARRAY[]::text[], 'advanced', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('overhead-squat', 'overhead-squat', 'Overhead Squat', 'Overhead Squat', 'Squat', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'shoulders', 'lower-back']::text[], ARRAY['abdominals', 'obliques']::text[], 'barbell', ARRAY[]::text[], 'advanced', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('single-arm-overhead-kettlebell-squat', 'one-arm-overhead-kettlebell-squats', 'One-Arm Overhead Kettlebell Squats', 'Single-Arm Overhead Kettlebell Squat', 'Squat', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'shoulders', 'obliques']::text[], ARRAY['abdominals']::text[], 'kettlebell', ARRAY[]::text[], 'intermediate', 'Squat', 'compound', 'push', 'unilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('dumbbell-plie-squat', 'plie-dumbbell-squat', 'Plie Dumbbell Squat', 'Dumbbell Plie Squat', 'Squat', 'Strength', 'strength', 'quadriceps', ARRAY['adductors', 'glutes']::text[], ARRAY['abdominals']::text[], 'dumbbell', ARRAY[]::text[], 'beginner', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('weighted-sissy-squat', 'weighted-sissy-squat', 'Weighted Sissy Squat', 'Weighted Sissy Squat', 'Squat', 'Strength', 'strength', 'quadriceps', ARRAY['calves']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY['Dumbbell', 'Barbell']::text[], 'advanced', 'Squat', 'isolation', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('speed-squat', 'speed-squats', 'Speed Squats', 'Speed Squat', 'Squat', 'Power', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'barbell', ARRAY[]::text[], 'advanced', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('squat-with-bands', 'squat-with-bands', 'Squat with Bands', 'Squat with Bands', 'Squat', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'barbell', ARRAY['Resistance Band']::text[], 'intermediate', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY['squats-with-bands']::text[]),
  ('squat-with-chains', 'squat-with-chains', 'Squat with Chains', 'Squat with Chains', 'Squat', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'barbell', ARRAY[]::text[], 'intermediate', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('reverse-band-power-squat', 'reverse-band-power-squat', 'Reverse Band Power Squat', 'Reverse Band Power Squat', 'Squat', 'Power', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'barbell', ARRAY['Resistance Band']::text[], 'advanced', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('squat-with-plate-movers', 'squat-with-plate-movers', 'Squat with Plate Movers', 'Squat with Plate Movers', 'Squat', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'abdominals']::text[], ARRAY['obliques']::text[], 'barbell', ARRAY[]::text[], 'intermediate', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('box-squat', 'box-squat', 'Box Squat', 'Box Squat', 'Box, Bench and Chair Squat', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'barbell', ARRAY[]::text[], 'intermediate', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('box-squat-with-bands', 'box-squat-with-bands', 'Box Squat with Bands', 'Box Squat with Bands', 'Box, Bench and Chair Squat', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'barbell', ARRAY['Resistance Band']::text[], 'intermediate', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('box-squat-with-chains', 'box-squat-with-chains', 'Box Squat with Chains', 'Box Squat with Chains', 'Box, Bench and Chair Squat', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'barbell', ARRAY[]::text[], 'intermediate', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('reverse-band-box-squat', 'reverse-band-box-squat', 'Reverse Band Box Squat', 'Reverse Band Box Squat', 'Box, Bench and Chair Squat', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'barbell', ARRAY['Resistance Band']::text[], 'advanced', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('speed-box-squat', 'speed-box-squat', 'Speed Box Squat', 'Speed Box Squat', 'Box, Bench and Chair Squat', 'Power', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'barbell', ARRAY[]::text[], 'advanced', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('barbell-squat-to-bench', 'barbell-squat-to-a-bench', 'Barbell Squat To A Bench', 'Barbell Squat to Bench', 'Box, Bench and Chair Squat', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'barbell', ARRAY[]::text[], 'beginner', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('dumbbell-squat-to-bench', 'dumbbell-squat-to-a-bench', 'Dumbbell Squat To A Bench', 'Dumbbell Squat to Bench', 'Box, Bench and Chair Squat', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'dumbbell', ARRAY[]::text[], 'beginner', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('barbell-front-squat-to-bench', 'front-barbell-squat-to-a-bench', 'Front Barbell Squat To A Bench', 'Barbell Front Squat to Bench', 'Box, Bench and Chair Squat', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'lower-back']::text[], ARRAY['abdominals']::text[], 'barbell', ARRAY[]::text[], 'intermediate', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('chair-squat', 'chair-squat', 'Chair Squat', 'Chair Squat', 'Box, Bench and Chair Squat', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'beginner', 'Squat', 'compound', 'push', 'bilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[], ARRAY[]::text[]),
  ('kettlebell-pistol-squat', 'kettlebell-pistol-squat', 'Kettlebell Pistol Squat', 'Kettlebell Pistol Squat', 'Single-Leg Squat', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings', 'abdominals']::text[], ARRAY['obliques']::text[], 'kettlebell', ARRAY[]::text[], 'advanced', 'Squat', 'compound', 'push', 'unilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('smith-machine-pistol-squat', 'smith-machine-pistol-squat', 'Smith Machine Pistol Squat', 'Smith Machine Pistol Squat', 'Single-Leg Squat', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'smith-machine', ARRAY[]::text[], 'intermediate', 'Squat', 'compound', 'push', 'unilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('single-leg-barbell-squat', 'one-leg-barbell-squat', 'One Leg Barbell Squat', 'Single-Leg Barbell Squat', 'Single-Leg Squat', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals', 'obliques']::text[], 'barbell', ARRAY[]::text[], 'advanced', 'Squat', 'compound', 'push', 'unilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('single-leg-high-box-squat', 'single-leg-high-box-squat', 'Single-Leg High Box Squat', 'Single-Leg High Box Squat', 'Single-Leg Squat', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'advanced', 'Squat', 'compound', 'push', 'unilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[], ARRAY[]::text[]),
  ('barbell-hack-squat', 'barbell-hack-squat', 'Barbell Hack Squat', 'Barbell Hack Squat', 'Hack Squat and Machine Exercises', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'barbell', ARRAY[]::text[], 'advanced', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('machine-hack-squat', 'hack-squat', 'Hack Squat', 'Machine Hack Squat', 'Hack Squat and Machine Exercises', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'machine', ARRAY[]::text[], 'intermediate', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('narrow-stance-hack-squat', 'narrow-stance-hack-squats', 'Narrow Stance Hack Squats', 'Narrow Stance Hack Squat', 'Hack Squat and Machine Exercises', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'adductors']::text[], ARRAY['abdominals']::text[], 'machine', ARRAY[]::text[], 'intermediate', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('lying-machine-squat', 'lying-machine-squat', 'Lying Machine Squat', 'Lying Machine Squat', 'Hack Squat and Machine Exercises', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'machine', ARRAY[]::text[], 'intermediate', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('leg-press', 'leg-press-2', 'Leg Press', 'Leg Press', 'Hack Squat and Machine Exercises', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'machine', ARRAY[]::text[], 'beginner', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('narrow-stance-leg-press', 'narrow-stance-leg-press', 'Narrow Stance Leg Press', 'Narrow Stance Leg Press', 'Hack Squat and Machine Exercises', 'Strength', 'strength', 'quadriceps', ARRAY['adductors', 'glutes']::text[], ARRAY['abdominals']::text[], 'machine', ARRAY[]::text[], 'intermediate', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('smith-machine-leg-press', 'smith-machine-leg-press', 'Smith Machine Leg Press', 'Smith Machine Leg Press', 'Hack Squat and Machine Exercises', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'smith-machine', ARRAY[]::text[], 'intermediate', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('leg-extension', 'leg-extensions', 'Leg Extensions', 'Leg Extension', 'Hack Squat and Machine Exercises', 'Strength', 'strength', 'quadriceps', ARRAY[]::text[], ARRAY[]::text[], 'machine', ARRAY[]::text[], 'beginner', 'Squat', 'isolation', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('single-leg-leg-extension', 'single-leg-leg-extension', 'Single-Leg Leg Extension', 'Single-Leg Leg Extension', 'Hack Squat and Machine Exercises', 'Strength', 'strength', 'quadriceps', ARRAY[]::text[], ARRAY[]::text[], 'machine', ARRAY[]::text[], 'intermediate', 'Squat', 'isolation', 'push', 'unilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('barbell-lunge', 'barbell-lunge', 'Barbell Lunge', 'Barbell Lunge', 'Lunge', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals', 'obliques']::text[], 'barbell', ARRAY[]::text[], 'intermediate', 'Squat', 'compound', 'push', 'unilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('barbell-walking-lunge', 'barbell-walking-lunge', 'Barbell Walking Lunge', 'Barbell Walking Lunge', 'Lunge', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals', 'obliques']::text[], 'barbell', ARRAY[]::text[], 'intermediate', 'Squat', 'compound', 'push', 'unilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('bodyweight-walking-lunge', 'bodyweight-walking-lunge', 'Bodyweight Walking Lunge', 'Bodyweight Walking Lunge', 'Lunge', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'beginner', 'Squat', 'compound', 'push', 'unilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[], ARRAY[]::text[]),
  ('dumbbell-lunge', 'dumbbell-lunges', 'Dumbbell Lunges', 'Dumbbell Lunge', 'Lunge', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'dumbbell', ARRAY[]::text[], 'intermediate', 'Squat', 'compound', 'push', 'unilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('dumbbell-reverse-lunge', 'dumbbell-rear-lunge', 'Dumbbell Rear Lunge', 'Dumbbell Reverse Lunge', 'Lunge', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'dumbbell', ARRAY[]::text[], 'intermediate', 'Squat', 'compound', 'push', 'unilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('elevated-reverse-lunge', 'elevated-back-lunge', 'Elevated Back Lunge', 'Elevated Reverse Lunge', 'Lunge', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'dumbbell', ARRAY[]::text[], 'intermediate', 'Squat', 'compound', 'push', 'unilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('barbell-side-split-squat', 'barbell-side-split-squat', 'Barbell Side Split Squat', 'Barbell Side Split Squat', 'Split Squat', 'Strength', 'strength', 'quadriceps', ARRAY['adductors', 'glutes', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'barbell', ARRAY[]::text[], 'intermediate', 'Squat', 'compound', 'push', 'unilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('dumbbell-split-squat', 'split-squat-with-dumbbells', 'Split Squat with Dumbbells', 'Dumbbell Split Squat', 'Split Squat', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'dumbbell', ARRAY[]::text[], 'intermediate', 'Squat', 'compound', 'push', 'unilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('smith-machine-single-leg-split-squat', 'smith-single-leg-split-squat', 'Smith Single-Leg Split Squat', 'Smith Machine Single-Leg Split Squat', 'Split Squat', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'smith-machine', ARRAY[]::text[], 'intermediate', 'Squat', 'compound', 'push', 'unilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('suspended-split-squat', 'suspended-split-squat', 'Suspended Split Squat', 'Suspended Split Squat', 'Split Squat', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings', 'abdominals']::text[], ARRAY['obliques']::text[], 'suspension-trainer', ARRAY[]::text[], 'advanced', 'Squat', 'compound', 'push', 'unilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('barbell-step-up', 'barbell-step-ups', 'Barbell Step Ups', 'Barbell Step-Up', 'Step-Up', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'barbell', ARRAY[]::text[], 'intermediate', 'Squat', 'compound', 'push', 'unilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('dumbbell-step-up', 'dumbbell-step-ups', 'Dumbbell Step Ups', 'Dumbbell Step-Up', 'Step-Up', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'dumbbell', ARRAY[]::text[], 'intermediate', 'Squat', 'compound', 'push', 'unilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('cable-deadlift', 'cable-deadlifts', 'Cable Deadlifts', 'Cable Deadlift', 'Deadlift and Hip Hinge', 'Strength', 'strength', 'hamstrings', ARRAY['glutes', 'lower-back', 'quadriceps']::text[], ARRAY['abdominals']::text[], 'cable', ARRAY[]::text[], 'intermediate', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('car-deadlift', 'car-deadlift', 'Car Deadlift', 'Car Deadlift', 'Deadlift and Hip Hinge', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings', 'lower-back']::text[], ARRAY['abdominals', 'obliques']::text[], 'other', ARRAY[]::text[], 'advanced', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('leverage-deadlift', 'leverage-deadlift', 'Leverage Deadlift', 'Leverage Deadlift', 'Deadlift and Hip Hinge', 'Strength', 'strength', 'hamstrings', ARRAY['glutes', 'lower-back', 'quadriceps']::text[], ARRAY['abdominals']::text[], 'machine', ARRAY[]::text[], 'intermediate', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('single-arm-side-deadlift', 'one-arm-side-deadlift', 'One-Arm Side Deadlift', 'Single-Arm Side Deadlift', 'Deadlift and Hip Hinge', 'Strength', 'strength', 'hamstrings', ARRAY['glutes', 'obliques', 'quadriceps']::text[], ARRAY['abdominals']::text[], 'dumbbell', ARRAY[]::text[], 'advanced', 'Hinge', 'compound', 'pull', 'unilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('rickshaw-deadlift', 'rickshaw-deadlift', 'Rickshaw Deadlift', 'Rickshaw Deadlift', 'Deadlift and Hip Hinge', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings', 'lower-back']::text[], ARRAY['abdominals']::text[], 'other', ARRAY[]::text[], 'intermediate', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('trap-bar-deadlift', 'trap-bar-deadlift', 'Trap Bar Deadlift', 'Trap Bar Deadlift', 'Deadlift and Hip Hinge', 'Strength', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings', 'lower-back']::text[], ARRAY['abdominals']::text[], 'trap-bar', ARRAY[]::text[], 'intermediate', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('cable-hip-adduction', 'cable-hip-adduction', 'Cable Hip Adduction', 'Cable Hip Adduction', 'Hip Isolation', 'Hypertrophy', 'strength', 'adductors', ARRAY[]::text[], ARRAY['abdominals']::text[], 'cable', ARRAY[]::text[], 'beginner', 'Isolation', 'isolation', 'pull', 'unilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('banded-hip-flexion', 'hip-flexion-with-band', 'Hip Flexion with Band', 'Banded Hip Flexion', 'Hip Isolation', 'Hypertrophy', 'strength', 'hip-flexors', ARRAY[]::text[], ARRAY['abdominals']::text[], 'resistance-band', ARRAY[]::text[], 'beginner', 'Isolation', 'isolation', 'pull', 'unilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[], ARRAY[]::text[]),
  ('rear-leg-raise', 'rear-leg-raises', 'Rear Leg Raises', 'Rear Leg Raise', 'Hip Isolation', 'Hypertrophy', 'strength', 'glutes', ARRAY['hamstrings', 'lower-back']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'beginner', 'Isolation', 'isolation', 'push', 'unilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[], ARRAY[]::text[]),
  ('alternate-leg-diagonal-bound', 'alternate-leg-diagonal-bound', 'Alternate Leg Diagonal Bound', 'Alternate Leg Diagonal Bound', 'Plyometric and Jump', 'Plyometric', 'plyometrics', 'quadriceps', ARRAY['glutes', 'hamstrings', 'calves']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'intermediate', 'Locomotion', 'compound', 'push', 'unilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[], ARRAY[]::text[]),
  ('bench-jump', 'bench-jump', 'Bench Jump', 'Bench Jump', 'Plyometric and Jump', 'Plyometric', 'plyometrics', 'quadriceps', ARRAY['calves', 'glutes']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'intermediate', 'Locomotion', 'compound', 'push', 'bilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[], ARRAY[]::text[]),
  ('depth-jump-leap', 'depth-jump-leap', 'Depth Jump Leap', 'Depth Jump Leap', 'Plyometric and Jump', 'Plyometric', 'plyometrics', 'quadriceps', ARRAY['calves', 'glutes']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'advanced', 'Locomotion', 'compound', 'push', 'bilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[], ARRAY[]::text[]),
  ('dumbbell-seated-box-jump', 'dumbbell-seated-box-jump', 'Dumbbell Seated Box Jump', 'Dumbbell Seated Box Jump', 'Plyometric and Jump', 'Plyometric', 'plyometrics', 'quadriceps', ARRAY['glutes', 'calves']::text[], ARRAY['abdominals']::text[], 'dumbbell', ARRAY[]::text[], 'advanced', 'Locomotion', 'compound', 'push', 'bilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[], ARRAY[]::text[]),
  ('bodyweight-jump-squat', 'freehand-jump-squat', 'Freehand Jump Squat', 'Bodyweight Jump Squat', 'Plyometric and Jump', 'Plyometric', 'plyometrics', 'quadriceps', ARRAY['glutes', 'calves']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'intermediate', 'Squat', 'compound', 'push', 'bilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[], ARRAY[]::text[]),
  ('frog-hop', 'frog-hops', 'Frog Hops', 'Frog Hop', 'Plyometric and Jump', 'Plyometric', 'plyometrics', 'quadriceps', ARRAY['glutes', 'calves']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'beginner', 'Locomotion', 'compound', 'push', 'bilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[], ARRAY[]::text[]),
  ('front-cone-hop-hurdle-hop', 'front-cone-hops-or-hurdle-hops', 'Front Cone Hops (or hurdle hops)', 'Front Cone Hop / Hurdle Hop', 'Plyometric and Jump', 'Plyometric', 'plyometrics', 'quadriceps', ARRAY['calves']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'intermediate', 'Locomotion', 'compound', 'push', 'bilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[], ARRAY[]::text[]),
  ('linear-depth-jump', 'linear-depth-jump', 'Linear Depth Jump', 'Linear Depth Jump', 'Plyometric and Jump', 'Plyometric', 'plyometrics', 'quadriceps', ARRAY['calves', 'glutes']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'advanced', 'Locomotion', 'compound', 'push', 'bilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[], ARRAY[]::text[]),
  ('quick-leap', 'quick-leap', 'Quick Leap', 'Quick Leap', 'Plyometric and Jump', 'Plyometric', 'plyometrics', 'quadriceps', ARRAY['calves', 'glutes']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'intermediate', 'Locomotion', 'compound', 'push', 'bilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[], ARRAY[]::text[]),
  ('rocket-jump', 'rocket-jump', 'Rocket Jump', 'Rocket Jump', 'Plyometric and Jump', 'Plyometric', 'plyometrics', 'quadriceps', ARRAY['glutes', 'calves']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'intermediate', 'Locomotion', 'compound', 'push', 'bilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[], ARRAY[]::text[]),
  ('scissors-jump', 'scissors-jump', 'Scissors Jump', 'Scissors Jump', 'Plyometric and Jump', 'Plyometric', 'plyometrics', 'quadriceps', ARRAY['glutes', 'hamstrings', 'calves']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'intermediate', 'Locomotion', 'compound', 'push', 'unilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[], ARRAY[]::text[]),
  ('side-standing-long-jump', 'side-standing-long-jump', 'Side Standing Long Jump', 'Side Standing Long Jump', 'Plyometric and Jump', 'Plyometric', 'plyometrics', 'quadriceps', ARRAY['adductors', 'glutes', 'calves']::text[], ARRAY['obliques']::text[], 'bodyweight', ARRAY[]::text[], 'intermediate', 'Locomotion', 'compound', 'push', 'bilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[], ARRAY[]::text[]),
  ('single-leg-push-off', 'single-leg-push-off', 'Single Leg Push-off', 'Single-Leg Push-Off', 'Plyometric and Jump', 'Plyometric', 'plyometrics', 'quadriceps', ARRAY['glutes', 'calves']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'intermediate', 'Locomotion', 'compound', 'push', 'unilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[], ARRAY[]::text[]),
  ('single-leg-hop-progression', 'single-leg-hop-progression', 'Single-Leg Hop Progression', 'Single-Leg Hop Progression', 'Plyometric and Jump', 'Plyometric', 'plyometrics', 'quadriceps', ARRAY['glutes', 'calves']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'advanced', 'Locomotion', 'compound', 'push', 'unilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[], ARRAY[]::text[]),
  ('single-leg-lateral-hop', 'single-leg-lateral-hop', 'Single-Leg Lateral Hop', 'Single-Leg Lateral Hop', 'Plyometric and Jump', 'Plyometric', 'plyometrics', 'quadriceps', ARRAY['abductors', 'adductors', 'calves']::text[], ARRAY['obliques']::text[], 'bodyweight', ARRAY[]::text[], 'advanced', 'Locomotion', 'compound', 'push', 'unilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[], ARRAY[]::text[]),
  ('single-leg-stride-jump', 'single-leg-stride-jump', 'Single-Leg Stride Jump', 'Single-Leg Stride Jump', 'Plyometric and Jump', 'Plyometric', 'plyometrics', 'quadriceps', ARRAY['glutes', 'hamstrings', 'calves']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'advanced', 'Locomotion', 'compound', 'push', 'unilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[], ARRAY[]::text[]),
  ('split-jump', 'split-jump', 'Split Jump', 'Split Jump', 'Plyometric and Jump', 'Plyometric', 'plyometrics', 'quadriceps', ARRAY['glutes', 'hamstrings', 'calves']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'intermediate', 'Lunge', 'compound', 'push', 'unilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[], ARRAY[]::text[]),
  ('standing-long-jump', 'standing-long-jump', 'Standing Long Jump', 'Standing Long Jump', 'Plyometric and Jump', 'Plyometric', 'plyometrics', 'quadriceps', ARRAY['glutes', 'calves']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'intermediate', 'Locomotion', 'compound', 'push', 'bilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[], ARRAY[]::text[]),
  ('star-jump', 'star-jump', 'Star Jump', 'Star Jump', 'Plyometric and Jump', 'Plyometric', 'plyometrics', 'quadriceps', ARRAY['glutes', 'calves', 'shoulders']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'beginner', 'Locomotion', 'compound', 'push', 'bilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[], ARRAY[]::text[]),
  ('stride-jump-crossover', 'stride-jump-crossover', 'Stride Jump Crossover', 'Stride Jump Crossover', 'Plyometric and Jump', 'Plyometric', 'plyometrics', 'quadriceps', ARRAY['glutes', 'adductors', 'calves']::text[], ARRAY['obliques']::text[], 'bodyweight', ARRAY[]::text[], 'intermediate', 'Locomotion', 'compound', 'push', 'unilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[], ARRAY[]::text[]),
  ('weighted-jump-squat', 'weighted-jump-squat', 'Weighted Jump Squat', 'Weighted Jump Squat', 'Plyometric and Jump', 'Plyometric', 'plyometrics', 'quadriceps', ARRAY['glutes', 'calves']::text[], ARRAY['abdominals']::text[], 'dumbbell', ARRAY['Barbell', 'Bodyweight']::text[], 'advanced', 'Squat', 'compound', 'push', 'bilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[], ARRAY[]::text[]),
  ('bench-sprint', 'bench-sprint', 'Bench Sprint', 'Bench Sprint', 'Speed, Agility and Conditioning', 'Speed', 'cardio', 'quadriceps', ARRAY['hamstrings', 'calves']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'intermediate', 'Locomotion', 'compound', 'push', 'bilateral', 'TIME', ARRAY['TIME', 'DISTANCE']::text[], ARRAY[]::text[]),
  ('double-leg-butt-kick', 'double-leg-butt-kick', 'Double Leg Butt Kick', 'Double-Leg Butt Kick', 'Speed, Agility and Conditioning', 'Speed', 'cardio', 'hamstrings', ARRAY['calves', 'glutes']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'beginner', 'Locomotion', 'compound', 'pull', 'bilateral', 'TIME', ARRAY['TIME', 'DISTANCE']::text[], ARRAY[]::text[]),
  ('fast-skipping', 'fast-skipping', 'Fast Skipping', 'Fast Skipping', 'Speed, Agility and Conditioning', 'Speed', 'cardio', 'calves', ARRAY['quadriceps', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'beginner', 'Locomotion', 'compound', 'push', 'bilateral', 'TIME', ARRAY['TIME', 'DISTANCE']::text[], ARRAY[]::text[]),
  ('lunge-sprint', 'lunge-sprint', 'Lunge Sprint', 'Lunge Sprint', 'Speed, Agility and Conditioning', 'Speed', 'cardio', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'advanced', 'Lunge', 'compound', 'push', 'unilateral', 'TIME', ARRAY['TIME', 'DISTANCE']::text[], ARRAY[]::text[]),
  ('mountain-climber', 'mountain-climbers', 'Mountain Climbers', 'Mountain Climber', 'Speed, Agility and Conditioning', 'Speed', 'cardio', 'abdominals', ARRAY['shoulders', 'quadriceps']::text[], ARRAY['obliques']::text[], 'bodyweight', ARRAY[]::text[], 'beginner', 'Anti-Extension', 'compound', 'push', 'bilateral', 'TIME', ARRAY['TIME', 'DISTANCE']::text[], ARRAY[]::text[]),
  ('side-hop-sprint', 'side-hop-sprint', 'Side Hop-Sprint', 'Side Hop-Sprint', 'Speed, Agility and Conditioning', 'Speed', 'cardio', 'quadriceps', ARRAY['abductors', 'adductors', 'calves']::text[], ARRAY['obliques']::text[], 'bodyweight', ARRAY[]::text[], 'intermediate', 'Locomotion', 'compound', 'push', 'bilateral', 'TIME', ARRAY['TIME', 'DISTANCE']::text[], ARRAY[]::text[]),
  ('side-to-side-box-shuffle', 'side-to-side-box-shuffle', 'Side to Side Box Shuffle', 'Side-to-Side Box Shuffle', 'Speed, Agility and Conditioning', 'Speed', 'cardio', 'quadriceps', ARRAY['adductors', 'abductors', 'calves']::text[], ARRAY['obliques']::text[], 'bodyweight', ARRAY[]::text[], 'intermediate', 'Locomotion', 'compound', 'push', 'bilateral', 'TIME', ARRAY['TIME', 'DISTANCE']::text[], ARRAY[]::text[]),
  ('single-leg-butt-kick', 'single-leg-butt-kick', 'Single Leg Butt Kick', 'Single-Leg Butt Kick', 'Speed, Agility and Conditioning', 'Speed', 'cardio', 'hamstrings', ARRAY['calves', 'glutes']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'intermediate', 'Locomotion', 'compound', 'pull', 'unilateral', 'TIME', ARRAY['TIME', 'DISTANCE']::text[], ARRAY[]::text[]),
  ('single-cone-sprint-drill', 'single-cone-sprint-drill', 'Single-Cone Sprint Drill', 'Single-Cone Sprint Drill', 'Speed, Agility and Conditioning', 'Speed', 'cardio', 'quadriceps', ARRAY['hamstrings', 'calves']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'intermediate', 'Locomotion', 'compound', 'push', 'bilateral', 'TIME', ARRAY['TIME', 'DISTANCE']::text[], ARRAY[]::text[]),
  ('backward-drag', 'backward-drag', 'Backward Drag', 'Backward Drag', 'Sled and Functional Strength', 'Functional Training', 'strongman', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'other', ARRAY[]::text[], 'intermediate', 'Locomotion', 'compound', 'pull', 'bilateral', 'DISTANCE_LOAD', ARRAY['DISTANCE_LOAD', 'TIME', 'DISTANCE']::text[], ARRAY[]::text[]),
  ('bear-crawl-sled-drag', 'bear-crawl-sled-drags', 'Bear Crawl Sled Drags', 'Bear Crawl Sled Drag', 'Sled and Functional Strength', 'Functional Training', 'strongman', 'quadriceps', ARRAY['abdominals', 'shoulders']::text[], ARRAY['obliques']::text[], 'other', ARRAY[]::text[], 'advanced', 'Locomotion', 'compound', 'pull', 'bilateral', 'DISTANCE_LOAD', ARRAY['DISTANCE_LOAD', 'TIME', 'DISTANCE']::text[], ARRAY[]::text[]),
  ('harness-sled-drag', 'sled-drag-harness', 'Sled Drag - Harness', 'Harness Sled Drag', 'Sled and Functional Strength', 'Functional Training', 'strongman', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'other', ARRAY[]::text[], 'intermediate', 'Locomotion', 'compound', 'pull', 'bilateral', 'DISTANCE_LOAD', ARRAY['DISTANCE_LOAD', 'TIME', 'DISTANCE']::text[], ARRAY[]::text[]),
  ('sled-push', 'sled-push', 'Sled Push', 'Sled Push', 'Sled and Functional Strength', 'Functional Training', 'strongman', 'quadriceps', ARRAY['glutes', 'calves', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'other', ARRAY[]::text[], 'intermediate', 'Locomotion', 'compound', 'push', 'bilateral', 'DISTANCE_LOAD', ARRAY['DISTANCE_LOAD', 'TIME', 'DISTANCE']::text[], ARRAY[]::text[]),
  ('conans-wheel', 'conan-s-wheel', 'Conan''s Wheel', 'Conan''s Wheel', 'Sled and Functional Strength', 'Functional Training', 'strongman', 'quadriceps', ARRAY['abdominals', 'glutes', 'lower-back']::text[], ARRAY['obliques']::text[], 'other', ARRAY[]::text[], 'advanced', 'Carry', 'compound', 'push', 'bilateral', 'DISTANCE_LOAD', ARRAY['DISTANCE_LOAD', 'TIME', 'DISTANCE']::text[], ARRAY[]::text[]),
  ('sandbag-load', 'sandbag-load', 'Sandbag Load', 'Sandbag Load', 'Sled and Functional Strength', 'Functional Training', 'strongman', 'quadriceps', ARRAY['glutes', 'abdominals', 'lower-back']::text[], ARRAY['obliques']::text[], 'other', ARRAY[]::text[], 'advanced', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('tire-flip', 'tire-flip', 'Tire Flip', 'Tire Flip', 'Sled and Functional Strength', 'Functional Training', 'strongman', 'quadriceps', ARRAY['glutes', 'hamstrings', 'abdominals', 'lower-back']::text[], ARRAY['obliques']::text[], 'other', ARRAY[]::text[], 'advanced', 'Hinge', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('yoke-walk', 'yoke-walk', 'Yoke Walk', 'Yoke Walk', 'Sled and Functional Strength', 'Functional Training', 'strongman', 'quadriceps', ARRAY['abdominals', 'traps', 'lower-back']::text[], ARRAY['obliques']::text[], 'other', ARRAY[]::text[], 'advanced', 'Carry', 'compound', 'static', 'bilateral', 'DISTANCE_LOAD', ARRAY['DISTANCE_LOAD', 'TIME', 'DISTANCE']::text[], ARRAY[]::text[]),
  ('clean-from-blocks', 'clean-from-blocks', 'Clean from Blocks', 'Clean from Blocks', 'Olympic Weightlifting', 'Olympic Weightlifting', 'olympic-weightlifting', 'hamstrings', ARRAY['glutes', 'quadriceps', 'traps']::text[], ARRAY['abdominals', 'lower-back']::text[], 'barbell', ARRAY[]::text[], 'intermediate', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('clean-pull', 'clean-pull', 'Clean Pull', 'Clean Pull', 'Olympic Weightlifting', 'Olympic Weightlifting', 'olympic-weightlifting', 'hamstrings', ARRAY['glutes', 'quadriceps', 'traps']::text[], ARRAY['abdominals', 'lower-back']::text[], 'barbell', ARRAY[]::text[], 'intermediate', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('hang-clean', 'hang-clean', 'Hang Clean', 'Hang Clean', 'Olympic Weightlifting', 'Olympic Weightlifting', 'olympic-weightlifting', 'hamstrings', ARRAY['glutes', 'quadriceps', 'traps']::text[], ARRAY['abdominals', 'lower-back']::text[], 'barbell', ARRAY[]::text[], 'intermediate', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('hang-clean-below-knees', 'hang-clean-below-the-knees', 'Hang Clean - Below the Knees', 'Hang Clean Below Knees', 'Olympic Weightlifting', 'Olympic Weightlifting', 'olympic-weightlifting', 'hamstrings', ARRAY['glutes', 'quadriceps', 'traps']::text[], ARRAY['abdominals', 'lower-back']::text[], 'barbell', ARRAY[]::text[], 'intermediate', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('heaving-snatch-balance', 'heaving-snatch-balance', 'Heaving Snatch Balance', 'Heaving Snatch Balance', 'Olympic Weightlifting', 'Olympic Weightlifting', 'olympic-weightlifting', 'quadriceps', ARRAY['shoulders', 'lower-back', 'abdominals']::text[], ARRAY['obliques']::text[], 'barbell', ARRAY[]::text[], 'advanced', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('jerk-dip-squat', 'jerk-dip-squat', 'Jerk Dip Squat', 'Jerk Dip Squat', 'Olympic Weightlifting', 'Olympic Weightlifting', 'olympic-weightlifting', 'quadriceps', ARRAY['glutes', 'lower-back']::text[], ARRAY['abdominals']::text[], 'barbell', ARRAY[]::text[], 'intermediate', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('power-jerk', 'power-jerk', 'Power Jerk', 'Power Jerk', 'Olympic Weightlifting', 'Olympic Weightlifting', 'olympic-weightlifting', 'quadriceps', ARRAY['shoulders', 'abdominals', 'lower-back']::text[], ARRAY['obliques']::text[], 'barbell', ARRAY[]::text[], 'advanced', 'General', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('power-snatch-from-blocks', 'power-snatch-from-blocks', 'Power Snatch from Blocks', 'Power Snatch from Blocks', 'Olympic Weightlifting', 'Olympic Weightlifting', 'olympic-weightlifting', 'hamstrings', ARRAY['glutes', 'quadriceps', 'shoulders', 'traps']::text[], ARRAY['abdominals', 'lower-back']::text[], 'barbell', ARRAY[]::text[], 'advanced', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('snatch', 'snatch', 'Snatch', 'Snatch', 'Olympic Weightlifting', 'Olympic Weightlifting', 'olympic-weightlifting', 'hamstrings', ARRAY['glutes', 'quadriceps', 'shoulders', 'traps']::text[], ARRAY['abdominals', 'lower-back']::text[], 'barbell', ARRAY[]::text[], 'advanced', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('snatch-balance', 'snatch-balance', 'Snatch Balance', 'Snatch Balance', 'Olympic Weightlifting', 'Olympic Weightlifting', 'olympic-weightlifting', 'quadriceps', ARRAY['shoulders', 'lower-back', 'abdominals']::text[], ARRAY['obliques']::text[], 'barbell', ARRAY[]::text[], 'advanced', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('snatch-from-blocks', 'snatch-from-blocks', 'Snatch from Blocks', 'Snatch from Blocks', 'Olympic Weightlifting', 'Olympic Weightlifting', 'olympic-weightlifting', 'hamstrings', ARRAY['glutes', 'quadriceps', 'shoulders', 'traps']::text[], ARRAY['abdominals', 'lower-back']::text[], 'barbell', ARRAY[]::text[], 'advanced', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('split-clean', 'split-clean', 'Split Clean', 'Split Clean', 'Olympic Weightlifting', 'Olympic Weightlifting', 'olympic-weightlifting', 'hamstrings', ARRAY['glutes', 'quadriceps', 'traps']::text[], ARRAY['abdominals', 'lower-back']::text[], 'barbell', ARRAY[]::text[], 'advanced', 'Hinge', 'compound', 'pull', 'unilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('split-jerk', 'split-jerk', 'Split Jerk', 'Split Jerk', 'Olympic Weightlifting', 'Olympic Weightlifting', 'olympic-weightlifting', 'quadriceps', ARRAY['shoulders', 'abdominals', 'lower-back']::text[], ARRAY['obliques']::text[], 'barbell', ARRAY[]::text[], 'advanced', 'Lunge', 'compound', 'push', 'unilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('squat-jerk', 'squat-jerk', 'Squat Jerk', 'Squat Jerk', 'Olympic Weightlifting', 'Olympic Weightlifting', 'olympic-weightlifting', 'quadriceps', ARRAY['shoulders', 'abdominals', 'lower-back']::text[], ARRAY['obliques']::text[], 'barbell', ARRAY[]::text[], 'advanced', 'Squat', 'compound', 'push', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[], ARRAY[]::text[]),
  ('all-fours-quad-stretch', 'all-fours-quad-stretch', 'All Fours Quad Stretch', 'All-Fours Quad Stretch', 'Quadriceps Stretching', 'Flexibility', 'stretching', 'quadriceps', ARRAY[]::text[], ARRAY[]::text[], 'bodyweight', ARRAY[]::text[], 'beginner', 'Mobility', 'isolation', 'static', 'bilateral', 'HOLD', ARRAY['HOLD', 'TIME']::text[], ARRAY[]::text[]),
  ('prone-quadriceps-stretch', 'lying-prone-quadriceps', 'Lying Prone Quadriceps', 'Prone Quadriceps Stretch', 'Quadriceps Stretching', 'Flexibility', 'stretching', 'quadriceps', ARRAY[]::text[], ARRAY[]::text[], 'bodyweight', ARRAY[]::text[], 'beginner', 'Mobility', 'isolation', 'static', 'bilateral', 'HOLD', ARRAY['HOLD', 'TIME']::text[], ARRAY[]::text[]),
  ('side-lying-quad-stretch', 'on-your-side-quad-stretch', 'On Your Side Quad Stretch', 'Side-Lying Quad Stretch', 'Quadriceps Stretching', 'Flexibility', 'stretching', 'quadriceps', ARRAY[]::text[], ARRAY[]::text[], 'bodyweight', ARRAY[]::text[], 'beginner', 'Mobility', 'isolation', 'static', 'unilateral', 'HOLD', ARRAY['HOLD', 'TIME']::text[], ARRAY[]::text[]),
  ('supine-quad-stretch', 'on-your-back-quad-stretch', 'On-Your-Back Quad Stretch', 'Supine Quad Stretch', 'Quadriceps Stretching', 'Flexibility', 'stretching', 'quadriceps', ARRAY[]::text[], ARRAY[]::text[], 'bodyweight', ARRAY[]::text[], 'beginner', 'Mobility', 'isolation', 'static', 'unilateral', 'HOLD', ARRAY['HOLD', 'TIME']::text[], ARRAY[]::text[]),
  ('quad-stretch', 'quad-stretch', 'Quad Stretch', 'Quad Stretch', 'Quadriceps Stretching', 'Flexibility', 'stretching', 'quadriceps', ARRAY[]::text[], ARRAY[]::text[], 'bodyweight', ARRAY[]::text[], 'beginner', 'Mobility', 'isolation', 'static', 'unilateral', 'HOLD', ARRAY['HOLD', 'TIME']::text[], ARRAY[]::text[]),
  ('standing-elevated-quad-stretch', 'standing-elevated-quad-stretch', 'Standing Elevated Quad Stretch', 'Standing Elevated Quad Stretch', 'Quadriceps Stretching', 'Flexibility', 'stretching', 'quadriceps', ARRAY[]::text[], ARRAY[]::text[], 'bodyweight', ARRAY[]::text[], 'beginner', 'Mobility', 'isolation', 'static', 'unilateral', 'HOLD', ARRAY['HOLD', 'TIME']::text[], ARRAY[]::text[]),
  ('intermediate-hip-flexor-and-quad-stretch', 'intermediate-hip-flexor-and-quad-stretch', 'Intermediate Hip Flexor and Quad Stretch', 'Intermediate Hip Flexor and Quad Stretch', 'Hip Flexor Stretching', 'Flexibility', 'stretching', 'hip-flexors', ARRAY['quadriceps']::text[], ARRAY[]::text[], 'bodyweight', ARRAY[]::text[], 'beginner', 'Mobility', 'isolation', 'static', 'unilateral', 'HOLD', ARRAY['HOLD', 'TIME']::text[], ARRAY[]::text[]),
  ('kneeling-hip-flexor-stretch', 'kneeling-hip-flexor', 'Kneeling Hip Flexor', 'Kneeling Hip Flexor Stretch', 'Hip Flexor Stretching', 'Flexibility', 'stretching', 'hip-flexors', ARRAY['quadriceps']::text[], ARRAY[]::text[], 'bodyweight', ARRAY[]::text[], 'beginner', 'Mobility', 'isolation', 'static', 'unilateral', 'HOLD', ARRAY['HOLD', 'TIME']::text[], ARRAY[]::text[]),
  ('standing-hip-flexor-stretch', 'standing-hip-flexors', 'Standing Hip Flexors', 'Standing Hip Flexor Stretch', 'Hip Flexor Stretching', 'Flexibility', 'stretching', 'hip-flexors', ARRAY['quadriceps']::text[], ARRAY[]::text[], 'bodyweight', ARRAY[]::text[], 'beginner', 'Mobility', 'isolation', 'static', 'unilateral', 'HOLD', ARRAY['HOLD', 'TIME']::text[], ARRAY[]::text[]),
  ('iron-cross-stretch', 'iron-crosses-stretch', 'Iron Crosses (stretch)', 'Iron Cross Stretch', 'Mobility, Yoga and Recovery', 'Flexibility', 'stretching', 'glutes', ARRAY['lower-back']::text[], ARRAY[]::text[], 'bodyweight', ARRAY[]::text[], 'beginner', 'Mobility', 'isolation', 'static', 'bilateral', 'HOLD', ARRAY['HOLD', 'TIME']::text[], ARRAY[]::text[]),
  ('looking-at-ceiling', 'looking-at-ceiling', 'Looking At Ceiling', 'Looking at Ceiling', 'Mobility, Yoga and Recovery', 'Flexibility', 'stretching', 'quadriceps', ARRAY[]::text[], ARRAY[]::text[], 'bodyweight', ARRAY[]::text[], 'beginner', 'Mobility', 'isolation', 'static', 'bilateral', 'HOLD', ARRAY['HOLD', 'TIME']::text[], ARRAY[]::text[]),
  ('one-half-locust', 'one-half-locust', 'One Half Locust', 'One Half Locust', 'Mobility, Yoga and Recovery', 'Mobility', 'mobility', 'lower-back', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'beginner', 'Mobility', 'isolation', 'static', 'bilateral', 'HOLD', ARRAY['HOLD', 'TIME']::text[], ARRAY[]::text[]),
  ('quadriceps-self-myofascial-release-smr', 'quadriceps-smr', 'Quadriceps-SMR', 'Quadriceps Self-Myofascial Release (SMR)', 'Mobility, Yoga and Recovery', 'Recovery', 'mobility', 'quadriceps', ARRAY[]::text[], ARRAY[]::text[], 'foam-roller', ARRAY[]::text[], 'beginner', 'Mobility', 'isolation', 'static', 'bilateral', 'TIME', ARRAY['TIME', 'DISTANCE']::text[], ARRAY[]::text[]);

-- Fail loudly if a lookup this file assumes is missing, rather than
-- updating half the set and leaving the rest legacy.
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM _leg_master m
    LEFT JOIN exercise_categories c ON c.slug = m.category_slug
    LEFT JOIN muscles pm ON pm.slug = m.primary_muscle
    LEFT JOIN equipment_types q ON q.slug = m.equipment
    WHERE c.id IS NULL OR pm.id IS NULL OR q.id IS NULL
  ) THEN
    RAISE EXCEPTION 'leg master: unresolved category/muscle/equipment lookup';
  END IF;
END $$;

DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM _leg_master m
    CROSS JOIN LATERAL unnest(m.secondary_muscles || m.stabilizers) s(slug)
    LEFT JOIN muscles mu ON mu.slug = s.slug
    WHERE mu.id IS NULL
  ) THEN
    RAISE EXCEPTION 'leg master: unresolved secondary/stabilizer muscle';
  END IF;
END $$;

-- ── 3. Reuse the legacy row: canonical slug first ───────────────────────
--
-- Renaming before inserting keeps the id (and therefore every plan row and
-- logged set) attached to the exercise the trainer already used.
UPDATE exercises e
SET slug = m.slug
FROM _leg_master m
WHERE e.slug = m.old_slug
  AND e.slug <> m.slug
  AND e.organization_id IS NULL
  AND e.deleted_at IS NULL;

-- A fresh or restored database may not have imported the legacy dataset.
-- Insert what the rename could not reuse; the update below fills it out.
INSERT INTO exercises (name, slug, muscle_group)
SELECT m.name, m.slug, 
       (SELECT body_region FROM muscles WHERE slug = m.primary_muscle)
FROM _leg_master m
WHERE NOT EXISTS (
  SELECT 1 FROM exercises e WHERE e.slug = m.slug AND e.deleted_at IS NULL
);

-- ── 4. Canonical metadata ───────────────────────────────────────────────
--
-- Descriptions, instructions, cues, safety notes and media are deliberately
-- not touched: this migration is a classification, not an authoring pass.
UPDATE exercises e
SET name = m.name,
    family = m.family,
    training_type = m.training_type,
    category_id = c.id,
    exercise_type = c.name,
    primary_muscle_id = pm.id,
    target_muscle = pm.name,
    muscle_group = pm.body_region,
    body_part = pm.body_region,
    equipment_id = q.id,
    equipment = q.name,
    equipment_alternatives = m.equipment_alternatives,
    difficulty = m.difficulty,
    movement_pattern = m.movement_pattern,
    mechanic = m.mechanic,
    force = m.force,
    laterality = m.laterality,
    verification_status = 'needs_review',
    prescription_mode_primary = m.tracking_mode,
    prescription_mode_allowed = m.allowed_modes,
    visibility = 'public',
    is_active = TRUE,
    archived_at = NULL,
    updated_at = NOW()
FROM _leg_master m
JOIN exercise_categories c ON c.slug = m.category_slug
JOIN muscles pm ON pm.slug = m.primary_muscle
JOIN equipment_types q ON q.slug = m.equipment
WHERE e.slug = m.slug
  AND e.organization_id IS NULL
  AND e.deleted_at IS NULL;

-- ── 5. Muscle map: primary, secondary, stabilizer ────────────────────────
--
-- Replace, do not merge: the legacy map can name a muscle the row no longer
-- claims, and a map that disagrees with the primary column is the defect
-- 288 already had to repair once.
DELETE FROM exercise_muscles em
USING exercises e, _leg_master m
WHERE em.exercise_id = e.id AND e.slug = m.slug;

INSERT INTO exercise_muscles (exercise_id, muscle_id, role)
SELECT e.id, mu.id, 'primary'
FROM _leg_master m
JOIN exercises e ON e.slug = m.slug AND e.deleted_at IS NULL
JOIN muscles mu ON mu.slug = m.primary_muscle
ON CONFLICT (exercise_id, muscle_id) DO UPDATE SET role = EXCLUDED.role;

INSERT INTO exercise_muscles (exercise_id, muscle_id, role)
SELECT e.id, mu.id, 'secondary'
FROM _leg_master m
JOIN exercises e ON e.slug = m.slug AND e.deleted_at IS NULL
JOIN LATERAL unnest(m.secondary_muscles) s(slug) ON TRUE
JOIN muscles mu ON mu.slug = s.slug
ON CONFLICT (exercise_id, muscle_id) DO UPDATE SET role = EXCLUDED.role;

INSERT INTO exercise_muscles (exercise_id, muscle_id, role)
SELECT e.id, mu.id, 'stabilizer'
FROM _leg_master m
JOIN exercises e ON e.slug = m.slug AND e.deleted_at IS NULL
JOIN LATERAL unnest(m.stabilizers) s(slug) ON TRUE
JOIN muscles mu ON mu.slug = s.slug
ON CONFLICT (exercise_id, muscle_id) DO UPDATE SET role = EXCLUDED.role;

-- `secondary_muscles` is the legacy text copy; rebuild it from the map so a
-- reader never sees the old movers. NULL means "no secondary movers".
UPDATE exercises e
SET secondary_muscles = (
  SELECT string_agg(lower(mu.name), ', ' ORDER BY mu.sort_order)
  FROM exercise_muscles em
  JOIN muscles mu ON mu.id = em.muscle_id
  WHERE em.exercise_id = e.id AND em.role = 'secondary'
)
FROM _leg_master m
WHERE e.slug = m.slug AND e.deleted_at IS NULL;

-- ── 6. Aliases: the old spelling stays searchable ───────────────────────
--
-- search. `old_name` is the name this row had before step 3.
INSERT INTO exercise_aliases (exercise_id, organization_id, alias)
SELECT e.id, NULL, m.old_name
FROM _leg_master m
JOIN exercises e ON e.slug = m.slug AND e.organization_id IS NULL AND e.deleted_at IS NULL
WHERE btrim(regexp_replace(lower(m.old_name), '[^a-z0-9]+', ' ', 'g')) <>
      btrim(regexp_replace(lower(m.name),     '[^a-z0-9]+', ' ', 'g'))
ON CONFLICT DO NOTHING;

-- A merged duplicate is absorbed by name, not by id: its row is archived in
-- step 7, and the name trainers still type resolves to the survivor.
INSERT INTO exercise_aliases (exercise_id, organization_id, alias)
SELECT keep.id, NULL, dup.name
FROM _leg_master m
JOIN exercises keep ON keep.slug = m.slug AND keep.organization_id IS NULL AND keep.deleted_at IS NULL
JOIN LATERAL unnest(m.merge_aliases) d(slug) ON TRUE
JOIN exercises dup ON dup.slug = d.slug AND dup.organization_id IS NULL AND dup.deleted_at IS NULL
WHERE btrim(regexp_replace(lower(dup.name),  '[^a-z0-9]+', ' ', 'g')) <>
      btrim(regexp_replace(lower(keep.name), '[^a-z0-9]+', ' ', 'g'))
ON CONFLICT DO NOTHING;

-- Old names belong in the full-text vector too, so the command palette and
-- the list endpoint both find `Leg Extensions` after it became `Leg Extension`.
UPDATE exercises e
SET search_keywords = NULLIF(btrim(concat_ws(
  ' ', e.search_keywords,
  (SELECT string_agg(a.alias, ' ') FROM exercise_aliases a
    WHERE a.exercise_id = e.id AND a.organization_id IS NULL
      AND position(lower(a.alias) in lower(coalesce(e.search_keywords, ''))) = 0)
)), '')
FROM _leg_master m
WHERE e.slug = m.slug AND e.deleted_at IS NULL;

-- ── 7. Archive the legacy Quadriceps rows that are not in the master set ──
--
-- Soft-delete only. Their ids stay valid for old plans and logs. A custom
-- studio row is never touched: this is the shared library cleanup.
UPDATE exercises
SET verification_status = 'duplicate_review'
WHERE organization_id IS NULL
  AND deleted_at IS NULL
  AND slug IN ('squat', 'front-squat-clean-grip', 'sit-squats')
  AND verification_status IS DISTINCT FROM 'duplicate_review';

UPDATE exercises e
SET archived_at = NOW(),
    is_active = FALSE
WHERE e.organization_id IS NULL
  AND e.deleted_at IS NULL
  AND e.archived_at IS NULL
  AND e.primary_muscle_id = (SELECT id FROM muscles WHERE slug = 'quadriceps')
  AND NOT EXISTS (SELECT 1 FROM _leg_master m WHERE m.slug = e.slug);

DROP TABLE _leg_master;

