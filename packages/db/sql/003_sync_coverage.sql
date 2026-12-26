-- 003_sync_coverage.sql
-- PostgreSQL 17 Sync Coverage, Unmatched RPETC Cessions & Honest SII Receipt Timestamps
--
-- Security & Bitemporal Invariants:
-- 1. Idempotent: safe for fresh Docker initdb AND repeated `pnpm db:migrate` runs.
-- 2. Append-only immutability: `app_runtime` receives SELECT, INSERT ONLY
--    (zero UPDATE, zero DELETE) on `unmatched_cessions` and `sync_runs`.
-- 3. FORCE ROW LEVEL SECURITY bound to (app_current_tenant_id(), app_current_legal_entity_id())
--    on both new ledger tables.
-- 4. `dispatcher_role` receives read-only SELECT on `sync_runs` (`USING (true)`)
--    for scheduling visibility without financial payload exposure.

ALTER TABLE source_snapshots
  ADD COLUMN IF NOT EXISTS window_start timestamptz,
  ADD COLUMN IF NOT EXISTS window_end timestamptz,
  ADD COLUMN IF NOT EXISTS account_key text;

ALTER TABLE obligations
  ADD COLUMN IF NOT EXISTS sii_received_at timestamptz;

CREATE TABLE IF NOT EXISTS unmatched_cessions (
  tenant_id uuid NOT NULL,
  legal_entity_id uuid NOT NULL,
  id uuid NOT NULL,
  source_snapshot_id uuid NOT NULL,
  issuer_rut text NOT NULL,
  document_type text NOT NULL CHECK (document_type IN ('dte_33', 'dte_34', 'dte_61', 'dte_56', 'dte_39', 'other')),
  folio text NOT NULL,
  cessionaire_rut text NOT NULL,
  cessionaire_name text NOT NULL,
  effective_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, legal_entity_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES legal_entities(tenant_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, source_snapshot_id)
    REFERENCES source_snapshots(tenant_id, legal_entity_id, id)
);

CREATE INDEX IF NOT EXISTS idx_unmatched_cessions_lookup
  ON unmatched_cessions (tenant_id, legal_entity_id, issuer_rut, document_type, folio, recorded_at ASC);

CREATE TABLE IF NOT EXISTS sync_runs (
  tenant_id uuid NOT NULL,
  legal_entity_id uuid NOT NULL,
  id uuid NOT NULL,
  provider text NOT NULL,
  source text NOT NULL CHECK (source IN ('sii_rpetc', 'sii_rcv', 'bank_feed', 'erp_po')),
  readiness text NOT NULL CHECK (readiness IN ('fixture_only', 'live_verified')),
  status text NOT NULL CHECK (status IN ('complete', 'partial', 'failed')),
  coverage_proof jsonb NOT NULL,
  reason_code text NOT NULL,
  started_at timestamptz NOT NULL,
  completed_at timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, legal_entity_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES legal_entities(tenant_id, id)
);

CREATE INDEX IF NOT EXISTS idx_sync_runs_bitemporal
  ON sync_runs (tenant_id, legal_entity_id, provider, source, recorded_at DESC);

-- Enable and FORCE Row Level Security on new tables
ALTER TABLE unmatched_cessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE unmatched_cessions FORCE ROW LEVEL SECURITY;

ALTER TABLE sync_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE sync_runs FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public'
       AND tablename = 'unmatched_cessions'
       AND policyname = 'unmatched_cessions_rls_app_runtime'
  ) THEN
    CREATE POLICY unmatched_cessions_rls_app_runtime ON unmatched_cessions
      FOR ALL TO app_runtime
      USING (tenant_id = app_current_tenant_id() AND legal_entity_id = app_current_legal_entity_id())
      WITH CHECK (tenant_id = app_current_tenant_id() AND legal_entity_id = app_current_legal_entity_id());
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public'
       AND tablename = 'sync_runs'
       AND policyname = 'sync_runs_rls_app_runtime'
  ) THEN
    CREATE POLICY sync_runs_rls_app_runtime ON sync_runs
      FOR ALL TO app_runtime
      USING (tenant_id = app_current_tenant_id() AND legal_entity_id = app_current_legal_entity_id())
      WITH CHECK (tenant_id = app_current_tenant_id() AND legal_entity_id = app_current_legal_entity_id());
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public'
       AND tablename = 'sync_runs'
       AND policyname = 'sync_runs_dispatcher_read'
  ) THEN
    CREATE POLICY sync_runs_dispatcher_read ON sync_runs
      FOR SELECT TO dispatcher_role
      USING (true);
  END IF;
END
$$;

-- Least-privilege append-only grants: NO UPDATE, NO DELETE for app_runtime
GRANT SELECT, INSERT ON unmatched_cessions, sync_runs TO app_runtime;
GRANT SELECT ON sync_runs TO dispatcher_role;
