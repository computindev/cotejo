-- 016_unmatched_bank_outflows.sql
-- PostgreSQL 17 Append-Only Unmatched & Ambiguous Bank Outflows
--
-- Security & Bitemporal Invariants:
-- 1. Idempotent: safe for fresh initdb AND repeated `pnpm db:migrate` runs.
-- 2. Append-only immutability: `app_runtime` receives SELECT, INSERT ONLY
--    (zero UPDATE, zero DELETE). Once matched to an obligation via `evidence`
--    (`kind = 'bank_tx'`), the outflow's dedup key (`fit_id` or `(raw_hash, occurrence_index)`)
--    exists in `evidence` so readers treat it as resolved without mutating this table.
-- 3. FORCE ROW LEVEL SECURITY bound to (app_current_tenant_id(), app_current_legal_entity_id()).
-- 4. No grants to `dispatcher_role` or `auth_runtime` (financial payloads stay tenant-scoped).

CREATE TABLE IF NOT EXISTS unmatched_bank_outflows (
  tenant_id uuid NOT NULL,
  legal_entity_id uuid NOT NULL,
  id uuid NOT NULL,
  source_snapshot_id uuid NOT NULL,
  fit_id text NOT NULL,
  raw_hash text,
  occurrence_index int,
  amount_clp bigint NOT NULL CHECK (amount_clp >= 0),
  posted_at timestamptz NOT NULL,
  counterparty_rut text,
  counterparty_name text NOT NULL DEFAULT '',
  description text NOT NULL DEFAULT '',
  reference_folio text,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, legal_entity_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES legal_entities(tenant_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, source_snapshot_id)
    REFERENCES source_snapshots(tenant_id, legal_entity_id, id)
);

CREATE INDEX IF NOT EXISTS idx_unmatched_bank_outflows_entity_recorded
  ON unmatched_bank_outflows (tenant_id, legal_entity_id, recorded_at ASC, id ASC);

ALTER TABLE unmatched_bank_outflows ENABLE ROW LEVEL SECURITY;
ALTER TABLE unmatched_bank_outflows FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public'
       AND tablename = 'unmatched_bank_outflows'
       AND policyname = 'unmatched_bank_outflows_rls_app_runtime'
  ) THEN
    CREATE POLICY unmatched_bank_outflows_rls_app_runtime ON unmatched_bank_outflows
      FOR ALL TO app_runtime
      USING (tenant_id = app_current_tenant_id() AND legal_entity_id = app_current_legal_entity_id())
      WITH CHECK (tenant_id = app_current_tenant_id() AND legal_entity_id = app_current_legal_entity_id());
  END IF;
END
$$;

GRANT SELECT, INSERT ON unmatched_bank_outflows TO app_runtime;
