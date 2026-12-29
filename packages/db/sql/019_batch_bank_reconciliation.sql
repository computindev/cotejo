-- 019_batch_bank_reconciliation.sql
-- PostgreSQL 17 Append-Only Batch-to-Bank-Statement Reconciliation Ledger
-- (Movements by Account & Currency, Immutable Allocations, Human Ambiguity Resolutions,
--  and Control-Total Runs) with FORCE ROW LEVEL SECURITY.
--
-- Security & Bitemporal Invariants:
-- 1. Idempotent: safe for fresh initdb AND repeated `pnpm db:migrate` runs.
-- 2. Append-only immutability: `app_runtime` receives SELECT, INSERT ONLY
--    (zero UPDATE, zero DELETE) on every table.
-- 3. FORCE ROW LEVEL SECURITY bound to (app_current_tenant_id(), app_current_legal_entity_id()).
-- 4. Re-importing the exact same statement file deduplicates by
--    `(tenant_id, legal_entity_id, account_key, currency, dedup_key)` so two imports
--    produce identical pending balances and zero payment instructions.
-- 5. Reconciliation NEVER emits payment instructions (`payment_instructions_emitted = 0`).

-- Carry explicit currency scope on `source_snapshots` (defaults to 'CLP' for existing SII/bank rows)
-- so foreign-currency bank statements (e.g. USD) never override or clear CLP statement coverage
-- in shared readiness (`readiness-repo.ts`) and Control #2 (`reconciliation-repo.ts`, `batch-reconciliation-repo.ts`)
-- consumers. Idempotent: safe for fresh initdb AND repeated `pnpm db:migrate` runs.
ALTER TABLE source_snapshots
  ADD COLUMN IF NOT EXISTS currency text NOT NULL DEFAULT 'CLP';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint
     WHERE conname = 'source_snapshots_currency_check'
       AND conrelid = 'source_snapshots'::regclass
  ) THEN
    ALTER TABLE source_snapshots
      ADD CONSTRAINT source_snapshots_currency_check
      CHECK (currency ~ '^[A-Z]{2,5}$');
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS bank_statement_movements (
  tenant_id uuid NOT NULL,
  legal_entity_id uuid NOT NULL,
  id uuid NOT NULL,
  source_snapshot_id uuid NOT NULL,
  account_key text NOT NULL DEFAULT 'default',
  currency text NOT NULL DEFAULT 'CLP' CHECK (currency ~ '^[A-Z]{2,5}$'),
  fit_id text NOT NULL,
  dedup_key text NOT NULL,
  raw_hash text,
  occurrence_index int,
  direction text NOT NULL CHECK (direction IN ('outflow', 'inflow')),
  movement_kind text NOT NULL CHECK (
    movement_kind IN (
      'payment_outflow',
      'grouped_payment_outflow',
      'refund_or_return_inflow',
      'credit_inflow',
      'bank_rejection_notice'
    )
  ),
  amount_clp bigint NOT NULL CHECK (amount_clp >= 0),
  posted_at timestamptz NOT NULL,
  counterparty_rut text,
  counterparty_name text NOT NULL DEFAULT '',
  description text NOT NULL DEFAULT '',
  reference_folio text,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, legal_entity_id, id),
  UNIQUE (tenant_id, legal_entity_id, account_key, currency, dedup_key),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES legal_entities(tenant_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, source_snapshot_id)
    REFERENCES source_snapshots(tenant_id, legal_entity_id, id)
);

CREATE TABLE IF NOT EXISTS reconciliation_allocations (
  tenant_id uuid NOT NULL,
  legal_entity_id uuid NOT NULL,
  id uuid NOT NULL,
  movement_id uuid,
  obligation_id uuid,
  batch_id uuid,
  allocation_kind text NOT NULL CHECK (
    allocation_kind IN (
      'payment_match',
      'grouped_payment_split',
      'refund_return',
      'confirmed_rejection',
      'ambiguous_hold',
      'human_resolution'
    )
  ),
  match_rule text NOT NULL,
  allocated_amount_clp bigint NOT NULL CHECK (allocated_amount_clp >= 0),
  candidate_obligation_ids uuid[] NOT NULL DEFAULT ARRAY[]::uuid[],
  ambiguity_reason text,
  resolution_type text CHECK (
    resolution_type IS NULL OR resolution_type IN (
      'assign_obligations',
      'assign_refund',
      'confirm_rejection',
      'mark_non_payable_expense'
    )
  ),
  cause_code text NOT NULL,
  rationale text,
  actor_id text NOT NULL,
  supersedes_allocation_id uuid,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, legal_entity_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES legal_entities(tenant_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, movement_id)
    REFERENCES bank_statement_movements(tenant_id, legal_entity_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, obligation_id)
    REFERENCES obligations(tenant_id, legal_entity_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, batch_id)
    REFERENCES payment_batches(tenant_id, legal_entity_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, supersedes_allocation_id)
    REFERENCES reconciliation_allocations(tenant_id, legal_entity_id, id)
);

