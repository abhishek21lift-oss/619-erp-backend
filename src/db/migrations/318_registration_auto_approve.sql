-- ============================================================
-- 318_registration_auto_approve.sql
--
-- Command Center toggle for self-serve studio signups. When
-- auto_approve_registrations is true, POST /api/registrations provisions the
-- studio immediately (the same path manual approval uses) instead of queueing
-- it for review. Default false keeps the existing manual gate.
--
-- Additive and idempotent. Rollback (manual):
--   ALTER TABLE platform_command_center_settings
--     DROP COLUMN IF EXISTS auto_approve_registrations;
--   DELETE FROM _migrations WHERE filename = '318_registration_auto_approve.sql';
-- ============================================================

ALTER TABLE platform_command_center_settings
  ADD COLUMN IF NOT EXISTS auto_approve_registrations BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON TABLE platform_command_center_settings IS
  'Operator-tunable Command Center settings (alert webhook, host thresholds, registration auto-approval). Platform plane only.';
