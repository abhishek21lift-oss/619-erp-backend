-- 305_command_approvals.sql
-- Two-person approval for destructive Command Center commands.
--
-- A typed confirmation stops a click-through, not a single stolen session or a
-- reflex press at 2am. When the platform has two or more active operators, a
-- destructive command is requested by one and approved by another; only then
-- does the requester execute it. A solo deployment keeps the typed
-- confirmation and records that the action was not dual-controlled.
--
-- Platform-only: no organization_id, no tenant-facing writer. The console
-- reads and writes this over the owner connection, exactly like
-- platform_owners. RLS is enabled and forced with no permissive policy, so
-- app_tenant sees zero rows and writes none.
--
-- No backfill: there is nothing older to approve.

CREATE TABLE IF NOT EXISTS platform_command_approvals (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Allow-list command name, validated before insert and again before execute.
  command           TEXT NOT NULL,
  queue             TEXT,
  -- users.id is TEXT, not UUID.
  requested_by      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  requested_by_name TEXT,
  requested_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  status            TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','approved','denied','expired','consumed')),
  decided_by        TEXT REFERENCES users(id) ON DELETE SET NULL,
  decided_by_name   TEXT,
  decided_at        TIMESTAMPTZ,
  decision_note     TEXT,
  expires_at        TIMESTAMPTZ NOT NULL,
  consumed_at       TIMESTAMPTZ,
  -- Compact outcome written by the requester after execution. Never replayed.
  result            JSONB
);

CREATE INDEX IF NOT EXISTS platform_command_approvals_pending_idx
  ON platform_command_approvals (expires_at) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS platform_command_approvals_requester_idx
  ON platform_command_approvals (requested_by, requested_at DESC);

-- One live request per operator per command+queue. A double-click cannot queue
-- two approvals for the same press.
CREATE UNIQUE INDEX IF NOT EXISTS platform_command_approvals_one_pending_idx
  ON platform_command_approvals (requested_by, command, COALESCE(queue, ''))
  WHERE status = 'pending';

ALTER TABLE platform_command_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE platform_command_approvals FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_tenant') THEN
    EXECUTE 'REVOKE ALL ON public.platform_command_approvals FROM app_tenant';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON public.platform_command_approvals FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON public.platform_command_approvals FROM authenticated';
  END IF;
END $$;

COMMENT ON TABLE platform_command_approvals IS
  'Dual-control requests for destructive Command Center commands. Platform plane only.';
