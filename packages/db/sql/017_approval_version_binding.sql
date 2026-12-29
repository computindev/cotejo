-- 017_approval_version_binding.sql
-- PostgreSQL 17 Append-Only Payee Master, Independent Verification, Step-Up Auth,
-- and Version-Bound Approval Ledger with FORCE ROW LEVEL SECURITY.
--
-- Security & Bitemporal Invariants:
-- 1. Idempotent: safe for repeated `pnpm db:migrate` runs.
-- 2. Append-only immutability: `app_runtime` receives SELECT, INSERT ONLY
--    (zero UPDATE, zero DELETE) on all six tables.
-- 3. FORCE ROW LEVEL SECURITY bound to (app_current_tenant_id(), app_current_legal_entity_id())
--    on every table.
-- 4. Tenant-bound composite foreign keys prevent cross-tenant/cross-entity references.
-- 5. Never stores raw bank account numbers in clear text (only bank code, type, last4, SHA-256 digest).
-- 6. Monotonic `event_seq` identity columns break same-timestamp ties deterministically.

CREATE TABLE IF NOT EXISTS payees (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  legal_entity_id uuid NOT NULL,
  issuer_rut text NOT NULL,
  legal_name text NOT NULL,
  provenance_source text NOT NULL CHECK (
    provenance_source IN (
      'erp_master',
      'sii_registry',
      'supplier_onboarding',
      'bank_confirmation',
      'manual_entry'
    )
  ),
  provenance_ref text NOT NULL,
  created_by_actor_id text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, legal_entity_id, id),
  UNIQUE (tenant_id, legal_entity_id, issuer_rut),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES legal_entities(tenant_id, id)
);

CREATE TABLE IF NOT EXISTS payee_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_seq bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  legal_entity_id uuid NOT NULL,
  payee_id uuid NOT NULL,
  supersedes_account_id uuid,
  bank_code text NOT NULL,
  account_type text NOT NULL CHECK (account_type IN ('checking', 'sight', 'savings')),
  account_last4 text NOT NULL CHECK (account_last4 ~ '^[0-9]{4}$'),
  account_fingerprint_sha256 text NOT NULL CHECK (account_fingerprint_sha256 ~ '^[0-9a-f]{64}$'),
  currency text NOT NULL DEFAULT 'CLP' CHECK (currency = 'CLP'),
  provenance_source text NOT NULL CHECK (
    provenance_source IN (
      'erp_master',
      'sii_registry',
      'supplier_onboarding',
      'bank_confirmation',
      'manual_entry'
    )
  ),
  provenance_ref text NOT NULL,
  proposed_by_actor_id text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, legal_entity_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES legal_entities(tenant_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, payee_id)
    REFERENCES payees(tenant_id, legal_entity_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, supersedes_account_id)
    REFERENCES payee_accounts(tenant_id, legal_entity_id, id)
);

CREATE TABLE IF NOT EXISTS payee_account_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_seq bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  legal_entity_id uuid NOT NULL,
  payee_id uuid NOT NULL,
  account_id uuid NOT NULL,
  event_type text NOT NULL CHECK (event_type IN ('proposed', 'verified', 'revoked', 'superseded')),
  actor_id text NOT NULL,
  actor_is_human boolean NOT NULL DEFAULT true,
  verification_channel text CHECK (
    verification_channel IS NULL OR verification_channel IN (
      'known_callback',
      'verified_email_domain',
      'signed_bank_certificate',
      'in_person_validation',
      'micro_deposit'
    )
  ),
  verification_ref text,
  valid_until timestamptz,
  reason_code text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK (
    event_type <> 'verified'
    OR (
      actor_is_human = true
      AND verification_channel IS NOT NULL
      AND verification_ref IS NOT NULL
      AND valid_until IS NOT NULL
    )
  ),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES legal_entities(tenant_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, payee_id)
    REFERENCES payees(tenant_id, legal_entity_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, account_id)
    REFERENCES payee_accounts(tenant_id, legal_entity_id, id)
);

CREATE TABLE IF NOT EXISTS approval_step_up_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  legal_entity_id uuid NOT NULL,
  actor_id text NOT NULL,
  revision_id text NOT NULL CHECK (revision_id ~ '^rev_[0-9a-f]{64}$'),
  auth_method text NOT NULL CHECK (
    auth_method IN ('reauth_password', 'passkey_webauthn', 'totp_mfa', 'hardware_token')
  ),
  challenge_sha256 text NOT NULL CHECK (challenge_sha256 ~ '^[0-9a-f]{64}$'),
  authenticated_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK (expires_at > authenticated_at),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, legal_entity_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES legal_entities(tenant_id, id)
);

