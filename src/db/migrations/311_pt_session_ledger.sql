-- ============================================================
-- 311_pt_session_ledger.sql
-- PT catalogue -> term/enrolment -> append-only session ledger.
--
-- Additive only. No historical row is rewritten and no existing
-- balance is granted, consumed, or converted. A term snapshots what
-- the client bought; pt_session_ledger is the single authoritative
-- credit history for ledger-managed clients. Manual credits live in
-- the same ledger with term_id IS NULL and are never auto-consumed.
-- automation_outbox carries post-COMMIT automation events without
-- coupling automation delivery to the business transaction.
--
-- Rollback (manual): drop automation_outbox and pt_session_ledger
-- before pt_terms; drop pt_balance_policies; remove the added
-- session_balance_consumptions and payment_orders columns. No
-- legacy balance is touched by this migration.
-- ============================================================

CREATE EXTENSION IF NOT EXISTS btree_gist;

-- ── Payment order entitlement snapshot ─────────────────────────
ALTER TABLE payment_orders
  ADD COLUMN IF NOT EXISTS entitlement_mode TEXT,
  ADD COLUMN IF NOT EXISTS package_id TEXT,
  ADD COLUMN IF NOT EXISTS session_count INT,
  ADD COLUMN IF NOT EXISTS duration_days INT,
  ADD COLUMN IF NOT EXISTS sessions_per_week INT,
  ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'INR';

