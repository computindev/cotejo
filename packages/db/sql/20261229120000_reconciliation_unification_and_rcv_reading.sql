-- 20261229120000_reconciliation_unification_and_rcv_reading.sql
-- Unifies m10-2 bank payment reviews, false-match dismissals, supplier advances,
-- and SII RCV monthly reading/empty-month attestations onto migration 019's
-- canonical `bank_statement_movements` + `reconciliation_allocations` ledger.
--
-- Security & Bitemporal Invariants:
-- 1. Idempotent: safe for fresh initdb AND repeated `pnpm db:migrate` runs.
-- 2. Append-only immutability: `app_runtime` receives SELECT, INSERT ONLY
--    (zero UPDATE, zero DELETE) on every table.
-- 3. FORCE ROW LEVEL SECURITY bound to (app_current_tenant_id(), app_current_legal_entity_id()).
-- 4. No grants to `dispatcher_role` or `auth_runtime`.

-- ---------------------------------------------------------------------------
-- 1. SII RCV Monthly Reading & Empty-Month Attestation on `source_snapshots`
-- ---------------------------------------------------------------------------
ALTER TABLE source_snapshots
  ADD COLUMN IF NOT EXISTS rcv_reading jsonb;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint
     WHERE conname = 'source_snapshots_rcv_reading_check'
       AND conrelid = 'source_snapshots'::regclass
  ) THEN
    ALTER TABLE source_snapshots
      ADD CONSTRAINT source_snapshots_rcv_reading_check
      CHECK (
        rcv_reading IS NULL OR (
          source = 'sii_rcv'
          AND jsonb_typeof(rcv_reading) = 'object'
          AND char_length(rcv_reading::text) <= 100000
        )
      );
  END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- 2. Enrich `019` `bank_statement_movements` for Unified Upload + Reconciliation
-- ---------------------------------------------------------------------------
ALTER TABLE bank_statement_movements
  ADD COLUMN IF NOT EXISTS ruts jsonb,
  ADD COLUMN IF NOT EXISTS folios text[] NOT NULL DEFAULT ARRAY[]::text[],
  ADD COLUMN IF NOT EXISTS invoice_folios text[] NOT NULL DEFAULT ARRAY[]::text[],
  ADD COLUMN IF NOT EXISTS reversed boolean NOT NULL DEFAULT false;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint
     WHERE conname = 'bank_statement_movements_ruts_check'
       AND conrelid = 'bank_statement_movements'::regclass
  ) THEN
    ALTER TABLE bank_statement_movements
      ADD CONSTRAINT bank_statement_movements_ruts_check
      CHECK (ruts IS NULL OR jsonb_typeof(ruts) = 'array');
  END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- 3. Append-Only Human Bank Payment Reviews (Header per (idempotency_key, movement_id))
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS bank_payment_reviews (
  tenant_id uuid NOT NULL,
  legal_entity_id uuid NOT NULL,
  movement_id uuid NOT NULL,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  idempotency_key uuid NOT NULL,
  actor_id text NOT NULL CHECK (actor_id ~ '[^[:space:]]'),
  reason text NOT NULL CHECK (
    length(btrim(reason)) BETWEEN 3 AND 500 AND reason ~ '[^[:space:]]'
  ),
  supplier_rut text,
  remainder_reason text CHECK (
    remainder_reason IS NULL OR (
      length(btrim(remainder_reason)) BETWEEN 3 AND 500 AND remainder_reason ~ '[^[:space:]]'
    )
  ),
  is_advance boolean NOT NULL DEFAULT false CHECK (
    NOT is_advance OR (
      supplier_rut IS NOT NULL
      AND supplier_rut ~ '^[1-9][0-9]{0,8}-[0-9K]$'
      AND remainder_reason IS NULL
    )
  ),
  unlisted_advance boolean NOT NULL DEFAULT false CHECK (NOT unlisted_advance OR is_advance),
  confirmed_different_rut boolean NOT NULL DEFAULT false CHECK (
    NOT confirmed_different_rut OR is_advance
  ),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, legal_entity_id, movement_id, seq),
  UNIQUE (tenant_id, legal_entity_id, idempotency_key, movement_id),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES legal_entities(tenant_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, movement_id)
    REFERENCES bank_statement_movements(tenant_id, legal_entity_id, id)
);

CREATE INDEX IF NOT EXISTS idx_bank_payment_reviews_movement_seq
  ON bank_payment_reviews (tenant_id, legal_entity_id, movement_id, seq DESC);

-- ---------------------------------------------------------------------------
-- 4. Link `019` `reconciliation_allocations` to `bank_payment_reviews` & Widen Resolution Types
-- ---------------------------------------------------------------------------
ALTER TABLE reconciliation_allocations
  ADD COLUMN IF NOT EXISTS review_seq bigint;

DO $$
DECLARE
  con_name text;
  con_def text;