CREATE TABLE IF NOT EXISTS reconciliation_runs (
  tenant_id uuid NOT NULL,
  legal_entity_id uuid NOT NULL,
  id uuid NOT NULL,
  source_snapshot_id uuid,
  account_key text NOT NULL DEFAULT 'default',
  currency text NOT NULL DEFAULT 'CLP' CHECK (currency ~ '^[A-Z]{2,5}$'),
  trigger_kind text NOT NULL CHECK (trigger_kind IN ('statement_import', 'human_resolution')),
  inserted_movements int NOT NULL CHECK (inserted_movements >= 0),
  deduplicated_movements int NOT NULL CHECK (deduplicated_movements >= 0),
  auto_allocations_count int NOT NULL CHECK (auto_allocations_count >= 0),
  ambiguous_holds_count int NOT NULL CHECK (ambiguous_holds_count >= 0),
  control_totals jsonb NOT NULL,
  payment_instructions_emitted int NOT NULL DEFAULT 0 CHECK (payment_instructions_emitted = 0),
  actor_id text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, legal_entity_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES legal_entities(tenant_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, source_snapshot_id)
    REFERENCES source_snapshots(tenant_id, legal_entity_id, id)
);

CREATE INDEX IF NOT EXISTS idx_bank_statement_movements_account_posted
  ON bank_statement_movements (tenant_id, legal_entity_id, account_key, currency, posted_at ASC, id ASC);

CREATE INDEX IF NOT EXISTS idx_reconciliation_allocations_obligation
  ON reconciliation_allocations (tenant_id, legal_entity_id, obligation_id, recorded_at ASC);

CREATE INDEX IF NOT EXISTS idx_reconciliation_allocations_movement
  ON reconciliation_allocations (tenant_id, legal_entity_id, movement_id, recorded_at ASC);

CREATE INDEX IF NOT EXISTS idx_reconciliation_allocations_supersedes
  ON reconciliation_allocations (tenant_id, legal_entity_id, supersedes_allocation_id)
  WHERE supersedes_allocation_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_reconciliation_runs_entity_recorded
  ON reconciliation_runs (tenant_id, legal_entity_id, recorded_at DESC);

ALTER TABLE bank_statement_movements ENABLE ROW LEVEL SECURITY;
ALTER TABLE bank_statement_movements FORCE ROW LEVEL SECURITY;

ALTER TABLE reconciliation_allocations ENABLE ROW LEVEL SECURITY;
ALTER TABLE reconciliation_allocations FORCE ROW LEVEL SECURITY;

ALTER TABLE reconciliation_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE reconciliation_runs FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
  tbl text;
  pol text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'bank_statement_movements',
    'reconciliation_allocations',
    'reconciliation_runs'
  ]
  LOOP
    pol := tbl || '_rls_app_runtime';
    IF NOT EXISTS (
      SELECT 1 FROM pg_policies
       WHERE schemaname = 'public'
         AND tablename = tbl
         AND policyname = pol
    ) THEN
      EXECUTE format(
        'CREATE POLICY %I ON %I FOR ALL TO app_runtime
           USING (tenant_id = app_current_tenant_id() AND legal_entity_id = app_current_legal_entity_id())
           WITH CHECK (tenant_id = app_current_tenant_id() AND legal_entity_id = app_current_legal_entity_id())',
        pol,
        tbl
      );
    END IF;
  END LOOP;
END
$$;

REVOKE ALL ON
  bank_statement_movements,
  reconciliation_allocations,
  reconciliation_runs
FROM PUBLIC;

REVOKE ALL ON
  bank_statement_movements,
  reconciliation_allocations,
  reconciliation_runs
FROM app_runtime;

GRANT SELECT, INSERT ON
  bank_statement_movements,
  reconciliation_allocations,
  reconciliation_runs
TO app_runtime;
