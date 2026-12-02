-- 300_exercise_master_library.sql
-- Import the supplied 592-record Exercise_Master_Library.json into the single
-- Global Exercise Master Database, reusing every row that already exists.
--
-- ── Scope ────────────────────────────────────────────────────────────────
--
-- 592 source records: 211 are the canonical rows 297/298 already imported,
-- 63 are other live legacy rows with the same identity, 3 are the duplicate
-- rows 297 archived, and 315 are new. The 3 archived duplicates stay archived
-- and keep `duplicate_review`; they are not silently merged. The other 589
-- records resolve to one active canonical row each, and every one keeps its
-- existing id, plan rows and logged history.
--
-- ── Rules ────────────────────────────────────────────────────────────────
--
-- · No hard DELETE and no archive. Existing rows outside the set are untouched.
-- · Matching is slug -> exact normalised name -> global alias, never name
--   similarity. Only shared rows (organization_id IS NULL) are touched; a
--   trainer's custom row is never renamed, remapped or overwritten.
-- · Names, descriptions, instructions, cues and media are never rewritten.
--   A matched row that already has a canonical name keeps it; the supplied
--   name becomes a searchable alias. New rows carry no invented prose/media.
-- · body_group stores the supplied nine-group taxonomy. muscle_group stays the
--   anatomical region the programming engine already reads.
-- · targetAssociation supplies the muscle map. Its first muscle is primary,
--   the rest are secondary. Stabilizers are not fabricated. A mobility row's
--   target is stored as `stretched` (the fourth role this migration adds),
--   except SMR/manual-resistance rows, which stay primary.
-- · `Unspecified?` and `Dumbbell / Kettlebell` equipment stay NULL: the
--   source does not name one implement, and guessing would be a false claim.
-- · Every imported row is `needs_review`; the source's "Proposed" and
--   "Review" labels are both preliminary editorial metadata, not verification.
-- · Idempotent: the temp table is rebuilt, inserts are guarded by NOT EXISTS,
--   aliases/muscles use ON CONFLICT, and re-running converges on the same rows.

-- ── 1. The supplied set ──────────────────────────────────────────────────

DROP TABLE IF EXISTS _exercise_master;
CREATE TEMP TABLE _exercise_master (
  source_id TEXT PRIMARY KEY,
  slug TEXT NOT NULL,
  name TEXT NOT NULL,
  body_group TEXT NOT NULL,
  target TEXT NOT NULL,
  equipment_slug TEXT,
  family TEXT NOT NULL,
  training_type TEXT NOT NULL,
  category_slug TEXT NOT NULL,
  movement_pattern TEXT NOT NULL,
  primary_muscle TEXT NOT NULL,
  secondary_muscles TEXT[] NOT NULL DEFAULT '{}',
  role_stretched BOOLEAN NOT NULL DEFAULT FALSE,
  tracking_mode TEXT NOT NULL,
  allowed_modes TEXT[] NOT NULL,
  aliases TEXT[] NOT NULL DEFAULT '{}'
);

