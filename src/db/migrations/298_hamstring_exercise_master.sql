-- 298_hamstring_exercise_master.sql
-- The curated 79-exercise Hamstrings set, extending migration 297 without
-- deleting a row or breaking plan/workout history.
--
-- ── Scope ────────────────────────────────────────────────────────────────
--
-- 79 canonical exercises across 12 families. Every source entry already
-- existed in the library under a different spelling (`Ball Leg Curl`,
-- `One-Arm Kettlebell Swings`, `Wide Stance Stiff Legs` …), so each canonical
-- row REUSES the existing row and keeps its id, plan references and logged
-- history. This migration is additive: it archives and deletes nothing.
--
-- Classification is by the real primary mover. 60 rows are hamstrings-led;
-- the sumo deadlifts are glute-led, the box jumps quadriceps-led, the muscle
-- snatch shoulder-led, the groin stretch adductor-led and the wall drill
-- hip-flexor-led. Hamstring involvement is recorded as a secondary mover on
-- those rows, so they remain reachable through the Hamstrings filter.
--
-- ── Rules ────────────────────────────────────────────────────────────────
--
-- · No hard DELETE and no archive. Rows outside this set are untouched.
-- · Every renamed row keeps its old name as a searchable alias.
-- · Muscle, equipment and coaching text is never invented. Existing
--   instructions/media stay as they were; every canonical row is marked
--   `needs_review` because the imported prose was never verified.
-- · Hamstring heads are not split into biceps femoris / semitendinosus /
--   semimembranosus rows: the source carries no head-level evidence, and a
--   guessed split would be a claim the data cannot support.
-- · Stretching rows carry the stretched muscle as primary/secondary on a
--   Flexibility row; the one-role-per-muscle map cannot hold "primary" and
--   "stretched" for the same muscle twice.
-- · Idempotent: renames and updates match live rows only, lookups are
--   joined, aliases use ON CONFLICT DO NOTHING, and the muscle map is
--   replaced to a fixed end state. migrate.js owns the transaction.
--
-- ── Potential duplicates reviewed, not merged ───────────────────────────
--
-- `Hurdle Hops` vs the 297 row `Front Cone Hop / Hurdle Hop`: the instructions are
--   the same except for the barrier (hurdles vs cones). Both stay active and
--   `needs_review`; merging them would discard a distinct implement on wording alone.
-- `Split Squat` (legacy `Split Squats`) is a jumping split squat in the source
--   instructions, not the static strength split squat. It is classified Plyometric.
-- `Seated Hamstring Stretch` is partner-assisted contract-relax; `Seated Floor
--   Hamstring Stretch` is solo. Different setups, both kept.
-- `Floor Glute-Ham Raise` uses a partner or braced feet; `Natural Glute-Ham Raise`
--   uses a machine pad. Different setups, both kept.
-- `Lying Hamstring Stretch` is a partner contract-relax stretch; `Prone Manual
--   Hamstring` is partner-applied resistance, so the proposed "...Stretch" rename
--   was rejected and the original name is retained.
-- `Hamstring Stretch` (supine band), `Leg-Up Hamstring Stretch` and `Lying
--   Hamstring Stretch` are distinct variations and all kept.

-- ── 1. The master set ────────────────────────────────────────────────────

DROP TABLE IF EXISTS _ham_master;
CREATE TEMP TABLE _ham_master (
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
  allowed_modes TEXT[] NOT NULL
);

