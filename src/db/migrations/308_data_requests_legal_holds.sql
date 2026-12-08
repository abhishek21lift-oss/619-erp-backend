-- 308_data_requests_legal_holds.sql
-- DSAR (data subject access request) and legal hold, platform plane only.
--
-- A studio operator asks the platform to export or erase one member's data.
-- The request table records the ask and the outcome; the export itself is
-- produced on demand and never stored a second time. A legal hold freezes
-- erasure for a client or a whole studio.
--
-- Both tables are platform-only: no tenant-facing writer, RLS forced with no
-- permissive policy, grants revoked from app_tenant/anon/authenticated. Same
-- shape as migration 305.
--
-- No backfill: there is nothing older to request.

CREATE TABLE IF NOT EXISTS data_requests (
  id              TEXT PRIMARY KEY DEFAULT gen_random_uuid()::TEXT,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  -- NULL means a studio-wide request. Erasure requires a concrete client.
  pt_client_id    TEXT,
  type            TEXT NOT NULL CHECK (type IN ('export','erasure')),
  status          TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending','completed','rejected','failed')),
  requested_by    TEXT,
  requested_by_name TEXT,
  requested_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  reason          TEXT NOT NULL,
  decided_by      TEXT,
  decided_by_name TEXT,
  decided_at      TIMESTAMPTZ,
  completed_at    TIMESTAMPTZ,
  -- Export: counts and byte size only. Erasure: what was erased and retained.
  result          JSONB,
  error           TEXT
);

CREATE INDEX IF NOT EXISTS data_requests_org_idx
  ON data_requests (organization_id, requested_at DESC);
CREATE INDEX IF NOT EXISTS data_requests_pending_idx
  ON data_requests (requested_at) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS legal_holds (
  id              TEXT PRIMARY KEY DEFAULT gen_random_uuid()::TEXT,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  -- NULL means the hold covers the whole studio.
  pt_client_id    TEXT,
  reason          TEXT NOT NULL,
  placed_by       TEXT,
  placed_by_name  TEXT,
  placed_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  released_by     TEXT,
  released_by_name TEXT,
  released_at     TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS legal_holds_org_idx
  ON legal_holds (organization_id, placed_at DESC);
-- One active hold per scope. A studio-wide hold and a client hold can coexist:
-- they answer different questions.
CREATE UNIQUE INDEX IF NOT EXISTS legal_holds_one_active_idx
  ON legal_holds (organization_id, COALESCE(pt_client_id, ''))
  WHERE released_at IS NULL;

ALTER TABLE data_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE data_requests FORCE ROW LEVEL SECURITY;
ALTER TABLE legal_holds ENABLE ROW LEVEL SECURITY;
ALTER TABLE legal_holds FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_tenant') THEN
    EXECUTE 'REVOKE ALL ON public.data_requests FROM app_tenant';
    EXECUTE 'REVOKE ALL ON public.legal_holds FROM app_tenant';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON public.data_requests FROM anon';
    EXECUTE 'REVOKE ALL ON public.legal_holds FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON public.data_requests FROM authenticated';
    EXECUTE 'REVOKE ALL ON public.legal_holds FROM authenticated';
  END IF;
END $$;

COMMENT ON TABLE data_requests IS
  'DSAR export/erasure requests. Platform plane only; exports are generated on demand.';
COMMENT ON TABLE legal_holds IS
  'Active legal holds freeze erasure for a client or a whole studio. Platform plane only.';