BEGIN
  SELECT c.conname, pg_get_constraintdef(c.oid)
    INTO con_name, con_def
    FROM pg_constraint c
   WHERE c.conrelid = 'reconciliation_allocations'::regclass
     AND c.contype = 'c'
     AND pg_get_constraintdef(c.oid) LIKE '%resolution_type%'
   LIMIT 1;

  IF con_name IS NOT NULL AND con_def NOT LIKE '%assign_advance%' THEN
    EXECUTE format('ALTER TABLE reconciliation_allocations DROP CONSTRAINT %I', con_name);
    ALTER TABLE reconciliation_allocations
      ADD CONSTRAINT reconciliation_allocations_resolution_type_check
      CHECK (
        resolution_type IS NULL OR resolution_type IN (
          'assign_obligations',
          'assign_refund',
          'confirm_rejection',
          'mark_non_payable_expense',
          'assign_supplier_unidentified',
          'assign_advance'
        )
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint
     WHERE conname = 'reconciliation_allocations_review_fk'
       AND conrelid = 'reconciliation_allocations'::regclass
  ) THEN
    ALTER TABLE reconciliation_allocations
      ADD CONSTRAINT reconciliation_allocations_review_fk
      FOREIGN KEY (tenant_id, legal_entity_id, movement_id, review_seq)
      REFERENCES bank_payment_reviews(tenant_id, legal_entity_id, movement_id, seq);
  END IF;

  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint
     WHERE conname = 'reconciliation_allocations_review_requires_movement_check'
       AND conrelid = 'reconciliation_allocations'::regclass
  ) THEN
    ALTER TABLE reconciliation_allocations
      ADD CONSTRAINT reconciliation_allocations_review_requires_movement_check
      CHECK (review_seq IS NULL OR movement_id IS NOT NULL);
  END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_reconciliation_allocations_review_seq
  ON reconciliation_allocations (tenant_id, legal_entity_id, movement_id, review_seq)
  WHERE review_seq IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 5. Append-Only False-Match Dismissals Scoped to (obligation_id, movement_id, review_seq)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS bank_payment_dismissals (
  tenant_id uuid NOT NULL,
  legal_entity_id uuid NOT NULL,
  obligation_id uuid NOT NULL,
  movement_id uuid NOT NULL,
  review_seq bigint NOT NULL DEFAULT 0 CHECK (review_seq >= 0),
  actor_id text NOT NULL CHECK (actor_id ~ '[^[:space:]]'),
  reason text NOT NULL CHECK (
    length(btrim(reason)) BETWEEN 3 AND 500 AND reason ~ '[^[:space:]]'
  ),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, legal_entity_id, obligation_id, movement_id, review_seq),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES legal_entities(tenant_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, obligation_id)
    REFERENCES obligations(tenant_id, legal_entity_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, movement_id)
    REFERENCES bank_statement_movements(tenant_id, legal_entity_id, id)
);

-- ---------------------------------------------------------------------------
-- 6. FORCE ROW LEVEL SECURITY & Append-Only Grants (`app_runtime`)
-- ---------------------------------------------------------------------------
ALTER TABLE bank_payment_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE bank_payment_reviews FORCE ROW LEVEL SECURITY;

ALTER TABLE bank_payment_dismissals ENABLE ROW LEVEL SECURITY;
ALTER TABLE bank_payment_dismissals FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public'
       AND tablename = 'bank_payment_reviews'
       AND policyname = 'bank_payment_reviews_rls_app_runtime'
  ) THEN
    CREATE POLICY bank_payment_reviews_rls_app_runtime
      ON bank_payment_reviews
      FOR ALL TO app_runtime
      USING (tenant_id = app_current_tenant_id() AND legal_entity_id = app_current_legal_entity_id())
      WITH CHECK (
        tenant_id = app_current_tenant_id()
        AND legal_entity_id = app_current_legal_entity_id()
        AND (
          supplier_rut IS NULL
          OR is_advance
          OR EXISTS (
            SELECT 1 FROM obligations o
             WHERE o.tenant_id = bank_payment_reviews.tenant_id
               AND o.legal_entity_id = bank_payment_reviews.legal_entity_id
               AND o.issuer_rut = bank_payment_reviews.supplier_rut
               AND o.document_type <> 'dte_61'
          )
        )
      );
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public'
       AND tablename = 'bank_payment_dismissals'
       AND policyname = 'bank_payment_dismissals_rls_app_runtime'
  ) THEN
    CREATE POLICY bank_payment_dismissals_rls_app_runtime
      ON bank_payment_dismissals
      FOR ALL TO app_runtime
      USING (tenant_id = app_current_tenant_id() AND legal_entity_id = app_current_legal_entity_id())
      WITH CHECK (
        tenant_id = app_current_tenant_id()
        AND legal_entity_id = app_current_legal_entity_id()
        AND (
          review_seq = 0
          OR EXISTS (
            SELECT 1 FROM bank_payment_reviews r
             WHERE r.tenant_id = bank_payment_dismissals.tenant_id
               AND r.legal_entity_id = bank_payment_dismissals.legal_entity_id
               AND r.movement_id = bank_payment_dismissals.movement_id
               AND r.seq = bank_payment_dismissals.review_seq
          )
        )
      );
  END IF;
END
$$;

REVOKE ALL ON bank_payment_reviews, bank_payment_dismissals FROM PUBLIC;
REVOKE ALL ON bank_payment_reviews, bank_payment_dismissals FROM app_runtime;
GRANT SELECT, INSERT ON bank_payment_reviews, bank_payment_dismissals TO app_runtime;