CREATE TABLE IF NOT EXISTS approval_bindings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  legal_entity_id uuid NOT NULL,
  decision_id uuid NOT NULL,
  obligation_id uuid NOT NULL,
  expected_assessment_id uuid NOT NULL,
  revision_id text NOT NULL CHECK (revision_id ~ '^rev_[0-9a-f]{64}$'),
  policy_version integer NOT NULL CHECK (policy_version >= 1),
  rule_version_ids uuid[] NOT NULL DEFAULT ARRAY[]::uuid[],
  currency text NOT NULL DEFAULT 'CLP' CHECK (currency = 'CLP'),
  net_amount_clp bigint NOT NULL CHECK (net_amount_clp > 0),
  payee_id uuid NOT NULL,
  account_id uuid NOT NULL,
  permission_id uuid,
  step_up_challenge_id uuid NOT NULL,
  step_up_auth_method text NOT NULL CHECK (
    step_up_auth_method IN ('reauth_password', 'passkey_webauthn', 'totp_mfa', 'hardware_token')
  ),
  actor_id text NOT NULL,
  actor_role text NOT NULL,
  draft_token_sha256 text CHECK (draft_token_sha256 IS NULL OR draft_token_sha256 ~ '^[0-9a-f]{64}$'),
  idempotency_key text NOT NULL,
  evidence_digest_sha256 text NOT NULL CHECK (evidence_digest_sha256 ~ '^[0-9a-f]{64}$'),
  bound_snapshot jsonb NOT NULL,
  valid_until timestamptz NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, legal_entity_id, id),
  UNIQUE (tenant_id, legal_entity_id, idempotency_key),
  UNIQUE (tenant_id, legal_entity_id, step_up_challenge_id),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES legal_entities(tenant_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, decision_id)
    REFERENCES decisions(tenant_id, legal_entity_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, obligation_id)
    REFERENCES obligations(tenant_id, legal_entity_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, expected_assessment_id)
    REFERENCES assessments(tenant_id, legal_entity_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, payee_id)
    REFERENCES payees(tenant_id, legal_entity_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, account_id)
    REFERENCES payee_accounts(tenant_id, legal_entity_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, permission_id)
    REFERENCES scoped_permissions(tenant_id, legal_entity_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, step_up_challenge_id)
    REFERENCES approval_step_up_challenges(tenant_id, legal_entity_id, id)
);

CREATE TABLE IF NOT EXISTS approval_binding_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_seq bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  legal_entity_id uuid NOT NULL,
  binding_id uuid NOT NULL,
  event_type text NOT NULL CHECK (
    event_type IN (
      'confirmed',
      'superseded_material_change',
      'superseded_by_new_approval',
      'revoked',
      'expired'
    )
  ),
  reason_code text NOT NULL,
  change_codes text[] NOT NULL DEFAULT ARRAY[]::text[],
  replaced_by_binding_id uuid,
  caused_by_assessment_id uuid,
  actor_id text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES legal_entities(tenant_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, binding_id)
    REFERENCES approval_bindings(tenant_id, legal_entity_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, replaced_by_binding_id)
    REFERENCES approval_bindings(tenant_id, legal_entity_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, caused_by_assessment_id)
    REFERENCES assessments(tenant_id, legal_entity_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_approval_bindings_draft_sha
  ON approval_bindings (tenant_id, legal_entity_id, draft_token_sha256)
  WHERE draft_token_sha256 IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_payees_entity_rut
  ON payees (tenant_id, legal_entity_id, issuer_rut);

CREATE INDEX IF NOT EXISTS idx_payee_accounts_payee_seq
  ON payee_accounts (tenant_id, legal_entity_id, payee_id, account_seq DESC);

CREATE INDEX IF NOT EXISTS idx_payee_account_events_acc_seq
  ON payee_account_events (tenant_id, legal_entity_id, account_id, event_seq DESC);

CREATE INDEX IF NOT EXISTS idx_approval_bindings_obl_recorded
  ON approval_bindings (tenant_id, legal_entity_id, obligation_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_approval_bindings_revision
  ON approval_bindings (tenant_id, legal_entity_id, revision_id);

CREATE INDEX IF NOT EXISTS idx_approval_bindings_account
  ON approval_bindings (tenant_id, legal_entity_id, account_id);

CREATE INDEX IF NOT EXISTS idx_approval_bindings_permission
  ON approval_bindings (tenant_id, legal_entity_id, permission_id)
  WHERE permission_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_approval_binding_events_binding_seq
  ON approval_binding_events (tenant_id, legal_entity_id, binding_id, event_seq DESC);

-- Enable and FORCE Row Level Security on all six tables
ALTER TABLE payees ENABLE ROW LEVEL SECURITY;
ALTER TABLE payees FORCE ROW LEVEL SECURITY;

ALTER TABLE payee_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE payee_accounts FORCE ROW LEVEL SECURITY;

ALTER TABLE payee_account_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE payee_account_events FORCE ROW LEVEL SECURITY;

ALTER TABLE approval_step_up_challenges ENABLE ROW LEVEL SECURITY;
ALTER TABLE approval_step_up_challenges FORCE ROW LEVEL SECURITY;

ALTER TABLE approval_bindings ENABLE ROW LEVEL SECURITY;
ALTER TABLE approval_bindings FORCE ROW LEVEL SECURITY;

ALTER TABLE approval_binding_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE approval_binding_events FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
  tbl text;
  pol text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'payees',
    'payee_accounts',
    'payee_account_events',
    'approval_step_up_challenges',
    'approval_bindings',
    'approval_binding_events'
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

-- Least-privilege append-only grants: ZERO UPDATE, ZERO DELETE for app_runtime
REVOKE ALL ON
  payees,
  payee_accounts,
  payee_account_events,
  approval_step_up_challenges,
  approval_bindings,
  approval_binding_events
FROM PUBLIC;

REVOKE ALL ON
  payees,
  payee_accounts,
  payee_account_events,
  approval_step_up_challenges,
  approval_bindings,
  approval_binding_events
FROM app_runtime;

GRANT SELECT, INSERT ON
  payees,
  payee_accounts,
  payee_account_events,
  approval_step_up_challenges,
  approval_bindings,
  approval_binding_events
TO app_runtime;
