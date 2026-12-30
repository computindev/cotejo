-- 20261230150000_bank_movement_account_claims.sql
-- Append-only 1-to-1 claim ledger binding a `default`-account `bank_statement_movements` row
-- to the FIRST named bank account (`claimed_account_key <> 'default'`) that reuses it across
-- separate statement imports.
--
-- Security & Bitemporal Invariants:
-- 1. Idempotent: safe for fresh initdb AND repeated `pnpm db:migrate` runs.
-- 2. Append-only immutability: `app_runtime` receives SELECT, INSERT ONLY
--    (zero UPDATE, zero DELETE).
-- 3. FORCE ROW LEVEL SECURITY bound to (app_current_tenant_id(), app_current_legal_entity_id()).
-- 4. PRIMARY KEY (tenant_id, legal_entity_id, movement_id) enforces strictly 1-to-1 claiming
--    at the schema level so a second named account can never overwrite or share a claimed
--    `default` movement.
-- 5. No grants to `dispatcher_role` or `auth_runtime`.

CREATE TABLE IF NOT EXISTS bank_movement_account_claims (
  tenant_id uuid NOT NULL,
  legal_entity_id uuid NOT NULL,
  movement_id uuid NOT NULL,
  claimed_account_key text NOT NULL CHECK (
    length(btrim(claimed_account_key)) > 0
    AND claimed_account_key = btrim(claimed_account_key)
    AND claimed_account_key <> 'default'
  ),
  source_snapshot_id uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, legal_entity_id, movement_id),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES legal_entities(tenant_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, movement_id)
    REFERENCES bank_statement_movements(tenant_id, legal_entity_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, source_snapshot_id)
    REFERENCES source_snapshots(tenant_id, legal_entity_id, id)
);

CREATE INDEX IF NOT EXISTS idx_bank_movement_account_claims_account
  ON bank_movement_account_claims (tenant_id, legal_entity_id, claimed_account_key, movement_id);

ALTER TABLE bank_movement_account_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE bank_movement_account_claims FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public'
       AND tablename = 'bank_movement_account_claims'
       AND policyname = 'bank_movement_account_claims_rls_app_runtime'
  ) THEN
    CREATE POLICY bank_movement_account_claims_rls_app_runtime
      ON bank_movement_account_claims
      FOR ALL TO app_runtime
      USING (
        tenant_id = app_current_tenant_id()
        AND legal_entity_id = app_current_legal_entity_id()
      )
      WITH CHECK (
        tenant_id = app_current_tenant_id()
        AND legal_entity_id = app_current_legal_entity_id()
        AND EXISTS (
          SELECT 1 FROM bank_statement_movements m
           WHERE m.tenant_id = bank_movement_account_claims.tenant_id
             AND m.legal_entity_id = bank_movement_account_claims.legal_entity_id
             AND m.id = bank_movement_account_claims.movement_id
             AND m.account_key = 'default'
        )
      );
  END IF;
END
$$;

REVOKE ALL ON bank_movement_account_claims FROM PUBLIC;
REVOKE ALL ON bank_movement_account_claims FROM app_runtime;
GRANT SELECT, INSERT ON bank_movement_account_claims TO app_runtime;
