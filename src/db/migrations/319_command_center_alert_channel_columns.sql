-- ============================================================
-- 319_command_center_alert_channel_columns.sql
--
-- Repair databases where 309_command_center_settings.sql was recorded as
-- applied before its SMS/WhatsApp columns were added to the file in place.
-- migrate.js skips applied filenames, so production has the 309 table without
-- alert_sms_numbers / alert_whatsapp_numbers; every settings read fails with
-- undefined_column (42703) and breaks Command Center settings pages.
--
-- Additive and idempotent: fresh installs already have both from 309, existing
-- ones get the columns with the same defaults. Rollback (manual):
--   ALTER TABLE platform_command_center_settings
--     DROP COLUMN IF EXISTS alert_sms_numbers,
--     DROP COLUMN IF EXISTS alert_whatsapp_numbers;
--   DELETE FROM _migrations WHERE filename = '319_command_center_alert_channel_columns.sql';
-- ============================================================

ALTER TABLE platform_command_center_settings
  ADD COLUMN IF NOT EXISTS alert_sms_numbers TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS alert_whatsapp_numbers TEXT[] NOT NULL DEFAULT '{}';
