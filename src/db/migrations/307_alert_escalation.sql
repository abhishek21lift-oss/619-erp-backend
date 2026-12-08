-- 307_alert_escalation.sql
--
-- Time-based escalation for alerts nobody acknowledges. The option to elevate
-- severity and re-announce on a timer is deliberately capped in the
-- application (3 attempts); these columns make the state durable across
-- processes and restarts. A collector-driven severity bump is not an attempt.
--
-- Additive and idempotent.

ALTER TABLE system_alerts
  ADD COLUMN IF NOT EXISTS escalation_attempts INTEGER NOT NULL DEFAULT 0
  CHECK (escalation_attempts >= 0);

ALTER TABLE system_alerts
  ADD COLUMN IF NOT EXISTS last_escalated_at TIMESTAMPTZ;
