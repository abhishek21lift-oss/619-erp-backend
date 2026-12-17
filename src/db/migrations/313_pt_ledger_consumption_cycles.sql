-- ============================================================
-- 313_pt_ledger_consumption_cycles.sql
-- Allow an explicitly reversed PT completion to be completed and charged
-- again (a fresh consumption cycle) while keeping per-cycle idempotency
-- keys and the session_balance_consumptions claim as the authority.
--
-- Idempotency is still enforced by:
--   * session_balance_consumptions (organization_id, source_type, source_id)
--   * pt_session_ledger idempotency_key (`consume:<type>:<id>` or
--     `consume:<type>:<id>:after:<reversal_id>` for a later cycle)
-- The old unique index forbade a second consumption row for one event even
-- after a reversal compensated the first.
--
-- Additive-compatible forward migration: replaces one partial unique index
-- with a non-unique lookup index; no rows are rewritten.
-- Rollback (manual): drop the non-unique index and recreate the old unique
-- index only after deduplicating any post-reversal consumption rows.
-- ============================================================

DROP INDEX IF EXISTS pt_session_ledger_source_consumption_unique;

CREATE INDEX IF NOT EXISTS pt_session_ledger_source_consumption_idx
  ON pt_session_ledger (organization_id, source_type, source_id)
  WHERE entry_type = 'consumption' AND source_id IS NOT NULL;
