-- 004_credential_vault.sql
-- PostgreSQL 17 Private Credential Vault with Strict Role Isolation,
-- Asymmetric Envelope Ciphertext Storage, Monotonic Kody-Style Lock State Machine,
-- and FORCE ROW LEVEL SECURITY.
--
-- Security Invariants:
-- 1. Idempotent: safe for fresh Docker initdb AND repeated `pnpm db:migrate` runs.
-- 2. Private `vault` schema: `REVOKE ALL ON SCHEMA vault FROM PUBLIC`.
-- 3. `app_runtime` has ZERO privileges on `vault` or any `vault.*` table (not even USAGE).
-- 4. `auth_runtime` can create credentials, insert/delete ciphertext, and manage locks,
--    but NEVER has SELECT on `vault.credential_secrets` (cannot read ciphertext!).
-- 5. `vault_runtime` (worker-only, NOSUPERUSER NOBYPASSRLS NOINHERIT) can read `vault.*`,
--    insert access logs, and insert `narrowed`/`widen_requested`/`revoked` lock events,
--    but CANNOT confirm widening (`widen_confirmed`) and has ZERO privileges on public
--    financial ledger tables.
-- 6. `dispatcher_role` can SELECT only `(tenant_id, legal_entity_id, id, provider)` on
--    `vault.credentials` to discover never-synced entities without seeing any ciphertext.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'vault_runtime') THEN
    CREATE ROLE vault_runtime LOGIN PASSWORD 'vault_runtime_dev_only'
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
END
$$;

CREATE SCHEMA IF NOT EXISTS vault;
REVOKE ALL ON SCHEMA vault FROM PUBLIC;
REVOKE ALL ON SCHEMA vault FROM app_runtime;

-- ---------------------------------------------------------------------------
-- Vault Tables (all tenant + legal_entity scoped with FORCE RLS)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS vault.credentials (
  tenant_id uuid NOT NULL,
  legal_entity_id uuid NOT NULL,
  id uuid NOT NULL,
  provider text NOT NULL,
  kind text NOT NULL,
  label text NOT NULL,
  created_by text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, legal_entity_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES public.legal_entities(tenant_id, id)
);

CREATE TABLE IF NOT EXISTS vault.credential_secrets (
  tenant_id uuid NOT NULL,
  legal_entity_id uuid NOT NULL,
  credential_id uuid NOT NULL,
  secret_version int NOT NULL CHECK (secret_version >= 1),
  ciphertext bytea NOT NULL,
  iv bytea NOT NULL,
  tag bytea NOT NULL,
  wrapped_dek bytea NOT NULL,
  kek_id text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, legal_entity_id, credential_id, secret_version),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES public.legal_entities(tenant_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, credential_id)
    REFERENCES vault.credentials(tenant_id, legal_entity_id, id)
);

CREATE TABLE IF NOT EXISTS vault.credential_lock_events (
  tenant_id uuid NOT NULL,
  legal_entity_id uuid NOT NULL,
  credential_id uuid NOT NULL,
  seq int NOT NULL CHECK (seq >= 1),
  kind text NOT NULL CHECK (kind IN ('created', 'narrowed', 'widen_requested', 'widen_confirmed', 'revoked')),
  hosts text[] NOT NULL,
  operations text[] NOT NULL,
  expires_at timestamptz,
  base_seq int,
  actor_id text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, legal_entity_id, credential_id, seq),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES public.legal_entities(tenant_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, credential_id)
    REFERENCES vault.credentials(tenant_id, legal_entity_id, id)
);

CREATE TABLE IF NOT EXISTS vault.credential_access_log (
  tenant_id uuid NOT NULL,
  legal_entity_id uuid NOT NULL,
  id uuid NOT NULL,
  credential_id uuid NOT NULL,
  run_id uuid,
  lock_seq int NOT NULL CHECK (lock_seq >= 0),
  phase text NOT NULL CHECK (phase IN ('intent', 'applied', 'denied')),
  operation text NOT NULL,
  host text NOT NULL,
  reason_code text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, legal_entity_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES public.legal_entities(tenant_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, credential_id)
    REFERENCES vault.credentials(tenant_id, legal_entity_id, id)
);

