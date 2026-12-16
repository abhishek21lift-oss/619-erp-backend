-- ============================================================
-- 310_session_balance_term.sql
-- Bind the term-managed session balance to the PT term and make
-- automatic consumption idempotent per completed session.
--
-- One `term_managed` row per client/studio is kept in sync with the
-- active PT term (grant = duration_months × 4 × sessions_per_week).
-- Manual session packages keep their own rows and are never touched
-- by term sync or automatic consumption.
--
-- Additive; no data rewrite. Existing rows default to term_managed = FALSE.
-- Rollback (manual): drop session_balance_consumptions, drop the partial
-- indexes and term_managed column, and recreate the old UNIQUE constraint.
-- ============================================================

ALTER TABLE session_balance
  ADD COLUMN IF NOT EXISTS term_managed BOOLEAN NOT NULL DEFAULT FALSE;

-- The old full unique constraint prevented a term-managed row from sharing a
-- package name with a manual balance. Keep the same rule for manual rows and
-- give the term-managed row its own one-per-client rule.
ALTER TABLE session_balance
  DROP CONSTRAINT IF EXISTS session_balance_client_id_package_name_key;

CREATE UNIQUE INDEX IF NOT EXISTS session_balance_manual_client_package
  ON session_balance (client_id, package_name)
  WHERE term_managed = FALSE;

CREATE UNIQUE INDEX IF NOT EXISTS session_balance_term_managed_client
  ON session_balance (organization_id, client_id)
  WHERE term_managed;

CREATE TABLE IF NOT EXISTS session_balance_consumptions (
  id              TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  organization_id UUID NOT NULL,
  client_id       TEXT NOT NULL,
  source_type     TEXT NOT NULL CHECK (source_type IN ('pt_session','workout_session')),
  source_id       TEXT NOT NULL,
  consumed_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT session_balance_consumptions_source_unique
    UNIQUE (organization_id, source_type, source_id)
);

CREATE INDEX IF NOT EXISTS session_balance_consumptions_client
  ON session_balance_consumptions (organization_id, client_id, consumed_at DESC);

ALTER TABLE session_balance_consumptions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON session_balance_consumptions FROM anon, authenticated;
DROP POLICY IF EXISTS deny_all_direct_access ON session_balance_consumptions;
CREATE POLICY deny_all_direct_access ON session_balance_consumptions
  FOR ALL USING (false) WITH CHECK (false);
DROP POLICY IF EXISTS tenant_isolation ON session_balance_consumptions;
CREATE POLICY tenant_isolation ON session_balance_consumptions FOR ALL TO app_tenant
  USING (organization_id::text = current_setting('app.org_id', true))
  WITH CHECK (organization_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON session_balance_consumptions TO app_tenant;

COMMENT ON COLUMN session_balance.term_managed IS
  'TRUE for the single balance derived from (and bound to) the client''s PT term. Manual packages stay FALSE.';
COMMENT ON TABLE session_balance_consumptions IS
  'Idempotency ledger: one row per completed PT/workout session that claimed a session-balance use.';
