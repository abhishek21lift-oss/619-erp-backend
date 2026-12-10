-- 309_command_center_settings.sql
--
-- Two additions to the Command Center:
--
--   1. A requester can pull back their own pending approval. Without this the
--      only exits were "denied" or waiting 15 minutes for expiry, so a mistyped
--      press left a live request in front of the other operator.
--   2. One platform-only settings row for operator-tunable behaviour: the
--      outbound alert webhook and the host thresholds. Kept as a single row
--      (id = TRUE) because these are deployment settings, not per-studio ones.
--
-- Platform-only, same shape as platform_command_approvals: RLS forced with no
-- permissive policy, tenant roles revoked. No organization_id on purpose.

-- Rollback (manual; there is no down migration). Run only if this release is
-- reverted, and revert the frontend first — its Delivery panel reads the new
-- columns and the `cancelled` status:
--   BEGIN;
--   DROP TABLE IF EXISTS platform_command_center_settings;
--   ALTER TABLE platform_command_approvals
--     DROP CONSTRAINT IF EXISTS platform_command_approvals_status_check;
--   ALTER TABLE platform_command_approvals
--     ADD CONSTRAINT platform_command_approvals_status_check
--     CHECK (status IN ('pending','approved','denied','expired','consumed'));
--   DELETE FROM _migrations WHERE filename = '309_command_center_settings.sql';
--   COMMIT;
-- Data caveat: a schema rollback loses the settings row (webhook, contact
-- numbers, thresholds) and any approval row in the new `cancelled` state.

ALTER TABLE platform_command_approvals
  DROP CONSTRAINT IF EXISTS platform_command_approvals_status_check;

ALTER TABLE platform_command_approvals
  ADD CONSTRAINT platform_command_approvals_status_check
  CHECK (status IN ('pending','approved','denied','expired','consumed','cancelled'));

CREATE TABLE IF NOT EXISTS platform_command_center_settings (
  id                BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
  -- Slack incoming webhook or any receiver that accepts {"text": "..."}.
  -- NULL/empty = no webhook channel. The value is a credential: never logged,
  -- never returned in the audit trail.
  alert_webhook_url TEXT,
  -- E.164 numbers that receive the same alert by SMS / WhatsApp. Empty = the
  -- channel is off. These are operator contact numbers, so they are personal
  -- data: never logged, never copied into the audit trail (counts only).
  alert_sms_numbers      TEXT[] NOT NULL DEFAULT '{}',
  alert_whatsapp_numbers TEXT[] NOT NULL DEFAULT '{}',
  -- Partial overrides of the host collector's defaults. The application merges
  -- this over DEFAULT_HOST_THRESHOLDS, so an empty object means "defaults".
  host_thresholds   JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_by        TEXT REFERENCES users(id) ON DELETE SET NULL,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO platform_command_center_settings (id)
VALUES (TRUE)
ON CONFLICT (id) DO NOTHING;

ALTER TABLE platform_command_center_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_command_center_settings FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_tenant') THEN
    EXECUTE 'REVOKE ALL ON public.platform_command_center_settings FROM app_tenant';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON public.platform_command_center_settings FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON public.platform_command_center_settings FROM authenticated';
  END IF;
END $$;

COMMENT ON TABLE platform_command_center_settings IS
  'Operator-tunable Command Center settings (alert webhook, host thresholds). Platform plane only.';
