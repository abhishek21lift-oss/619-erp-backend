-- ============================================================
-- 315_dual_ai_engine.sql
--
-- Dual AI engine architecture with an exclusive global switch.
--
-- Exactly one engine serves every new AI request at any moment:
--   openrouter  — the existing OpenRouter-compatible gateway path
--   opencode    — the official OpenCode SDK/server path
--
-- The switch and its version live in a singleton row. config_version is
-- the optimistic-concurrency token: a write must present the version it
-- read, and a stale write is refused rather than overwriting another
-- operator's change.
--
-- ai_engine_audit_log is append-only (a trigger rejects UPDATE/DELETE)
-- and records every accepted switch/config change with before/after.
-- ai_engine_model_cache stores the last discovered OpenCode catalogue so
-- the console can still show the last known models during an outage.
--
-- Additive and idempotent. Rollback (manual): drop the three tables and
-- the trigger function; existing AI tables are untouched.
-- ============================================================

CREATE TABLE IF NOT EXISTS ai_engine_settings (
  id                     BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
  active_engine          TEXT NOT NULL DEFAULT 'openrouter'
                         CHECK (active_engine IN ('openrouter', 'opencode')),
  config_version         INTEGER NOT NULL DEFAULT 1 CHECK (config_version >= 1),
  -- NULL = choose an eligible catalogue model automatically.
  opencode_model         TEXT CHECK (opencode_model IS NULL OR char_length(opencode_model) <= 200),
  -- Tool actions an operator explicitly allows. Default is empty (all denied);
  -- the API only accepts names from a fixed safe allowlist.
  opencode_allowed_tools JSONB NOT NULL DEFAULT '[]'::jsonb
                         CHECK (jsonb_typeof(opencode_allowed_tools) = 'array'),
  opencode_require_free  BOOLEAN NOT NULL DEFAULT TRUE,
  opencode_allow_paid    BOOLEAN NOT NULL DEFAULT FALSE,
  -- Operator attestation that the configured OpenCode provider's privacy and
  -- commercial-usage terms were reviewed before live client data is sent.
  -- Switching to opencode is refused until this is true.
  opencode_policy_ack    BOOLEAN NOT NULL DEFAULT FALSE,
  -- users.id is TEXT, not UUID (some accounts carry non-UUID ids; see 109).
  updated_by             TEXT,
  updated_by_name        TEXT,
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO ai_engine_settings (id) VALUES (TRUE) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS ai_engine_audit_log (
  id              BIGSERIAL PRIMARY KEY,
  action          TEXT NOT NULL
                  CHECK (action IN ('engine_switched', 'engine_config_updated')),
  previous_engine TEXT NOT NULL
                  CHECK (previous_engine IN ('openrouter', 'opencode')),
  new_engine      TEXT NOT NULL
                  CHECK (new_engine IN ('openrouter', 'opencode')),
  config_version  INTEGER NOT NULL CHECK (config_version >= 1),
  old_config      JSONB,
  new_config      JSONB,
  -- Matches users.id TEXT; actor_id is req.user.id passed through.
  actor_id        TEXT,
  actor_name      TEXT,
  ip_address      TEXT,
  user_agent      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ai_engine_audit_log_created_idx
  ON ai_engine_audit_log (created_at DESC);

CREATE OR REPLACE FUNCTION ai_engine_audit_log_immutable()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'ai_engine_audit_log is append-only';
END
$$;

DROP TRIGGER IF EXISTS ai_engine_audit_log_no_mutate ON ai_engine_audit_log;
CREATE TRIGGER ai_engine_audit_log_no_mutate
  BEFORE UPDATE OR DELETE ON ai_engine_audit_log
  FOR EACH ROW EXECUTE FUNCTION ai_engine_audit_log_immutable();

CREATE TABLE IF NOT EXISTS ai_engine_model_cache (
  engine       TEXT NOT NULL CHECK (engine IN ('openrouter', 'opencode')),
  provider     TEXT NOT NULL,
  model_id     TEXT NOT NULL,
  name         TEXT,
  free         BOOLEAN NOT NULL DEFAULT FALSE,
  enabled      BOOLEAN NOT NULL DEFAULT TRUE,
  context_limit INTEGER,
  output_limit  INTEGER,
  capabilities JSONB,
  meta         JSONB,
  fetched_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (engine, provider, model_id)
);

CREATE INDEX IF NOT EXISTS ai_engine_model_cache_engine_idx
  ON ai_engine_model_cache (engine, fetched_at DESC);

-- Same convention as every other platform table: no direct PostgREST access.
ALTER TABLE ai_engine_settings ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ai_engine_settings FROM anon, authenticated;
DROP POLICY IF EXISTS deny_all_direct_access ON ai_engine_settings;
CREATE POLICY deny_all_direct_access ON ai_engine_settings
  FOR ALL USING (false) WITH CHECK (false);

ALTER TABLE ai_engine_audit_log ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ai_engine_audit_log FROM anon, authenticated;
DROP POLICY IF EXISTS deny_all_direct_access ON ai_engine_audit_log;
CREATE POLICY deny_all_direct_access ON ai_engine_audit_log
  FOR ALL USING (false) WITH CHECK (false);

ALTER TABLE ai_engine_model_cache ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ai_engine_model_cache FROM anon, authenticated;
DROP POLICY IF EXISTS deny_all_direct_access ON ai_engine_model_cache;
CREATE POLICY deny_all_direct_access ON ai_engine_model_cache
  FOR ALL USING (false) WITH CHECK (false);

COMMENT ON TABLE ai_engine_settings IS
  'Singleton exclusive AI engine switch plus OpenCode selection/policy settings.';
COMMENT ON TABLE ai_engine_audit_log IS
  'Immutable audit trail of AI engine switches and configuration changes.';
COMMENT ON TABLE ai_engine_model_cache IS
  'Last discovered engine model catalogue, for console display during outages.';
