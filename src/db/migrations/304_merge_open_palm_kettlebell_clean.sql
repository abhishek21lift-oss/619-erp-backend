-- 304_merge_open_palm_kettlebell_clean.sql
-- One kettlebell drill was imported under two names.
--
-- `One-Arm Open Palm Kettlebell Clean` (EX0499) and `Open Palm Kettlebell
-- Clean` (EX0500) agree on body group, target, equipment, movement family and
-- training type. An open-palm kettlebell clean is a one-arm drill, so
-- "One-Arm" names the same movement twice. Keep the shorter name, make the
-- longer spelling a searchable alias, and repoint usage before retiring it.
--
-- The squat cluster is flagged, not merged. `Barbell Full Squat` and
-- `Olympic Squat` sit beside `Barbell Back Squat` in the same barbell-squat
-- family and differ by depth/bar position in common coaching usage. The
-- source carries no instructions that prove they are the same row, so they
-- stay live and `duplicate_review` asks a human to decide.
--
-- Rules:
-- · Soft delete only. A hard DELETE would strip an old export of the id it
--   still resolves.
-- · Shared rows only. A studio's custom row is never touched.
-- · Usage is repointed before the duplicate is retired, so plans, sessions,
--   favourites and records keep resolving.
-- · Idempotent: every statement matches live rows only.
-- migrate.js owns the transaction.

-- ── 1. The pair ──────────────────────────────────────────────────────────
-- Empty when either row is already retired or the slugs ever change; every
-- statement below then matches nothing.

DROP TABLE IF EXISTS _open_palm_pair;
CREATE TEMP TABLE _open_palm_pair AS
SELECT keep.id AS keep_id, dup.id AS dup_id
FROM exercises keep
JOIN exercises dup ON TRUE
WHERE keep.slug = 'open-palm-kettlebell-clean'
  AND dup.slug = 'one-arm-open-palm-kettlebell-clean'
  AND keep.organization_id IS NULL
  AND dup.organization_id IS NULL
  AND keep.deleted_at IS NULL
  AND dup.deleted_at IS NULL
  AND keep.archived_at IS NULL
  AND dup.archived_at IS NULL;

-- ── 2. Repoint plans and history ─────────────────────────────────────────
-- A plain update is safe here: none of these tables is unique on
-- (owner, exercise), so two rows for the same movement simply collapse.

UPDATE workout_exercises w
SET exercise_id = p.keep_id
FROM _open_palm_pair p
WHERE w.exercise_id = p.dup_id;

UPDATE workout_template_exercises t
SET exercise_id = p.keep_id
FROM _open_palm_pair p
WHERE t.exercise_id = p.dup_id;

UPDATE workout_session_exercises s
SET exercise_id = p.keep_id,
    exercise_name = k.name
FROM _open_palm_pair p
JOIN exercises k ON k.id = p.keep_id
WHERE s.exercise_id = p.dup_id;

UPDATE exercise_performances x
SET exercise_id = p.keep_id
FROM _open_palm_pair p
WHERE x.exercise_id = p.dup_id;

UPDATE personal_records r
SET exercise_id = p.keep_id
FROM _open_palm_pair p
WHERE r.exercise_id = p.dup_id;

-- ── 3. Merge rows that are unique per (owner, exercise) ──────────────────
-- Dropping one side would erase a client's max or a trainer's usage count.
-- Take the greater max, sum the use counts, and keep the newer timestamp.

INSERT INTO workout_training_maxes (
  organization_id, client_id, exercise_id, training_max_kg,
  source_e1rm_kg, source, notes, created_by, created_at, updated_at
)
SELECT t.organization_id, t.client_id, p.keep_id, t.training_max_kg,
       t.source_e1rm_kg, t.source, t.notes, t.created_by,
       t.created_at, t.updated_at
FROM workout_training_maxes t
JOIN _open_palm_pair p ON p.dup_id = t.exercise_id
ON CONFLICT (client_id, exercise_id) DO UPDATE
SET training_max_kg = GREATEST(
      workout_training_maxes.training_max_kg, EXCLUDED.training_max_kg),
    source_e1rm_kg = COALESCE(
      workout_training_maxes.source_e1rm_kg, EXCLUDED.source_e1rm_kg),
    updated_at = GREATEST(
      workout_training_maxes.updated_at, EXCLUDED.updated_at);

DELETE FROM workout_training_maxes t
USING _open_palm_pair p
WHERE t.exercise_id = p.dup_id;