DO $$ BEGIN
  ALTER TABLE payment_orders
    ADD CONSTRAINT payment_orders_entitlement_mode_check
    CHECK (entitlement_mode IS NULL OR entitlement_mode IN ('catalogue','custom','legacy','balance'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE payment_orders
    ADD CONSTRAINT payment_orders_session_count_check
    CHECK (session_count IS NULL OR session_count > 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE payment_orders
    ADD CONSTRAINT payment_orders_duration_days_check
    CHECK (duration_days IS NULL OR duration_days > 0);
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE payment_orders
    ADD CONSTRAINT payment_orders_sessions_per_week_check
    CHECK (sessions_per_week IS NULL OR (sessions_per_week >= 1 AND sessions_per_week <= 7));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE payment_orders
    ADD CONSTRAINT payment_orders_currency_check
    CHECK (currency ~ '^[A-Z]{3}$');
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- ── Studio credit policy (D1/D5/D6) ────────────────────────────
CREATE TABLE IF NOT EXISTS pt_balance_policies (
  organization_id              UUID PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  carry_forward_mode           TEXT NOT NULL DEFAULT 'none'
    CHECK (carry_forward_mode IN ('none','capped','full')),
  carry_forward_cap_sessions   INT CHECK (carry_forward_cap_sessions IS NULL OR carry_forward_cap_sessions >= 0),
  grace_period_days            INT NOT NULL DEFAULT 0 CHECK (grace_period_days >= 0),
  booking_reservations_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  no_show_consumption_enabled  BOOLEAN NOT NULL DEFAULT FALSE,
  pause_extends_validity       BOOLEAN NOT NULL DEFAULT FALSE,
  created_at                   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT pt_balance_policies_capped_needs_limit
    CHECK (carry_forward_mode <> 'capped' OR carry_forward_cap_sessions IS NOT NULL)
);

ALTER TABLE pt_balance_policies ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON pt_balance_policies FROM anon, authenticated;
DROP POLICY IF EXISTS deny_all_direct_access ON pt_balance_policies;
CREATE POLICY deny_all_direct_access ON pt_balance_policies
  FOR ALL USING (false) WITH CHECK (false);
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON pt_balance_policies FOR ALL TO app_tenant
    USING (organization_id::text = current_setting('app.org_id', true))
    WITH CHECK (organization_id::text = current_setting('app.org_id', true));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON pt_balance_policies TO app_tenant;

-- ── Purchased term: immutable entitlement snapshot ─────────────
-- Composite tenant FKs below need a unique key on (id, organization_id);
-- id is already the primary key, so this is purely a referential index.
CREATE UNIQUE INDEX IF NOT EXISTS pt_clients_id_org_uniq
  ON pt_clients (id, organization_id);

CREATE TABLE IF NOT EXISTS pt_terms (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id    UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  client_id          TEXT NOT NULL,
  source             TEXT NOT NULL
    CHECK (source IN ('enrollment','renewal','upi_membership','upi_renewal','manual','migration')),
  idempotency_key    TEXT NOT NULL,
  payment_order_id   UUID REFERENCES payment_orders(id) ON DELETE SET NULL,
  package_id         TEXT,
  package_name       TEXT NOT NULL,
  catalogue_mode     BOOLEAN NOT NULL DEFAULT FALSE,
  session_count      INT NOT NULL CHECK (session_count >= 0),
  duration_days      INT NOT NULL CHECK (duration_days > 0),
  sessions_per_week  INT CHECK (sessions_per_week IS NULL OR (sessions_per_week >= 1 AND sessions_per_week <= 7)),
  duration_months    INT CHECK (duration_months IS NULL OR duration_months > 0),
  base_amount        NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (base_amount >= 0),
  discount           NUMERIC(12,2) NOT NULL DEFAULT 0 CHECK (discount >= 0),
  final_amount       NUMERIC(12,2) NOT NULL CHECK (final_amount >= 0),
  currency           TEXT NOT NULL DEFAULT 'INR' CHECK (currency ~ '^[A-Z]{3}$'),
  valid_from         DATE NOT NULL,
  valid_until        DATE NOT NULL,
  status             TEXT NOT NULL DEFAULT 'scheduled'
    CHECK (status IN ('scheduled','active','paused','expired','cancelled')),
  activated_at       TIMESTAMPTZ,
  expired_at         TIMESTAMPTZ,
  paused_at          TIMESTAMPTZ,
  pause_extended_days INT NOT NULL DEFAULT 0 CHECK (pause_extended_days >= 0),
  cancelled_at       TIMESTAMPTZ,
  created_by         TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT pt_terms_check CHECK (valid_until >= valid_from),
  CONSTRAINT pt_terms_client_fk
    FOREIGN KEY (client_id, organization_id) REFERENCES pt_clients(id, organization_id) ON DELETE CASCADE,
  CONSTRAINT pt_terms_id_org_client_unique UNIQUE (id, organization_id, client_id),
  CONSTRAINT pt_terms_org_idem_unique UNIQUE (organization_id, idempotency_key),
  CONSTRAINT pt_terms_no_overlap EXCLUDE USING gist (
    organization_id WITH =,
    client_id WITH =,
    daterange(valid_from, valid_until, '[]') WITH &&
  ) WHERE (status IN ('scheduled','active','paused'))
);

CREATE INDEX IF NOT EXISTS pt_terms_client_status
  ON pt_terms (organization_id, client_id, status, valid_from, valid_until);

CREATE OR REPLACE FUNCTION pt_terms_snapshot_immutable()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF NEW.organization_id IS DISTINCT FROM OLD.organization_id
     OR NEW.client_id IS DISTINCT FROM OLD.client_id
     OR NEW.source IS DISTINCT FROM OLD.source
     OR NEW.idempotency_key IS DISTINCT FROM OLD.idempotency_key
     OR (NEW.payment_order_id IS DISTINCT FROM OLD.payment_order_id
         AND NOT (NEW.payment_order_id IS NULL AND pg_trigger_depth() > 1))
     OR NEW.package_id IS DISTINCT FROM OLD.package_id
     OR NEW.package_name IS DISTINCT FROM OLD.package_name
     OR NEW.catalogue_mode IS DISTINCT FROM OLD.catalogue_mode
     OR NEW.session_count IS DISTINCT FROM OLD.session_count
     OR NEW.duration_days IS DISTINCT FROM OLD.duration_days
     OR NEW.sessions_per_week IS DISTINCT FROM OLD.sessions_per_week
     OR NEW.duration_months IS DISTINCT FROM OLD.duration_months
     OR NEW.base_amount IS DISTINCT FROM OLD.base_amount
     OR NEW.discount IS DISTINCT FROM OLD.discount
     OR NEW.final_amount IS DISTINCT FROM OLD.final_amount
     OR NEW.currency IS DISTINCT FROM OLD.currency
     OR NEW.valid_from IS DISTINCT FROM OLD.valid_from THEN
    RAISE EXCEPTION 'pt_terms entitlement snapshot is immutable' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS trg_pt_terms_snapshot_immutable ON pt_terms;
CREATE TRIGGER trg_pt_terms_snapshot_immutable
  BEFORE DELETE OR UPDATE ON pt_terms
  FOR EACH ROW EXECUTE FUNCTION pt_terms_snapshot_immutable();

ALTER TABLE pt_terms ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON pt_terms FROM anon, authenticated;
DROP POLICY IF EXISTS deny_all_direct_access ON pt_terms;
CREATE POLICY deny_all_direct_access ON pt_terms
  FOR ALL USING (false) WITH CHECK (false);
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON pt_terms FOR ALL TO app_tenant
    USING (
      organization_id::text = current_setting('app.org_id', true)
      AND EXISTS (
        SELECT 1 FROM pt_clients c
         WHERE c.id = pt_terms.client_id
           AND c.organization_id = pt_terms.organization_id
           AND c.organization_id::text = current_setting('app.org_id', true)
      )
    )
    WITH CHECK (
      organization_id::text = current_setting('app.org_id', true)
      AND EXISTS (
        SELECT 1 FROM pt_clients c
         WHERE c.id = pt_terms.client_id
           AND c.organization_id = pt_terms.organization_id
           AND c.organization_id::text = current_setting('app.org_id', true)
      )
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON pt_terms TO app_tenant;

-- ── Append-only session ledger ─────────────────────────────────
CREATE TABLE IF NOT EXISTS pt_session_ledger (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id    UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  client_id          TEXT NOT NULL,
  term_id            UUID,
  entry_type         TEXT NOT NULL
    CHECK (entry_type IN ('grant','carry_forward','consumption','manual_credit','manual_use','adjustment','reversal')),
  quantity           INT NOT NULL CHECK (quantity <> 0),
  source_type        TEXT
    CHECK (source_type IS NULL OR source_type IN (
      'pt_session','workout_session','enrollment','renewal','upi_membership',
      'upi_renewal','manual','adjustment','reversal','term','migration')),
  source_id          TEXT,
  idempotency_key    TEXT NOT NULL,
  valid_until        DATE,
  reverses_ledger_id UUID REFERENCES pt_session_ledger(id) ON DELETE RESTRICT,
  note               TEXT,
  created_by         TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT pt_session_ledger_client_fk
    FOREIGN KEY (client_id, organization_id) REFERENCES pt_clients(id, organization_id) ON DELETE CASCADE,
  CONSTRAINT pt_session_ledger_term_fk
    FOREIGN KEY (term_id, organization_id, client_id) REFERENCES pt_terms(id, organization_id, client_id) ON DELETE CASCADE,
  CONSTRAINT pt_session_ledger_id_org_client_unique UNIQUE (id, organization_id, client_id),
  CONSTRAINT pt_session_ledger_org_idem_unique UNIQUE (organization_id, idempotency_key),
  CONSTRAINT pt_session_ledger_sign_check CHECK (
    (entry_type IN ('grant','carry_forward','manual_credit') AND quantity > 0)
    OR (entry_type IN ('consumption','manual_use') AND quantity < 0)
    OR (entry_type IN ('adjustment','reversal') AND quantity <> 0)
  ),
  CONSTRAINT pt_session_ledger_reversal_shape_check
    CHECK ((entry_type = 'reversal') = (reverses_ledger_id IS NOT NULL)),
  CONSTRAINT pt_session_ledger_term_shape_check CHECK (
    (entry_type IN ('grant','carry_forward','consumption') AND term_id IS NOT NULL)
    OR (entry_type IN ('manual_credit','manual_use') AND term_id IS NULL)
    OR (entry_type IN ('adjustment','reversal'))
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS pt_session_ledger_source_consumption_unique
  ON pt_session_ledger (organization_id, source_type, source_id)
  WHERE entry_type = 'consumption' AND source_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS pt_session_ledger_one_reversal
  ON pt_session_ledger (reverses_ledger_id)
  WHERE reverses_ledger_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS pt_session_ledger_balance_idx
  ON pt_session_ledger (organization_id, client_id, term_id, created_at);

CREATE INDEX IF NOT EXISTS pt_session_ledger_client_created
  ON pt_session_ledger (organization_id, client_id, created_at DESC);

CREATE OR REPLACE FUNCTION pt_session_ledger_immutable()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  -- FK cascades (owner-only: hard-deleting a client/term) are the sole
  -- delete path. App tenants hold no DELETE grant and direct deletes fail.
  IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1 THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'pt_session_ledger is append-only (attempted %)', TG_OP
    USING ERRCODE = '55000';
END $$;

DROP TRIGGER IF EXISTS trg_pt_session_ledger_immutable ON pt_session_ledger;
CREATE TRIGGER trg_pt_session_ledger_immutable
  BEFORE DELETE OR UPDATE ON pt_session_ledger
  FOR EACH ROW EXECUTE FUNCTION pt_session_ledger_immutable();

ALTER TABLE pt_session_ledger ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON pt_session_ledger FROM anon, authenticated;
DROP POLICY IF EXISTS deny_all_direct_access ON pt_session_ledger;
CREATE POLICY deny_all_direct_access ON pt_session_ledger
  FOR ALL USING (false) WITH CHECK (false);
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON pt_session_ledger FOR ALL TO app_tenant
    USING (
      organization_id::text = current_setting('app.org_id', true)
      AND EXISTS (
        SELECT 1 FROM pt_clients c
         WHERE c.id = pt_session_ledger.client_id
           AND c.organization_id = pt_session_ledger.organization_id
           AND c.organization_id::text = current_setting('app.org_id', true)
      )
      AND (
        term_id IS NULL
        OR EXISTS (
          SELECT 1 FROM pt_terms t
           WHERE t.id = pt_session_ledger.term_id
             AND t.organization_id = pt_session_ledger.organization_id
             AND t.client_id = pt_session_ledger.client_id
        )
      )
    )
    WITH CHECK (
      organization_id::text = current_setting('app.org_id', true)
      AND EXISTS (
        SELECT 1 FROM pt_clients c
         WHERE c.id = pt_session_ledger.client_id
           AND c.organization_id = pt_session_ledger.organization_id
           AND c.organization_id::text = current_setting('app.org_id', true)
      )
      AND (
        term_id IS NULL
        OR EXISTS (
          SELECT 1 FROM pt_terms t
           WHERE t.id = pt_session_ledger.term_id
             AND t.organization_id = pt_session_ledger.organization_id
             AND t.client_id = pt_session_ledger.client_id
        )
      )
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON pt_session_ledger TO app_tenant;

-- ── Reservation / consumption bookkeeping on the existing ledger ─
ALTER TABLE session_balance_consumptions
  ADD COLUMN IF NOT EXISTS term_id UUID,
  ADD COLUMN IF NOT EXISTS ledger_id UUID,
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'consumed',
  ADD COLUMN IF NOT EXISTS reserved_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS released_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reversed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reversal_ledger_id UUID;

DO $$ BEGIN
  ALTER TABLE session_balance_consumptions
    ADD CONSTRAINT session_balance_consumptions_status_check
    CHECK (status IN ('reserved','consumed','released','reversed'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE session_balance_consumptions
    ADD CONSTRAINT session_balance_consumptions_ledger_state_check
    CHECK (
      (status IN ('reserved','released') AND ledger_id IS NULL)
      OR status = 'consumed'
      OR (status = 'reversed' AND ledger_id IS NOT NULL AND reversal_ledger_id IS NOT NULL)
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE session_balance_consumptions
    ADD CONSTRAINT session_balance_consumptions_term_fk
    FOREIGN KEY (term_id, organization_id, client_id)
    REFERENCES pt_terms(id, organization_id, client_id) ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE session_balance_consumptions
    ADD CONSTRAINT session_balance_consumptions_ledger_fk
    FOREIGN KEY (ledger_id, organization_id, client_id)
    REFERENCES pt_session_ledger(id, organization_id, client_id) ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DO $$ BEGIN
  ALTER TABLE session_balance_consumptions
    ADD CONSTRAINT session_balance_consumptions_reversal_ledger_fk
    FOREIGN KEY (reversal_ledger_id, organization_id, client_id)
    REFERENCES pt_session_ledger(id, organization_id, client_id) ON DELETE CASCADE;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

DROP POLICY IF EXISTS tenant_isolation ON session_balance_consumptions;
CREATE POLICY tenant_isolation ON session_balance_consumptions FOR ALL TO app_tenant
  USING (
    organization_id::text = current_setting('app.org_id', true)
    AND EXISTS (
      SELECT 1 FROM pt_clients c
       WHERE c.id = session_balance_consumptions.client_id
         AND c.organization_id = session_balance_consumptions.organization_id
         AND c.organization_id::text = current_setting('app.org_id', true)
    )
    AND (
      term_id IS NULL
      OR EXISTS (
        SELECT 1 FROM pt_terms t
         WHERE t.id = session_balance_consumptions.term_id
           AND t.organization_id = session_balance_consumptions.organization_id
           AND t.client_id = session_balance_consumptions.client_id
      )
    )
  )
  WITH CHECK (
    organization_id::text = current_setting('app.org_id', true)
    AND EXISTS (
      SELECT 1 FROM pt_clients c
       WHERE c.id = session_balance_consumptions.client_id
         AND c.organization_id = session_balance_consumptions.organization_id
         AND c.organization_id::text = current_setting('app.org_id', true)
    )
    AND (
      term_id IS NULL
      OR EXISTS (
        SELECT 1 FROM pt_terms t
         WHERE t.id = session_balance_consumptions.term_id
           AND t.organization_id = session_balance_consumptions.organization_id
           AND t.client_id = session_balance_consumptions.client_id
      )
    )
  );

-- ── Durable automation outbox ──────────────────────────────────
CREATE TABLE IF NOT EXISTS automation_outbox (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  client_id       TEXT,
  event           TEXT NOT NULL,
  event_key       TEXT NOT NULL,
  payload         JSONB NOT NULL DEFAULT '{}'::jsonb,
  status          TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending','dispatched','failed')),
  attempts        INT NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  dispatched_at   TIMESTAMPTZ,
  CONSTRAINT automation_outbox_client_fk
    FOREIGN KEY (client_id, organization_id) REFERENCES pt_clients(id, organization_id) ON DELETE CASCADE,
  CONSTRAINT automation_outbox_dedupe UNIQUE (organization_id, event, event_key)
);

CREATE INDEX IF NOT EXISTS automation_outbox_pending
  ON automation_outbox (organization_id, created_at) WHERE status = 'pending';

ALTER TABLE automation_outbox ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON automation_outbox FROM anon, authenticated;
DROP POLICY IF EXISTS deny_all_direct_access ON automation_outbox;
CREATE POLICY deny_all_direct_access ON automation_outbox
  FOR ALL USING (false) WITH CHECK (false);
DO $$ BEGIN
  CREATE POLICY tenant_isolation ON automation_outbox FOR ALL TO app_tenant
    USING (
      organization_id::text = current_setting('app.org_id', true)
      AND (
        client_id IS NULL
        OR EXISTS (
          SELECT 1 FROM pt_clients c
           WHERE c.id = automation_outbox.client_id
             AND c.organization_id = automation_outbox.organization_id
             AND c.organization_id::text = current_setting('app.org_id', true)
        )
      )
    )
    WITH CHECK (
      organization_id::text = current_setting('app.org_id', true)
      AND (
        client_id IS NULL
        OR EXISTS (
          SELECT 1 FROM pt_clients c
           WHERE c.id = automation_outbox.client_id
             AND c.organization_id = automation_outbox.organization_id
             AND c.organization_id::text = current_setting('app.org_id', true)
        )
      )
    );
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
GRANT SELECT, INSERT, UPDATE, DELETE ON automation_outbox TO app_tenant;

COMMENT ON TABLE pt_terms IS 'Purchased PT term: immutable entitlement snapshot plus lifecycle dates/status.';
COMMENT ON TABLE pt_session_ledger IS 'Append-only authoritative PT credit ledger. term_id NULL = manual credits.';
COMMENT ON TABLE automation_outbox IS 'Durable transactional outbox drained after COMMIT; never written by legacy backfills.';