INSERT INTO _exercise_master (
  source_id, slug, name, body_group, target, equipment_slug, family,
  training_type, category_slug, movement_pattern, primary_muscle,
  secondary_muscles, role_stretched, tracking_mode, allowed_modes, aliases
) VALUES
  ('EX0001', 'barbell-curl', 'Barbell Curl', 'Arms', 'Biceps', 'barbell', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'biceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0002', 'barbell-drag-curl', 'Barbell Drag Curl', 'Arms', 'Biceps', 'barbell', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'biceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0003', 'barbell-preacher-curl', 'Barbell Preacher Curl', 'Arms', 'Biceps', 'barbell', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'biceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0004', 'ez-bar-curl', 'EZ-Bar Curl', 'Arms', 'Biceps', 'barbell', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'biceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0005', 'reverse-barbell-curl', 'Reverse Barbell Curl', 'Arms', 'Biceps', 'barbell', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'biceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0006', 'bodyweight-biceps-curl', 'Bodyweight Biceps Curl', 'Arms', 'Biceps', 'bodyweight', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'biceps', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0007', 'ring-biceps-curl', 'Ring Biceps Curl', 'Arms', 'Biceps', 'bodyweight', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'biceps', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0008', 'bayesian-cable-curl', 'Bayesian Cable Curl', 'Arms', 'Biceps', 'cable', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'biceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0009', 'cable-curl', 'Cable Curl', 'Arms', 'Biceps', 'cable', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'biceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0010', 'cable-preacher-curl', 'Cable Preacher Curl', 'Arms', 'Biceps', 'cable', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'biceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0011', 'high-cable-curl', 'High Cable Curl', 'Arms', 'Biceps', 'cable', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'biceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0012', 'reverse-cable-curl', 'Reverse Cable Curl', 'Arms', 'Biceps', 'cable', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'biceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0013', 'rope-hammer-curl', 'Rope Hammer Curl', 'Arms', 'Biceps', 'cable', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'biceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0014', 'single-arm-cable-curl', 'Single-Arm Cable Curl', 'Arms', 'Biceps', 'cable', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'biceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0015', 'alternating-dumbbell-curl', 'Alternating Dumbbell Curl', 'Arms', 'Biceps', 'dumbbell', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'biceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0016', 'concentration-curl', 'Concentration Curl', 'Arms', 'Biceps', 'dumbbell', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'biceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0017', 'cross-body-hammer-curl', 'Cross-Body Hammer Curl', 'Arms', 'Biceps', 'dumbbell', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'biceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0018', 'dumbbell-curl', 'Dumbbell Curl', 'Arms', 'Biceps', 'dumbbell', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'biceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0019', 'dumbbell-preacher-curl', 'Dumbbell Preacher Curl', 'Arms', 'Biceps', 'dumbbell', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'biceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0020', 'hammer-curl', 'Hammer Curl', 'Arms', 'Biceps', 'dumbbell', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'biceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0021', 'incline-dumbbell-curl', 'Incline Dumbbell Curl', 'Arms', 'Biceps', 'dumbbell', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'biceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0022', 'spider-curl', 'Spider Curl', 'Arms', 'Biceps', 'dumbbell', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'biceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0023', 'zottman-curl', 'Zottman Curl', 'Arms', 'Biceps', 'dumbbell', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'biceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0024', 'kettlebell-curl', 'Kettlebell Curl', 'Arms', 'Biceps', 'kettlebell', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'biceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0025', 'kettlebell-hammer-curl', 'Kettlebell Hammer Curl', 'Arms', 'Biceps', 'kettlebell', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'biceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0026', 'machine-biceps-curl', 'Machine Biceps Curl', 'Arms', 'Biceps', 'machine', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'biceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0027', 'machine-preacher-curl', 'Machine Preacher Curl', 'Arms', 'Biceps', 'machine', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'biceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0028', 'band-biceps-curl', 'Band Biceps Curl', 'Arms', 'Biceps', 'resistance-band', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'biceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0029', 'band-hammer-curl', 'Band Hammer Curl', 'Arms', 'Biceps', 'resistance-band', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'biceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0030', 'barbell-wrist-curl', 'Barbell Wrist Curl', 'Arms', 'Forearms', 'barbell', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'forearms', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0031', 'behind-the-back-wrist-curl', 'Behind-the-Back Wrist Curl', 'Arms', 'Forearms', 'barbell', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'forearms', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0032', 'reverse-barbell-wrist-curl', 'Reverse Barbell Wrist Curl', 'Arms', 'Forearms', 'barbell', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'forearms', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0033', 'dead-hang', 'Dead Hang', 'Arms', 'Forearms', 'bodyweight', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'forearms', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0034', 'fingertip-hold', 'Fingertip Hold', 'Arms', 'Forearms', 'bodyweight', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'forearms', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0035', 'towel-hang', 'Towel Hang', 'Arms', 'Forearms', 'bodyweight', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'forearms', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0036', 'cable-reverse-wrist-curl', 'Cable Reverse Wrist Curl', 'Arms', 'Forearms', 'cable', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'forearms', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0037', 'cable-wrist-curl', 'Cable Wrist Curl', 'Arms', 'Forearms', 'cable', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'forearms', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0038', 'dumbbell-reverse-wrist-curl', 'Dumbbell Reverse Wrist Curl', 'Arms', 'Forearms', 'dumbbell', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'forearms', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0039', 'dumbbell-wrist-curl', 'Dumbbell Wrist Curl', 'Arms', 'Forearms', 'dumbbell', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'forearms', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0040', 'dumbbell-wrist-pronation', 'Dumbbell Wrist Pronation', 'Arms', 'Forearms', 'dumbbell', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'forearms', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0041', 'dumbbell-wrist-supination', 'Dumbbell Wrist Supination', 'Arms', 'Forearms', 'dumbbell', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'forearms', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0042', 'hand-gripper', 'Hand Gripper', 'Arms', 'Forearms', 'other', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'forearms', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0043', 'plate-pinch-hold', 'Plate Pinch Hold', 'Arms', 'Forearms', 'other', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'forearms', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0044', 'wrist-roller', 'Wrist Roller', 'Arms', 'Forearms', 'other', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'forearms', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0045', 'barbell-overhead-triceps-extension', 'Barbell Overhead Triceps Extension', 'Arms', 'Triceps', 'barbell', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'triceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0046', 'barbell-skull-crusher', 'Barbell Skull Crusher', 'Arms', 'Triceps', 'barbell', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'triceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0047', 'ez-bar-skull-crusher', 'EZ-Bar Skull Crusher', 'Arms', 'Triceps', 'barbell', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'triceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0048', 'jm-press', 'JM Press', 'Arms', 'Triceps', 'barbell', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'triceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0049', 'bench-dip', 'Bench Dip', 'Arms', 'Triceps', 'bodyweight', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'triceps', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0050', 'bodyweight-triceps-extension', 'Bodyweight Triceps Extension', 'Arms', 'Triceps', 'bodyweight', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'triceps', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0051', 'triceps-dip', 'Triceps Dip', 'Arms', 'Triceps', 'bodyweight', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'triceps', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0052', 'cable-triceps-kickback', 'Cable Triceps Kickback', 'Arms', 'Triceps', 'cable', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'triceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0053', 'overhead-cable-triceps-extension', 'Overhead Cable Triceps Extension', 'Arms', 'Triceps', 'cable', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'triceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0054', 'reverse-grip-triceps-pushdown', 'Reverse-Grip Triceps Pushdown', 'Arms', 'Triceps', 'cable', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'triceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0055', 'rope-triceps-pushdown', 'Rope Triceps Pushdown', 'Arms', 'Triceps', 'cable', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'triceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0056', 'single-arm-cable-pushdown', 'Single-Arm Cable Pushdown', 'Arms', 'Triceps', 'cable', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'triceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0057', 'straight-bar-triceps-pushdown', 'Straight-Bar Triceps Pushdown', 'Arms', 'Triceps', 'cable', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'triceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0058', 'dumbbell-overhead-triceps-extension', 'Dumbbell Overhead Triceps Extension', 'Arms', 'Triceps', 'dumbbell', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'triceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0059', 'dumbbell-skull-crusher', 'Dumbbell Skull Crusher', 'Arms', 'Triceps', 'dumbbell', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'triceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0060', 'dumbbell-triceps-kickback', 'Dumbbell Triceps Kickback', 'Arms', 'Triceps', 'dumbbell', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'triceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0061', 'single-arm-dumbbell-overhead-triceps-extension', 'Single-Arm Dumbbell Overhead Triceps Extension', 'Arms', 'Triceps', 'dumbbell', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'triceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0062', 'tate-press', 'Tate Press', 'Arms', 'Triceps', 'dumbbell', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'triceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0063', 'kettlebell-overhead-triceps-extension', 'Kettlebell Overhead Triceps Extension', 'Arms', 'Triceps', 'kettlebell', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'triceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0064', 'kettlebell-triceps-extension', 'Kettlebell Triceps Extension', 'Arms', 'Triceps', 'kettlebell', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'triceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0065', 'assisted-triceps-dip', 'Assisted Triceps Dip', 'Arms', 'Triceps', 'machine', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'triceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0066', 'machine-triceps-extension', 'Machine Triceps Extension', 'Arms', 'Triceps', 'machine', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'triceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0067', 'seated-dip-machine', 'Seated Dip Machine', 'Arms', 'Triceps', 'machine', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'triceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0068', 'band-overhead-triceps-extension', 'Band Overhead Triceps Extension', 'Arms', 'Triceps', 'resistance-band', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'triceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0069', 'band-triceps-pushdown', 'Band Triceps Pushdown', 'Arms', 'Triceps', 'resistance-band', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'triceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0070', 'barbell-pullover', 'Barbell Pullover', 'Back', 'Lats / upper back', 'barbell', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0071', 'barbell-shrug', 'Barbell Shrug', 'Back', 'Lats / upper back', 'barbell', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0072', 'bent-over-barbell-row', 'Bent-Over Barbell Row', 'Back', 'Lats / upper back', 'barbell', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0073', 'meadows-row', 'Meadows Row', 'Back', 'Lats / upper back', 'barbell', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0074', 'pendlay-row', 'Pendlay Row', 'Back', 'Lats / upper back', 'barbell', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0075', 'rack-pull', 'Rack Pull', 'Back', 'Lats / upper back', 'barbell', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0076', 'reverse-grip-barbell-row', 'Reverse-Grip Barbell Row', 'Back', 'Lats / upper back', 'barbell', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0077', 'seal-row', 'Seal Row', 'Back', 'Lats / upper back', 'barbell', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0078', 't-bar-row', 'T-Bar Row', 'Back', 'Lats / upper back', 'barbell', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0079', 'yates-row', 'Yates Row', 'Back', 'Lats / upper back', 'barbell', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0080', 'chin-up', 'Chin-Up', 'Back', 'Lats / upper back', 'bodyweight', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0081', 'commando-pull-up', 'Commando Pull-Up', 'Back', 'Lats / upper back', 'bodyweight', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0082', 'inverted-row', 'Inverted Row', 'Back', 'Lats / upper back', 'bodyweight', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0083', 'neutral-grip-pull-up', 'Neutral-Grip Pull-Up', 'Back', 'Lats / upper back', 'bodyweight', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0084', 'prone-t-raise', 'Prone T Raise', 'Back', 'Lats / upper back', 'bodyweight', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0085', 'prone-y-raise', 'Prone Y Raise', 'Back', 'Lats / upper back', 'bodyweight', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0086', 'pull-up', 'Pull-Up', 'Back', 'Lats / upper back', 'bodyweight', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0087', 'scapular-pull-up', 'Scapular Pull-Up', 'Back', 'Lats / upper back', 'bodyweight', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0088', 'superman', 'Superman', 'Back', 'Lats / upper back', 'bodyweight', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0089', 'wide-grip-inverted-row', 'Wide-Grip Inverted Row', 'Back', 'Lats / upper back', 'bodyweight', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0090', 'wide-grip-pull-up', 'Wide-Grip Pull-Up', 'Back', 'Lats / upper back', 'bodyweight', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0091', 'cable-pullover', 'Cable Pullover', 'Back', 'Lats / upper back', 'cable', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0092', 'cable-shrug', 'Cable Shrug', 'Back', 'Lats / upper back', 'cable', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0093', 'close-grip-lat-pulldown', 'Close-Grip Lat Pulldown', 'Back', 'Lats / upper back', 'cable', 'Pull / row', 'Strength', 'strength', 'Vertical Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0094', 'lat-pulldown', 'Lat Pulldown', 'Back', 'Lats / upper back', 'cable', 'Pull / row', 'Strength', 'strength', 'Vertical Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0095', 'neutral-grip-lat-pulldown', 'Neutral-Grip Lat Pulldown', 'Back', 'Lats / upper back', 'cable', 'Pull / row', 'Strength', 'strength', 'Vertical Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0096', 'reverse-grip-lat-pulldown', 'Reverse-Grip Lat Pulldown', 'Back', 'Lats / upper back', 'cable', 'Pull / row', 'Strength', 'strength', 'Vertical Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0097', 'seated-cable-row', 'Seated Cable Row', 'Back', 'Lats / upper back', 'cable', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0098', 'single-arm-cable-row', 'Single-Arm Cable Row', 'Back', 'Lats / upper back', 'cable', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0099', 'single-arm-lat-pulldown', 'Single-Arm Lat Pulldown', 'Back', 'Lats / upper back', 'cable', 'Pull / row', 'Strength', 'strength', 'Vertical Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0100', 'standing-cable-row', 'Standing Cable Row', 'Back', 'Lats / upper back', 'cable', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0101', 'straight-arm-pulldown', 'Straight-Arm Pulldown', 'Back', 'Lats / upper back', 'cable', 'Pull / row', 'Strength', 'strength', 'Vertical Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0102', 'wide-grip-cable-row', 'Wide-Grip Cable Row', 'Back', 'Lats / upper back', 'cable', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0103', 'bent-over-dumbbell-row', 'Bent-Over Dumbbell Row', 'Back', 'Lats / upper back', 'dumbbell', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0104', 'chest-supported-dumbbell-row', 'Chest-Supported Dumbbell Row', 'Back', 'Lats / upper back', 'dumbbell', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0105', 'dumbbell-pullover', 'Dumbbell Pullover', 'Back', 'Lats / upper back', 'dumbbell', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0106', 'dumbbell-seal-row', 'Dumbbell Seal Row', 'Back', 'Lats / upper back', 'dumbbell', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0107', 'dumbbell-shrug', 'Dumbbell Shrug', 'Back', 'Lats / upper back', 'dumbbell', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0108', 'incline-dumbbell-shrug', 'Incline Dumbbell Shrug', 'Back', 'Lats / upper back', 'dumbbell', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0109', 'one-arm-dumbbell-row', 'One-Arm Dumbbell Row', 'Back', 'Lats / upper back', 'dumbbell', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0110', 'renegade-row', 'Renegade Row', 'Back', 'Lats / upper back', 'dumbbell', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0111', 'double-kettlebell-row', 'Double Kettlebell Row', 'Back', 'Lats / upper back', 'kettlebell', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0112', 'kettlebell-gorilla-row', 'Kettlebell Gorilla Row', 'Back', 'Lats / upper back', 'kettlebell', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0113', 'kettlebell-pullover', 'Kettlebell Pullover', 'Back', 'Lats / upper back', 'kettlebell', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0114', 'single-arm-kettlebell-row', 'Single-Arm Kettlebell Row', 'Back', 'Lats / upper back', 'kettlebell', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0115', 'assisted-pull-up', 'Assisted Pull-Up', 'Back', 'Lats / upper back', 'machine', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0116', 'back-extension-machine', 'Back Extension Machine', 'Back', 'Lats / upper back', 'machine', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0117', 'chest-supported-machine-row', 'Chest-Supported Machine Row', 'Back', 'Lats / upper back', 'machine', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0118', 'iso-lateral-high-row', 'Iso-Lateral High Row', 'Back', 'Lats / upper back', 'machine', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0119', 'lat-pulldown-machine', 'Lat Pulldown Machine', 'Back', 'Lats / upper back', 'machine', 'Pull / row', 'Strength', 'strength', 'Vertical Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0120', 'machine-pullover', 'Machine Pullover', 'Back', 'Lats / upper back', 'machine', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0121', 'machine-seated-row', 'Machine Seated Row', 'Back', 'Lats / upper back', 'machine', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0122', 'machine-shrug', 'Machine Shrug', 'Back', 'Lats / upper back', 'machine', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0123', 'band-bent-over-row', 'Band Bent-Over Row', 'Back', 'Lats / upper back', 'resistance-band', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0124', 'band-lat-pulldown', 'Band Lat Pulldown', 'Back', 'Lats / upper back', 'resistance-band', 'Pull / row', 'Strength', 'strength', 'Vertical Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0125', 'band-pull-apart', 'Band Pull-Apart', 'Back', 'Lats / upper back', 'resistance-band', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0126', 'band-seated-row', 'Band Seated Row', 'Back', 'Lats / upper back', 'resistance-band', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0127', 'band-straight-arm-pulldown', 'Band Straight-Arm Pulldown', 'Back', 'Lats / upper back', 'resistance-band', 'Pull / row', 'Strength', 'strength', 'Vertical Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0128', 'smith-machine-bent-over-row', 'Smith Machine Bent-Over Row', 'Back', 'Lats / upper back', 'smith-machine', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0129', 'smith-machine-rack-pull', 'Smith Machine Rack Pull', 'Back', 'Lats / upper back', 'smith-machine', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0130', 'smith-machine-reverse-grip-row', 'Smith Machine Reverse-Grip Row', 'Back', 'Lats / upper back', 'smith-machine', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0131', 'smith-machine-shrug', 'Smith Machine Shrug', 'Back', 'Lats / upper back', 'smith-machine', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'lats', ARRAY['middle-back','traps']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0132', 'bear-crawl', 'Bear Crawl', 'Cardio', 'Full body', 'bodyweight', 'Conditioning', 'Cardiovascular Conditioning', 'cardio', 'Locomotion', 'full-body', ARRAY[]::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0133', 'burpee', 'Burpee', 'Cardio', 'Full body', 'bodyweight', 'Conditioning', 'Cardiovascular Conditioning', 'cardio', 'Locomotion', 'full-body', ARRAY[]::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0134', 'butt-kick', 'Butt Kick', 'Cardio', 'Full body', 'bodyweight', 'Conditioning', 'Cardiovascular Conditioning', 'cardio', 'Locomotion', 'full-body', ARRAY[]::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0135', 'high-knees', 'High Knees', 'Cardio', 'Full body', 'bodyweight', 'Conditioning', 'Cardiovascular Conditioning', 'cardio', 'Locomotion', 'full-body', ARRAY[]::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0136', 'jogging', 'Jogging', 'Cardio', 'Full body', 'bodyweight', 'Conditioning', 'Cardiovascular Conditioning', 'cardio', 'Locomotion', 'full-body', ARRAY[]::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0137', 'jumping-jack', 'Jumping Jack', 'Cardio', 'Full body', 'bodyweight', 'Conditioning', 'Cardiovascular Conditioning', 'cardio', 'Locomotion', 'full-body', ARRAY[]::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0138', 'running', 'Running', 'Cardio', 'Full body', 'bodyweight', 'Conditioning', 'Cardiovascular Conditioning', 'cardio', 'Locomotion', 'full-body', ARRAY[]::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0139', 'shadow-boxing', 'Shadow Boxing', 'Cardio', 'Full body', 'bodyweight', 'Conditioning', 'Cardiovascular Conditioning', 'cardio', 'Locomotion', 'full-body', ARRAY[]::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0140', 'skater-hop', 'Skater Hop', 'Cardio', 'Full body', 'bodyweight', 'Conditioning', 'Cardiovascular Conditioning', 'cardio', 'Locomotion', 'full-body', ARRAY[]::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0141', 'sprint', 'Sprint', 'Cardio', 'Full body', 'bodyweight', 'Conditioning', 'Cardiovascular Conditioning', 'cardio', 'Locomotion', 'full-body', ARRAY[]::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0142', 'stair-climbing', 'Stair Climbing', 'Cardio', 'Full body', 'bodyweight', 'Conditioning', 'Cardiovascular Conditioning', 'cardio', 'Locomotion', 'full-body', ARRAY[]::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0143', 'walking', 'Walking', 'Cardio', 'Full body', 'bodyweight', 'Conditioning', 'Cardiovascular Conditioning', 'cardio', 'Carry', 'full-body', ARRAY[]::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0144', 'air-bike', 'Air Bike', 'Cardio', 'Full body', 'cardio-machine', 'Conditioning', 'Cardiovascular Conditioning', 'cardio', 'Locomotion', 'full-body', ARRAY[]::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0145', 'elliptical-trainer', 'Elliptical Trainer', 'Cardio', 'Full body', 'cardio-machine', 'Conditioning', 'Cardiovascular Conditioning', 'cardio', 'Locomotion', 'full-body', ARRAY[]::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0146', 'incline-treadmill-walking', 'Incline Treadmill Walking', 'Cardio', 'Full body', 'cardio-machine', 'Conditioning', 'Cardiovascular Conditioning', 'cardio', 'Carry', 'full-body', ARRAY[]::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0147', 'recumbent-cycling', 'Recumbent Cycling', 'Cardio', 'Full body', 'cardio-machine', 'Conditioning', 'Cardiovascular Conditioning', 'cardio', 'Locomotion', 'full-body', ARRAY[]::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0148', 'rowing-ergometer', 'Rowing Ergometer', 'Cardio', 'Full body', 'cardio-machine', 'Conditioning', 'Cardiovascular Conditioning', 'cardio', 'Locomotion', 'full-body', ARRAY[]::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0149', 'ski-ergometer', 'Ski Ergometer', 'Cardio', 'Full body', 'cardio-machine', 'Conditioning', 'Cardiovascular Conditioning', 'cardio', 'Locomotion', 'full-body', ARRAY[]::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0150', 'stair-climber', 'Stair Climber', 'Cardio', 'Full body', 'cardio-machine', 'Conditioning', 'Cardiovascular Conditioning', 'cardio', 'Locomotion', 'full-body', ARRAY[]::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0151', 'stationary-cycling', 'Stationary Cycling', 'Cardio', 'Full body', 'cardio-machine', 'Conditioning', 'Cardiovascular Conditioning', 'cardio', 'Locomotion', 'full-body', ARRAY[]::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0152', 'treadmill-running', 'Treadmill Running', 'Cardio', 'Full body', 'cardio-machine', 'Conditioning', 'Cardiovascular Conditioning', 'cardio', 'Locomotion', 'full-body', ARRAY[]::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0153', 'treadmill-walking', 'Treadmill Walking', 'Cardio', 'Full body', 'cardio-machine', 'Conditioning', 'Cardiovascular Conditioning', 'cardio', 'Carry', 'full-body', ARRAY[]::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0154', 'battle-rope-alternating-waves', 'Battle Rope Alternating Waves', 'Cardio', 'Full body', 'other', 'Conditioning', 'Cardiovascular Conditioning', 'cardio', 'Locomotion', 'full-body', ARRAY[]::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0155', 'battle-rope-slams', 'Battle Rope Slams', 'Cardio', 'Full body', 'other', 'Conditioning', 'Cardiovascular Conditioning', 'cardio', 'Locomotion', 'full-body', ARRAY[]::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0156', 'double-under', 'Double Under', 'Cardio', 'Full body', 'other', 'Conditioning', 'Cardiovascular Conditioning', 'cardio', 'Locomotion', 'full-body', ARRAY[]::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0157', 'jump-rope', 'Jump Rope', 'Cardio', 'Full body', 'other', 'Conditioning', 'Cardiovascular Conditioning', 'cardio', 'Locomotion', 'full-body', ARRAY[]::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0158', 'outdoor-cycling', 'Outdoor Cycling', 'Cardio', 'Full body', 'other', 'Conditioning', 'Cardiovascular Conditioning', 'cardio', 'Locomotion', 'full-body', ARRAY[]::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0159', 'swimming', 'Swimming', 'Cardio', 'Full body', 'other', 'Conditioning', 'Cardiovascular Conditioning', 'cardio', 'Locomotion', 'full-body', ARRAY[]::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0160', 'barbell-bench-press', 'Barbell Bench Press', 'Chest', 'Pectorals', 'barbell', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0161', 'barbell-floor-press', 'Barbell Floor Press', 'Chest', 'Pectorals', 'barbell', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0162', 'close-grip-barbell-bench-press', 'Close-Grip Barbell Bench Press', 'Chest', 'Pectorals', 'barbell', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0163', 'decline-barbell-bench-press', 'Decline Barbell Bench Press', 'Chest', 'Pectorals', 'barbell', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0164', 'incline-barbell-bench-press', 'Incline Barbell Bench Press', 'Chest', 'Pectorals', 'barbell', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0165', 'paused-barbell-bench-press', 'Paused Barbell Bench Press', 'Chest', 'Pectorals', 'barbell', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0166', 'reverse-grip-barbell-bench-press', 'Reverse-Grip Barbell Bench Press', 'Chest', 'Pectorals', 'barbell', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0167', 'archer-push-up', 'Archer Push-Up', 'Chest', 'Pectorals', 'bodyweight', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0168', 'chest-dip', 'Chest Dip', 'Chest', 'Pectorals', 'bodyweight', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0169', 'close-grip-push-up', 'Close-Grip Push-Up', 'Chest', 'Pectorals', 'bodyweight', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0170', 'decline-push-up', 'Decline Push-Up', 'Chest', 'Pectorals', 'bodyweight', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0171', 'diamond-push-up', 'Diamond Push-Up', 'Chest', 'Pectorals', 'bodyweight', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0172', 'incline-push-up', 'Incline Push-Up', 'Chest', 'Pectorals', 'bodyweight', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0173', 'push-up', 'Push-Up', 'Chest', 'Pectorals', 'bodyweight', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0174', 'ring-chest-fly', 'Ring Chest Fly', 'Chest', 'Pectorals', 'bodyweight', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0175', 'ring-push-up', 'Ring Push-Up', 'Chest', 'Pectorals', 'bodyweight', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0176', 'wide-grip-push-up', 'Wide-Grip Push-Up', 'Chest', 'Pectorals', 'bodyweight', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0177', 'cable-fly', 'Cable Fly', 'Chest', 'Pectorals', 'cable', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0178', 'high-to-low-cable-fly', 'High-to-Low Cable Fly', 'Chest', 'Pectorals', 'cable', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0179', 'incline-cable-fly', 'Incline Cable Fly', 'Chest', 'Pectorals', 'cable', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0180', 'low-to-high-cable-fly', 'Low-to-High Cable Fly', 'Chest', 'Pectorals', 'cable', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0181', 'seated-cable-chest-press', 'Seated Cable Chest Press', 'Chest', 'Pectorals', 'cable', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0182', 'single-arm-cable-chest-press', 'Single-Arm Cable Chest Press', 'Chest', 'Pectorals', 'cable', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0183', 'standing-cable-chest-press', 'Standing Cable Chest Press', 'Chest', 'Pectorals', 'cable', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0184', 'decline-dumbbell-bench-press', 'Decline Dumbbell Bench Press', 'Chest', 'Pectorals', 'dumbbell', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0185', 'decline-dumbbell-fly', 'Decline Dumbbell Fly', 'Chest', 'Pectorals', 'dumbbell', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0186', 'dumbbell-bench-press', 'Dumbbell Bench Press', 'Chest', 'Pectorals', 'dumbbell', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0187', 'dumbbell-floor-press', 'Dumbbell Floor Press', 'Chest', 'Pectorals', 'dumbbell', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0188', 'dumbbell-fly', 'Dumbbell Fly', 'Chest', 'Pectorals', 'dumbbell', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0189', 'dumbbell-squeeze-press', 'Dumbbell Squeeze Press', 'Chest', 'Pectorals', 'dumbbell', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0190', 'incline-dumbbell-bench-press', 'Incline Dumbbell Bench Press', 'Chest', 'Pectorals', 'dumbbell', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0191', 'incline-dumbbell-fly', 'Incline Dumbbell Fly', 'Chest', 'Pectorals', 'dumbbell', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0192', 'neutral-grip-dumbbell-bench-press', 'Neutral-Grip Dumbbell Bench Press', 'Chest', 'Pectorals', 'dumbbell', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0193', 'single-arm-dumbbell-bench-press', 'Single-Arm Dumbbell Bench Press', 'Chest', 'Pectorals', 'dumbbell', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0194', 'kettlebell-bench-press', 'Kettlebell Bench Press', 'Chest', 'Pectorals', 'kettlebell', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0195', 'kettlebell-floor-press', 'Kettlebell Floor Press', 'Chest', 'Pectorals', 'kettlebell', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0196', 'single-arm-kettlebell-floor-press', 'Single-Arm Kettlebell Floor Press', 'Chest', 'Pectorals', 'kettlebell', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0197', 'assisted-chest-dip', 'Assisted Chest Dip', 'Chest', 'Pectorals', 'machine', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0198', 'decline-machine-chest-press', 'Decline Machine Chest Press', 'Chest', 'Pectorals', 'machine', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0199', 'incline-machine-chest-press', 'Incline Machine Chest Press', 'Chest', 'Pectorals', 'machine', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0200', 'iso-lateral-chest-press', 'Iso-Lateral Chest Press', 'Chest', 'Pectorals', 'machine', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0201', 'machine-chest-press', 'Machine Chest Press', 'Chest', 'Pectorals', 'machine', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0202', 'pec-deck-fly', 'Pec Deck Fly', 'Chest', 'Pectorals', 'machine', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0203', 'band-chest-fly', 'Band Chest Fly', 'Chest', 'Pectorals', 'resistance-band', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0204', 'band-chest-press', 'Band Chest Press', 'Chest', 'Pectorals', 'resistance-band', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0205', 'band-resisted-push-up', 'Band-Resisted Push-Up', 'Chest', 'Pectorals', 'resistance-band', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0206', 'smith-machine-bench-press', 'Smith Machine Bench Press', 'Chest', 'Pectorals', 'smith-machine', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0207', 'smith-machine-close-grip-bench-press', 'Smith Machine Close-Grip Bench Press', 'Chest', 'Pectorals', 'smith-machine', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0208', 'smith-machine-decline-bench-press', 'Smith Machine Decline Bench Press', 'Chest', 'Pectorals', 'smith-machine', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0209', 'smith-machine-incline-bench-press', 'Smith Machine Incline Bench Press', 'Chest', 'Pectorals', 'smith-machine', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'chest', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0210', 'barbell-rollout', 'Barbell Rollout', 'Core', 'Abdominals / obliques', 'barbell', 'Trunk control', 'Strength', 'strength', 'General', 'abdominals', ARRAY['obliques']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0211', 'barbell-side-bend', 'Barbell Side Bend', 'Core', 'Abdominals / obliques', 'barbell', 'Trunk control', 'Strength', 'strength', 'General', 'abdominals', ARRAY['obliques']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0212', 'landmine-rotation', 'Landmine Rotation', 'Core', 'Abdominals / obliques', 'barbell', 'Trunk control', 'Strength', 'strength', 'Rotation', 'abdominals', ARRAY['obliques']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0213', 'bear-plank', 'Bear Plank', 'Core', 'Abdominals / obliques', 'bodyweight', 'Trunk control', 'Strength', 'strength', 'Anti-Extension', 'abdominals', ARRAY['obliques']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0214', 'bicycle-crunch', 'Bicycle Crunch', 'Core', 'Abdominals / obliques', 'bodyweight', 'Trunk control', 'Strength', 'strength', 'Trunk Flexion', 'abdominals', ARRAY['obliques']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0215', 'bird-dog', 'Bird Dog', 'Core', 'Abdominals / obliques', 'bodyweight', 'Trunk control', 'Strength', 'strength', 'General', 'abdominals', ARRAY['obliques']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0216', 'crunch', 'Crunch', 'Core', 'Abdominals / obliques', 'bodyweight', 'Trunk control', 'Strength', 'strength', 'Trunk Flexion', 'abdominals', ARRAY['obliques']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0217', 'dead-bug', 'Dead Bug', 'Core', 'Abdominals / obliques', 'bodyweight', 'Trunk control', 'Strength', 'strength', 'Anti-Extension', 'abdominals', ARRAY['obliques']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0218', 'flutter-kick', 'Flutter Kick', 'Core', 'Abdominals / obliques', 'bodyweight', 'Trunk control', 'Strength', 'strength', 'General', 'abdominals', ARRAY['obliques']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0219', 'forearm-plank', 'Forearm Plank', 'Core', 'Abdominals / obliques', 'bodyweight', 'Trunk control', 'Strength', 'strength', 'Anti-Extension', 'abdominals', ARRAY['obliques']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0220', 'hanging-knee-raise', 'Hanging Knee Raise', 'Core', 'Abdominals / obliques', 'bodyweight', 'Trunk control', 'Strength', 'strength', 'General', 'abdominals', ARRAY['obliques']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0221', 'hanging-leg-raise', 'Hanging Leg Raise', 'Core', 'Abdominals / obliques', 'bodyweight', 'Trunk control', 'Strength', 'strength', 'General', 'abdominals', ARRAY['obliques']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0222', 'hanging-windshield-wiper', 'Hanging Windshield Wiper', 'Core', 'Abdominals / obliques', 'bodyweight', 'Trunk control', 'Strength', 'strength', 'General', 'abdominals', ARRAY['obliques']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0223', 'heel-touch', 'Heel Touch', 'Core', 'Abdominals / obliques', 'bodyweight', 'Trunk control', 'Strength', 'strength', 'General', 'abdominals', ARRAY['obliques']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0224', 'high-plank', 'High Plank', 'Core', 'Abdominals / obliques', 'bodyweight', 'Trunk control', 'Strength', 'strength', 'Anti-Extension', 'abdominals', ARRAY['obliques']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0225', 'hollow-body-hold', 'Hollow Body Hold', 'Core', 'Abdominals / obliques', 'bodyweight', 'Trunk control', 'Strength', 'strength', 'General', 'abdominals', ARRAY['obliques']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0226', 'lying-leg-raise', 'Lying Leg Raise', 'Core', 'Abdominals / obliques', 'bodyweight', 'Trunk control', 'Strength', 'strength', 'General', 'abdominals', ARRAY['obliques']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0227', 'mountain-climber', 'Mountain Climber', 'Core', 'Abdominals / obliques', 'bodyweight', 'Trunk control', 'Strength', 'strength', 'General', 'abdominals', ARRAY['obliques']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY['Mountain Climbers']::text[]),
  ('EX0228', 'plank-reach', 'Plank Reach', 'Core', 'Abdominals / obliques', 'bodyweight', 'Trunk control', 'Strength', 'strength', 'Anti-Extension', 'abdominals', ARRAY['obliques']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0229', 'plank-shoulder-tap', 'Plank Shoulder Tap', 'Core', 'Abdominals / obliques', 'bodyweight', 'Trunk control', 'Strength', 'strength', 'Anti-Extension', 'abdominals', ARRAY['obliques']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0230', 'plank-walkout', 'Plank Walkout', 'Core', 'Abdominals / obliques', 'bodyweight', 'Trunk control', 'Strength', 'strength', 'Anti-Extension', 'abdominals', ARRAY['obliques']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0231', 'reverse-crunch', 'Reverse Crunch', 'Core', 'Abdominals / obliques', 'bodyweight', 'Trunk control', 'Strength', 'strength', 'Trunk Flexion', 'abdominals', ARRAY['obliques']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0232', 'russian-twist', 'Russian Twist', 'Core', 'Abdominals / obliques', 'bodyweight', 'Trunk control', 'Strength', 'strength', 'Rotation', 'abdominals', ARRAY['obliques']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0233', 'scissor-kick', 'Scissor Kick', 'Core', 'Abdominals / obliques', 'bodyweight', 'Trunk control', 'Strength', 'strength', 'General', 'abdominals', ARRAY['obliques']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0234', 'side-plank', 'Side Plank', 'Core', 'Abdominals / obliques', 'bodyweight', 'Trunk control', 'Strength', 'strength', 'Anti-Extension', 'abdominals', ARRAY['obliques']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0235', 'side-plank-hip-dip', 'Side Plank Hip Dip', 'Core', 'Abdominals / obliques', 'bodyweight', 'Trunk control', 'Strength', 'strength', 'Anti-Extension', 'abdominals', ARRAY['obliques']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0236', 'sit-up', 'Sit-Up', 'Core', 'Abdominals / obliques', 'bodyweight', 'Trunk control', 'Strength', 'strength', 'Trunk Flexion', 'abdominals', ARRAY['obliques']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0237', 'v-up', 'V-Up', 'Core', 'Abdominals / obliques', 'bodyweight', 'Trunk control', 'Strength', 'strength', 'General', 'abdominals', ARRAY['obliques']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0238', 'cable-reverse-crunch', 'Cable Reverse Crunch', 'Core', 'Abdominals / obliques', 'cable', 'Trunk control', 'Strength', 'strength', 'Trunk Flexion', 'abdominals', ARRAY['obliques']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0239', 'cable-side-bend', 'Cable Side Bend', 'Core', 'Abdominals / obliques', 'cable', 'Trunk control', 'Strength', 'strength', 'General', 'abdominals', ARRAY['obliques']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0240', 'cable-woodchop', 'Cable Woodchop', 'Core', 'Abdominals / obliques', 'cable', 'Trunk control', 'Strength', 'strength', 'Rotation', 'abdominals', ARRAY['obliques']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0241', 'kneeling-cable-crunch', 'Kneeling Cable Crunch', 'Core', 'Abdominals / obliques', 'cable', 'Trunk control', 'Strength', 'strength', 'Trunk Flexion', 'abdominals', ARRAY['obliques']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0242', 'low-to-high-cable-chop', 'Low-to-High Cable Chop', 'Core', 'Abdominals / obliques', 'cable', 'Trunk control', 'Strength', 'strength', 'General', 'abdominals', ARRAY['obliques']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0243', 'pallof-press', 'Pallof Press', 'Core', 'Abdominals / obliques', 'cable', 'Trunk control', 'Strength', 'strength', 'Anti-Extension', 'abdominals', ARRAY['obliques']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0244', 'standing-cable-crunch', 'Standing Cable Crunch', 'Core', 'Abdominals / obliques', 'cable', 'Trunk control', 'Strength', 'strength', 'Trunk Flexion', 'abdominals', ARRAY['obliques']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0245', 'dumbbell-russian-twist', 'Dumbbell Russian Twist', 'Core', 'Abdominals / obliques', 'dumbbell', 'Trunk control', 'Strength', 'strength', 'Rotation', 'abdominals', ARRAY['obliques']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0246', 'dumbbell-side-bend', 'Dumbbell Side Bend', 'Core', 'Abdominals / obliques', 'dumbbell', 'Trunk control', 'Strength', 'strength', 'General', 'abdominals', ARRAY['obliques']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0247', 'dumbbell-sit-up', 'Dumbbell Sit-Up', 'Core', 'Abdominals / obliques', 'dumbbell', 'Trunk control', 'Strength', 'strength', 'Trunk Flexion', 'abdominals', ARRAY['obliques']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0248', 'dumbbell-suitcase-carry', 'Dumbbell Suitcase Carry', 'Core', 'Abdominals / obliques', 'dumbbell', 'Trunk control', 'Strength', 'strength', 'General', 'abdominals', ARRAY['obliques']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0249', 'kettlebell-around-the-world', 'Kettlebell Around the World', 'Core', 'Abdominals / obliques', 'kettlebell', 'Trunk control', 'Strength', 'strength', 'General', 'abdominals', ARRAY['obliques']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0250', 'kettlebell-suitcase-carry', 'Kettlebell Suitcase Carry', 'Core', 'Abdominals / obliques', 'kettlebell', 'Trunk control', 'Strength', 'strength', 'General', 'abdominals', ARRAY['obliques']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0251', 'kettlebell-windmill', 'Kettlebell Windmill', 'Core', 'Abdominals / obliques', 'kettlebell', 'Trunk control', 'Strength', 'strength', 'General', 'abdominals', ARRAY['obliques']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0252', 'turkish-get-up', 'Turkish Get-Up', 'Core', 'Abdominals / obliques', 'kettlebell', 'Trunk control', 'Strength', 'strength', 'General', 'abdominals', ARRAY['obliques']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0253', 'captains-chair-knee-raise', 'Captain’s Chair Knee Raise', 'Core', 'Abdominals / obliques', 'machine', 'Trunk control', 'Strength', 'strength', 'General', 'abdominals', ARRAY['obliques']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0254', 'machine-ab-crunch', 'Machine Ab Crunch', 'Core', 'Abdominals / obliques', 'machine', 'Trunk control', 'Strength', 'strength', 'Trunk Flexion', 'abdominals', ARRAY['obliques']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0255', 'rotary-torso-machine', 'Rotary Torso Machine', 'Core', 'Abdominals / obliques', 'machine', 'Trunk control', 'Strength', 'strength', 'General', 'abdominals', ARRAY['obliques']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0256', 'ab-wheel-rollout', 'Ab Wheel Rollout', 'Core', 'Abdominals / obliques', 'other', 'Trunk control', 'Strength', 'strength', 'General', 'abdominals', ARRAY['obliques']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0257', 'stability-ball-crunch', 'Stability Ball Crunch', 'Core', 'Abdominals / obliques', 'other', 'Trunk control', 'Strength', 'strength', 'Trunk Flexion', 'abdominals', ARRAY['obliques']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0258', 'stability-ball-pike', 'Stability Ball Pike', 'Core', 'Abdominals / obliques', 'other', 'Trunk control', 'Strength', 'strength', 'General', 'abdominals', ARRAY['obliques']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0259', 'stability-ball-stir-the-pot', 'Stability Ball Stir the Pot', 'Core', 'Abdominals / obliques', 'other', 'Trunk control', 'Strength', 'strength', 'General', 'abdominals', ARRAY['obliques']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0260', 'trx-body-saw', 'TRX Body Saw', 'Core', 'Abdominals / obliques', 'other', 'Trunk control', 'Strength', 'strength', 'General', 'abdominals', ARRAY['obliques']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0261', 'trx-knee-tuck', 'TRX Knee Tuck', 'Core', 'Abdominals / obliques', 'other', 'Trunk control', 'Strength', 'strength', 'General', 'abdominals', ARRAY['obliques']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0262', 'band-dead-bug', 'Band Dead Bug', 'Core', 'Abdominals / obliques', 'resistance-band', 'Trunk control', 'Strength', 'strength', 'Anti-Extension', 'abdominals', ARRAY['obliques']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0263', 'band-pallof-press', 'Band Pallof Press', 'Core', 'Abdominals / obliques', 'resistance-band', 'Trunk control', 'Strength', 'strength', 'Anti-Extension', 'abdominals', ARRAY['obliques']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0264', 'band-woodchop', 'Band Woodchop', 'Core', 'Abdominals / obliques', 'resistance-band', 'Trunk control', 'Strength', 'strength', 'Rotation', 'abdominals', ARRAY['obliques']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0265', 'copenhagen-plank', 'Copenhagen Plank', 'Legs', 'Adductors', 'bodyweight', 'Lower body strength', 'Strength', 'strength', 'General', 'adductors', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0266', 'side-lying-hip-adduction', 'Side-Lying Hip Adduction', 'Legs', 'Adductors', 'bodyweight', 'Lower body strength', 'Strength', 'strength', 'Isolation', 'adductors', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0267', 'cable-hip-adduction', 'Cable Hip Adduction', 'Legs', 'Adductors', 'cable', 'Hip isolation', 'Strength', 'strength', 'Isolation', 'adductors', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0268', 'hip-adduction-machine', 'Hip Adduction Machine', 'Legs', 'Adductors', 'machine', 'Lower body strength', 'Strength', 'strength', 'Isolation', 'adductors', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0269', 'band-hip-adduction', 'Band Hip Adduction', 'Legs', 'Adductors', 'resistance-band', 'Lower body strength', 'Strength', 'strength', 'Isolation', 'adductors', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0270', 'barbell-seated-calf-raise', 'Barbell Seated Calf Raise', 'Legs', 'Calves', 'barbell', 'Lower body strength', 'Strength', 'strength', 'Isolation', 'calves', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0271', 'barbell-standing-calf-raise', 'Barbell Standing Calf Raise', 'Legs', 'Calves', 'barbell', 'Lower body strength', 'Strength', 'strength', 'Isolation', 'calves', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0272', 'seated-bodyweight-calf-raise', 'Seated Bodyweight Calf Raise', 'Legs', 'Calves', 'bodyweight', 'Lower body strength', 'Strength', 'strength', 'Isolation', 'calves', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0273', 'single-leg-calf-raise', 'Single-Leg Calf Raise', 'Legs', 'Calves', 'bodyweight', 'Lower body strength', 'Strength', 'strength', 'Isolation', 'calves', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0274', 'standing-calf-raise', 'Standing Calf Raise', 'Legs', 'Calves', 'bodyweight', 'Lower body strength', 'Strength', 'strength', 'Isolation', 'calves', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0275', 'tibialis-raise', 'Tibialis Raise', 'Legs', 'Calves', 'bodyweight', 'Lower body strength', 'Strength', 'strength', 'General', 'calves', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0276', 'dumbbell-seated-calf-raise', 'Dumbbell Seated Calf Raise', 'Legs', 'Calves', 'dumbbell', 'Lower body strength', 'Strength', 'strength', 'Isolation', 'calves', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0277', 'dumbbell-standing-calf-raise', 'Dumbbell Standing Calf Raise', 'Legs', 'Calves', 'dumbbell', 'Lower body strength', 'Strength', 'strength', 'Isolation', 'calves', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0278', 'donkey-calf-raise-machine', 'Donkey Calf Raise Machine', 'Legs', 'Calves', 'machine', 'Lower body strength', 'Strength', 'strength', 'Isolation', 'calves', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0279', 'leg-press-calf-raise', 'Leg Press Calf Raise', 'Legs', 'Calves', 'machine', 'Lower body strength', 'Strength', 'strength', 'Isolation', 'calves', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0280', 'seated-machine-calf-raise', 'Seated Machine Calf Raise', 'Legs', 'Calves', 'machine', 'Lower body strength', 'Strength', 'strength', 'Isolation', 'calves', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0281', 'standing-machine-calf-raise', 'Standing Machine Calf Raise', 'Legs', 'Calves', 'machine', 'Lower body strength', 'Strength', 'strength', 'Isolation', 'calves', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0282', 'band-dorsiflexion', 'Band Dorsiflexion', 'Legs', 'Calves', 'resistance-band', 'Lower body strength', 'Strength', 'strength', 'General', 'calves', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0283', 'band-plantar-flexion', 'Band Plantar Flexion', 'Legs', 'Calves', 'resistance-band', 'Lower body strength', 'Strength', 'strength', 'General', 'calves', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0284', 'smith-machine-seated-calf-raise', 'Smith Machine Seated Calf Raise', 'Legs', 'Calves', 'smith-machine', 'Lower body strength', 'Strength', 'strength', 'Isolation', 'calves', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0285', 'smith-machine-standing-calf-raise', 'Smith Machine Standing Calf Raise', 'Legs', 'Calves', 'smith-machine', 'Lower body strength', 'Strength', 'strength', 'Isolation', 'calves', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0286', 'barbell-glute-bridge', 'Barbell Glute Bridge', 'Legs', 'Glutes', 'barbell', 'Lower body strength', 'Strength', 'strength', 'Hip Extension', 'glutes', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0287', 'barbell-hip-thrust', 'Barbell Hip Thrust', 'Legs', 'Glutes', 'barbell', 'Lower body strength', 'Strength', 'strength', 'Hip Extension', 'glutes', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0288', 'barbell-romanian-deadlift-b-stance', 'Barbell Romanian Deadlift (B-Stance)', 'Legs', 'Glutes', 'barbell', 'Lower body strength', 'Strength', 'strength', 'General', 'glutes', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0289', 'bodyweight-hip-thrust', 'Bodyweight Hip Thrust', 'Legs', 'Glutes', 'bodyweight', 'Lower body strength', 'Strength', 'strength', 'Hip Extension', 'glutes', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0290', 'clamshell', 'Clamshell', 'Legs', 'Glutes', 'bodyweight', 'Lower body strength', 'Strength', 'strength', 'General', 'glutes', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0291', 'donkey-kick', 'Donkey Kick', 'Legs', 'Glutes', 'bodyweight', 'Lower body strength', 'Strength', 'strength', 'General', 'glutes', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0292', 'fire-hydrant', 'Fire Hydrant', 'Legs', 'Glutes', 'bodyweight', 'Lower body strength', 'Strength', 'strength', 'General', 'glutes', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0293', 'frog-pump', 'Frog Pump', 'Legs', 'Glutes', 'bodyweight', 'Lower body strength', 'Strength', 'strength', 'General', 'glutes', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0294', 'glute-bridge', 'Glute Bridge', 'Legs', 'Glutes', 'bodyweight', 'Lower body strength', 'Strength', 'strength', 'Hip Extension', 'glutes', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0295', 'single-leg-glute-bridge', 'Single-Leg Glute Bridge', 'Legs', 'Glutes', 'bodyweight', 'Lower body strength', 'Strength', 'strength', 'Hip Extension', 'glutes', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0296', 'cable-glute-kickback', 'Cable Glute Kickback', 'Legs', 'Glutes', 'cable', 'Lower body strength', 'Strength', 'strength', 'General', 'glutes', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0297', 'cable-hip-abduction', 'Cable Hip Abduction', 'Legs', 'Glutes', 'cable', 'Lower body strength', 'Strength', 'strength', 'Isolation', 'glutes', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0298', 'cable-pull-through', 'Cable Pull-Through', 'Legs', 'Glutes', 'cable', 'Lower body strength', 'Strength', 'strength', 'General', 'glutes', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0299', 'dumbbell-glute-bridge', 'Dumbbell Glute Bridge', 'Legs', 'Glutes', 'dumbbell', 'Lower body strength', 'Strength', 'strength', 'Hip Extension', 'glutes', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0300', 'dumbbell-hip-thrust', 'Dumbbell Hip Thrust', 'Legs', 'Glutes', 'dumbbell', 'Lower body strength', 'Strength', 'strength', 'Hip Extension', 'glutes', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0301', 'dumbbell-romanian-deadlift', 'Dumbbell Romanian Deadlift', 'Legs', 'Glutes', 'dumbbell', 'Lower body strength', 'Strength', 'strength', 'General', 'glutes', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0302', 'kettlebell-romanian-deadlift', 'Kettlebell Romanian Deadlift', 'Legs', 'Glutes', 'kettlebell', 'Lower body strength', 'Strength', 'strength', 'General', 'glutes', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0303', 'kettlebell-swing', 'Kettlebell Swing', 'Legs', 'Glutes', 'kettlebell', 'Lower body strength', 'Strength', 'strength', 'General', 'glutes', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0304', 'glute-kickback-machine', 'Glute Kickback Machine', 'Legs', 'Glutes', 'machine', 'Lower body strength', 'Strength', 'strength', 'General', 'glutes', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0305', 'hip-abduction-machine', 'Hip Abduction Machine', 'Legs', 'Glutes', 'machine', 'Lower body strength', 'Strength', 'strength', 'Isolation', 'glutes', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0306', 'hip-thrust-machine', 'Hip Thrust Machine', 'Legs', 'Glutes', 'machine', 'Lower body strength', 'Strength', 'strength', 'Hip Extension', 'glutes', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0307', 'band-glute-bridge', 'Band Glute Bridge', 'Legs', 'Glutes', 'resistance-band', 'Lower body strength', 'Strength', 'strength', 'Hip Extension', 'glutes', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0308', 'band-hip-abduction', 'Band Hip Abduction', 'Legs', 'Glutes', 'resistance-band', 'Lower body strength', 'Strength', 'strength', 'Isolation', 'glutes', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0309', 'banded-clamshell', 'Banded Clamshell', 'Legs', 'Glutes', 'resistance-band', 'Lower body strength', 'Strength', 'strength', 'General', 'glutes', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0310', 'banded-lateral-walk', 'Banded Lateral Walk', 'Legs', 'Glutes', 'resistance-band', 'Lower body strength', 'Strength', 'strength', 'General', 'glutes', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0311', 'monster-walk', 'Monster Walk', 'Legs', 'Glutes', 'resistance-band', 'Lower body strength', 'Strength', 'strength', 'General', 'glutes', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0312', 'smith-machine-glute-bridge', 'Smith Machine Glute Bridge', 'Legs', 'Glutes', 'smith-machine', 'Lower body strength', 'Strength', 'strength', 'Hip Extension', 'glutes', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0313', 'smith-machine-hip-thrust', 'Smith Machine Hip Thrust', 'Legs', 'Glutes', 'smith-machine', 'Lower body strength', 'Strength', 'strength', 'Hip Extension', 'glutes', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0314', 'one-arm-kettlebell-swings', 'One-Arm Kettlebell Swings', 'Legs', 'Glutes / hamstrings', 'kettlebell', 'Hip hinge', 'Power', 'powerlifting', 'Hinge', 'glutes', ARRAY['hamstrings']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0315', 'vertical-swing', 'Vertical Swing', 'Legs', 'Glutes / hamstrings', NULL, 'Hip hinge', 'Power', 'powerlifting', 'Hinge', 'glutes', ARRAY['hamstrings']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0316', 'nordic-hamstring-curl', 'Nordic Hamstring Curl', 'Legs', 'Hamstrings', 'bodyweight', 'Lower body strength', 'Strength', 'strength', 'General', 'hamstrings', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0317', 'single-leg-hip-hinge', 'Single-Leg Hip Hinge', 'Legs', 'Hamstrings', 'bodyweight', 'Lower body strength', 'Strength', 'strength', 'General', 'hamstrings', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0318', 'dumbbell-leg-curl', 'Dumbbell Leg Curl', 'Legs', 'Hamstrings', 'dumbbell', 'Lower body strength', 'Strength', 'strength', 'General', 'hamstrings', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0319', 'single-leg-dumbbell-romanian-deadlift', 'Single-Leg Dumbbell Romanian Deadlift', 'Legs', 'Hamstrings', 'dumbbell', 'Lower body strength', 'Strength', 'strength', 'General', 'hamstrings', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0320', 'lying-leg-curl', 'Lying Leg Curl', 'Legs', 'Hamstrings', 'machine', 'Knee flexion', 'Strength', 'strength', 'Knee Flexion', 'hamstrings', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY['Lying Leg Curls']::text[]),
  ('EX0321', 'seated-leg-curl', 'Seated Leg Curl', 'Legs', 'Hamstrings', 'machine', 'Knee flexion', 'Strength', 'strength', 'Knee Flexion', 'hamstrings', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0322', 'single-leg-lying-leg-curl', 'Single-Leg Lying Leg Curl', 'Legs', 'Hamstrings', 'machine', 'Lower body strength', 'Strength', 'strength', 'General', 'hamstrings', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0323', 'single-leg-seated-leg-curl', 'Single-Leg Seated Leg Curl', 'Legs', 'Hamstrings', 'machine', 'Lower body strength', 'Strength', 'strength', 'General', 'hamstrings', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0324', 'standing-leg-curl', 'Standing Leg Curl', 'Legs', 'Hamstrings', 'machine', 'Knee flexion', 'Strength', 'strength', 'Knee Flexion', 'hamstrings', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0325', 'platform-hamstring-slides', 'Platform Hamstring Slides', 'Legs', 'Hamstrings', 'other', 'Knee flexion', 'Strength', 'strength', 'Knee Flexion', 'hamstrings', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0326', 'stability-ball-leg-curl', 'Stability Ball Leg Curl', 'Legs', 'Hamstrings', 'other', 'Knee flexion', 'Strength', 'strength', 'Knee Flexion', 'hamstrings', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY['Ball Leg Curl']::text[]),
  ('EX0327', 'seated-band-hamstring-curl', 'Seated Band Hamstring Curl', 'Legs', 'Hamstrings', 'resistance-band', 'Knee flexion', 'Strength', 'strength', 'Knee Flexion', 'hamstrings', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0328', 'inchworm', 'Inchworm', 'Legs', 'Hamstrings', NULL, 'Other', 'Strength', 'strength', 'General', 'hamstrings', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0329', 'clean-deadlift', 'Clean Deadlift', 'Legs', 'Hamstrings / glutes', 'barbell', 'Hip hinge', 'Strength', 'strength', 'Hinge', 'hamstrings', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0330', 'deadlift', 'Deadlift', 'Legs', 'Hamstrings / glutes', 'barbell', 'Hip hinge', 'Strength', 'strength', 'Hinge', 'hamstrings', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0331', 'deficit-romanian-deadlift', 'Deficit Romanian Deadlift', 'Legs', 'Hamstrings / glutes', 'barbell', 'Hip hinge', 'Strength', 'strength', 'Hinge', 'hamstrings', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY['Romanian Deadlift from Deficit']::text[]),
  ('EX0332', 'good-morning', 'Good Morning', 'Legs', 'Hamstrings / glutes', 'barbell', 'Hip hinge', 'Strength', 'strength', 'Hinge', 'hamstrings', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0333', 'good-morning-off-pins', 'Good Morning off Pins', 'Legs', 'Hamstrings / glutes', 'barbell', 'Hip hinge', 'Strength', 'strength', 'Hinge', 'hamstrings', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0334', 'romanian-deadlift', 'Romanian Deadlift', 'Legs', 'Hamstrings / glutes', 'barbell', 'Hip hinge', 'Strength', 'strength', 'Hinge', 'hamstrings', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0335', 'snatch-deadlift', 'Snatch Deadlift', 'Legs', 'Hamstrings / glutes', 'barbell', 'Hip hinge', 'Strength', 'strength', 'Hinge', 'hamstrings', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0336', 'stiff-legged-barbell-deadlift', 'Stiff-Legged Barbell Deadlift', 'Legs', 'Hamstrings / glutes', 'barbell', 'Hip hinge', 'Strength', 'strength', 'Hinge', 'hamstrings', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0337', 'sumo-deadlift', 'Sumo Deadlift', 'Legs', 'Hamstrings / glutes', 'barbell', 'Hip hinge', 'Strength', 'strength', 'Hinge', 'hamstrings', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0338', 'sumo-deadlift-with-chains', 'Sumo Deadlift with Chains', 'Legs', 'Hamstrings / glutes', 'barbell', 'Hip hinge', 'Strength', 'strength', 'Hinge', 'hamstrings', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0339', 'wide-stance-stiff-legs', 'Wide Stance Stiff Legs', 'Legs', 'Hamstrings / glutes', 'barbell', 'Hip hinge', 'Strength', 'strength', 'Hinge', 'hamstrings', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0340', 'cable-deadlift', 'Cable Deadlift', 'Legs', 'Hamstrings / glutes', 'cable', 'Hip hinge', 'Strength', 'strength', 'Hinge', 'hamstrings', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY['Cable Deadlifts']::text[]),
  ('EX0341', 'stiff-legged-dumbbell-deadlift', 'Stiff-Legged Dumbbell Deadlift', 'Legs', 'Hamstrings / glutes', 'dumbbell', 'Hip hinge', 'Strength', 'strength', 'Hinge', 'hamstrings', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0342', 'kettlebell-one-legged-deadlift', 'Kettlebell One-Legged Deadlift', 'Legs', 'Hamstrings / glutes', 'kettlebell', 'Hip hinge', 'Strength', 'strength', 'Hinge', 'hamstrings', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0343', 'band-good-morning', 'Band Good Morning', 'Legs', 'Hamstrings / glutes', 'resistance-band', 'Hip hinge', 'Strength', 'strength', 'Hinge', 'hamstrings', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0344', 'band-good-morning-pull-through', 'Band Good Morning (Pull Through)', 'Legs', 'Hamstrings / glutes', 'resistance-band', 'Hip hinge', 'Strength', 'strength', 'Hinge', 'hamstrings', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0345', 'reverse-band-sumo-deadlift', 'Reverse Band Sumo Deadlift', 'Legs', 'Hamstrings / glutes', 'resistance-band', 'Hip hinge', 'Strength', 'strength', 'Hinge', 'hamstrings', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0346', 'sumo-deadlift-with-bands', 'Sumo Deadlift with Bands', 'Legs', 'Hamstrings / glutes', 'resistance-band', 'Hip hinge', 'Strength', 'strength', 'Hinge', 'hamstrings', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0347', 'smith-machine-stiff-legged-deadlift', 'Smith Machine Stiff-Legged Deadlift', 'Legs', 'Hamstrings / glutes', 'smith-machine', 'Hip hinge', 'Strength', 'strength', 'Hinge', 'hamstrings', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0348', 'trap-bar-deadlift', 'Trap Bar Deadlift', 'Legs', 'Hamstrings / glutes', 'trap-bar', 'Hip hinge', 'Strength', 'strength', 'Hinge', 'hamstrings', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0349', 'car-deadlift', 'Car Deadlift', 'Legs', 'Hamstrings / glutes', NULL, 'Hip hinge', 'Strength', 'strength', 'Hinge', 'hamstrings', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0350', 'floor-glute-ham-raise', 'Floor Glute-Ham Raise', 'Legs', 'Hamstrings / glutes', NULL, 'Posterior chain', 'Strength', 'strength', 'Hinge', 'hamstrings', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0351', 'glute-ham-raise', 'Glute-Ham Raise', 'Legs', 'Hamstrings / glutes', NULL, 'Posterior chain', 'Strength', 'strength', 'Hinge', 'hamstrings', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY['Glute Ham Raise']::text[]),
  ('EX0352', 'hanging-bar-good-morning', 'Hanging Bar Good Morning', 'Legs', 'Hamstrings / glutes', NULL, 'Hip hinge', 'Strength', 'strength', 'Hinge', 'hamstrings', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0353', 'leverage-deadlift', 'Leverage Deadlift', 'Legs', 'Hamstrings / glutes', NULL, 'Hip hinge', 'Strength', 'strength', 'Hinge', 'hamstrings', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0354', 'natural-glute-ham-raise', 'Natural Glute Ham Raise', 'Legs', 'Hamstrings / glutes', NULL, 'Posterior chain', 'Strength', 'strength', 'Hinge', 'hamstrings', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0355', 'one-arm-side-deadlift', 'One-Arm Side Deadlift', 'Legs', 'Hamstrings / glutes', NULL, 'Hip hinge', 'Strength', 'strength', 'Hinge', 'hamstrings', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0356', 'reverse-hyperextension', 'Reverse Hyperextension', 'Legs', 'Hamstrings / glutes', NULL, 'Posterior chain', 'Strength', 'strength', 'Hinge', 'hamstrings', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0357', 'rickshaw-deadlift', 'Rickshaw Deadlift', 'Legs', 'Hamstrings / glutes', NULL, 'Hip hinge', 'Strength', 'strength', 'Hinge', 'hamstrings', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0358', 'seated-hip-flexion', 'Seated Hip Flexion', 'Legs', 'Hip Flexors', 'bodyweight', 'Lower body strength', 'Strength', 'strength', 'General', 'hip-flexors', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0359', 'standing-hip-flexion', 'Standing Hip Flexion', 'Legs', 'Hip Flexors', 'bodyweight', 'Lower body strength', 'Strength', 'strength', 'General', 'hip-flexors', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0360', 'cable-hip-flexion', 'Cable Hip Flexion', 'Legs', 'Hip Flexors', 'cable', 'Lower body strength', 'Strength', 'strength', 'General', 'hip-flexors', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0361', 'hip-flexion-with-band', 'Hip Flexion with Band', 'Legs', 'Hip flexors', 'resistance-band', 'Hip isolation', 'Strength', 'strength', 'Isolation', 'hip-flexors', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0362', 'front-leg-raises', 'Front Leg Raises', 'Legs', 'Hip flexors', NULL, 'Hip isolation', 'Strength', 'strength', 'Isolation', 'hip-flexors', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0363', 'barbell-bulgarian-split-squat', 'Barbell Bulgarian Split Squat', 'Legs', 'Quadriceps', 'barbell', 'Lower body strength', 'Strength', 'strength', 'General', 'quadriceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0364', 'barbell-reverse-lunge', 'Barbell Reverse Lunge', 'Legs', 'Quadriceps', 'barbell', 'Lower body strength', 'Strength', 'strength', 'General', 'quadriceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0365', 'bulgarian-split-squat', 'Bulgarian Split Squat', 'Legs', 'Quadriceps', 'bodyweight', 'Lower body strength', 'Strength', 'strength', 'General', 'quadriceps', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0366', 'forward-lunge', 'Forward Lunge', 'Legs', 'Quadriceps', 'bodyweight', 'Lower body strength', 'Strength', 'strength', 'General', 'quadriceps', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0367', 'lateral-lunge', 'Lateral Lunge', 'Legs', 'Quadriceps', 'bodyweight', 'Lower body strength', 'Strength', 'strength', 'General', 'quadriceps', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0368', 'reverse-lunge', 'Reverse Lunge', 'Legs', 'Quadriceps', 'bodyweight', 'Lower body strength', 'Strength', 'strength', 'General', 'quadriceps', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0369', 'sissy-squat', 'Sissy Squat', 'Legs', 'Quadriceps', 'bodyweight', 'Lower body strength', 'Strength', 'strength', 'General', 'quadriceps', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0370', 'step-up', 'Step-Up', 'Legs', 'Quadriceps', 'bodyweight', 'Lower body strength', 'Strength', 'strength', 'General', 'quadriceps', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0371', 'wall-sit', 'Wall Sit', 'Legs', 'Quadriceps', 'bodyweight', 'Lower body strength', 'Strength', 'strength', 'General', 'quadriceps', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0372', 'dumbbell-bulgarian-split-squat', 'Dumbbell Bulgarian Split Squat', 'Legs', 'Quadriceps', 'dumbbell', 'Lower body strength', 'Strength', 'strength', 'General', 'quadriceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0373', 'dumbbell-lateral-lunge', 'Dumbbell Lateral Lunge', 'Legs', 'Quadriceps', 'dumbbell', 'Lower body strength', 'Strength', 'strength', 'General', 'quadriceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0374', 'dumbbell-walking-lunge', 'Dumbbell Walking Lunge', 'Legs', 'Quadriceps', 'dumbbell', 'Lower body strength', 'Strength', 'strength', 'General', 'quadriceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0375', 'leg-extension', 'Leg Extension', 'Legs', 'Quadriceps', 'machine', 'Knee dominant', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY['Leg Extensions']::text[]),
  ('EX0376', 'leg-press', 'Leg Press', 'Legs', 'Quadriceps', 'machine', 'Knee dominant', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0377', 'narrow-stance-leg-press', 'Narrow Stance Leg Press', 'Legs', 'Quadriceps', 'machine', 'Knee dominant', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0378', 'single-leg-leg-extension', 'Single-Leg Leg Extension', 'Legs', 'Quadriceps', 'machine', 'Knee dominant', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0379', 'smith-machine-bulgarian-split-squat', 'Smith Machine Bulgarian Split Squat', 'Legs', 'Quadriceps', 'smith-machine', 'Lower body strength', 'Strength', 'strength', 'General', 'quadriceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0380', 'smith-machine-leg-press', 'Smith Machine Leg Press', 'Legs', 'Quadriceps', 'smith-machine', 'Knee dominant', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0381', 'smith-machine-reverse-lunge', 'Smith Machine Reverse Lunge', 'Legs', 'Quadriceps', 'smith-machine', 'Lower body strength', 'Strength', 'strength', 'General', 'quadriceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0382', 'rear-leg-raises', 'Rear Leg Raises', 'Legs', 'Quadriceps', NULL, 'Other', 'Strength', 'strength', 'General', 'quadriceps', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0383', 'barbell-back-squat', 'Barbell Back Squat', 'Legs', 'Quadriceps / glutes', 'barbell', 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY['Barbell Squat']::text[]),
  ('EX0384', 'barbell-front-squat', 'Barbell Front Squat', 'Legs', 'Quadriceps / glutes', 'barbell', 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY['Front Barbell Squat']::text[]),
  ('EX0385', 'barbell-full-squat', 'Barbell Full Squat', 'Legs', 'Quadriceps / glutes', 'barbell', 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0386', 'barbell-hack-squat', 'Barbell Hack Squat', 'Legs', 'Quadriceps / glutes', 'barbell', 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0387', 'barbell-lunge', 'Barbell Lunge', 'Legs', 'Quadriceps / glutes', 'barbell', 'Lunge / step-up', 'Strength', 'strength', 'Lunge', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0388', 'barbell-side-split-squat', 'Barbell Side Split Squat', 'Legs', 'Quadriceps / glutes', 'barbell', 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0389', 'barbell-squat-to-a-bench', 'Barbell Squat To A Bench', 'Legs', 'Quadriceps / glutes', 'barbell', 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0390', 'barbell-step-up', 'Barbell Step-Up', 'Legs', 'Quadriceps / glutes', 'barbell', 'Lunge / step-up', 'Strength', 'strength', 'Lunge', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY['Barbell Step Ups']::text[]),
  ('EX0391', 'barbell-walking-lunge', 'Barbell Walking Lunge', 'Legs', 'Quadriceps / glutes', 'barbell', 'Lunge / step-up', 'Strength', 'strength', 'Lunge', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0392', 'front-barbell-squat-to-a-bench', 'Front Barbell Squat To A Bench', 'Legs', 'Quadriceps / glutes', 'barbell', 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0393', 'one-leg-barbell-squat', 'One Leg Barbell Squat', 'Legs', 'Quadriceps / glutes', 'barbell', 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0394', 'wide-stance-barbell-squat', 'Wide Stance Barbell Squat', 'Legs', 'Quadriceps / glutes', 'barbell', 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0395', 'bodyweight-squat', 'Bodyweight Squat', 'Legs', 'Quadriceps / glutes', 'bodyweight', 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0396', 'bodyweight-walking-lunge', 'Bodyweight Walking Lunge', 'Legs', 'Quadriceps / glutes', 'bodyweight', 'Lunge / step-up', 'Strength', 'strength', 'Lunge', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0397', 'chair-squat', 'Chair Squat', 'Legs', 'Quadriceps / glutes', 'bodyweight', 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0398', 'sit-squats', 'Sit Squats', 'Legs', 'Quadriceps / glutes', 'bodyweight', 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0399', 'dumbbell-lunge', 'Dumbbell Lunge', 'Legs', 'Quadriceps / glutes', 'dumbbell', 'Lunge / step-up', 'Strength', 'strength', 'Lunge', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY['Dumbbell Lunges']::text[]),
  ('EX0400', 'dumbbell-reverse-lunge', 'Dumbbell Reverse Lunge', 'Legs', 'Quadriceps / glutes', 'dumbbell', 'Lunge / step-up', 'Strength', 'strength', 'Lunge', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY['Dumbbell Rear Lunge']::text[]),
  ('EX0401', 'dumbbell-split-squat', 'Dumbbell Split Squat', 'Legs', 'Quadriceps / glutes', 'dumbbell', 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY['Split Squat with Dumbbells']::text[]),
  ('EX0402', 'dumbbell-squat', 'Dumbbell Squat', 'Legs', 'Quadriceps / glutes', 'dumbbell', 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0403', 'dumbbell-squat-to-a-bench', 'Dumbbell Squat To A Bench', 'Legs', 'Quadriceps / glutes', 'dumbbell', 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0404', 'dumbbell-step-up', 'Dumbbell Step-Up', 'Legs', 'Quadriceps / glutes', 'dumbbell', 'Lunge / step-up', 'Strength', 'strength', 'Lunge', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY['Dumbbell Step Ups']::text[]),
  ('EX0405', 'plie-dumbbell-squat', 'Plie Dumbbell Squat', 'Legs', 'Quadriceps / glutes', 'dumbbell', 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0406', 'goblet-squat', 'Goblet Squat', 'Legs', 'Quadriceps / glutes', NULL, 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0407', 'front-squats-with-two-kettlebells', 'Front Squats With Two Kettlebells', 'Legs', 'Quadriceps / glutes', 'kettlebell', 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0408', 'kettlebell-pistol-squat', 'Kettlebell Pistol Squat', 'Legs', 'Quadriceps / glutes', 'kettlebell', 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0409', 'one-arm-overhead-kettlebell-squats', 'One-Arm Overhead Kettlebell Squats', 'Legs', 'Quadriceps / glutes', 'kettlebell', 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0410', 'lying-machine-squat', 'Lying Machine Squat', 'Legs', 'Quadriceps / glutes', 'machine', 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0411', 'box-squat-with-bands', 'Box Squat with Bands', 'Legs', 'Quadriceps / glutes', 'resistance-band', 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0412', 'reverse-band-box-squat', 'Reverse Band Box Squat', 'Legs', 'Quadriceps / glutes', 'resistance-band', 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0413', 'reverse-band-power-squat', 'Reverse Band Power Squat', 'Legs', 'Quadriceps / glutes', 'resistance-band', 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0414', 'squat-with-bands', 'Squat with Bands', 'Legs', 'Quadriceps / glutes', 'resistance-band', 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY['Squats - With Bands']::text[]),
  ('EX0415', 'smith-machine-pistol-squat', 'Smith Machine Pistol Squat', 'Legs', 'Quadriceps / glutes', 'smith-machine', 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0416', 'smith-machine-squat', 'Smith Machine Squat', 'Legs', 'Quadriceps / glutes', 'smith-machine', 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0417', 'smith-single-leg-split-squat', 'Smith Single-Leg Split Squat', 'Legs', 'Quadriceps / glutes', 'smith-machine', 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0418', 'box-squat', 'Box Squat', 'Legs', 'Quadriceps / glutes', NULL, 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0419', 'box-squat-with-chains', 'Box Squat with Chains', 'Legs', 'Quadriceps / glutes', NULL, 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0420', 'elevated-back-lunge', 'Elevated Back Lunge', 'Legs', 'Quadriceps / glutes', NULL, 'Lunge / step-up', 'Strength', 'strength', 'Lunge', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0421', 'frankenstein-squat', 'Frankenstein Squat', 'Legs', 'Quadriceps / glutes', NULL, 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0422', 'hack-squat', 'Hack Squat', 'Legs', 'Quadriceps / glutes', NULL, 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0423', 'jefferson-squats', 'Jefferson Squats', 'Legs', 'Quadriceps / glutes', NULL, 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0424', 'lunge-pass-through', 'Lunge Pass Through', 'Legs', 'Quadriceps / glutes', NULL, 'Lunge / step-up', 'Strength', 'strength', 'Lunge', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0425', 'narrow-stance-hack-squats', 'Narrow Stance Hack Squats', 'Legs', 'Quadriceps / glutes', NULL, 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0426', 'narrow-stance-squats', 'Narrow Stance Squats', 'Legs', 'Quadriceps / glutes', NULL, 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0427', 'olympic-squat', 'Olympic Squat', 'Legs', 'Quadriceps / glutes', NULL, 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0428', 'overhead-squat', 'Overhead Squat', 'Legs', 'Quadriceps / glutes', NULL, 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0429', 'single-leg-high-box-squat', 'Single-Leg High Box Squat', 'Legs', 'Quadriceps / glutes', NULL, 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0430', 'speed-box-squat', 'Speed Box Squat', 'Legs', 'Quadriceps / glutes', NULL, 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0431', 'speed-squats', 'Speed Squats', 'Legs', 'Quadriceps / glutes', NULL, 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0432', 'split-squats', 'Split Squats', 'Legs', 'Quadriceps / glutes', NULL, 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0433', 'squat', 'Squat', 'Legs', 'Quadriceps / glutes', NULL, 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0434', 'squat-with-chains', 'Squat with Chains', 'Legs', 'Quadriceps / glutes', NULL, 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0435', 'squat-with-plate-movers', 'Squat with Plate Movers', 'Legs', 'Quadriceps / glutes', NULL, 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0436', 'suspended-split-squat', 'Suspended Split Squat', 'Legs', 'Quadriceps / glutes', NULL, 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0437', 'weighted-sissy-squat', 'Weighted Sissy Squat', 'Legs', 'Quadriceps / glutes', NULL, 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0438', 'weighted-squat', 'Weighted Squat', 'Legs', 'Quadriceps / glutes', NULL, 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0439', 'zercher-squat', 'Zercher Squat', 'Legs', 'Quadriceps / glutes', NULL, 'Squat', 'Strength', 'strength', 'Squat', 'quadriceps', ARRAY['glutes']::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY['Zercher Squats']::text[]),
  ('EX0440', '90-90-hamstring', '90/90 Hamstring', 'Mobility & Recovery', 'Hamstrings', 'bodyweight', 'Mobility / flexibility', 'Mobility', 'mobility', 'Mobility', 'hamstrings', ARRAY[]::text[], TRUE, 'HOLD', ARRAY['HOLD','TIME']::text[], ARRAY[]::text[]),
  ('EX0441', 'chair-leg-extended-stretch', 'Chair Leg Extended Stretch', 'Mobility & Recovery', 'Hamstrings', 'bodyweight', 'Mobility / flexibility', 'Mobility', 'mobility', 'Mobility', 'hamstrings', ARRAY[]::text[], TRUE, 'HOLD', ARRAY['HOLD','TIME']::text[], ARRAY[]::text[]),
  ('EX0442', 'hamstring-stretch', 'Hamstring Stretch', 'Mobility & Recovery', 'Hamstrings', 'bodyweight', 'Mobility / flexibility', 'Mobility', 'mobility', 'Mobility', 'hamstrings', ARRAY[]::text[], TRUE, 'HOLD', ARRAY['HOLD','TIME']::text[], ARRAY[]::text[]),
  ('EX0443', 'intermediate-groin-stretch', 'Intermediate Groin Stretch', 'Mobility & Recovery', 'Hamstrings', 'bodyweight', 'Mobility / flexibility', 'Mobility', 'mobility', 'Mobility', 'hamstrings', ARRAY[]::text[], TRUE, 'HOLD', ARRAY['HOLD','TIME']::text[], ARRAY[]::text[]),
  ('EX0444', 'leg-up-hamstring-stretch', 'Leg-Up Hamstring Stretch', 'Mobility & Recovery', 'Hamstrings', 'bodyweight', 'Mobility / flexibility', 'Mobility', 'mobility', 'Mobility', 'hamstrings', ARRAY[]::text[], TRUE, 'HOLD', ARRAY['HOLD','TIME']::text[], ARRAY[]::text[]),
  ('EX0445', 'lying-hamstring', 'Lying Hamstring', 'Mobility & Recovery', 'Hamstrings', 'bodyweight', 'Mobility / flexibility', 'Mobility', 'mobility', 'Mobility', 'hamstrings', ARRAY[]::text[], TRUE, 'HOLD', ARRAY['HOLD','TIME']::text[], ARRAY[]::text[]),
  ('EX0446', 'prone-manual-hamstring', 'Prone Manual Hamstring', 'Mobility & Recovery', 'Hamstrings', 'bodyweight', 'Mobility / flexibility', 'Mobility', 'mobility', 'Mobility', 'hamstrings', ARRAY[]::text[], FALSE, 'HOLD', ARRAY['HOLD','TIME']::text[], ARRAY[]::text[]),
  ('EX0447', 'runners-stretch', 'Runner''s Stretch', 'Mobility & Recovery', 'Hamstrings', 'bodyweight', 'Mobility / flexibility', 'Mobility', 'mobility', 'Mobility', 'hamstrings', ARRAY[]::text[], TRUE, 'HOLD', ARRAY['HOLD','TIME']::text[], ARRAY[]::text[]),
  ('EX0448', 'seated-floor-hamstring-stretch', 'Seated Floor Hamstring Stretch', 'Mobility & Recovery', 'Hamstrings', 'bodyweight', 'Mobility / flexibility', 'Mobility', 'mobility', 'Mobility', 'hamstrings', ARRAY[]::text[], TRUE, 'HOLD', ARRAY['HOLD','TIME']::text[], ARRAY[]::text[]),
  ('EX0449', 'seated-hamstring', 'Seated Hamstring', 'Mobility & Recovery', 'Hamstrings', 'bodyweight', 'Mobility / flexibility', 'Mobility', 'mobility', 'Mobility', 'hamstrings', ARRAY[]::text[], TRUE, 'HOLD', ARRAY['HOLD','TIME']::text[], ARRAY[]::text[]),
  ('EX0450', 'seated-hamstring-and-calf-stretch', 'Seated Hamstring and Calf Stretch', 'Mobility & Recovery', 'Hamstrings', 'bodyweight', 'Mobility / flexibility', 'Mobility', 'mobility', 'Mobility', 'hamstrings', ARRAY[]::text[], TRUE, 'HOLD', ARRAY['HOLD','TIME']::text[], ARRAY[]::text[]),
  ('EX0451', 'standing-hamstring-and-calf-stretch', 'Standing Hamstring and Calf Stretch', 'Mobility & Recovery', 'Hamstrings', 'bodyweight', 'Mobility / flexibility', 'Mobility', 'mobility', 'Mobility', 'hamstrings', ARRAY[]::text[], TRUE, 'HOLD', ARRAY['HOLD','TIME']::text[], ARRAY[]::text[]),
  ('EX0452', 'standing-toe-touches', 'Standing Toe Touches', 'Mobility & Recovery', 'Hamstrings', 'bodyweight', 'Mobility / flexibility', 'Mobility', 'mobility', 'Mobility', 'hamstrings', ARRAY[]::text[], TRUE, 'HOLD', ARRAY['HOLD','TIME']::text[], ARRAY[]::text[]),
  ('EX0453', 'the-straddle', 'The Straddle', 'Mobility & Recovery', 'Hamstrings', 'bodyweight', 'Mobility / flexibility', 'Mobility', 'mobility', 'Mobility', 'hamstrings', ARRAY[]::text[], TRUE, 'HOLD', ARRAY['HOLD','TIME']::text[], ARRAY[]::text[]),
  ('EX0454', 'upper-back-leg-grab', 'Upper Back-Leg Grab', 'Mobility & Recovery', 'Hamstrings', 'bodyweight', 'Mobility / flexibility', 'Mobility', 'mobility', 'Mobility', 'hamstrings', ARRAY[]::text[], TRUE, 'HOLD', ARRAY['HOLD','TIME']::text[], ARRAY[]::text[]),
  ('EX0455', 'worlds-greatest-stretch', 'World''s Greatest Stretch', 'Mobility & Recovery', 'Hamstrings', 'bodyweight', 'Mobility / flexibility', 'Mobility', 'mobility', 'Mobility', 'hamstrings', ARRAY[]::text[], TRUE, 'HOLD', ARRAY['HOLD','TIME']::text[], ARRAY[]::text[]),
  ('EX0456', 'hamstring-smr', 'Hamstring-SMR', 'Mobility & Recovery', 'Hamstrings', 'other', 'Mobility / flexibility', 'Recovery', 'mobility', 'Mobility', 'hamstrings', ARRAY[]::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0457', 'all-fours-quad-stretch', 'All Fours Quad Stretch', 'Mobility & Recovery', 'Quadriceps', 'bodyweight', 'Mobility / flexibility', 'Mobility', 'mobility', 'Mobility', 'quadriceps', ARRAY[]::text[], TRUE, 'HOLD', ARRAY['HOLD','TIME']::text[], ARRAY[]::text[]),
  ('EX0458', 'intermediate-hip-flexor-and-quad-stretch', 'Intermediate Hip Flexor and Quad Stretch', 'Mobility & Recovery', 'Quadriceps', 'bodyweight', 'Mobility / flexibility', 'Mobility', 'mobility', 'Mobility', 'quadriceps', ARRAY[]::text[], TRUE, 'HOLD', ARRAY['HOLD','TIME']::text[], ARRAY[]::text[]),
  ('EX0459', 'iron-crosses-stretch', 'Iron Crosses (stretch)', 'Mobility & Recovery', 'Quadriceps', 'bodyweight', 'Mobility / flexibility', 'Mobility', 'mobility', 'Mobility', 'quadriceps', ARRAY[]::text[], TRUE, 'HOLD', ARRAY['HOLD','TIME']::text[], ARRAY[]::text[]),
  ('EX0460', 'kneeling-hip-flexor', 'Kneeling Hip Flexor', 'Mobility & Recovery', 'Quadriceps', 'bodyweight', 'Mobility / flexibility', 'Mobility', 'mobility', 'Mobility', 'quadriceps', ARRAY[]::text[], TRUE, 'HOLD', ARRAY['HOLD','TIME']::text[], ARRAY[]::text[]),
  ('EX0461', 'looking-at-ceiling', 'Looking At Ceiling', 'Mobility & Recovery', 'Quadriceps', 'bodyweight', 'Mobility / flexibility', 'Mobility', 'mobility', 'Mobility', 'quadriceps', ARRAY[]::text[], TRUE, 'HOLD', ARRAY['HOLD','TIME']::text[], ARRAY[]::text[]),
  ('EX0462', 'lying-prone-quadriceps', 'Lying Prone Quadriceps', 'Mobility & Recovery', 'Quadriceps', 'bodyweight', 'Mobility / flexibility', 'Mobility', 'mobility', 'Mobility', 'quadriceps', ARRAY[]::text[], TRUE, 'HOLD', ARRAY['HOLD','TIME']::text[], ARRAY[]::text[]),
  ('EX0463', 'on-your-side-quad-stretch', 'On Your Side Quad Stretch', 'Mobility & Recovery', 'Quadriceps', 'bodyweight', 'Mobility / flexibility', 'Mobility', 'mobility', 'Mobility', 'quadriceps', ARRAY[]::text[], TRUE, 'HOLD', ARRAY['HOLD','TIME']::text[], ARRAY[]::text[]),
  ('EX0464', 'on-your-back-quad-stretch', 'On-Your-Back Quad Stretch', 'Mobility & Recovery', 'Quadriceps', 'bodyweight', 'Mobility / flexibility', 'Mobility', 'mobility', 'Mobility', 'quadriceps', ARRAY[]::text[], TRUE, 'HOLD', ARRAY['HOLD','TIME']::text[], ARRAY[]::text[]),
  ('EX0465', 'one-half-locust', 'One Half Locust', 'Mobility & Recovery', 'Quadriceps', 'bodyweight', 'Mobility / flexibility', 'Mobility', 'mobility', 'Mobility', 'quadriceps', ARRAY[]::text[], TRUE, 'HOLD', ARRAY['HOLD','TIME']::text[], ARRAY[]::text[]),
  ('EX0466', 'quad-stretch', 'Quad Stretch', 'Mobility & Recovery', 'Quadriceps', 'bodyweight', 'Mobility / flexibility', 'Mobility', 'mobility', 'Mobility', 'quadriceps', ARRAY[]::text[], TRUE, 'HOLD', ARRAY['HOLD','TIME']::text[], ARRAY[]::text[]),
  ('EX0467', 'standing-elevated-quad-stretch', 'Standing Elevated Quad Stretch', 'Mobility & Recovery', 'Quadriceps', 'bodyweight', 'Mobility / flexibility', 'Mobility', 'mobility', 'Mobility', 'quadriceps', ARRAY[]::text[], TRUE, 'HOLD', ARRAY['HOLD','TIME']::text[], ARRAY[]::text[]),
  ('EX0468', 'standing-hip-flexors', 'Standing Hip Flexors', 'Mobility & Recovery', 'Quadriceps', 'bodyweight', 'Mobility / flexibility', 'Mobility', 'mobility', 'Mobility', 'quadriceps', ARRAY[]::text[], TRUE, 'HOLD', ARRAY['HOLD','TIME']::text[], ARRAY[]::text[]),
  ('EX0469', 'quadriceps-smr', 'Quadriceps-SMR', 'Mobility & Recovery', 'Quadriceps', 'other', 'Mobility / flexibility', 'Recovery', 'mobility', 'Mobility', 'quadriceps', ARRAY[]::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0470', 'clean', 'Clean', 'Power & Athletic', 'Full body', 'barbell', 'Olympic lifting', 'Power', 'olympic-weightlifting', 'Hinge', 'full-body', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0471', 'clean-from-blocks', 'Clean from Blocks', 'Power & Athletic', 'Full body', 'barbell', 'Olympic lifting', 'Power', 'olympic-weightlifting', 'Hinge', 'full-body', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0472', 'clean-pull', 'Clean Pull', 'Power & Athletic', 'Full body', 'barbell', 'Olympic lifting', 'Power', 'olympic-weightlifting', 'Hinge', 'full-body', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0473', 'front-squat-clean-grip', 'Front Squat (Clean Grip)', 'Power & Athletic', 'Full body', 'barbell', 'Olympic lifting', 'Power', 'olympic-weightlifting', 'Hinge', 'full-body', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0474', 'hang-clean', 'Hang Clean', 'Power & Athletic', 'Full body', 'barbell', 'Olympic lifting', 'Power', 'olympic-weightlifting', 'Hinge', 'full-body', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0475', 'hang-clean-below-the-knees', 'Hang Clean - Below the Knees', 'Power & Athletic', 'Full body', 'barbell', 'Olympic lifting', 'Power', 'olympic-weightlifting', 'Hinge', 'full-body', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0476', 'hang-snatch', 'Hang Snatch', 'Power & Athletic', 'Full body', 'barbell', 'Olympic lifting', 'Power', 'olympic-weightlifting', 'Hinge', 'full-body', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0477', 'hang-snatch-below-knees', 'Hang Snatch - Below Knees', 'Power & Athletic', 'Full body', 'barbell', 'Olympic lifting', 'Power', 'olympic-weightlifting', 'Hinge', 'full-body', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0478', 'heaving-snatch-balance', 'Heaving Snatch Balance', 'Power & Athletic', 'Full body', 'barbell', 'Olympic lifting', 'Power', 'olympic-weightlifting', 'Hinge', 'full-body', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0479', 'jerk-dip-squat', 'Jerk Dip Squat', 'Power & Athletic', 'Full body', 'barbell', 'Olympic lifting', 'Power', 'olympic-weightlifting', 'Vertical Push', 'full-body', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0480', 'muscle-snatch', 'Muscle Snatch', 'Power & Athletic', 'Full body', 'barbell', 'Olympic lifting', 'Power', 'olympic-weightlifting', 'Hinge', 'full-body', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0481', 'power-clean', 'Power Clean', 'Power & Athletic', 'Full body', 'barbell', 'Olympic lifting', 'Power', 'olympic-weightlifting', 'Hinge', 'full-body', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0482', 'power-clean-from-blocks', 'Power Clean from Blocks', 'Power & Athletic', 'Full body', 'barbell', 'Olympic lifting', 'Power', 'olympic-weightlifting', 'Hinge', 'full-body', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0483', 'power-jerk', 'Power Jerk', 'Power & Athletic', 'Full body', 'barbell', 'Olympic lifting', 'Power', 'olympic-weightlifting', 'Vertical Push', 'full-body', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0484', 'power-snatch', 'Power Snatch', 'Power & Athletic', 'Full body', 'barbell', 'Olympic lifting', 'Power', 'olympic-weightlifting', 'Hinge', 'full-body', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0485', 'power-snatch-from-blocks', 'Power Snatch from Blocks', 'Power & Athletic', 'Full body', 'barbell', 'Olympic lifting', 'Power', 'olympic-weightlifting', 'Hinge', 'full-body', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0486', 'snatch', 'Snatch', 'Power & Athletic', 'Full body', 'barbell', 'Olympic lifting', 'Power', 'olympic-weightlifting', 'Hinge', 'full-body', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0487', 'snatch-balance', 'Snatch Balance', 'Power & Athletic', 'Full body', 'barbell', 'Olympic lifting', 'Power', 'olympic-weightlifting', 'Hinge', 'full-body', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0488', 'snatch-from-blocks', 'Snatch from Blocks', 'Power & Athletic', 'Full body', 'barbell', 'Olympic lifting', 'Power', 'olympic-weightlifting', 'Hinge', 'full-body', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0489', 'snatch-pull', 'Snatch Pull', 'Power & Athletic', 'Full body', 'barbell', 'Olympic lifting', 'Power', 'olympic-weightlifting', 'Hinge', 'full-body', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0490', 'split-clean', 'Split Clean', 'Power & Athletic', 'Full body', 'barbell', 'Olympic lifting', 'Power', 'olympic-weightlifting', 'Hinge', 'full-body', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0491', 'split-jerk', 'Split Jerk', 'Power & Athletic', 'Full body', 'barbell', 'Olympic lifting', 'Power', 'olympic-weightlifting', 'Vertical Push', 'full-body', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0492', 'split-snatch', 'Split Snatch', 'Power & Athletic', 'Full body', 'barbell', 'Olympic lifting', 'Power', 'olympic-weightlifting', 'Hinge', 'full-body', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0493', 'squat-jerk', 'Squat Jerk', 'Power & Athletic', 'Full body', 'barbell', 'Olympic lifting', 'Power', 'olympic-weightlifting', 'Vertical Push', 'full-body', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0494', 'dumbbell-clean', 'Dumbbell Clean', 'Power & Athletic', 'Full body', 'dumbbell', 'Olympic lifting', 'Power', 'olympic-weightlifting', 'Hinge', 'full-body', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0495', 'double-kettlebell-alternating-hang-clean', 'Double Kettlebell Alternating Hang Clean', 'Power & Athletic', 'Full body', 'kettlebell', 'Olympic lifting', 'Power', 'olympic-weightlifting', 'Hinge', 'full-body', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0496', 'kettlebell-dead-clean', 'Kettlebell Dead Clean', 'Power & Athletic', 'Full body', 'kettlebell', 'Olympic lifting', 'Power', 'olympic-weightlifting', 'Hinge', 'full-body', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0497', 'kettlebell-hang-clean', 'Kettlebell Hang Clean', 'Power & Athletic', 'Full body', 'kettlebell', 'Olympic lifting', 'Power', 'olympic-weightlifting', 'Hinge', 'full-body', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0498', 'one-arm-kettlebell-clean', 'One-Arm Kettlebell Clean', 'Power & Athletic', 'Full body', 'kettlebell', 'Olympic lifting', 'Power', 'olympic-weightlifting', 'Hinge', 'full-body', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0499', 'one-arm-open-palm-kettlebell-clean', 'One-Arm Open Palm Kettlebell Clean', 'Power & Athletic', 'Full body', 'kettlebell', 'Olympic lifting', 'Power', 'olympic-weightlifting', 'Hinge', 'full-body', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0500', 'open-palm-kettlebell-clean', 'Open Palm Kettlebell Clean', 'Power & Athletic', 'Full body', 'kettlebell', 'Olympic lifting', 'Power', 'olympic-weightlifting', 'Hinge', 'full-body', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0501', 'backward-drag', 'Backward Drag', 'Power & Athletic', 'Full body', 'other', 'Loaded movement', 'Functional Training', 'strongman', 'Carry', 'full-body', ARRAY[]::text[], FALSE, 'DISTANCE_LOAD', ARRAY['DISTANCE_LOAD','TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0502', 'bear-crawl-sled-drags', 'Bear Crawl Sled Drags', 'Power & Athletic', 'Full body', 'other', 'Loaded movement', 'Functional Training', 'strongman', 'Carry', 'full-body', ARRAY[]::text[], FALSE, 'DISTANCE_LOAD', ARRAY['DISTANCE_LOAD','TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0503', 'conans-wheel', 'Conan''s Wheel', 'Power & Athletic', 'Full body', 'other', 'Loaded movement', 'Functional Training', 'strongman', 'Carry', 'full-body', ARRAY[]::text[], FALSE, 'DISTANCE_LOAD', ARRAY['DISTANCE_LOAD','TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0504', 'power-stairs', 'Power Stairs', 'Power & Athletic', 'Full body', 'other', 'Loaded movement', 'Functional Training', 'strongman', 'Carry', 'full-body', ARRAY[]::text[], FALSE, 'DISTANCE_LOAD', ARRAY['DISTANCE_LOAD','TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0505', 'sandbag-load', 'Sandbag Load', 'Power & Athletic', 'Full body', 'other', 'Loaded movement', 'Functional Training', 'strongman', 'Carry', 'full-body', ARRAY[]::text[], FALSE, 'DISTANCE_LOAD', ARRAY['DISTANCE_LOAD','TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0506', 'sled-drag-harness', 'Sled Drag - Harness', 'Power & Athletic', 'Full body', 'other', 'Loaded movement', 'Functional Training', 'strongman', 'Carry', 'full-body', ARRAY[]::text[], FALSE, 'DISTANCE_LOAD', ARRAY['DISTANCE_LOAD','TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0507', 'sled-push', 'Sled Push', 'Power & Athletic', 'Full body', 'other', 'Loaded movement', 'Functional Training', 'strongman', 'Carry', 'full-body', ARRAY[]::text[], FALSE, 'DISTANCE_LOAD', ARRAY['DISTANCE_LOAD','TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0508', 'tire-flip', 'Tire Flip', 'Power & Athletic', 'Full body', 'other', 'Loaded movement', 'Functional Training', 'strongman', 'Carry', 'full-body', ARRAY[]::text[], FALSE, 'DISTANCE_LOAD', ARRAY['DISTANCE_LOAD','TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0509', 'yoke-walk', 'Yoke Walk', 'Power & Athletic', 'Full body', 'other', 'Loaded movement', 'Functional Training', 'strongman', 'Carry', 'full-body', ARRAY[]::text[], FALSE, 'DISTANCE_LOAD', ARRAY['DISTANCE_LOAD','TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0510', 'smith-machine-hang-power-clean', 'Smith Machine Hang Power Clean', 'Power & Athletic', 'Full body', 'smith-machine', 'Olympic lifting', 'Power', 'olympic-weightlifting', 'Hinge', 'full-body', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0511', 'alternating-hang-clean', 'Alternating Hang Clean', 'Power & Athletic', 'Full body', NULL, 'Olympic lifting', 'Power', 'olympic-weightlifting', 'Hinge', 'full-body', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0512', 'alternate-leg-diagonal-bound', 'Alternate Leg Diagonal Bound', 'Power & Athletic', 'Lower body', 'bodyweight', 'Plyometrics', 'Power', 'plyometrics', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0513', 'bench-sprint', 'Bench Sprint', 'Power & Athletic', 'Lower body', 'bodyweight', 'Speed / agility', 'Functional Training', 'cardio', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0514', 'bodyweight-jump-squat', 'Bodyweight Jump Squat', 'Power & Athletic', 'Lower body', 'bodyweight', 'Plyometrics', 'Power', 'plyometrics', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY['Freehand Jump Squat']::text[]),
  ('EX0515', 'depth-jump-leap', 'Depth Jump Leap', 'Power & Athletic', 'Lower body', 'bodyweight', 'Plyometrics', 'Power', 'plyometrics', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0516', 'double-leg-butt-kick', 'Double Leg Butt Kick', 'Power & Athletic', 'Lower body', 'bodyweight', 'Speed / agility', 'Functional Training', 'cardio', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0517', 'fast-skipping', 'Fast Skipping', 'Power & Athletic', 'Lower body', 'bodyweight', 'Plyometrics', 'Power', 'plyometrics', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0518', 'frog-hops', 'Frog Hops', 'Power & Athletic', 'Lower body', 'bodyweight', 'Plyometrics', 'Power', 'plyometrics', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0519', 'knee-tuck-jump', 'Knee Tuck Jump', 'Power & Athletic', 'Lower body', 'bodyweight', 'Plyometrics', 'Power', 'plyometrics', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0520', 'linear-3-part-start-technique', 'Linear 3-Part Start Technique', 'Power & Athletic', 'Lower body', 'bodyweight', 'Speed / agility', 'Functional Training', 'cardio', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0521', 'linear-acceleration-wall-drill', 'Linear Acceleration Wall Drill', 'Power & Athletic', 'Lower body', 'bodyweight', 'Speed / agility', 'Functional Training', 'cardio', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0522', 'linear-depth-jump', 'Linear Depth Jump', 'Power & Athletic', 'Lower body', 'bodyweight', 'Plyometrics', 'Power', 'plyometrics', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0523', 'lunge-sprint', 'Lunge Sprint', 'Power & Athletic', 'Lower body', 'bodyweight', 'Speed / agility', 'Functional Training', 'cardio', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0524', 'moving-claw-series', 'Moving Claw Series', 'Power & Athletic', 'Lower body', 'bodyweight', 'Speed / agility', 'Functional Training', 'cardio', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0525', 'quick-leap', 'Quick Leap', 'Power & Athletic', 'Lower body', 'bodyweight', 'Plyometrics', 'Power', 'plyometrics', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0526', 'rocket-jump', 'Rocket Jump', 'Power & Athletic', 'Lower body', 'bodyweight', 'Plyometrics', 'Power', 'plyometrics', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0527', 'scissors-jump', 'Scissors Jump', 'Power & Athletic', 'Lower body', 'bodyweight', 'Plyometrics', 'Power', 'plyometrics', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0528', 'side-hop-sprint', 'Side Hop-Sprint', 'Power & Athletic', 'Lower body', 'bodyweight', 'Plyometrics', 'Power', 'plyometrics', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0529', 'side-standing-long-jump', 'Side Standing Long Jump', 'Power & Athletic', 'Lower body', 'bodyweight', 'Plyometrics', 'Power', 'plyometrics', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0530', 'side-to-side-box-shuffle', 'Side to Side Box Shuffle', 'Power & Athletic', 'Lower body', 'bodyweight', 'Speed / agility', 'Functional Training', 'cardio', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0531', 'single-leg-butt-kick', 'Single Leg Butt Kick', 'Power & Athletic', 'Lower body', 'bodyweight', 'Speed / agility', 'Functional Training', 'cardio', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0532', 'single-leg-push-off', 'Single Leg Push-off', 'Power & Athletic', 'Lower body', 'bodyweight', 'Plyometrics', 'Power', 'plyometrics', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0533', 'single-cone-sprint-drill', 'Single-Cone Sprint Drill', 'Power & Athletic', 'Lower body', 'bodyweight', 'Speed / agility', 'Functional Training', 'cardio', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'TIME', ARRAY['TIME','DISTANCE']::text[], ARRAY[]::text[]),
  ('EX0534', 'single-leg-hop-progression', 'Single-Leg Hop Progression', 'Power & Athletic', 'Lower body', 'bodyweight', 'Plyometrics', 'Power', 'plyometrics', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0535', 'single-leg-lateral-hop', 'Single-Leg Lateral Hop', 'Power & Athletic', 'Lower body', 'bodyweight', 'Plyometrics', 'Power', 'plyometrics', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0536', 'single-leg-stride-jump', 'Single-Leg Stride Jump', 'Power & Athletic', 'Lower body', 'bodyweight', 'Plyometrics', 'Power', 'plyometrics', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0537', 'split-jump', 'Split Jump', 'Power & Athletic', 'Lower body', 'bodyweight', 'Plyometrics', 'Power', 'plyometrics', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0538', 'standing-long-jump', 'Standing Long Jump', 'Power & Athletic', 'Lower body', 'bodyweight', 'Plyometrics', 'Power', 'plyometrics', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0539', 'star-jump', 'Star Jump', 'Power & Athletic', 'Lower body', 'bodyweight', 'Plyometrics', 'Power', 'plyometrics', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0540', 'stride-jump-crossover', 'Stride Jump Crossover', 'Power & Athletic', 'Lower body', 'bodyweight', 'Plyometrics', 'Power', 'plyometrics', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0541', 'dumbbell-seated-box-jump', 'Dumbbell Seated Box Jump', 'Power & Athletic', 'Lower body', 'dumbbell', 'Plyometrics', 'Power', 'plyometrics', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0542', 'bench-jump', 'Bench Jump', 'Power & Athletic', 'Lower body', NULL, 'Plyometrics', 'Power', 'plyometrics', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0543', 'box-jump-multiple-response', 'Box Jump (Multiple Response)', 'Power & Athletic', 'Lower body', NULL, 'Plyometrics', 'Power', 'plyometrics', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0544', 'box-skip', 'Box Skip', 'Power & Athletic', 'Lower body', NULL, 'Plyometrics', 'Power', 'plyometrics', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0545', 'front-box-jump', 'Front Box Jump', 'Power & Athletic', 'Lower body', NULL, 'Plyometrics', 'Power', 'plyometrics', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0546', 'front-cone-hops-or-hurdle-hops', 'Front Cone Hops (or hurdle hops)', 'Power & Athletic', 'Lower body', NULL, 'Plyometrics', 'Power', 'plyometrics', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0547', 'hurdle-hops', 'Hurdle Hops', 'Power & Athletic', 'Lower body', NULL, 'Plyometrics', 'Power', 'plyometrics', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0548', 'weighted-jump-squat', 'Weighted Jump Squat', 'Power & Athletic', 'Lower body', NULL, 'Plyometrics', 'Power', 'plyometrics', 'Locomotion', 'quadriceps', ARRAY['glutes','hamstrings']::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0549', 'barbell-front-raise', 'Barbell Front Raise', 'Shoulders', 'Deltoids / rotator cuff', 'barbell', 'Shoulder press / raise', 'Strength', 'strength', 'Isolation', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0550', 'barbell-upright-row', 'Barbell Upright Row', 'Shoulders', 'Deltoids / rotator cuff', 'barbell', 'Shoulder press / raise', 'Strength', 'strength', 'Isolation', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0551', 'behind-the-neck-press', 'Behind-the-Neck Press', 'Shoulders', 'Deltoids / rotator cuff', 'barbell', 'Shoulder press / raise', 'Strength', 'strength', 'Vertical Push', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0552', 'push-press', 'Push Press', 'Shoulders', 'Deltoids / rotator cuff', 'barbell', 'Shoulder press / raise', 'Strength', 'strength', 'Vertical Push', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0553', 'seated-barbell-overhead-press', 'Seated Barbell Overhead Press', 'Shoulders', 'Deltoids / rotator cuff', 'barbell', 'Shoulder press / raise', 'Strength', 'strength', 'Vertical Push', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0554', 'standing-barbell-overhead-press', 'Standing Barbell Overhead Press', 'Shoulders', 'Deltoids / rotator cuff', 'barbell', 'Shoulder press / raise', 'Strength', 'strength', 'Vertical Push', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0555', 'handstand-push-up', 'Handstand Push-Up', 'Shoulders', 'Deltoids / rotator cuff', 'bodyweight', 'Shoulder press / raise', 'Strength', 'strength', 'Isolation', 'shoulders', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0556', 'pike-push-up', 'Pike Push-Up', 'Shoulders', 'Deltoids / rotator cuff', 'bodyweight', 'Shoulder press / raise', 'Strength', 'strength', 'Isolation', 'shoulders', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0557', 'scapular-push-up', 'Scapular Push-Up', 'Shoulders', 'Deltoids / rotator cuff', 'bodyweight', 'Shoulder press / raise', 'Strength', 'strength', 'Isolation', 'shoulders', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0558', 'wall-handstand-hold', 'Wall Handstand Hold', 'Shoulders', 'Deltoids / rotator cuff', 'bodyweight', 'Shoulder press / raise', 'Strength', 'strength', 'Isolation', 'shoulders', ARRAY[]::text[], FALSE, 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY[]::text[]),
  ('EX0559', 'behind-the-body-cable-lateral-raise', 'Behind-the-Body Cable Lateral Raise', 'Shoulders', 'Deltoids / rotator cuff', 'cable', 'Shoulder press / raise', 'Strength', 'strength', 'Isolation', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0560', 'cable-external-rotation', 'Cable External Rotation', 'Shoulders', 'Deltoids / rotator cuff', 'cable', 'Shoulder press / raise', 'Strength', 'strength', 'Isolation', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0561', 'cable-face-pull', 'Cable Face Pull', 'Shoulders', 'Deltoids / rotator cuff', 'cable', 'Shoulder press / raise', 'Strength', 'strength', 'Isolation', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0562', 'cable-front-raise', 'Cable Front Raise', 'Shoulders', 'Deltoids / rotator cuff', 'cable', 'Shoulder press / raise', 'Strength', 'strength', 'Isolation', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0563', 'cable-internal-rotation', 'Cable Internal Rotation', 'Shoulders', 'Deltoids / rotator cuff', 'cable', 'Shoulder press / raise', 'Strength', 'strength', 'Isolation', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0564', 'cable-lateral-raise', 'Cable Lateral Raise', 'Shoulders', 'Deltoids / rotator cuff', 'cable', 'Shoulder press / raise', 'Strength', 'strength', 'Isolation', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0565', 'cable-reverse-fly', 'Cable Reverse Fly', 'Shoulders', 'Deltoids / rotator cuff', 'cable', 'Shoulder press / raise', 'Strength', 'strength', 'Isolation', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0566', 'cable-upright-row', 'Cable Upright Row', 'Shoulders', 'Deltoids / rotator cuff', 'cable', 'Shoulder press / raise', 'Strength', 'strength', 'Isolation', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0567', 'arnold-press', 'Arnold Press', 'Shoulders', 'Deltoids / rotator cuff', 'dumbbell', 'Shoulder press / raise', 'Strength', 'strength', 'Vertical Push', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0568', 'bent-over-dumbbell-reverse-fly', 'Bent-Over Dumbbell Reverse Fly', 'Shoulders', 'Deltoids / rotator cuff', 'dumbbell', 'Shoulder press / raise', 'Strength', 'strength', 'Isolation', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0569', 'chest-supported-dumbbell-reverse-fly', 'Chest-Supported Dumbbell Reverse Fly', 'Shoulders', 'Deltoids / rotator cuff', 'dumbbell', 'Shoulder press / raise', 'Strength', 'strength', 'Isolation', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0570', 'dumbbell-external-rotation', 'Dumbbell External Rotation', 'Shoulders', 'Deltoids / rotator cuff', 'dumbbell', 'Shoulder press / raise', 'Strength', 'strength', 'Isolation', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0571', 'dumbbell-front-raise', 'Dumbbell Front Raise', 'Shoulders', 'Deltoids / rotator cuff', 'dumbbell', 'Shoulder press / raise', 'Strength', 'strength', 'Isolation', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0572', 'dumbbell-lateral-raise', 'Dumbbell Lateral Raise', 'Shoulders', 'Deltoids / rotator cuff', 'dumbbell', 'Shoulder press / raise', 'Strength', 'strength', 'Isolation', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0573', 'dumbbell-upright-row', 'Dumbbell Upright Row', 'Shoulders', 'Deltoids / rotator cuff', 'dumbbell', 'Shoulder press / raise', 'Strength', 'strength', 'Isolation', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0574', 'leaning-dumbbell-lateral-raise', 'Leaning Dumbbell Lateral Raise', 'Shoulders', 'Deltoids / rotator cuff', 'dumbbell', 'Shoulder press / raise', 'Strength', 'strength', 'Isolation', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0575', 'seated-dumbbell-shoulder-press', 'Seated Dumbbell Shoulder Press', 'Shoulders', 'Deltoids / rotator cuff', 'dumbbell', 'Shoulder press / raise', 'Strength', 'strength', 'Vertical Push', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0576', 'single-arm-dumbbell-shoulder-press', 'Single-Arm Dumbbell Shoulder Press', 'Shoulders', 'Deltoids / rotator cuff', 'dumbbell', 'Shoulder press / raise', 'Strength', 'strength', 'Vertical Push', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0577', 'standing-dumbbell-shoulder-press', 'Standing Dumbbell Shoulder Press', 'Shoulders', 'Deltoids / rotator cuff', 'dumbbell', 'Shoulder press / raise', 'Strength', 'strength', 'Vertical Push', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0578', 'bottoms-up-kettlebell-press', 'Bottoms-Up Kettlebell Press', 'Shoulders', 'Deltoids / rotator cuff', 'kettlebell', 'Shoulder press / raise', 'Strength', 'strength', 'Vertical Push', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0579', 'double-kettlebell-press', 'Double Kettlebell Press', 'Shoulders', 'Deltoids / rotator cuff', 'kettlebell', 'Shoulder press / raise', 'Strength', 'strength', 'Vertical Push', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0580', 'kettlebell-halo', 'Kettlebell Halo', 'Shoulders', 'Deltoids / rotator cuff', 'kettlebell', 'Shoulder press / raise', 'Strength', 'strength', 'Isolation', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0581', 'single-arm-kettlebell-press', 'Single-Arm Kettlebell Press', 'Shoulders', 'Deltoids / rotator cuff', 'kettlebell', 'Shoulder press / raise', 'Strength', 'strength', 'Vertical Push', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0582', 'machine-lateral-raise', 'Machine Lateral Raise', 'Shoulders', 'Deltoids / rotator cuff', 'machine', 'Shoulder press / raise', 'Strength', 'strength', 'Isolation', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0583', 'machine-shoulder-press', 'Machine Shoulder Press', 'Shoulders', 'Deltoids / rotator cuff', 'machine', 'Shoulder press / raise', 'Strength', 'strength', 'Vertical Push', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0584', 'reverse-pec-deck-fly', 'Reverse Pec Deck Fly', 'Shoulders', 'Deltoids / rotator cuff', 'machine', 'Shoulder press / raise', 'Strength', 'strength', 'Isolation', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0585', 'band-external-rotation', 'Band External Rotation', 'Shoulders', 'Deltoids / rotator cuff', 'resistance-band', 'Shoulder press / raise', 'Strength', 'strength', 'Isolation', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0586', 'band-face-pull', 'Band Face Pull', 'Shoulders', 'Deltoids / rotator cuff', 'resistance-band', 'Shoulder press / raise', 'Strength', 'strength', 'Isolation', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0587', 'band-front-raise', 'Band Front Raise', 'Shoulders', 'Deltoids / rotator cuff', 'resistance-band', 'Shoulder press / raise', 'Strength', 'strength', 'Isolation', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0588', 'band-internal-rotation', 'Band Internal Rotation', 'Shoulders', 'Deltoids / rotator cuff', 'resistance-band', 'Shoulder press / raise', 'Strength', 'strength', 'Isolation', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0589', 'band-lateral-raise', 'Band Lateral Raise', 'Shoulders', 'Deltoids / rotator cuff', 'resistance-band', 'Shoulder press / raise', 'Strength', 'strength', 'Isolation', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0590', 'band-overhead-press', 'Band Overhead Press', 'Shoulders', 'Deltoids / rotator cuff', 'resistance-band', 'Shoulder press / raise', 'Strength', 'strength', 'Vertical Push', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0591', 'smith-machine-shoulder-press', 'Smith Machine Shoulder Press', 'Shoulders', 'Deltoids / rotator cuff', 'smith-machine', 'Shoulder press / raise', 'Strength', 'strength', 'Vertical Push', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('EX0592', 'smith-machine-upright-row', 'Smith Machine Upright Row', 'Shoulders', 'Deltoids / rotator cuff', 'smith-machine', 'Shoulder press / raise', 'Strength', 'strength', 'Isolation', 'shoulders', ARRAY[]::text[], FALSE, 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]);

-- Fail loudly on a lookup the set assumes, instead of importing half of it.
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM _exercise_master m
    LEFT JOIN muscles pm ON pm.slug = m.primary_muscle
    LEFT JOIN exercise_categories c ON c.slug = m.category_slug
    WHERE pm.id IS NULL OR c.id IS NULL
  ) THEN
    RAISE EXCEPTION 'exercise master: unresolved muscle/category lookup';
  END IF;
  IF EXISTS (
    SELECT 1 FROM _exercise_master m
    LEFT JOIN equipment_types q ON q.slug = m.equipment_slug
    WHERE m.equipment_slug IS NOT NULL AND q.id IS NULL
  ) THEN
    RAISE EXCEPTION 'exercise master: unresolved equipment lookup';
  END IF;
END $$;

-- ── 2. Resolve every record to a live shared row ─────────────────────────

ALTER TABLE _exercise_master ADD COLUMN exercise_id TEXT;
ALTER TABLE _exercise_master ADD COLUMN archived_id TEXT;

UPDATE _exercise_master m
SET exercise_id = COALESCE(
  (SELECT e.id FROM exercises e
    WHERE e.organization_id IS NULL AND e.deleted_at IS NULL AND e.archived_at IS NULL
      AND e.slug = m.slug
    LIMIT 1),
  (SELECT e.id FROM exercises e
    WHERE e.organization_id IS NULL AND e.deleted_at IS NULL AND e.archived_at IS NULL
      AND regexp_replace(lower(e.name), '[^a-z0-9]+', '', 'g') =
          regexp_replace(lower(m.name), '[^a-z0-9]+', '', 'g')
    LIMIT 1),
  (SELECT a.exercise_id FROM exercise_aliases a
     JOIN exercises e ON e.id = a.exercise_id
    WHERE a.organization_id IS NULL AND e.organization_id IS NULL
      AND e.deleted_at IS NULL AND e.archived_at IS NULL
      AND regexp_replace(lower(a.alias), '[^a-z0-9]+', '', 'g') =
          regexp_replace(lower(m.name), '[^a-z0-9]+', '', 'g')
    LIMIT 1)
);

-- The three rows 297 archived for duplicate review are identified, not
-- revived. They keep their archived state and their id.
UPDATE _exercise_master m
SET archived_id = (
  SELECT e.id FROM exercises e
   WHERE e.organization_id IS NULL AND e.deleted_at IS NULL AND e.archived_at IS NOT NULL
     AND (e.slug = m.slug
       OR regexp_replace(lower(e.name), '[^a-z0-9]+', '', 'g') =
          regexp_replace(lower(m.name), '[^a-z0-9]+', '', 'g'))
   LIMIT 1
)
WHERE m.exercise_id IS NULL;

-- ── 3. Insert only the identities the library does not have ──────────────

INSERT INTO exercises (
  name, slug, muscle_group, body_group, body_part, target_muscle,
  secondary_muscles, equipment, equipment_id, category_id, exercise_type,
  family, training_type, movement_pattern, verification_status,
  prescription_mode_primary, prescription_mode_allowed,
  primary_muscle_id, visibility, is_active, is_custom, source_id
)
SELECT
  m.name, m.slug, pm.body_region, m.body_group, pm.body_region, pm.name,
  (SELECT string_agg(mu.name, ', ' ORDER BY mu.sort_order)
     FROM unnest(m.secondary_muscles) s(slug)
     JOIN muscles mu ON mu.slug = s.slug),
  q.name, q.id, c.id, c.name,
  m.family, m.training_type, m.movement_pattern, 'needs_review',
  m.tracking_mode, m.allowed_modes,
  pm.id, 'public', TRUE, FALSE, m.source_id
FROM _exercise_master m
JOIN muscles pm ON pm.slug = m.primary_muscle
JOIN exercise_categories c ON c.slug = m.category_slug
LEFT JOIN equipment_types q ON q.slug = m.equipment_slug
WHERE m.exercise_id IS NULL
  AND m.archived_id IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM exercises e WHERE e.slug = m.slug AND e.deleted_at IS NULL
  );

UPDATE _exercise_master m
SET exercise_id = e.id
FROM exercises e
WHERE m.exercise_id IS NULL
  AND m.archived_id IS NULL
  AND e.slug = m.slug
  AND e.deleted_at IS NULL;

-- ── 4. Classification, not authoring ─────────────────────────────────────
--
-- Only classification fields are filled. Existing family/training type,
-- equipment and movement pattern win when they are already set; a legacy row
-- with a gap gets the supplied value. Prose and media are never in this list.

UPDATE exercises e
SET body_group = m.body_group,
    family = COALESCE(e.family, m.family),
    training_type = COALESCE(e.training_type, m.training_type),
    category_id = COALESCE(e.category_id, c.id),
    exercise_type = COALESCE(e.exercise_type, c.name),
    movement_pattern = COALESCE(e.movement_pattern, m.movement_pattern),
    primary_muscle_id = pm.id,
    target_muscle = pm.name,
    body_part = pm.body_region,
    equipment_id = COALESCE(e.equipment_id, q.id),
    equipment = COALESCE(e.equipment, q.name),
    verification_status = CASE
      WHEN e.verification_status IN ('verified', 'duplicate_review')
        THEN e.verification_status
      ELSE 'needs_review'
    END,
    prescription_mode_primary = COALESCE(e.prescription_mode_primary, m.tracking_mode),
    prescription_mode_allowed = CASE
      WHEN e.prescription_mode_allowed = '{}'::text[] THEN m.allowed_modes
      ELSE e.prescription_mode_allowed
    END,
    updated_at = NOW()
FROM _exercise_master m
JOIN muscles pm ON pm.slug = m.primary_muscle
JOIN exercise_categories c ON c.slug = m.category_slug
LEFT JOIN equipment_types q ON q.slug = m.equipment_slug
WHERE e.id = m.exercise_id;

UPDATE exercises e
SET body_group = m.body_group,
    verification_status = 'duplicate_review',
    updated_at = NOW()
FROM _exercise_master m
WHERE e.id = m.archived_id;

-- ── 5. Muscle map: primary / secondary / stretched ───────────────────────

-- A matched legacy row can already name a different primary. Demote that link
-- instead of leaving the row with two primaries; stabilizer links are untouched.
UPDATE exercise_muscles em
SET role = 'secondary'
FROM _exercise_master m
JOIN muscles pm ON pm.slug = m.primary_muscle
WHERE m.exercise_id = em.exercise_id
  AND em.role IN ('primary', 'stretched')
  AND em.muscle_id <> pm.id;

INSERT INTO exercise_muscles (exercise_id, muscle_id, role)
SELECT m.exercise_id, pm.id,
       CASE WHEN m.role_stretched THEN 'stretched' ELSE 'primary' END
FROM _exercise_master m
JOIN muscles pm ON pm.slug = m.primary_muscle
WHERE m.exercise_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM exercise_muscles em
     WHERE em.exercise_id = m.exercise_id AND em.muscle_id = pm.id
  )
ON CONFLICT (exercise_id, muscle_id) DO NOTHING;

-- An existing link may already hold the supplied target as a secondary.
UPDATE exercise_muscles em
SET role = CASE WHEN m.role_stretched THEN 'stretched' ELSE 'primary' END
FROM _exercise_master m
JOIN muscles pm ON pm.slug = m.primary_muscle
WHERE m.exercise_id = em.exercise_id
  AND em.muscle_id = pm.id
  AND em.role NOT IN ('primary', 'stretched');

INSERT INTO exercise_muscles (exercise_id, muscle_id, role)
SELECT m.exercise_id, mu.id, 'secondary'
FROM _exercise_master m
CROSS JOIN LATERAL unnest(m.secondary_muscles) s(slug)
JOIN muscles mu ON mu.slug = s.slug
WHERE m.exercise_id IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM exercise_muscles em
     WHERE em.exercise_id = m.exercise_id AND em.muscle_id = mu.id
  )
ON CONFLICT (exercise_id, muscle_id) DO NOTHING;

-- The curated 297/298 mobility rows already hold the stretched muscle as
-- `primary`. The fourth role is what lets the row say what it means without
-- inventing a second muscle. SMR and manual-resistance rows are excluded.
UPDATE exercise_muscles em
SET role = 'stretched'
FROM _exercise_master m
JOIN muscles pm ON pm.slug = m.primary_muscle
WHERE m.role_stretched
  AND m.exercise_id = em.exercise_id
  AND em.muscle_id = pm.id
  AND em.role = 'primary';

-- The map is authoritative; the legacy text is the copy the workout reader and
-- exports still use. Rebuild it so the two cannot disagree.
WITH text AS (
  SELECT m.exercise_id,
         string_agg(lower(mu.name), ', ' ORDER BY mu.sort_order) AS value
  FROM _exercise_master m
  LEFT JOIN exercise_muscles em
    ON em.exercise_id = m.exercise_id AND em.role = 'secondary'
  LEFT JOIN muscles mu ON mu.id = em.muscle_id
  WHERE m.exercise_id IS NOT NULL
    -- The supplied target is authoritative only where it names a secondary.
    -- A primary-only target must not wipe a row's curated secondary text.
    AND EXISTS (SELECT 1 FROM unnest(m.secondary_muscles))
  GROUP BY m.exercise_id
)
UPDATE exercises e
SET secondary_muscles = t.value
FROM text t
WHERE e.id = t.exercise_id
  AND e.secondary_muscles IS DISTINCT FROM t.value;

-- ── 6. Aliases: the supplied names stay searchable ───────────────────────

INSERT INTO exercise_aliases (exercise_id, organization_id, alias)
SELECT e.id, NULL, a.alias
FROM _exercise_master m
JOIN exercises e ON e.id = m.exercise_id
CROSS JOIN LATERAL unnest(m.aliases) a(alias)
WHERE btrim(regexp_replace(lower(a.alias), '[^a-z0-9]+', ' ', 'g')) <>
      btrim(regexp_replace(lower(e.name), '[^a-z0-9]+', ' ', 'g'))
ON CONFLICT DO NOTHING;

INSERT INTO exercise_aliases (exercise_id, organization_id, alias)
SELECT e.id, NULL, m.name
FROM _exercise_master m
JOIN exercises e ON e.id = m.exercise_id
WHERE btrim(regexp_replace(lower(m.name), '[^a-z0-9]+', ' ', 'g')) <>
      btrim(regexp_replace(lower(e.name), '[^a-z0-9]+', ' ', 'g'))
ON CONFLICT DO NOTHING;

UPDATE exercises e
SET search_keywords = NULLIF(btrim(concat_ws(
  ' ', e.search_keywords,
  (SELECT string_agg(a.alias, ' ')
     FROM exercise_aliases a
    WHERE a.exercise_id = e.id AND a.organization_id IS NULL
      AND position(lower(a.alias) in lower(coalesce(e.search_keywords, ''))) = 0)
)), '')
FROM _exercise_master m
WHERE e.id = m.exercise_id;

-- ── 7. The rest of the library gets its anatomical group ─────────────────

UPDATE exercises
SET body_group = muscle_group
WHERE body_group IS NULL AND deleted_at IS NULL;

DROP TABLE IF EXISTS _exercise_master;