CREATE INDEX IF NOT EXISTS idx_vault_credentials_scope_provider
  ON vault.credentials (tenant_id, legal_entity_id, provider, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_vault_lock_events_latest
  ON vault.credential_lock_events (tenant_id, legal_entity_id, credential_id, seq DESC);

CREATE INDEX IF NOT EXISTS idx_vault_access_log_bitemporal
  ON vault.credential_access_log (tenant_id, legal_entity_id, credential_id, recorded_at DESC);

-- ---------------------------------------------------------------------------
-- Kody-Style Monotonic Lock State Machine Trigger
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION vault.enforce_credential_lock_event()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  v_latest vault.credential_lock_events%ROWTYPE;
  v_active vault.credential_lock_events%ROWTYPE;
BEGIN
  -- Serialize concurrent lock mutations per credential
  PERFORM pg_advisory_xact_lock(
    hashtextextended(
      NEW.tenant_id::text || ':' || NEW.legal_entity_id::text || ':' || NEW.credential_id::text,
      0
    )
  );

  SELECT *
    INTO v_latest
    FROM vault.credential_lock_events
   WHERE tenant_id = NEW.tenant_id
     AND legal_entity_id = NEW.legal_entity_id
     AND credential_id = NEW.credential_id
   ORDER BY seq DESC
   LIMIT 1;

  IF NOT FOUND THEN
    IF NEW.kind <> 'created' THEN
      RAISE EXCEPTION 'VAULT_LOCK_INVALID_INITIAL_EVENT: first lock event for credential % must be created, got %',
        NEW.credential_id, NEW.kind;
    END IF;
    IF NEW.seq <> 1 THEN
      RAISE EXCEPTION 'VAULT_LOCK_NON_MONOTONIC_SEQ: initial lock event must have seq 1, got %', NEW.seq;
    END IF;
    IF NEW.base_seq IS NOT NULL THEN
      RAISE EXCEPTION 'VAULT_LOCK_INVALID_BASE_SEQ: initial created event must not set base_seq';
    END IF;
    RETURN NEW;
  END IF;

  -- Terminal revocation: once revoked, NO further lock events are permitted
  IF v_latest.kind = 'revoked' THEN
    RAISE EXCEPTION 'VAULT_CREDENTIAL_REVOKED: credential % is permanently revoked', NEW.credential_id;
  END IF;

  -- Monotonic sequence enforcement
  IF NEW.seq <> v_latest.seq + 1 THEN
    RAISE EXCEPTION 'VAULT_LOCK_NON_MONOTONIC_SEQ: expected seq %, got %', v_latest.seq + 1, NEW.seq;
  END IF;

  IF NEW.kind = 'created' THEN
    RAISE EXCEPTION 'VAULT_LOCK_ALREADY_CREATED: credential % already has initial lock event', NEW.credential_id;
  END IF;

  IF NEW.kind = 'narrowed' THEN
    -- Compare against the latest active policy (created / narrowed / widen_confirmed),
    -- NEVER against an unconfirmed widen_requested row.
    SELECT *
      INTO v_active
      FROM vault.credential_lock_events
     WHERE tenant_id = NEW.tenant_id
       AND legal_entity_id = NEW.legal_entity_id
       AND credential_id = NEW.credential_id
       AND kind IN ('created', 'narrowed', 'widen_confirmed')
     ORDER BY seq DESC
     LIMIT 1;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'VAULT_LOCK_NO_ACTIVE_POLICY: credential % has no active policy to narrow', NEW.credential_id;
    END IF;

    IF NOT (NEW.hosts <@ v_active.hosts) THEN
      RAISE EXCEPTION 'VAULT_LOCK_NARROW_VIOLATION: narrowed hosts must be a subset of active hosts';
    END IF;

    IF NOT (NEW.operations <@ v_active.operations) THEN
      RAISE EXCEPTION 'VAULT_LOCK_NARROW_VIOLATION: narrowed operations must be a subset of active operations';
    END IF;

    IF v_active.expires_at IS NOT NULL THEN
      IF NEW.expires_at IS NULL OR NEW.expires_at > v_active.expires_at THEN
        RAISE EXCEPTION 'VAULT_LOCK_NARROW_VIOLATION: narrowed expires_at must be <= active expires_at';
      END IF;
    END IF;

    RETURN NEW;
  END IF;

  IF NEW.kind = 'widen_requested' THEN
    IF NEW.base_seq IS NOT NULL AND NEW.base_seq <> v_latest.seq THEN
      RAISE EXCEPTION 'VAULT_LOCK_STALE_BASE_SEQ: widen_requested base_seq % does not match latest seq %',
        NEW.base_seq, v_latest.seq;
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.kind = 'widen_confirmed' THEN
    IF v_latest.kind <> 'widen_requested' OR NEW.base_seq IS DISTINCT FROM v_latest.seq THEN
      RAISE EXCEPTION 'VAULT_LOCK_STALE_WIDEN_CONFIRM: base_seq % does not match immediately preceding widen_requested seq % (kind=%)',
        NEW.base_seq, v_latest.seq, v_latest.kind;
    END IF;

    -- Confirmed scope cannot exceed the pending widen_requested scope
    IF NOT (NEW.hosts <@ v_latest.hosts) OR NOT (NEW.operations <@ v_latest.operations) THEN
      RAISE EXCEPTION 'VAULT_LOCK_WIDEN_EXCEEDS_REQUEST: confirmed hosts/operations exceed pending widen_requested scope';
    END IF;

    IF v_latest.expires_at IS NOT NULL THEN
      IF NEW.expires_at IS NULL OR NEW.expires_at > v_latest.expires_at THEN
        RAISE EXCEPTION 'VAULT_LOCK_WIDEN_EXCEEDS_REQUEST: confirmed expires_at exceeds pending widen_requested expires_at';
      END IF;
    END IF;

    RETURN NEW;
  END IF;

  IF NEW.kind = 'revoked' THEN
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'VAULT_LOCK_UNKNOWN_KIND: unsupported lock event kind %', NEW.kind;
END
$$;

-- Purge ciphertext immediately and atomically whenever a credential is revoked.
-- SECURITY DEFINER with fixed search_path ensures revocation deletes ciphertext
-- even though `auth_runtime` has ZERO SELECT privilege on `vault.credential_secrets`.
-- Safe from cross-tenant abuse because `vault.credential_lock_events` enforces FORCE RLS
-- on the triggering INSERT for `(NEW.tenant_id, NEW.legal_entity_id)`.
CREATE OR REPLACE FUNCTION vault.purge_secrets_on_revoke()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = vault, pg_catalog
AS $$
BEGIN
  DELETE FROM vault.credential_secrets
   WHERE tenant_id = NEW.tenant_id
     AND legal_entity_id = NEW.legal_entity_id
     AND credential_id = NEW.credential_id;
  RETURN NULL;
END
$$;

REVOKE ALL ON FUNCTION vault.purge_secrets_on_revoke() FROM PUBLIC;

DROP TRIGGER IF EXISTS trg_vault_enforce_lock_event ON vault.credential_lock_events;
CREATE TRIGGER trg_vault_enforce_lock_event
  BEFORE INSERT ON vault.credential_lock_events
  FOR EACH ROW
  EXECUTE FUNCTION vault.enforce_credential_lock_event();

DROP TRIGGER IF EXISTS trg_vault_purge_secrets_on_revoke ON vault.credential_lock_events;
CREATE TRIGGER trg_vault_purge_secrets_on_revoke
  AFTER INSERT ON vault.credential_lock_events
  FOR EACH ROW
  WHEN (NEW.kind = 'revoked')
  EXECUTE FUNCTION vault.purge_secrets_on_revoke();

-- ---------------------------------------------------------------------------
-- Enable and FORCE Row Level Security on Every Vault Table
-- ---------------------------------------------------------------------------
ALTER TABLE vault.credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE vault.credentials FORCE ROW LEVEL SECURITY;

ALTER TABLE vault.credential_secrets ENABLE ROW LEVEL SECURITY;
ALTER TABLE vault.credential_secrets FORCE ROW LEVEL SECURITY;

ALTER TABLE vault.credential_lock_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE vault.credential_lock_events FORCE ROW LEVEL SECURITY;

ALTER TABLE vault.credential_access_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE vault.credential_access_log FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  -- vault.credentials policies
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'vault' AND tablename = 'credentials' AND policyname = 'vault_credentials_auth_runtime'
  ) THEN
    CREATE POLICY vault_credentials_auth_runtime ON vault.credentials
      FOR ALL TO auth_runtime
      USING (tenant_id = public.app_current_tenant_id() AND legal_entity_id = public.app_current_legal_entity_id())
      WITH CHECK (tenant_id = public.app_current_tenant_id() AND legal_entity_id = public.app_current_legal_entity_id());
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'vault' AND tablename = 'credentials' AND policyname = 'vault_credentials_vault_runtime'
  ) THEN
    CREATE POLICY vault_credentials_vault_runtime ON vault.credentials
      FOR SELECT TO vault_runtime
      USING (tenant_id = public.app_current_tenant_id() AND legal_entity_id = public.app_current_legal_entity_id());
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'vault' AND tablename = 'credentials' AND policyname = 'vault_credentials_dispatcher_select'
  ) THEN
    CREATE POLICY vault_credentials_dispatcher_select ON vault.credentials
      FOR SELECT TO dispatcher_role
      USING (true);
  END IF;

  -- vault.credential_secrets policies
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'vault' AND tablename = 'credential_secrets' AND policyname = 'vault_secrets_auth_insert'
  ) THEN
    CREATE POLICY vault_secrets_auth_insert ON vault.credential_secrets
      FOR INSERT TO auth_runtime
      WITH CHECK (tenant_id = public.app_current_tenant_id() AND legal_entity_id = public.app_current_legal_entity_id());
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'vault' AND tablename = 'credential_secrets' AND policyname = 'vault_secrets_auth_delete'
  ) THEN
    CREATE POLICY vault_secrets_auth_delete ON vault.credential_secrets
      FOR DELETE TO auth_runtime
      USING (tenant_id = public.app_current_tenant_id() AND legal_entity_id = public.app_current_legal_entity_id());
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'vault' AND tablename = 'credential_secrets' AND policyname = 'vault_secrets_vault_select'
  ) THEN
    CREATE POLICY vault_secrets_vault_select ON vault.credential_secrets
      FOR SELECT TO vault_runtime
      USING (tenant_id = public.app_current_tenant_id() AND legal_entity_id = public.app_current_legal_entity_id());
  END IF;

  -- vault.credential_lock_events policies
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'vault' AND tablename = 'credential_lock_events' AND policyname = 'vault_lock_events_auth_runtime'
  ) THEN
    CREATE POLICY vault_lock_events_auth_runtime ON vault.credential_lock_events
      FOR ALL TO auth_runtime
      USING (tenant_id = public.app_current_tenant_id() AND legal_entity_id = public.app_current_legal_entity_id())
      WITH CHECK (tenant_id = public.app_current_tenant_id() AND legal_entity_id = public.app_current_legal_entity_id());
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'vault' AND tablename = 'credential_lock_events' AND policyname = 'vault_lock_events_vault_select'
  ) THEN
    CREATE POLICY vault_lock_events_vault_select ON vault.credential_lock_events
      FOR SELECT TO vault_runtime
      USING (tenant_id = public.app_current_tenant_id() AND legal_entity_id = public.app_current_legal_entity_id());
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'vault' AND tablename = 'credential_lock_events' AND policyname = 'vault_lock_events_vault_insert'
  ) THEN
    -- Worker role (`vault_runtime`) can narrow, request widen, or revoke,
    -- but NEVER confirm widening (`widen_confirmed` requires human-authenticated `auth_runtime`).
    CREATE POLICY vault_lock_events_vault_insert ON vault.credential_lock_events
      FOR INSERT TO vault_runtime
      WITH CHECK (
        tenant_id = public.app_current_tenant_id()
        AND legal_entity_id = public.app_current_legal_entity_id()
        AND kind IN ('narrowed', 'widen_requested', 'revoked')
      );
  END IF;

  -- vault.credential_access_log policies
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'vault' AND tablename = 'credential_access_log' AND policyname = 'vault_access_log_auth_select'
  ) THEN
    CREATE POLICY vault_access_log_auth_select ON vault.credential_access_log
      FOR SELECT TO auth_runtime
      USING (tenant_id = public.app_current_tenant_id() AND legal_entity_id = public.app_current_legal_entity_id());
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'vault' AND tablename = 'credential_access_log' AND policyname = 'vault_access_log_vault_runtime'
  ) THEN
    CREATE POLICY vault_access_log_vault_runtime ON vault.credential_access_log
      FOR ALL TO vault_runtime
      USING (tenant_id = public.app_current_tenant_id() AND legal_entity_id = public.app_current_legal_entity_id())
      WITH CHECK (tenant_id = public.app_current_tenant_id() AND legal_entity_id = public.app_current_legal_entity_id());
  END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- Strict Least-Privilege Grants
