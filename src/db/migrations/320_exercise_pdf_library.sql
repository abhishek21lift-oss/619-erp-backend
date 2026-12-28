-- 320_exercise_pdf_library.sql
-- Add the working exercise names from Deeksha_Workout_Week_1-5.pdf and the
-- requested stretching categories to the shared exercise library.
--
-- ── Scope ────────────────────────────────────────────────────────────────
--
-- 32 shared rows: 26 new (18 PDF strength names + 8 category stretches) and
-- 6 archived legacy rows revived under the PDF's exact spelling. Existing
-- canonical rows keep their names; the PDF's short forms and plural spellings
-- become aliases on the matching live row.
--
-- ── Rules ────────────────────────────────────────────────────────────────
--
-- · No hard DELETE of an exercise and no new archiving. Only shared rows
--   (organization_id IS NULL) are touched; studio custom rows are untouched.
-- · The 6 archived rows keep their id (and therefore workout history) and are
--   revived only by their exact old slug, or inserted if absent on a fresh DB.
--   Triceps Pushdown moves to the PDF slug triceps-cable-pushdown.
-- · Every added/revived row is active, public and `needs_review`; no
--   descriptions, cues or media are invented.
-- · Muscle links follow the master library: `stretched` for mobility targets,
--   `primary` / `secondary` / `stabilizer` for strength rows.
-- · Idempotent: temp tables are rebuilt, inserts are guarded by NOT EXISTS,
--   aliases/muscles use ON CONFLICT, and re-running converges on the same rows.
--   migrate.js owns the transaction.

-- ── 1. The added / revived set ───────────────────────────────────────────

DROP TABLE IF EXISTS _pdf_exercise;
CREATE TEMP TABLE _pdf_exercise (
  source_id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  revive_slug TEXT,
  name TEXT NOT NULL,
  body_group TEXT NOT NULL,
  family TEXT NOT NULL,
  training_type TEXT NOT NULL,
  category_slug TEXT NOT NULL,
  movement_pattern TEXT NOT NULL,
  mechanic TEXT,
  force TEXT,
  laterality TEXT,
  difficulty TEXT NOT NULL,
  primary_muscle TEXT NOT NULL,
  secondary_muscles TEXT[] NOT NULL DEFAULT '{}',
  stabilizers TEXT[] NOT NULL DEFAULT '{}',
  role_stretched BOOLEAN NOT NULL DEFAULT FALSE,
  equipment_slug TEXT NOT NULL,
  tracking_mode TEXT NOT NULL,
  allowed_modes TEXT[] NOT NULL,
  aliases TEXT[] NOT NULL DEFAULT '{}',
  exercise_id TEXT
);

