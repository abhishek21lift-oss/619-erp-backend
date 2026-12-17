-- ============================================================
-- 314_pt_term_extensions.sql
-- Extend a PT term by calendar days when the studio was closed.
--
-- A term is a window, not a count: closing the gym for 15 days does not
-- remove the sessions the term granted, it removes the days in which they
-- could be used. These two tables record that time given back.
--
--   pt_gym_closures     one row per studio closure (dates + reason)
--   pt_term_extensions  one row per client whose term was extended, from
--                       a manual per-client action or a closure
--
-- Additive; no data rewrite. Rollback (manual): drop pt_term_extensions,
-- then pt_gym_closures.
-- ============================================================

CREATE TABLE IF NOT EXISTS pt_gym_closures (
  id              TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  organization_id UUID NOT NULL,
  start_date      DATE NOT NULL,
  end_date        DATE NOT NULL,
  -- Inclusive, so a one-day closure is 1. Stored rather than computed on
  -- every read so the extension history cannot disagree with the dates.
  days            INTEGER GENERATED ALWAYS AS ((end_date - start_date) + 1) STORED,
  reason          TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT pt_gym_closures_range CHECK (end_date >= start_date),
  -- The same closure cannot be applied twice. A double-tapped Apply and a
  -- retried request hit this constraint instead of extending every client
  -- a second time.
  CONSTRAINT pt_gym_closures_dates_unique UNIQUE (organization_id, start_date, end_date)
);

CREATE INDEX IF NOT EXISTS pt_gym_closures_org
  ON pt_gym_closures (organization_id, start_date DESC);

CREATE TABLE IF NOT EXISTS pt_term_extensions (
  id              TEXT PRIMARY KEY DEFAULT gen_random_uuid()::text,
  organization_id UUID NOT NULL,
  client_id       TEXT NOT NULL REFERENCES pt_clients(id) ON DELETE CASCADE,
  gym_closure_id  TEXT REFERENCES pt_gym_closures(id) ON DELETE SET NULL,
  days            INTEGER NOT NULL CHECK (days > 0),
  old_end_date    DATE NOT NULL,
  new_end_date    DATE NOT NULL,
  source          TEXT NOT NULL CHECK (source IN ('manual','gym_closure')),
  reason          TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS pt_term_extensions_client
  ON pt_term_extensions (organization_id, client_id, created_at DESC);

CREATE INDEX IF NOT EXISTS pt_term_extensions_closure
  ON pt_term_extensions (gym_closure_id)
  WHERE gym_closure_id IS NOT NULL;

ALTER TABLE pt_gym_closures ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON pt_gym_closures FROM anon, authenticated;
DROP POLICY IF EXISTS deny_all_direct_access ON pt_gym_closures;
CREATE POLICY deny_all_direct_access ON pt_gym_closures
  FOR ALL USING (false) WITH CHECK (false);
DROP POLICY IF EXISTS tenant_isolation ON pt_gym_closures;
CREATE POLICY tenant_isolation ON pt_gym_closures FOR ALL TO app_tenant
  USING (organization_id::text = current_setting('app.org_id', true))
  WITH CHECK (organization_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON pt_gym_closures TO app_tenant;

ALTER TABLE pt_term_extensions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON pt_term_extensions FROM anon, authenticated;
DROP POLICY IF EXISTS deny_all_direct_access ON pt_term_extensions;
CREATE POLICY deny_all_direct_access ON pt_term_extensions
  FOR ALL USING (false) WITH CHECK (false);
DROP POLICY IF EXISTS tenant_isolation ON pt_term_extensions;
CREATE POLICY tenant_isolation ON pt_term_extensions FOR ALL TO app_tenant
  USING (organization_id::text = current_setting('app.org_id', true))
  WITH CHECK (organization_id::text = current_setting('app.org_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON pt_term_extensions TO app_tenant;

COMMENT ON TABLE pt_gym_closures IS
  'Studio closures whose days are given back to the PT terms they overlap.';
COMMENT ON TABLE pt_term_extensions IS
  'One row per PT term extension: manual or closure, days added and the end date before/after.';