-- ---------------------------------------------------------------------------
-- Allow RLS context helper evaluation without granting ANY public table access to vault_runtime
GRANT USAGE ON SCHEMA public TO vault_runtime;
GRANT EXECUTE ON FUNCTION public.app_current_tenant_id(), public.app_current_legal_entity_id()
  TO auth_runtime, vault_runtime;

-- `auth_runtime`: create credentials, write/delete ciphertext (NEVER SELECT ciphertext!), manage locks, read access log
GRANT USAGE ON SCHEMA vault TO auth_runtime;
GRANT INSERT, SELECT ON vault.credentials, vault.credential_lock_events TO auth_runtime;
GRANT INSERT, DELETE ON vault.credential_secrets TO auth_runtime;
REVOKE SELECT ON vault.credential_secrets FROM auth_runtime;
GRANT SELECT ON vault.credential_access_log TO auth_runtime;

-- `vault_runtime`: read vault tables, write access log & worker lock events; ZERO grants on public ledger tables
GRANT USAGE ON SCHEMA vault TO vault_runtime;
GRANT SELECT ON
  vault.credentials,
  vault.credential_secrets,
  vault.credential_lock_events,
  vault.credential_access_log
TO vault_runtime;
GRANT INSERT ON vault.credential_access_log, vault.credential_lock_events TO vault_runtime;

-- `dispatcher_role`: minimal 4-column discovery on `vault.credentials` ONLY (zero ciphertext visibility)
GRANT USAGE ON SCHEMA vault TO dispatcher_role;
GRANT SELECT (tenant_id, legal_entity_id, id, provider) ON vault.credentials TO dispatcher_role;

-- `app_runtime`: explicitly zero privileges on schema vault and all vault tables
REVOKE ALL ON ALL TABLES IN SCHEMA vault FROM app_runtime;
REVOKE ALL ON SCHEMA vault FROM app_runtime;