INSERT INTO _pdf_exercise (
  source_id, slug, revive_slug, name, body_group, family, training_type,
  category_slug, movement_pattern, mechanic, force, laterality, difficulty,
  primary_muscle, secondary_muscles, stabilizers, role_stretched,
  equipment_slug, tracking_mode, allowed_modes, aliases
) VALUES
  ('PDF_01', 'static-lunges', NULL, 'Static Lunges', 'Legs', 'Lunge', 'Strength', 'strength', 'Squat', 'compound', 'push', 'unilateral', 'beginner', 'quadriceps', ARRAY['glutes','hamstrings']::text[], ARRAY['abdominals']::text[], FALSE, 'bodyweight', 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY['Static Lunge']::text[]),
  ('PDF_02', 'unilateral-leg-press', NULL, 'Unilateral Leg Press', 'Legs', 'Hack Squat and Machine Exercises', 'Strength', 'strength', 'Squat', 'compound', 'push', 'unilateral', 'intermediate', 'quadriceps', ARRAY['glutes','hamstrings']::text[], ARRAY['abdominals']::text[], FALSE, 'machine', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY['Single-Leg Leg Press']::text[]),
  ('PDF_03', 'toe-raises', NULL, 'Toe Raises', 'Legs', 'Lower body strength', 'Strength', 'strength', 'General', NULL, NULL, NULL, 'beginner', 'calves', ARRAY[]::text[], ARRAY[]::text[], FALSE, 'bodyweight', 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY['Toe Raise']::text[]),
  ('PDF_04', 'unilateral-leg-curls', NULL, 'Unilateral Leg Curls', 'Legs', 'Leg Curl and Knee Flexion', 'Strength', 'strength', 'Knee Flexion', 'isolation', 'pull', 'unilateral', 'beginner', 'hamstrings', ARRAY['calves']::text[], ARRAY['abdominals']::text[], FALSE, 'machine', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY['Unilateral Leg Curl']::text[]),
  ('PDF_05', 'narrow-grip-chin-ups', NULL, 'Narrow-Grip Chin-Ups', 'Back', 'Pull / row', 'Strength', 'strength', 'Vertical Pull', 'compound', 'pull', 'bilateral', 'intermediate', 'lats', ARRAY['biceps','forearms','middle-back','traps']::text[], ARRAY[]::text[], FALSE, 'bodyweight', 'BODYWEIGHT', ARRAY['BODYWEIGHT','WEIGHT_REPS','TIME']::text[], ARRAY['Narrow-Grip Chin-Up','Close-Grip Chin-Up','Close-Grip Chin-Ups']::text[]),
  ('PDF_06', 'low-cable-row', NULL, 'Low Cable Row', 'Back', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'compound', 'pull', 'bilateral', 'beginner', 'lats', ARRAY['biceps','middle-back','shoulders','traps']::text[], ARRAY[]::text[], FALSE, 'cable', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY['Low Cable Rows']::text[]),
  ('PDF_07', 'supported-row', NULL, 'Supported Row', 'Back', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'compound', 'pull', 'bilateral', 'beginner', 'lats', ARRAY['middle-back','traps']::text[], ARRAY[]::text[], FALSE, 'machine', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY['Supported Rows']::text[]),
  ('PDF_08', 'dumbbell-prone-high-row', NULL, 'Dumbbell Prone High Row', 'Back', 'Pull / row', 'Strength', 'strength', 'Horizontal Pull', 'compound', 'pull', 'bilateral', 'beginner', 'lats', ARRAY['middle-back','traps']::text[], ARRAY[]::text[], FALSE, 'dumbbell', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY['Prone High Row','Prone High Rows','Dumbbell Prone High Rows']::text[]),
  ('PDF_09', 'standing-db-curl', NULL, 'Standing DB Curl', 'Arms', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', 'isolation', 'pull', 'bilateral', 'beginner', 'biceps', ARRAY['forearms']::text[], ARRAY[]::text[], FALSE, 'dumbbell', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY['Standing Dumbbell Curl','Standing DB Curls','Standing Dumbbell Curls']::text[]),
  ('PDF_10', 'farmers-walk', NULL, 'Farmers'' Walk', 'Arms', 'Carry', 'Strength', 'strength', 'Carry', 'compound', 'static', 'bilateral', 'beginner', 'forearms', ARRAY['abdominals','glutes','obliques','traps']::text[], ARRAY['lower-back']::text[], FALSE, 'dumbbell', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY['Farmer''s Walk','Farmers Carry','Farmer''s Carry']::text[]),
  ('PDF_11', 'flat-barbell-bench-press', NULL, 'Flat Barbell Bench Press', 'Chest', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'compound', 'push', 'bilateral', 'intermediate', 'chest', ARRAY['shoulders','triceps']::text[], ARRAY[]::text[], FALSE, 'barbell', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY['Flat Bench Press']::text[]),
  ('PDF_12', 'decline-dumbbell-chest-press', NULL, 'Decline Dumbbell Chest Press', 'Chest', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'compound', 'push', 'bilateral', 'beginner', 'chest', ARRAY['shoulders','triceps']::text[], ARRAY[]::text[], FALSE, 'dumbbell', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY['Decline DB Chest Press']::text[]),
  ('PDF_13', 'incline-dumbbell-chest-press', NULL, 'Incline Dumbbell Chest Press', 'Chest', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'compound', 'push', 'bilateral', 'beginner', 'chest', ARRAY['shoulders','triceps']::text[], ARRAY[]::text[], FALSE, 'dumbbell', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY['Incline DB Chest Press']::text[]),
  ('PDF_14', 'forward-crunch', NULL, 'Forward Crunch', 'Core', 'Trunk control', 'Strength', 'strength', 'Trunk Flexion', NULL, NULL, NULL, 'beginner', 'abdominals', ARRAY['obliques']::text[], ARRAY[]::text[], FALSE, 'bodyweight', 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY['Forward Crunches']::text[]),
  ('PDF_15', 'high-pulley-lateral-flexion', NULL, 'High Pulley Lateral Flexion', 'Core', 'Trunk control', 'Strength', 'strength', 'General', NULL, NULL, NULL, 'beginner', 'obliques', ARRAY['abdominals','lower-back']::text[], ARRAY[]::text[], FALSE, 'cable', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY['Lateral Flexion','Cable Lateral Flexion','High Pulley Side Bend']::text[]),
  ('PDF_16', 'seated-trunk-rotation', NULL, 'Seated Trunk Rotation', 'Core', 'Trunk control', 'Strength', 'strength', 'Rotation', NULL, NULL, NULL, 'beginner', 'abdominals', ARRAY['obliques']::text[], ARRAY[]::text[], FALSE, 'cable', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY['Seated Trunk Rotations']::text[]),
  ('PDF_17', 'parallel-bar-dips', NULL, 'Parallel Bar Dips', 'Arms', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', NULL, NULL, NULL, 'intermediate', 'triceps', ARRAY['chest','shoulders']::text[], ARRAY[]::text[], FALSE, 'bodyweight', 'REPS', ARRAY['REPS','BODYWEIGHT','TIME']::text[], ARRAY['Parallel Bar Dip','Parallel Dips']::text[]),
  ('PDF_18', 'decline-close-grip-bench-press', NULL, 'Decline Close-Grip Bench Press', 'Chest', 'Chest press / fly', 'Strength', 'strength', 'Horizontal Push', 'compound', 'push', 'bilateral', 'intermediate', 'chest', ARRAY['shoulders','triceps']::text[], ARRAY[]::text[], FALSE, 'barbell', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY['Decline Close-Grip Bench']::text[]),
  ('PDF_19', 'triceps-cable-pushdown', 'triceps-pushdown', 'Triceps Cable Pushdown', 'Arms', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', NULL, NULL, NULL, 'beginner', 'triceps', ARRAY[]::text[], ARRAY[]::text[], FALSE, 'cable', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY['Triceps Pushdown','Cable Triceps Pushdown','Triceps Pushdowns']::text[]),
  ('PDF_20', 'barbell-deadlift', 'barbell-deadlift', 'Barbell Deadlift', 'Legs', 'Deadlift and Hip Hinge', 'Strength', 'strength', 'Hinge', 'compound', 'pull', 'bilateral', 'intermediate', 'hamstrings', ARRAY['glutes','lower-back','quadriceps']::text[], ARRAY['abdominals','forearms','traps']::text[], FALSE, 'barbell', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY['Conventional Deadlift']::text[]),
  ('PDF_21', 'calf-press', 'calf-press', 'Calf Press', 'Legs', 'Lower body strength', 'Strength', 'strength', 'Isolation', NULL, NULL, NULL, 'beginner', 'calves', ARRAY[]::text[], ARRAY[]::text[], FALSE, 'machine', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('PDF_22', 'seated-calf-raise', 'seated-calf-raise', 'Seated Calf Raises', 'Legs', 'Lower body strength', 'Strength', 'strength', 'Isolation', NULL, NULL, NULL, 'beginner', 'calves', ARRAY[]::text[], ARRAY[]::text[], FALSE, 'machine', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY['Seated Calf Raise']::text[]),
  ('PDF_23', 'standing-calf-raises', 'standing-calf-raises', 'Standing / Straight-Leg Calf Raises', 'Legs', 'Lower body strength', 'Strength', 'strength', 'Isolation', NULL, NULL, NULL, 'beginner', 'calves', ARRAY[]::text[], ARRAY[]::text[], FALSE, 'machine', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY['Standing Calf Raises','Straight-Leg Calf Raises']::text[]),
  ('PDF_24', 'hammer-curls', 'hammer-curls', 'Hammer Curls', 'Arms', 'Elbow / wrist', 'Strength', 'strength', 'Isolation', NULL, NULL, NULL, 'beginner', 'biceps', ARRAY[]::text[], ARRAY[]::text[], FALSE, 'dumbbell', 'WEIGHT_REPS', ARRAY['WEIGHT_REPS','REPS','TIME']::text[], ARRAY[]::text[]),
  ('PDF_25', 'glute-stretch', NULL, 'Glute Stretch', 'Mobility & Recovery', 'Glute Stretching', 'Flexibility', 'stretching', 'Mobility', 'isolation', 'static', 'unilateral', 'beginner', 'glutes', ARRAY['lower-back']::text[], ARRAY[]::text[], TRUE, 'bodyweight', 'HOLD', ARRAY['HOLD','TIME']::text[], ARRAY['Glutes Stretch','Glute Stretches']::text[]),
  ('PDF_26', 'lumbar-stretch', NULL, 'Lumbar Stretch', 'Mobility & Recovery', 'Back Stretching', 'Flexibility', 'stretching', 'Mobility', 'isolation', 'static', 'bilateral', 'beginner', 'lower-back', ARRAY['glutes']::text[], ARRAY[]::text[], TRUE, 'bodyweight', 'HOLD', ARRAY['HOLD','TIME']::text[], ARRAY['Lumbar Stretches','Lower Back Stretch','Lower Back Stretches']::text[]),
  ('PDF_27', 'chest-stretch', NULL, 'Chest Stretch', 'Mobility & Recovery', 'Chest Stretching', 'Flexibility', 'stretching', 'Mobility', 'isolation', 'static', 'bilateral', 'beginner', 'chest', ARRAY['shoulders']::text[], ARRAY[]::text[], TRUE, 'bodyweight', 'HOLD', ARRAY['HOLD','TIME']::text[], ARRAY['Chest Stretches']::text[]),
  ('PDF_28', 'abdominal-stretch', NULL, 'Abdominal Stretch', 'Mobility & Recovery', 'Core Stretching', 'Flexibility', 'stretching', 'Mobility', 'isolation', 'static', 'bilateral', 'beginner', 'abdominals', ARRAY['obliques']::text[], ARRAY[]::text[], TRUE, 'bodyweight', 'HOLD', ARRAY['HOLD','TIME']::text[], ARRAY['Abdominal Stretches','Abs Stretch','Ab Stretch','Ab Stretches','Abs Stretches']::text[]),
  ('PDF_29', 'biceps-stretch', NULL, 'Biceps Stretch', 'Mobility & Recovery', 'Arm Stretching', 'Flexibility', 'stretching', 'Mobility', 'isolation', 'static', 'unilateral', 'beginner', 'biceps', ARRAY['forearms']::text[], ARRAY[]::text[], TRUE, 'bodyweight', 'HOLD', ARRAY['HOLD','TIME']::text[], ARRAY['Biceps Stretches']::text[]),
  ('PDF_30', 'triceps-stretch', NULL, 'Triceps Stretch', 'Mobility & Recovery', 'Arm Stretching', 'Flexibility', 'stretching', 'Mobility', 'isolation', 'static', 'unilateral', 'beginner', 'triceps', ARRAY['shoulders']::text[], ARRAY[]::text[], TRUE, 'bodyweight', 'HOLD', ARRAY['HOLD','TIME']::text[], ARRAY['Triceps Stretches']::text[]),
  ('PDF_31', 'shoulder-stretch', NULL, 'Shoulder Stretch', 'Mobility & Recovery', 'Shoulder Stretching', 'Flexibility', 'stretching', 'Mobility', 'isolation', 'static', 'unilateral', 'beginner', 'shoulders', ARRAY['chest']::text[], ARRAY[]::text[], TRUE, 'bodyweight', 'HOLD', ARRAY['HOLD','TIME']::text[], ARRAY['Shoulder Stretches']::text[]),
  ('PDF_32', 'full-body-stretch', NULL, 'Full-Body Stretch', 'Mobility & Recovery', 'Full Body Stretching', 'Flexibility', 'stretching', 'Mobility', 'isolation', 'static', 'bilateral', 'beginner', 'full-body', ARRAY[]::text[], ARRAY[]::text[], TRUE, 'bodyweight', 'HOLD', ARRAY['HOLD','TIME']::text[], ARRAY['Full Body Stretches']::text[]);

DO $$ BEGIN
  IF (SELECT count(*) FROM _pdf_exercise) <> 32 THEN
    RAISE EXCEPTION 'pdf exercise library: expected 32 rows, got %', (SELECT count(*) FROM _pdf_exercise);
  END IF;
  IF EXISTS (
    SELECT 1 FROM _pdf_exercise m
    LEFT JOIN muscles pm ON pm.slug = m.primary_muscle
    LEFT JOIN exercise_categories c ON c.slug = m.category_slug
    LEFT JOIN equipment_types q ON q.slug = m.equipment_slug
    WHERE pm.id IS NULL OR c.id IS NULL OR q.id IS NULL
  ) THEN
    RAISE EXCEPTION 'pdf exercise library: unresolved lookup';
  END IF;
  IF EXISTS (
    SELECT 1 FROM _pdf_exercise m
    CROSS JOIN LATERAL unnest(m.secondary_muscles || m.stabilizers) s(slug)
    LEFT JOIN muscles mu ON mu.slug = s.slug
    WHERE mu.id IS NULL
  ) THEN
    RAISE EXCEPTION 'pdf exercise library: unresolved secondary/stabilizer muscle';
  END IF;
END $$;

-- ── 2. Revive the archived shared rows under their PDF names ─────────────
--
-- Only the six exact archived slugs are touched; their ids and references
-- stay intact. A smaller seeded database that lacks them is handled by the
-- guarded insert in step 3. The slug change for Triceps Pushdown only happens
-- when the target slug is free.

UPDATE exercises e
SET name = m.name,
    slug = m.slug,
    body_group = m.body_group,
    family = m.family,
    training_type = m.training_type,
    category_id = c.id,
    movement_pattern = m.movement_pattern,
    mechanic = m.mechanic,
    force = m.force,
    laterality = m.laterality,
    difficulty = m.difficulty,
    primary_muscle_id = pm.id,
    equipment_id = q.id,
    verification_status = 'needs_review',
    prescription_mode_primary = m.tracking_mode,
    prescription_mode_allowed = m.allowed_modes,
    visibility = 'public',
    is_active = TRUE,
    archived_at = NULL,
    updated_at = NOW()
FROM _pdf_exercise m
JOIN muscles pm ON pm.slug = m.primary_muscle
JOIN exercise_categories c ON c.slug = m.category_slug
JOIN equipment_types q ON q.slug = m.equipment_slug
WHERE m.revive_slug IS NOT NULL
  AND e.slug = m.revive_slug
  AND e.organization_id IS NULL
  AND e.deleted_at IS NULL
  AND e.archived_at IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM exercises x
    WHERE x.slug = m.slug
      AND x.deleted_at IS NULL
      AND x.id <> e.id
  );

-- ── 3. Insert the identities the library does not have ───────────────────

INSERT INTO exercises (
  name, slug, muscle_group, body_group, body_part, target_muscle,
  secondary_muscles, equipment, equipment_id, category_id, exercise_type,
  family, training_type, movement_pattern, mechanic, force, laterality,
  difficulty, verification_status,
  prescription_mode_primary, prescription_mode_allowed,
  primary_muscle_id, visibility, is_active, is_custom, source_id
)
SELECT
  m.name, m.slug, pm.body_region, m.body_group, pm.body_region, pm.name,
  (SELECT string_agg(lower(mu.name), ', ' ORDER BY mu.sort_order)
     FROM unnest(m.secondary_muscles) s(slug)
     JOIN muscles mu ON mu.slug = s.slug),
  q.name, q.id, c.id, c.name,
  m.family, m.training_type, m.movement_pattern, m.mechanic, m.force, m.laterality,
  m.difficulty, 'needs_review',
  m.tracking_mode, m.allowed_modes,
  pm.id, 'public', TRUE, FALSE, m.source_id
FROM _pdf_exercise m
JOIN muscles pm ON pm.slug = m.primary_muscle
JOIN exercise_categories c ON c.slug = m.category_slug
JOIN equipment_types q ON q.slug = m.equipment_slug
WHERE NOT EXISTS (
  SELECT 1 FROM exercises e WHERE e.slug = m.slug AND e.deleted_at IS NULL
);

UPDATE _pdf_exercise m
SET exercise_id = e.id
FROM exercises e
WHERE e.slug = m.slug
  AND e.organization_id IS NULL
  AND e.deleted_at IS NULL
  AND e.archived_at IS NULL;

DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM _pdf_exercise m
    LEFT JOIN exercises e ON e.id = m.exercise_id
    WHERE e.id IS NULL OR e.organization_id IS NOT NULL
      OR e.deleted_at IS NOT NULL OR e.archived_at IS NOT NULL
  ) THEN
    RAISE EXCEPTION 'pdf exercise library: unresolved exercise row';
  END IF;
END $$;

-- ── 4. Muscle map: primary or stretched, then secondary/stabilizer ───────

DELETE FROM exercise_muscles em
USING _pdf_exercise m
WHERE em.exercise_id = m.exercise_id;

INSERT INTO exercise_muscles (exercise_id, muscle_id, role)
SELECT m.exercise_id, pm.id,
       CASE WHEN m.role_stretched THEN 'stretched' ELSE 'primary' END
FROM _pdf_exercise m
JOIN muscles pm ON pm.slug = m.primary_muscle
ON CONFLICT (exercise_id, muscle_id) DO NOTHING;

INSERT INTO exercise_muscles (exercise_id, muscle_id, role)
SELECT m.exercise_id, mu.id, 'secondary'
FROM _pdf_exercise m
CROSS JOIN LATERAL unnest(m.secondary_muscles) s(slug)
JOIN muscles mu ON mu.slug = s.slug
ON CONFLICT (exercise_id, muscle_id) DO NOTHING;

INSERT INTO exercise_muscles (exercise_id, muscle_id, role)
SELECT m.exercise_id, mu.id, 'stabilizer'
FROM _pdf_exercise m
CROSS JOIN LATERAL unnest(m.stabilizers) s(slug)
JOIN muscles mu ON mu.slug = s.slug
ON CONFLICT (exercise_id, muscle_id) DO NOTHING;

UPDATE exercises e
SET secondary_muscles = (
  SELECT string_agg(lower(mu.name), ', ' ORDER BY mu.sort_order)
  FROM exercise_muscles em
  JOIN muscles mu ON mu.id = em.muscle_id
  WHERE em.exercise_id = e.id AND em.role = 'secondary'
)
FROM _pdf_exercise m
WHERE e.id = m.exercise_id;

-- ── 5. Aliases: PDF spellings stay searchable ────────────────────────────

INSERT INTO exercise_aliases (exercise_id, organization_id, alias)
SELECT m.exercise_id, NULL, a.alias
FROM _pdf_exercise m
CROSS JOIN LATERAL unnest(m.aliases) a(alias)
WHERE btrim(regexp_replace(lower(a.alias), '[^a-z0-9]+', ' ', 'g')) <>
      btrim(regexp_replace(lower(m.name), '[^a-z0-9]+', ' ', 'g'))
ON CONFLICT DO NOTHING;

DROP TABLE IF EXISTS _pdf_alias;
CREATE TEMP TABLE _pdf_alias (
  exercise_slug TEXT NOT NULL,
  alias TEXT NOT NULL
);

INSERT INTO _pdf_alias (exercise_slug, alias) VALUES
  ('barbell-front-squat', 'Front Squat'),
  ('step-up', 'Step-Ups'),
  ('good-morning', 'Good Mornings'),
  ('barbell-shrug', 'Barbell Shrugs'),
  ('dumbbell-shrug', 'Dumbbell Shrugs'),
  ('wide-grip-pull-up', 'Wide-Grip Pull-Ups'),
  ('bent-over-dumbbell-row', 'Dumbbell Bent-Over Row'),
  ('one-arm-dumbbell-row', 'One-Arm DB Row'),
  ('plate-pinch-hold', 'Pinch Holds'),
  ('push-press', 'Barbell Push Press'),
  ('push-press', 'Dumbbell Push Press'),
  ('standing-barbell-overhead-press', 'Standing Overhead Press'),
  ('reverse-cable-curl', 'Reverse Curls');

DO $$ BEGIN
  IF EXISTS (
    SELECT 1 FROM _pdf_alias a
    LEFT JOIN exercises e ON e.slug = a.exercise_slug
      AND e.organization_id IS NULL AND e.deleted_at IS NULL AND e.archived_at IS NULL
    WHERE e.id IS NULL
  ) THEN
    RAISE EXCEPTION 'pdf exercise library: unresolved alias target';
  END IF;
END $$;

INSERT INTO exercise_aliases (exercise_id, organization_id, alias)
SELECT e.id, NULL, a.alias
FROM _pdf_alias a
JOIN exercises e ON e.slug = a.exercise_slug
  AND e.organization_id IS NULL
  AND e.deleted_at IS NULL
  AND e.archived_at IS NULL
WHERE btrim(regexp_replace(lower(a.alias), '[^a-z0-9]+', ' ', 'g')) <>
      btrim(regexp_replace(lower(e.name), '[^a-z0-9]+', ' ', 'g'))
ON CONFLICT DO NOTHING;

-- Aliases belong in the generated search vector too; the list endpoint also
-- queries search_keywords.
WITH changed AS (
  SELECT DISTINCT m.exercise_id AS id FROM _pdf_exercise m
  UNION
  SELECT e.id
  FROM _pdf_alias a
  JOIN exercises e ON e.slug = a.exercise_slug
    AND e.organization_id IS NULL
    AND e.deleted_at IS NULL
    AND e.archived_at IS NULL
)
UPDATE exercises e
SET search_keywords = NULLIF(btrim(concat_ws(
  ' ', e.search_keywords,
  (SELECT string_agg(a.alias, ' ')
     FROM exercise_aliases a
    WHERE a.exercise_id = e.id AND a.organization_id IS NULL
      AND position(lower(a.alias) in lower(coalesce(e.search_keywords, ''))) = 0)
)), '')
FROM changed c
WHERE e.id = c.id;

DROP TABLE IF EXISTS _pdf_alias;
DROP TABLE IF EXISTS _pdf_exercise;