INSERT INTO exercise_recent_usage (user_id, exercise_id, use_count, used_at)
SELECT r.user_id, p.keep_id, r.use_count, r.used_at
FROM exercise_recent_usage r
JOIN _open_palm_pair p ON p.dup_id = r.exercise_id
ON CONFLICT (user_id, exercise_id) DO UPDATE
SET use_count = exercise_recent_usage.use_count + EXCLUDED.use_count,
    used_at = GREATEST(exercise_recent_usage.used_at, EXCLUDED.used_at);

DELETE FROM exercise_recent_usage r
USING _open_palm_pair p
WHERE r.exercise_id = p.dup_id;

INSERT INTO exercise_favorites (user_id, exercise_id)
SELECT f.user_id, p.keep_id
FROM exercise_favorites f
JOIN _open_palm_pair p ON p.dup_id = f.exercise_id
ON CONFLICT DO NOTHING;

DELETE FROM exercise_favorites f
USING _open_palm_pair p
WHERE f.exercise_id = p.dup_id;

-- Relations are symmetric in storage (both directions exist), so translate
-- either side. A keep<->duplicate relation would become a self-relation that
-- the table's check rejects; it is skipped because the pair is one movement.
INSERT INTO exercise_relations (
  exercise_id, related_exercise_id, relation_type, sort_order
)
SELECT CASE WHEN r.exercise_id = p.dup_id THEN p.keep_id
            ELSE r.exercise_id END,
       CASE WHEN r.related_exercise_id = p.dup_id THEN p.keep_id
            ELSE r.related_exercise_id END,
       r.relation_type, r.sort_order
FROM exercise_relations r
JOIN _open_palm_pair p
  ON p.dup_id IN (r.exercise_id, r.related_exercise_id)
WHERE r.exercise_id <> p.keep_id
  AND r.related_exercise_id <> p.keep_id
ON CONFLICT DO NOTHING;

DELETE FROM exercise_relations r
USING _open_palm_pair p
WHERE r.exercise_id = p.dup_id
   OR r.related_exercise_id = p.dup_id;

-- ── 4. Carry the identity the survivor lacks ─────────────────────────────

INSERT INTO exercise_muscles (exercise_id, muscle_id, role)
SELECT p.keep_id, em.muscle_id, em.role
FROM exercise_muscles em
JOIN _open_palm_pair p ON p.dup_id = em.exercise_id
ON CONFLICT (exercise_id, muscle_id) DO NOTHING;

INSERT INTO exercise_aliases (exercise_id, organization_id, alias)
SELECT p.keep_id, NULL, d.name
FROM _open_palm_pair p
JOIN exercises k ON k.id = p.keep_id
JOIN exercises d ON d.id = p.dup_id
WHERE btrim(regexp_replace(lower(d.name), '[^a-z0-9]+', ' ', 'g')) <>
      btrim(regexp_replace(lower(k.name), '[^a-z0-9]+', ' ', 'g'))
ON CONFLICT DO NOTHING;

-- Search reads search_keywords directly, so the retired spelling must also
-- live there until the resolver joins aliases.
UPDATE exercises k
SET search_keywords = NULLIF(btrim(concat_ws(' ', k.search_keywords, d.name)), '')
FROM _open_palm_pair p
JOIN exercises d ON d.id = p.dup_id
WHERE k.id = p.keep_id
  AND position(lower(d.name) in lower(coalesce(k.search_keywords, ''))) = 0;

-- ── 5. Retire the duplicate ──────────────────────────────────────────────

UPDATE exercises d
SET deleted_at = NOW(),
    is_active = FALSE,
    verification_status = 'duplicate_review',
    updated_at = NOW()
FROM _open_palm_pair p
WHERE d.id = p.dup_id
  AND d.deleted_at IS NULL;

-- ── 6. Flag the squat cluster for a human ────────────────────────────────
-- Stay live: the source cannot prove they are the same row, and 297/298 set
-- the rule that wording alone never merges an exercise.

UPDATE exercises
SET verification_status = 'duplicate_review',
    updated_at = NOW()
WHERE organization_id IS NULL
  AND deleted_at IS NULL
  AND archived_at IS NULL
  AND slug IN ('barbell-full-squat', 'olympic-squat')
  AND verification_status IS DISTINCT FROM 'duplicate_review';

DROP TABLE _open_palm_pair;