INSERT INTO _ham_master (
  slug, old_slug, old_name, name, family, training_type, category_slug,
  primary_muscle, secondary_muscles, stabilizers, equipment,
  equipment_alternatives, difficulty, movement_pattern, mechanic, force,
  laterality, tracking_mode, allowed_modes
) VALUES
  ('deadlift', 'deadlift', 'Deadlift', 'Deadlift', 'Deadlift and Hip Hinge', 'Strength', 'strength', 'hamstrings', ARRAY['glutes', 'lower-back', 'quadriceps']::text[], ARRAY['abdominals', 'forearms', 'traps']::text[], 'barbell', ARRAY[]::text[], 'advanced', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('clean-deadlift', 'clean-deadlift', 'Clean Deadlift', 'Clean Deadlift', 'Deadlift and Hip Hinge', 'Strength', 'strength', 'hamstrings', ARRAY['glutes', 'quadriceps', 'lower-back', 'traps']::text[], ARRAY['abdominals', 'forearms']::text[], 'barbell', ARRAY[]::text[], 'intermediate', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('romanian-deadlift', 'romanian-deadlift', 'Romanian Deadlift', 'Romanian Deadlift', 'Deadlift and Hip Hinge', 'Strength', 'strength', 'hamstrings', ARRAY['glutes', 'lower-back']::text[], ARRAY['abdominals', 'forearms']::text[], 'barbell', ARRAY[]::text[], 'intermediate', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('deficit-romanian-deadlift', 'romanian-deadlift-from-deficit', 'Romanian Deadlift from Deficit', 'Deficit Romanian Deadlift', 'Deadlift and Hip Hinge', 'Strength', 'strength', 'hamstrings', ARRAY['glutes', 'lower-back']::text[], ARRAY['abdominals', 'forearms']::text[], 'barbell', ARRAY[]::text[], 'intermediate', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('stiff-legged-barbell-deadlift', 'stiff-legged-barbell-deadlift', 'Stiff-Legged Barbell Deadlift', 'Stiff-Legged Barbell Deadlift', 'Deadlift and Hip Hinge', 'Strength', 'strength', 'hamstrings', ARRAY['glutes', 'lower-back']::text[], ARRAY['abdominals', 'forearms']::text[], 'barbell', ARRAY[]::text[], 'intermediate', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('stiff-legged-dumbbell-deadlift', 'stiff-legged-dumbbell-deadlift', 'Stiff-Legged Dumbbell Deadlift', 'Stiff-Legged Dumbbell Deadlift', 'Deadlift and Hip Hinge', 'Strength', 'strength', 'hamstrings', ARRAY['glutes', 'lower-back']::text[], ARRAY['abdominals', 'forearms']::text[], 'dumbbell', ARRAY[]::text[], 'beginner', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('smith-machine-stiff-legged-deadlift', 'smith-machine-stiff-legged-deadlift', 'Smith Machine Stiff-Legged Deadlift', 'Smith Machine Stiff-Legged Deadlift', 'Deadlift and Hip Hinge', 'Strength', 'strength', 'hamstrings', ARRAY['glutes', 'lower-back']::text[], ARRAY['abdominals']::text[], 'smith-machine', ARRAY[]::text[], 'beginner', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('single-leg-kettlebell-deadlift', 'kettlebell-one-legged-deadlift', 'Kettlebell One-Legged Deadlift', 'Single-Leg Kettlebell Deadlift', 'Deadlift and Hip Hinge', 'Strength', 'strength', 'hamstrings', ARRAY['glutes', 'lower-back']::text[], ARRAY['abdominals', 'obliques']::text[], 'kettlebell', ARRAY[]::text[], 'intermediate', 'Hinge', 'compound', 'pull', 'unilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('sumo-deadlift', 'sumo-deadlift', 'Sumo Deadlift', 'Sumo Deadlift', 'Deadlift and Hip Hinge', 'Strength', 'strength', 'glutes', ARRAY['hamstrings', 'quadriceps', 'adductors', 'lower-back']::text[], ARRAY['abdominals', 'forearms']::text[], 'barbell', ARRAY[]::text[], 'intermediate', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('sumo-deadlift-with-bands', 'sumo-deadlift-with-bands', 'Sumo Deadlift with Bands', 'Sumo Deadlift with Bands', 'Deadlift and Hip Hinge', 'Strength', 'strength', 'glutes', ARRAY['hamstrings', 'quadriceps', 'adductors', 'lower-back']::text[], ARRAY['abdominals', 'forearms']::text[], 'barbell', ARRAY['Resistance Band']::text[], 'intermediate', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('sumo-deadlift-with-chains', 'sumo-deadlift-with-chains', 'Sumo Deadlift with Chains', 'Sumo Deadlift with Chains', 'Deadlift and Hip Hinge', 'Strength', 'strength', 'glutes', ARRAY['hamstrings', 'quadriceps', 'adductors', 'lower-back']::text[], ARRAY['abdominals', 'forearms']::text[], 'barbell', ARRAY[]::text[], 'intermediate', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('reverse-band-sumo-deadlift', 'reverse-band-sumo-deadlift', 'Reverse Band Sumo Deadlift', 'Reverse Band Sumo Deadlift', 'Deadlift and Hip Hinge', 'Strength', 'strength', 'glutes', ARRAY['hamstrings', 'quadriceps', 'adductors', 'lower-back']::text[], ARRAY['abdominals', 'forearms']::text[], 'barbell', ARRAY['Resistance Band']::text[], 'advanced', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('snatch-deadlift', 'snatch-deadlift', 'Snatch Deadlift', 'Snatch Deadlift', 'Deadlift and Hip Hinge', 'Strength', 'strength', 'hamstrings', ARRAY['glutes', 'quadriceps', 'lower-back', 'traps']::text[], ARRAY['abdominals', 'forearms']::text[], 'barbell', ARRAY[]::text[], 'intermediate', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('wide-stance-stiff-leg-deadlift', 'wide-stance-stiff-legs', 'Wide Stance Stiff Legs', 'Wide Stance Stiff-Leg Deadlift', 'Deadlift and Hip Hinge', 'Strength', 'strength', 'hamstrings', ARRAY['glutes', 'adductors', 'lower-back']::text[], ARRAY['abdominals']::text[], 'barbell', ARRAY[]::text[], 'intermediate', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('good-morning', 'good-morning', 'Good Morning', 'Good Morning', 'Good Morning', 'Strength', 'strength', 'hamstrings', ARRAY['glutes', 'lower-back']::text[], ARRAY['abdominals']::text[], 'barbell', ARRAY[]::text[], 'intermediate', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('band-good-morning', 'band-good-morning', 'Band Good Morning', 'Band Good Morning', 'Good Morning', 'Strength', 'strength', 'hamstrings', ARRAY['glutes', 'lower-back']::text[], ARRAY['abdominals']::text[], 'resistance-band', ARRAY[]::text[], 'beginner', 'Hinge', 'compound', 'pull', 'bilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[]),
  ('band-good-morning-pull-through', 'band-good-morning-pull-through', 'Band Good Morning (Pull Through)', 'Band Good Morning (Pull Through)', 'Good Morning', 'Strength', 'strength', 'hamstrings', ARRAY['glutes', 'lower-back']::text[], ARRAY['abdominals']::text[], 'resistance-band', ARRAY[]::text[], 'beginner', 'Hinge', 'compound', 'pull', 'bilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[]),
  ('good-morning-off-pins', 'good-morning-off-pins', 'Good Morning off Pins', 'Good Morning off Pins', 'Good Morning', 'Strength', 'strength', 'hamstrings', ARRAY['glutes', 'lower-back']::text[], ARRAY['abdominals']::text[], 'barbell', ARRAY[]::text[], 'intermediate', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('hanging-bar-good-morning', 'hanging-bar-good-morning', 'Hanging Bar Good Morning', 'Hanging Bar Good Morning', 'Good Morning', 'Strength', 'strength', 'hamstrings', ARRAY['glutes', 'lower-back']::text[], ARRAY['abdominals', 'forearms']::text[], 'barbell', ARRAY[]::text[], 'intermediate', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('stability-ball-leg-curl', 'ball-leg-curl', 'Ball Leg Curl', 'Stability Ball Leg Curl', 'Leg Curl and Knee Flexion', 'Strength', 'strength', 'hamstrings', ARRAY['glutes', 'calves']::text[], ARRAY['abdominals']::text[], 'exercise-ball', ARRAY[]::text[], 'beginner', 'Knee Flexion', 'isolation', 'pull', 'bilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[]),
  ('lying-leg-curl', 'lying-leg-curls', 'Lying Leg Curls', 'Lying Leg Curl', 'Leg Curl and Knee Flexion', 'Strength', 'strength', 'hamstrings', ARRAY['calves']::text[], ARRAY['abdominals']::text[], 'machine', ARRAY[]::text[], 'beginner', 'Knee Flexion', 'isolation', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('seated-leg-curl', 'seated-leg-curl', 'Seated Leg Curl', 'Seated Leg Curl', 'Leg Curl and Knee Flexion', 'Strength', 'strength', 'hamstrings', ARRAY['calves']::text[], ARRAY['abdominals']::text[], 'machine', ARRAY[]::text[], 'beginner', 'Knee Flexion', 'isolation', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('standing-leg-curl', 'standing-leg-curl', 'Standing Leg Curl', 'Standing Leg Curl', 'Leg Curl and Knee Flexion', 'Strength', 'strength', 'hamstrings', ARRAY['calves', 'glutes']::text[], ARRAY['abdominals']::text[], 'machine', ARRAY[]::text[], 'beginner', 'Knee Flexion', 'isolation', 'pull', 'unilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('seated-band-hamstring-curl', 'seated-band-hamstring-curl', 'Seated Band Hamstring Curl', 'Seated Band Hamstring Curl', 'Leg Curl and Knee Flexion', 'Strength', 'strength', 'hamstrings', ARRAY['calves']::text[], ARRAY['abdominals']::text[], 'resistance-band', ARRAY[]::text[], 'beginner', 'Knee Flexion', 'isolation', 'pull', 'bilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[]),
  ('platform-hamstring-slides', 'platform-hamstring-slides', 'Platform Hamstring Slides', 'Platform Hamstring Slides', 'Leg Curl and Knee Flexion', 'Strength', 'strength', 'hamstrings', ARRAY['glutes']::text[], ARRAY['abdominals']::text[], 'other', ARRAY[]::text[], 'beginner', 'Knee Flexion', 'isolation', 'pull', 'bilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[]),
  ('prone-manual-hamstring', 'prone-manual-hamstring', 'Prone Manual Hamstring', 'Prone Manual Hamstring', 'Leg Curl and Knee Flexion', 'Strength', 'strength', 'hamstrings', ARRAY['calves']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'intermediate', 'Knee Flexion', 'isolation', 'pull', 'bilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[]),
  ('glute-ham-raise', 'glute-ham-raise', 'Glute Ham Raise', 'Glute-Ham Raise', 'Glute-Ham Raise and Posterior Chain', 'Strength', 'strength', 'hamstrings', ARRAY['glutes', 'calves']::text[], ARRAY['abdominals', 'lower-back']::text[], 'machine', ARRAY[]::text[], 'intermediate', 'Knee Flexion', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('floor-glute-ham-raise', 'floor-glute-ham-raise', 'Floor Glute-Ham Raise', 'Floor Glute-Ham Raise', 'Glute-Ham Raise and Posterior Chain', 'Strength', 'strength', 'hamstrings', ARRAY['glutes', 'calves']::text[], ARRAY['abdominals', 'lower-back']::text[], 'bodyweight', ARRAY[]::text[], 'intermediate', 'Knee Flexion', 'compound', 'pull', 'bilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[]),
  ('natural-glute-ham-raise', 'natural-glute-ham-raise', 'Natural Glute Ham Raise', 'Natural Glute-Ham Raise', 'Glute-Ham Raise and Posterior Chain', 'Strength', 'strength', 'hamstrings', ARRAY['glutes', 'calves']::text[], ARRAY['abdominals', 'lower-back']::text[], 'bodyweight', ARRAY[]::text[], 'intermediate', 'Knee Flexion', 'compound', 'pull', 'bilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[]),
  ('reverse-hyperextension', 'reverse-hyperextension', 'Reverse Hyperextension', 'Reverse Hyperextension', 'Glute-Ham Raise and Posterior Chain', 'Strength', 'strength', 'glutes', ARRAY['hamstrings', 'lower-back']::text[], ARRAY['abdominals']::text[], 'machine', ARRAY[]::text[], 'intermediate', 'Hip Extension', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('double-kettlebell-alternating-hang-clean', 'double-kettlebell-alternating-hang-clean', 'Double Kettlebell Alternating Hang Clean', 'Double Kettlebell Alternating Hang Clean', 'Kettlebell Clean and Swing', 'Power', 'strength', 'hamstrings', ARRAY['glutes', 'quadriceps', 'traps']::text[], ARRAY['abdominals', 'forearms']::text[], 'kettlebell', ARRAY[]::text[], 'intermediate', 'Hinge', 'compound', 'pull', 'unilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('kettlebell-dead-clean', 'kettlebell-dead-clean', 'Kettlebell Dead Clean', 'Kettlebell Dead Clean', 'Kettlebell Clean and Swing', 'Power', 'strength', 'hamstrings', ARRAY['glutes', 'quadriceps', 'traps']::text[], ARRAY['abdominals', 'forearms']::text[], 'kettlebell', ARRAY[]::text[], 'intermediate', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('kettlebell-hang-clean', 'kettlebell-hang-clean', 'Kettlebell Hang Clean', 'Kettlebell Hang Clean', 'Kettlebell Clean and Swing', 'Power', 'strength', 'hamstrings', ARRAY['glutes', 'quadriceps', 'traps']::text[], ARRAY['abdominals', 'forearms']::text[], 'kettlebell', ARRAY[]::text[], 'intermediate', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('single-arm-kettlebell-clean', 'one-arm-kettlebell-clean', 'One-Arm Kettlebell Clean', 'Single-Arm Kettlebell Clean', 'Kettlebell Clean and Swing', 'Power', 'strength', 'hamstrings', ARRAY['glutes', 'quadriceps', 'traps']::text[], ARRAY['abdominals', 'obliques', 'forearms']::text[], 'kettlebell', ARRAY[]::text[], 'intermediate', 'Hinge', 'compound', 'pull', 'unilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('single-arm-kettlebell-swing', 'one-arm-kettlebell-swings', 'One-Arm Kettlebell Swings', 'Single-Arm Kettlebell Swing', 'Kettlebell Clean and Swing', 'Power', 'strength', 'hamstrings', ARRAY['glutes', 'lower-back']::text[], ARRAY['abdominals', 'obliques']::text[], 'kettlebell', ARRAY[]::text[], 'intermediate', 'Hinge', 'compound', 'pull', 'unilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('single-arm-open-palm-kettlebell-clean', 'one-arm-open-palm-kettlebell-clean', 'One-Arm Open Palm Kettlebell Clean', 'Single-Arm Open Palm Kettlebell Clean', 'Kettlebell Clean and Swing', 'Power', 'strength', 'hamstrings', ARRAY['glutes', 'quadriceps', 'traps']::text[], ARRAY['abdominals', 'forearms']::text[], 'kettlebell', ARRAY[]::text[], 'advanced', 'Hinge', 'compound', 'pull', 'unilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('open-palm-kettlebell-clean', 'open-palm-kettlebell-clean', 'Open Palm Kettlebell Clean', 'Open Palm Kettlebell Clean', 'Kettlebell Clean and Swing', 'Power', 'strength', 'hamstrings', ARRAY['glutes', 'quadriceps', 'traps']::text[], ARRAY['abdominals', 'forearms']::text[], 'kettlebell', ARRAY[]::text[], 'advanced', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('vertical-swing', 'vertical-swing', 'Vertical Swing', 'Vertical Swing', 'Kettlebell Clean and Swing', 'Power', 'strength', 'hamstrings', ARRAY['glutes', 'lower-back']::text[], ARRAY['abdominals']::text[], 'dumbbell', ARRAY[]::text[], 'beginner', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('alternating-hang-clean', 'alternating-hang-clean', 'Alternating Hang Clean', 'Alternating Hang Clean', 'Olympic Weightlifting', 'Olympic Weightlifting', 'olympic-weightlifting', 'hamstrings', ARRAY['glutes', 'quadriceps', 'traps']::text[], ARRAY['abdominals', 'forearms']::text[], 'kettlebell', ARRAY[]::text[], 'intermediate', 'Hinge', 'compound', 'pull', 'unilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('clean', 'clean', 'Clean', 'Clean', 'Olympic Weightlifting', 'Olympic Weightlifting', 'olympic-weightlifting', 'hamstrings', ARRAY['glutes', 'quadriceps', 'traps']::text[], ARRAY['abdominals', 'lower-back']::text[], 'barbell', ARRAY[]::text[], 'intermediate', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('dumbbell-clean', 'dumbbell-clean', 'Dumbbell Clean', 'Dumbbell Clean', 'Olympic Weightlifting', 'Olympic Weightlifting', 'olympic-weightlifting', 'hamstrings', ARRAY['glutes', 'quadriceps', 'traps']::text[], ARRAY['abdominals']::text[], 'dumbbell', ARRAY[]::text[], 'intermediate', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('hang-snatch', 'hang-snatch', 'Hang Snatch', 'Hang Snatch', 'Olympic Weightlifting', 'Olympic Weightlifting', 'olympic-weightlifting', 'hamstrings', ARRAY['glutes', 'quadriceps', 'shoulders', 'traps']::text[], ARRAY['abdominals', 'lower-back']::text[], 'barbell', ARRAY[]::text[], 'advanced', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('hang-snatch-below-knees', 'hang-snatch-below-knees', 'Hang Snatch - Below Knees', 'Hang Snatch Below Knees', 'Olympic Weightlifting', 'Olympic Weightlifting', 'olympic-weightlifting', 'hamstrings', ARRAY['glutes', 'quadriceps', 'shoulders', 'traps']::text[], ARRAY['abdominals', 'lower-back']::text[], 'barbell', ARRAY[]::text[], 'advanced', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('muscle-snatch', 'muscle-snatch', 'Muscle Snatch', 'Muscle Snatch', 'Olympic Weightlifting', 'Olympic Weightlifting', 'olympic-weightlifting', 'shoulders', ARRAY['traps', 'hamstrings', 'glutes', 'quadriceps']::text[], ARRAY['abdominals', 'lower-back']::text[], 'barbell', ARRAY[]::text[], 'intermediate', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('power-clean', 'power-clean', 'Power Clean', 'Power Clean', 'Olympic Weightlifting', 'Olympic Weightlifting', 'olympic-weightlifting', 'hamstrings', ARRAY['glutes', 'quadriceps', 'traps']::text[], ARRAY['abdominals', 'lower-back']::text[], 'barbell', ARRAY[]::text[], 'intermediate', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('power-clean-from-blocks', 'power-clean-from-blocks', 'Power Clean from Blocks', 'Power Clean from Blocks', 'Olympic Weightlifting', 'Olympic Weightlifting', 'olympic-weightlifting', 'hamstrings', ARRAY['glutes', 'quadriceps', 'traps']::text[], ARRAY['abdominals', 'lower-back']::text[], 'barbell', ARRAY[]::text[], 'intermediate', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('power-snatch', 'power-snatch', 'Power Snatch', 'Power Snatch', 'Olympic Weightlifting', 'Olympic Weightlifting', 'olympic-weightlifting', 'hamstrings', ARRAY['glutes', 'quadriceps', 'shoulders', 'traps']::text[], ARRAY['abdominals', 'lower-back']::text[], 'barbell', ARRAY[]::text[], 'advanced', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('smith-machine-hang-power-clean', 'smith-machine-hang-power-clean', 'Smith Machine Hang Power Clean', 'Smith Machine Hang Power Clean', 'Olympic Weightlifting', 'Olympic Weightlifting', 'olympic-weightlifting', 'hamstrings', ARRAY['glutes', 'quadriceps', 'traps']::text[], ARRAY['abdominals']::text[], 'smith-machine', ARRAY[]::text[], 'intermediate', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('snatch-pull', 'snatch-pull', 'Snatch Pull', 'Snatch Pull', 'Olympic Weightlifting', 'Olympic Weightlifting', 'olympic-weightlifting', 'hamstrings', ARRAY['glutes', 'quadriceps', 'traps', 'lower-back']::text[], ARRAY['abdominals', 'forearms']::text[], 'barbell', ARRAY[]::text[], 'intermediate', 'Hinge', 'compound', 'pull', 'bilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('split-snatch', 'split-snatch', 'Split Snatch', 'Split Snatch', 'Olympic Weightlifting', 'Olympic Weightlifting', 'olympic-weightlifting', 'hamstrings', ARRAY['glutes', 'quadriceps', 'shoulders', 'traps']::text[], ARRAY['abdominals', 'lower-back']::text[], 'barbell', ARRAY[]::text[], 'advanced', 'Hinge', 'compound', 'pull', 'unilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('multiple-response-box-jump', 'box-jump-multiple-response', 'Box Jump (Multiple Response)', 'Multiple-Response Box Jump', 'Plyometric and Jump', 'Plyometric', 'plyometrics', 'quadriceps', ARRAY['glutes', 'hamstrings', 'calves']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'beginner', 'Locomotion', 'compound', 'push', 'bilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[]),
  ('box-skip', 'box-skip', 'Box Skip', 'Box Skip', 'Plyometric and Jump', 'Plyometric', 'plyometrics', 'quadriceps', ARRAY['calves', 'hamstrings']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'beginner', 'Locomotion', 'compound', 'push', 'unilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[]),
  ('front-box-jump', 'front-box-jump', 'Front Box Jump', 'Front Box Jump', 'Plyometric and Jump', 'Plyometric', 'plyometrics', 'quadriceps', ARRAY['glutes', 'hamstrings', 'calves']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'beginner', 'Locomotion', 'compound', 'push', 'bilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[]),
  ('hurdle-hops', 'hurdle-hops', 'Hurdle Hops', 'Hurdle Hops', 'Plyometric and Jump', 'Plyometric', 'plyometrics', 'quadriceps', ARRAY['calves', 'hamstrings', 'glutes']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'beginner', 'Locomotion', 'compound', 'push', 'bilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[]),
  ('knee-tuck-jump', 'knee-tuck-jump', 'Knee Tuck Jump', 'Knee Tuck Jump', 'Plyometric and Jump', 'Plyometric', 'plyometrics', 'quadriceps', ARRAY['hip-flexors', 'calves']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'intermediate', 'Locomotion', 'compound', 'push', 'bilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[]),
  ('power-stairs', 'power-stairs', 'Power Stairs', 'Power Stairs', 'Plyometric and Jump', 'Power', 'strongman', 'quadriceps', ARRAY['glutes', 'hamstrings', 'lower-back']::text[], ARRAY['abdominals', 'forearms']::text[], 'other', ARRAY[]::text[], 'intermediate', 'Hinge', 'compound', 'pull', 'bilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[]),
  ('linear-3-part-start-technique', 'linear-3-part-start-technique', 'Linear 3-Part Start Technique', 'Linear 3-Part Start Technique', 'Speed, Agility and Conditioning', 'Speed', 'cardio', 'quadriceps', ARRAY['glutes', 'hamstrings', 'calves']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'beginner', 'Locomotion', 'compound', 'push', 'bilateral', 'TIME', ARRAY['TIME', 'DISTANCE']::text[]),
  ('linear-acceleration-wall-drill', 'linear-acceleration-wall-drill', 'Linear Acceleration Wall Drill', 'Linear Acceleration Wall Drill', 'Speed, Agility and Conditioning', 'Speed', 'cardio', 'hip-flexors', ARRAY['quadriceps', 'hamstrings', 'calves']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'beginner', 'Locomotion', 'compound', 'pull', 'bilateral', 'TIME', ARRAY['TIME', 'DISTANCE']::text[]),
  ('moving-claw-series', 'moving-claw-series', 'Moving Claw Series', 'Moving Claw Series', 'Speed, Agility and Conditioning', 'Agility', 'cardio', 'hamstrings', ARRAY['glutes', 'calves', 'quadriceps']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'beginner', 'Locomotion', 'compound', 'pull', 'bilateral', 'TIME', ARRAY['TIME', 'DISTANCE']::text[]),
  ('split-squat', 'split-squats', 'Split Squats', 'Split Squat', 'Split Squat', 'Plyometric', 'plyometrics', 'quadriceps', ARRAY['glutes', 'hamstrings']::text[], ARRAY['abdominals', 'obliques']::text[], 'bodyweight', ARRAY[]::text[], 'intermediate', 'Lunge', 'compound', 'push', 'unilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[]),
  ('lunge-pass-through', 'lunge-pass-through', 'Lunge Pass Through', 'Lunge Pass Through', 'Lunge', 'Functional Training', 'strength', 'quadriceps', ARRAY['glutes', 'hamstrings', 'adductors']::text[], ARRAY['abdominals', 'obliques']::text[], 'kettlebell', ARRAY[]::text[], 'intermediate', 'Lunge', 'compound', 'push', 'unilateral', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS', 'REPS', 'TIME']::text[]),
  ('front-leg-raise', 'front-leg-raises', 'Front Leg Raises', 'Front Leg Raise', 'Mobility, Yoga and Recovery', 'Mobility', 'mobility', 'hip-flexors', ARRAY['hamstrings', 'glutes', 'quadriceps']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'beginner', 'Mobility', 'compound', 'pull', 'unilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[]),
  ('inchworm', 'inchworm', 'Inchworm', 'Inchworm', 'Mobility, Yoga and Recovery', 'Mobility', 'mobility', 'hamstrings', ARRAY['shoulders', 'abdominals']::text[], ARRAY['obliques']::text[], 'bodyweight', ARRAY[]::text[], 'beginner', 'Mobility', 'compound', 'push', 'bilateral', 'REPS', ARRAY['REPS', 'BODYWEIGHT', 'TIME']::text[]),
  ('90-90-hamstring-stretch', '90-90-hamstring', '90/90 Hamstring', '90/90 Hamstring Stretch', 'Hamstring Stretching', 'Flexibility', 'stretching', 'hamstrings', ARRAY['glutes']::text[], ARRAY[]::text[], 'bodyweight', ARRAY[]::text[], 'intermediate', 'Mobility', 'isolation', 'static', 'unilateral', 'HOLD', ARRAY['HOLD', 'TIME']::text[]),
  ('chair-leg-extended-stretch', 'chair-leg-extended-stretch', 'Chair Leg Extended Stretch', 'Chair Leg Extended Stretch', 'Hamstring Stretching', 'Flexibility', 'stretching', 'hamstrings', ARRAY['quadriceps']::text[], ARRAY[]::text[], 'bodyweight', ARRAY[]::text[], 'intermediate', 'Mobility', 'isolation', 'static', 'unilateral', 'HOLD', ARRAY['HOLD', 'TIME']::text[]),
  ('hamstring-stretch', 'hamstring-stretch', 'Hamstring Stretch', 'Hamstring Stretch', 'Hamstring Stretching', 'Flexibility', 'stretching', 'hamstrings', ARRAY['calves']::text[], ARRAY[]::text[], 'bodyweight', ARRAY['Resistance Band']::text[], 'intermediate', 'Mobility', 'isolation', 'static', 'unilateral', 'HOLD', ARRAY['HOLD', 'TIME']::text[]),
  ('leg-up-hamstring-stretch', 'leg-up-hamstring-stretch', 'Leg-Up Hamstring Stretch', 'Leg-Up Hamstring Stretch', 'Hamstring Stretching', 'Flexibility', 'stretching', 'hamstrings', ARRAY['calves']::text[], ARRAY[]::text[], 'bodyweight', ARRAY[]::text[], 'intermediate', 'Mobility', 'isolation', 'static', 'unilateral', 'HOLD', ARRAY['HOLD', 'TIME']::text[]),
  ('lying-hamstring-stretch', 'lying-hamstring', 'Lying Hamstring', 'Lying Hamstring Stretch', 'Hamstring Stretching', 'Flexibility', 'stretching', 'hamstrings', ARRAY['glutes']::text[], ARRAY[]::text[], 'bodyweight', ARRAY[]::text[], 'intermediate', 'Mobility', 'isolation', 'static', 'unilateral', 'HOLD', ARRAY['HOLD', 'TIME']::text[]),
  ('runner-s-stretch', 'runner-s-stretch', 'Runner''s Stretch', 'Runner''s Stretch', 'Hamstring Stretching', 'Flexibility', 'stretching', 'hamstrings', ARRAY['hip-flexors', 'glutes']::text[], ARRAY[]::text[], 'bodyweight', ARRAY[]::text[], 'intermediate', 'Mobility', 'isolation', 'static', 'unilateral', 'HOLD', ARRAY['HOLD', 'TIME']::text[]),
  ('seated-floor-hamstring-stretch', 'seated-floor-hamstring-stretch', 'Seated Floor Hamstring Stretch', 'Seated Floor Hamstring Stretch', 'Hamstring Stretching', 'Flexibility', 'stretching', 'hamstrings', ARRAY['adductors', 'calves']::text[], ARRAY[]::text[], 'bodyweight', ARRAY[]::text[], 'intermediate', 'Mobility', 'isolation', 'static', 'unilateral', 'HOLD', ARRAY['HOLD', 'TIME']::text[]),
  ('seated-hamstring-stretch', 'seated-hamstring', 'Seated Hamstring', 'Seated Hamstring Stretch', 'Hamstring Stretching', 'Flexibility', 'stretching', 'hamstrings', ARRAY['lower-back']::text[], ARRAY[]::text[], 'bodyweight', ARRAY[]::text[], 'intermediate', 'Mobility', 'isolation', 'static', 'bilateral', 'HOLD', ARRAY['HOLD', 'TIME']::text[]),
  ('seated-hamstring-and-calf-stretch', 'seated-hamstring-and-calf-stretch', 'Seated Hamstring and Calf Stretch', 'Seated Hamstring and Calf Stretch', 'Hamstring Stretching', 'Flexibility', 'stretching', 'hamstrings', ARRAY['calves']::text[], ARRAY[]::text[], 'bodyweight', ARRAY['Resistance Band']::text[], 'intermediate', 'Mobility', 'isolation', 'static', 'unilateral', 'HOLD', ARRAY['HOLD', 'TIME']::text[]),
  ('standing-hamstring-and-calf-stretch', 'standing-hamstring-and-calf-stretch', 'Standing Hamstring and Calf Stretch', 'Standing Hamstring and Calf Stretch', 'Hamstring Stretching', 'Flexibility', 'stretching', 'hamstrings', ARRAY['calves']::text[], ARRAY[]::text[], 'bodyweight', ARRAY['Resistance Band']::text[], 'intermediate', 'Mobility', 'isolation', 'static', 'unilateral', 'HOLD', ARRAY['HOLD', 'TIME']::text[]),
  ('standing-toe-touches', 'standing-toe-touches', 'Standing Toe Touches', 'Standing Toe Touches', 'Hamstring Stretching', 'Flexibility', 'stretching', 'hamstrings', ARRAY['lower-back', 'calves']::text[], ARRAY[]::text[], 'bodyweight', ARRAY[]::text[], 'intermediate', 'Mobility', 'isolation', 'static', 'bilateral', 'HOLD', ARRAY['HOLD', 'TIME']::text[]),
  ('straddle-stretch', 'the-straddle', 'The Straddle', 'Straddle Stretch', 'Hamstring Stretching', 'Flexibility', 'stretching', 'hamstrings', ARRAY['adductors', 'lower-back']::text[], ARRAY[]::text[], 'bodyweight', ARRAY[]::text[], 'intermediate', 'Mobility', 'isolation', 'static', 'bilateral', 'HOLD', ARRAY['HOLD', 'TIME']::text[]),
  ('upper-back-leg-grab', 'upper-back-leg-grab', 'Upper Back-Leg Grab', 'Upper Back-Leg Grab', 'Hamstring Stretching', 'Flexibility', 'stretching', 'hamstrings', ARRAY['middle-back', 'lower-back']::text[], ARRAY[]::text[], 'bodyweight', ARRAY[]::text[], 'intermediate', 'Mobility', 'isolation', 'static', 'bilateral', 'HOLD', ARRAY['HOLD', 'TIME']::text[]),
  ('intermediate-groin-stretch', 'intermediate-groin-stretch', 'Intermediate Groin Stretch', 'Intermediate Groin Stretch', 'Hamstring Stretching', 'Flexibility', 'stretching', 'adductors', ARRAY['hamstrings']::text[], ARRAY[]::text[], 'bodyweight', ARRAY['Resistance Band']::text[], 'intermediate', 'Mobility', 'isolation', 'static', 'unilateral', 'HOLD', ARRAY['HOLD', 'TIME']::text[]),
  ('world-s-greatest-stretch', 'world-s-greatest-stretch', 'World''s Greatest Stretch', 'World''s Greatest Stretch', 'Mobility, Yoga and Recovery', 'Flexibility', 'stretching', 'hip-flexors', ARRAY['hamstrings', 'adductors', 'glutes']::text[], ARRAY['abdominals']::text[], 'bodyweight', ARRAY[]::text[], 'intermediate', 'Mobility', 'isolation', 'static', 'unilateral', 'HOLD', ARRAY['HOLD', 'TIME']::text[]),
  ('hamstring-self-myofascial-release-smr', 'hamstring-smr', 'Hamstring-SMR', 'Hamstring Self-Myofascial Release (SMR)', 'Mobility, Yoga and Recovery', 'Recovery', 'stretching', 'hamstrings', ARRAY[]::text[], ARRAY[]::text[], 'foam-roller', ARRAY[]::text[], 'beginner', 'Mobility', 'isolation', 'static', 'unilateral', 'TIME', ARRAY['TIME', 'DISTANCE']::text[]);

-- Fail loudly if a lookup this file assumes is missing, rather than
-- updating half the set and leaving the rest legacy.
DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM _ham_master m
    LEFT JOIN exercise_categories c ON c.slug = m.category_slug
    LEFT JOIN muscles pm ON pm.slug = m.primary_muscle
    LEFT JOIN equipment_types q ON q.slug = m.equipment
    WHERE c.id IS NULL OR pm.id IS NULL OR q.id IS NULL
  ) THEN
    RAISE EXCEPTION 'ham master: unresolved category/muscle/equipment lookup';
  END IF;
END $$;

DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM _ham_master m
    CROSS JOIN LATERAL unnest(m.secondary_muscles || m.stabilizers) s(slug)
    LEFT JOIN muscles mu ON mu.slug = s.slug
    WHERE mu.id IS NULL
  ) THEN
    RAISE EXCEPTION 'ham master: unresolved secondary/stabilizer muscle';
  END IF;
END $$;

-- ── 2. Reuse the legacy row: canonical slug first ───────────────────────
--
-- Renaming before inserting keeps the id (and therefore every plan row and
-- logged set) attached to the exercise the trainer already used.
UPDATE exercises e
SET slug = m.slug
FROM _ham_master m
WHERE e.slug = m.old_slug
  AND e.slug <> m.slug
  AND e.organization_id IS NULL
  AND e.deleted_at IS NULL;

-- A fresh or restored database may not have imported the legacy dataset.
-- Insert what the rename could not reuse; the update below fills it out.
INSERT INTO exercises (name, slug, muscle_group)
SELECT m.name, m.slug,
       (SELECT body_region FROM muscles WHERE slug = m.primary_muscle)
FROM _ham_master m
WHERE NOT EXISTS (
  SELECT 1 FROM exercises e WHERE e.slug = m.slug AND e.deleted_at IS NULL
);

-- ── 3. Canonical metadata ───────────────────────────────────────────────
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
FROM _ham_master m
JOIN exercise_categories c ON c.slug = m.category_slug
JOIN muscles pm ON pm.slug = m.primary_muscle
JOIN equipment_types q ON q.slug = m.equipment
WHERE e.slug = m.slug
  AND e.organization_id IS NULL
  AND e.deleted_at IS NULL;

-- ── 4. Muscle map: primary, secondary, stabilizer ────────────────────────
--
-- Replace, do not merge: the legacy map can name a muscle the row no longer
-- claims, and a map that disagrees with the primary column is the defect
-- 288 already had to repair once.
DELETE FROM exercise_muscles em
USING exercises e, _ham_master m
WHERE em.exercise_id = e.id AND e.slug = m.slug;

INSERT INTO exercise_muscles (exercise_id, muscle_id, role)
SELECT e.id, mu.id, 'primary'
FROM _ham_master m
JOIN exercises e ON e.slug = m.slug AND e.deleted_at IS NULL
JOIN muscles mu ON mu.slug = m.primary_muscle
ON CONFLICT (exercise_id, muscle_id) DO UPDATE SET role = EXCLUDED.role;

INSERT INTO exercise_muscles (exercise_id, muscle_id, role)
SELECT e.id, mu.id, 'secondary'
FROM _ham_master m
JOIN exercises e ON e.slug = m.slug AND e.deleted_at IS NULL
JOIN LATERAL unnest(m.secondary_muscles) s(slug) ON TRUE
JOIN muscles mu ON mu.slug = s.slug
ON CONFLICT (exercise_id, muscle_id) DO UPDATE SET role = EXCLUDED.role;

INSERT INTO exercise_muscles (exercise_id, muscle_id, role)
SELECT e.id, mu.id, 'stabilizer'
FROM _ham_master m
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
FROM _ham_master m
WHERE e.slug = m.slug AND e.deleted_at IS NULL;

-- ── 5. Aliases: the old spelling stays searchable ───────────────────────
--
-- `old_name` is the name this row had before step 2.
INSERT INTO exercise_aliases (exercise_id, organization_id, alias)
SELECT e.id, NULL, m.old_name
FROM _ham_master m
JOIN exercises e ON e.slug = m.slug AND e.organization_id IS NULL AND e.deleted_at IS NULL
WHERE lower(btrim(m.old_name)) <> lower(btrim(m.name))
ON CONFLICT DO NOTHING;

-- The supplied list labels this row "Prone Manual Hamstring Stretch", but
-- its instructions are a partner-resisted knee curl, not a stretch. The
-- strength name stays; the supplied label remains searchable.
INSERT INTO exercise_aliases (exercise_id, organization_id, alias)
SELECT e.id, NULL, 'Prone Manual Hamstring Stretch'
FROM exercises e
WHERE e.slug = 'prone-manual-hamstring' AND e.organization_id IS NULL AND e.deleted_at IS NULL
ON CONFLICT DO NOTHING;

-- Old names belong in the full-text vector too, so the command palette and
-- the list endpoint both find `One-Arm Kettlebell Swings` after it became
-- `Single-Arm Kettlebell Swing`.
UPDATE exercises e
SET search_keywords = NULLIF(btrim(concat_ws(
  ' ', e.search_keywords,
  (SELECT string_agg(a.alias, ' ') FROM exercise_aliases a
    WHERE a.exercise_id = e.id AND a.organization_id IS NULL
      AND position(lower(a.alias) in lower(coalesce(e.search_keywords, ''))) = 0)
)), '')
FROM _ham_master m
WHERE e.slug = m.slug AND e.deleted_at IS NULL;

DROP TABLE _ham_master;

