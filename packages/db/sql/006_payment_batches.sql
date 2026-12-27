-- 006_payment_batches.sql
-- PostgreSQL 17 Immutable Payment Batches Ledger with FORCE ROW LEVEL SECURITY
--
-- Security & Bitemporal Invariants:
-- 1. Idempotent: safe for fresh Docker initdb AND repeated `pnpm db:migrate` runs.
-- 2. Append-only immutability: `app_runtime` receives SELECT, INSERT ONLY
--    (zero UPDATE, zero DELETE) on `payment_batches` and `payment_batch_items`.
-- 3. FORCE ROW LEVEL SECURITY bound to (app_current_tenant_id(), app_current_legal_entity_id())
--    on both ledger tables.
-- 4. Tenant-bound composite foreign keys prevent cross-tenant/cross-entity references
--    to legal_entities, payment_batches, obligations, decisions, and assessments.

CREATE TABLE IF NOT EXISTS payment_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  legal_entity_id uuid NOT NULL,
  idempotency_key text,
  bank_format text NOT NULL,
  row_count integer NOT NULL CHECK (row_count > 0),
  total_amount_clp bigint NOT NULL CHECK (total_amount_clp > 0),
  csv_sha256 text NOT NULL,
  exported_by_user_id text NOT NULL,
  exported_by_email text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, legal_entity_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES legal_entities(tenant_id, id)
);

CREATE TABLE IF NOT EXISTS payment_batch_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  legal_entity_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  obligation_id uuid NOT NULL,
  decision_id uuid NOT NULL,
  assessment_id uuid NOT NULL,
  gross_amount_clp bigint NOT NULL CHECK (gross_amount_clp > 0),
  credit_note_deduction_clp bigint NOT NULL DEFAULT 0 CHECK (credit_note_deduction_clp >= 0),
  net_amount_clp bigint NOT NULL CHECK (net_amount_clp > 0),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, legal_entity_id, batch_id, obligation_id),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES legal_entities(tenant_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, batch_id)
    REFERENCES payment_batches(tenant_id, legal_entity_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, obligation_id)
    REFERENCES obligations(tenant_id, legal_entity_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, decision_id)
    REFERENCES decisions(tenant_id, legal_entity_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, assessment_id)
    REFERENCES assessments(tenant_id, legal_entity_id, id)
);

-- Partial unique index on non-null idempotency keys per tenant/legal entity
CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_batches_idempotency
  ON payment_batches (tenant_id, legal_entity_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

-- FORCE-RLS composite indexes
CREATE INDEX IF NOT EXISTS idx_payment_batches_entity_recorded
  ON payment_batches (tenant_id, legal_entity_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_payment_batch_items_obl_recorded
  ON payment_batch_items (tenant_id, legal_entity_id, obligation_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_payment_batch_items_batch
  ON payment_batch_items (tenant_id, legal_entity_id, batch_id);

-- Enable and FORCE Row Level Security on both tables
ALTER TABLE payment_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_batches FORCE ROW LEVEL SECURITY;

ALTER TABLE payment_batch_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_batch_items FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public'
       AND tablename = 'payment_batches'
       AND policyname = 'payment_batches_rls_app_runtime'
  ) THEN
    CREATE POLICY payment_batches_rls_app_runtime ON payment_batches
      FOR ALL TO app_runtime
      USING (tenant_id = app_current_tenant_id() AND legal_entity_id = app_current_legal_entity_id())
      WITH CHECK (tenant_id = app_current_tenant_id() AND legal_entity_id = app_current_legal_entity_id());
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public'
       AND tablename = 'payment_batch_items'
       AND policyname = 'payment_batch_items_rls_app_runtime'
  ) THEN
    CREATE POLICY payment_batch_items_rls_app_runtime ON payment_batch_items
      FOR ALL TO app_runtime
      USING (tenant_id = app_current_tenant_id() AND legal_entity_id = app_current_legal_entity_id())
      WITH CHECK (tenant_id = app_current_tenant_id() AND legal_entity_id = app_current_legal_entity_id());
  END IF;
END
$$;

-- Least-privilege append-only grants: ZERO UPDATE, ZERO DELETE for app_runtime
REVOKE ALL ON payment_batches, payment_batch_items FROM PUBLIC;
REVOKE ALL ON payment_batches, payment_batch_items FROM app_runtime;
GRANT SELECT, INSERT ON payment_batches, payment_batch_items TO app_runtime;
