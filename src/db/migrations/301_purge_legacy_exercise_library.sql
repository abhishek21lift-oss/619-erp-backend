-- 301_purge_legacy_exercise_library.sql
-- Keep only the 592-record Global Exercise Master in the shared library.
--
-- 300 imported the master but deliberately left every pre-master row alone.
-- 604 live shared rows are not part of the 592: the old one-row-per-source
-- dataset rows. They are `family IS NULL`, because 297/298/300 are the only
-- migrations that write `family` and every row they write belongs to the
-- master set.
--
-- Rows nothing points at are deleted. Rows a plan, session, archived
-- performance/PR, favourite, training max or relation still uses are archived
-- instead: `workout_exercises` and `archive.workout_template_exercises` are
-- ON DELETE RESTRICT, and deleting the rest would erase a trainer's programme
-- or a client's history. An archived row disappears from the library (the list
-- filters `archived_at`) and keeps every reference intact.
--
-- The pre-delete rows are copied to `archive.exercise_legacy_301_backup`, so a
-- physical row can be restored without a full database restore. Deleting a row
-- still cascades its aliases, muscle links, versions and recent-use rows; the
-- daily platform backup is the restore point for those.
--
-- Only shared rows are touched. A studio's custom row is never deleted,
-- archived or renamed. Idempotent: every statement matches live rows only.
-- migrate.js owns the transaction.

CREATE TABLE IF NOT EXISTS archive.exercise_legacy_301_backup
  (LIKE public.exercises);
CREATE UNIQUE INDEX IF NOT EXISTS exercise_legacy_301_backup_id
  ON archive.exercise_legacy_301_backup (id);

INSERT INTO archive.exercise_legacy_301_backup
SELECT e.*
FROM exercises e
WHERE e.organization_id IS NULL
  AND e.deleted_at IS NULL
  AND e.archived_at IS NULL
  AND e.family IS NULL
ON CONFLICT (id) DO NOTHING;

DELETE FROM exercises e
WHERE e.organization_id IS NULL
  AND e.deleted_at IS NULL
  AND e.archived_at IS NULL
  AND e.family IS NULL
  AND NOT EXISTS (SELECT 1 FROM workout_exercises w WHERE w.exercise_id = e.id)
  AND NOT EXISTS (SELECT 1 FROM archive.workout_template_exercises t WHERE t.exercise_id = e.id)
  AND NOT EXISTS (SELECT 1 FROM workout_session_exercises s WHERE s.exercise_id = e.id)
  AND NOT EXISTS (SELECT 1 FROM archive.exercise_performances p WHERE p.exercise_id = e.id)
  AND NOT EXISTS (SELECT 1 FROM archive.personal_records pr WHERE pr.exercise_id = e.id)
  AND NOT EXISTS (SELECT 1 FROM workout_training_maxes tm WHERE tm.exercise_id = e.id)
  AND NOT EXISTS (SELECT 1 FROM exercise_favorites f WHERE f.exercise_id = e.id)
  AND NOT EXISTS (SELECT 1 FROM exercise_relations r
                  WHERE r.exercise_id = e.id OR r.related_exercise_id = e.id);

UPDATE exercises e
SET archived_at = NOW(),
    is_active = FALSE,
    updated_at = NOW()
WHERE e.organization_id IS NULL
  AND e.deleted_at IS NULL
  AND e.archived_at IS NULL
  AND e.family IS NULL;
