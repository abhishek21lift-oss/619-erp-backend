-- 303 — Lifestyle Assessment gains the two K11-adjacent mental-health facts.
-- Additive only: existing rows read NULL, no score changes.

ALTER TABLE pt_lifestyle_assessments
  ADD COLUMN IF NOT EXISTS mental_health_perception SMALLINT
    CHECK (mental_health_perception IS NULL OR mental_health_perception BETWEEN 1 AND 10),
  ADD COLUMN IF NOT EXISTS stress_management_techniques TEXT[];

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'pt_lifestyle_assessments_stress_techniques_check'
      AND conrelid = 'pt_lifestyle_assessments'::regclass
  ) THEN
    ALTER TABLE pt_lifestyle_assessments
      ADD CONSTRAINT pt_lifestyle_assessments_stress_techniques_check
      CHECK (
        stress_management_techniques IS NULL
        OR (
          stress_management_techniques <@ ARRAY[
            'exercise','meditation','breathing','social_support','journaling','therapy',
            'hobbies','spirituality','medication','nature','none','other'
          ]::text[]
          -- `none` is exclusive; enforced here as well as in Zod and the UI.
          AND NOT ('none' = ANY(stress_management_techniques) AND array_length(stress_management_techniques, 1) > 1)
        )
      );
  END IF;
END $$;

COMMENT ON COLUMN pt_lifestyle_assessments.mental_health_perception IS
  'Client self-rating 1–10. Optional; NULL means not asked.';
COMMENT ON COLUMN pt_lifestyle_assessments.stress_management_techniques IS
  'Subset of the 12 known technique keys; none is exclusive. Optional.';
