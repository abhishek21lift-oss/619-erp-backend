-- ============================================================
-- 316_users_created_at_index.sql
--
-- The platform user directory pages in created_at DESC order
-- (modules/platform/super-admin/users.js). Additive and idempotent;
-- the users table is small today, so the index builds in milliseconds.
-- ============================================================

CREATE INDEX IF NOT EXISTS idx_users_created_at ON users (created_at DESC);
