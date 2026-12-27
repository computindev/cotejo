-- 005_hardening_and_indexes.sql
-- PostgreSQL 17 Hardening, Control #3 Ingestion Amount Preservation & FORCE-RLS Composite Indexes
--
-- Security & Performance Invariants:
-- 1. Idempotent: safe for fresh Docker initdb AND repeated `pnpm db:migrate` runs.
-- 2. Stores `obligation_ingestions.amount_clp` so Control #3 (`DOCUMENTARY_AMOUNT_MISMATCH`)
--    detects conflicting amounts on duplicate documentary re-ingestion.
-- 3. Least-privilege hardening:
--    - Revokes unused cross-tenant SELECT from `app_runtime` on RLS-less `tenant_memberships`
--      and `mcp_api_keys` (granted in 002_auth_sessions.sql).
--    - Revokes direct DELETE from `auth_runtime` on `vault.credential_secrets` (granted in
--      004_credential_vault.sql); `vault.purge_secrets_on_revoke()` is SECURITY DEFINER so
--      revocation still purges ciphertext atomically without direct DELETE rights.
-- 4. Adds missing tenant_id + legal_entity_id prefixed composite indexes to prevent PG17
--    sequential scans under FORCE ROW LEVEL SECURITY, and drops redundant `idx_mcp_api_keys_hash`.

ALTER TABLE obligation_ingestions
  ADD COLUMN IF NOT EXISTS amount_clp bigint;

-- Least-privilege revocations
REVOKE SELECT ON tenant_memberships, mcp_api_keys FROM app_runtime;
REVOKE DELETE ON vault.credential_secrets FROM auth_runtime;
DROP POLICY IF EXISTS vault_secrets_auth_delete ON vault.credential_secrets;

-- Missing FORCE-RLS composite indexes
CREATE INDEX IF NOT EXISTS idx_decisions_obl_recorded
  ON decisions (tenant_id, legal_entity_id, obligation_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_ingestions_obl_recorded
  ON obligation_ingestions (tenant_id, legal_entity_id, obligation_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_links_target_type
  ON obligation_links (tenant_id, legal_entity_id, link_type, to_obligation_id, recorded_at ASC);

CREATE INDEX IF NOT EXISTS idx_assessment_evidence_ass
  ON assessment_evidence (tenant_id, legal_entity_id, assessment_id);

CREATE INDEX IF NOT EXISTS idx_assessments_ctrl_obl_rec
  ON assessments (tenant_id, legal_entity_id, control_key, obligation_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_rule_events_ver_rec
  ON rule_events (tenant_id, legal_entity_id, rule_version_id, recorded_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_snapshots_source_valid
  ON source_snapshots (source, tenant_id, legal_entity_id, valid_until);

-- Drop redundant non-unique index (UNIQUE constraint on mcp_api_keys.key_hash already indexes it)
DROP INDEX IF EXISTS idx_mcp_api_keys_hash;
