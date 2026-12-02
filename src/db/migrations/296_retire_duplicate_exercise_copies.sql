-- 296_retire_duplicate_exercise_copies.sql
-- Retire custom "(Copy)" duplicates of built-in exercises that nothing uses.
--
-- 288 retired the two no-space spellings (`Pullups`, `Pushups`). One duplicate
-- remained: `Ab Roller (Copy)`, created by the duplicate action in Abhishek PT
-- Studio before it asked for a name. 288 and 289 deliberately left it alone —
-- removing a studio's custom row from a library-wide migration needs the
-- owner's confirmation. That confirmation is on record (2026-12-02), and the
-- row has no plan, session, recent-use, favourite, training-max or relation
-- reference.
--
-- The condition is deliberately narrow:
--   · custom, live, owned by an organization
--   · named `<built-in> (Copy)` where the base name is a live built-in
--   · no plan, logged session, recent-use, favourite, training-max or
--     relation reference
--
-- Zero references is the safety line. A used copy is somebody's programme or
-- history, so it stays even when the name looks like debris. Soft-delete only,
-- so an old export can still resolve the id. Idempotent: the UPDATE matches
-- live rows only, so a second run changes nothing. migrate.js owns the
-- transaction.

UPDATE exercises e
SET deleted_at = NOW(),
    is_active = FALSE
WHERE e.deleted_at IS NULL
  AND e.is_custom
  AND e.organization_id IS NOT NULL
  AND lower(e.name) LIKE '% (copy)'
  AND EXISTS (
    SELECT 1
    FROM exercises b
    WHERE b.deleted_at IS NULL
      AND b.organization_id IS NULL
      AND lower(btrim(b.name)) = lower(btrim(left(e.name, length(e.name) - 7)))
  )
  AND NOT EXISTS (SELECT 1 FROM workout_exercises w WHERE w.exercise_id = e.id)
  AND NOT EXISTS (SELECT 1 FROM workout_session_exercises s WHERE s.exercise_id = e.id)
  AND NOT EXISTS (SELECT 1 FROM exercise_recent_usage r WHERE r.exercise_id = e.id)
  AND NOT EXISTS (SELECT 1 FROM exercise_favorites f WHERE f.exercise_id = e.id)
  AND NOT EXISTS (SELECT 1 FROM workout_training_maxes tm WHERE tm.exercise_id = e.id)
  AND NOT EXISTS (
    SELECT 1 FROM exercise_relations rel
    WHERE rel.exercise_id = e.id OR rel.related_exercise_id = e.id
  );
