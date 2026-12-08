-- 306_storage_limits.sql
--
-- Per-studio object-storage allowance, resolved as:
--   1. organizations.storage_limit_mb (operator override)
--   2. subscription_plans.storage_limit_mb (plan default)
--   3. NULL = unlimited
--
-- NULL is unlimited and 0 is zero bytes; the application must keep them apart.
-- All rows are seeded NULL, so nothing is blocked until an operator sets a
-- number — the same staged posture as AI quota enforcement.
--
-- Additive and idempotent.

ALTER TABLE subscription_plans ADD COLUMN IF NOT EXISTS storage_limit_mb INTEGER
  CHECK (storage_limit_mb IS NULL OR storage_limit_mb >= 0);

ALTER TABLE organizations ADD COLUMN IF NOT EXISTS storage_limit_mb INTEGER
  CHECK (storage_limit_mb IS NULL OR storage_limit_mb >= 0);
