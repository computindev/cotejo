-- 002_auth_sessions.sql
-- PostgreSQL 17 Local Better-auth Sessions, Multi-RUT Tenant Memberships,
-- and Scoped Read-Only/Draft MCP API Keys.
--
-- Security Invariants:
-- 1. Zero external SaaS dependencies: 100% local PostgreSQL 17.
-- 2. Dedicated least-privilege `auth_runtime` role (NOSUPERUSER NOBYPASSRLS)
--    with SELECT/INSERT/UPDATE/DELETE ONLY on auth tables and SELECT ONLY on
--    tenant/entity directory metadata (`tenants`, `legal_entities`, `tax_identifiers`).
--    `auth_runtime` has ZERO privileges on financial ledger tables.
-- 3. `app_runtime` keeps strict append-only `SELECT, INSERT` on ledger tables
--    from 001_init_bitemporal_rls.sql (NEVER granted UPDATE or DELETE).
-- 4. Idempotent: safe for fresh Docker initdb AND repeated `psql` runs in CI.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'auth_runtime') THEN
    CREATE ROLE auth_runtime LOGIN PASSWORD 'auth_runtime_dev_only'
      NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- Better-auth v1 core PostgreSQL tables
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS "user" (
  "id" text NOT NULL PRIMARY KEY,
  "name" text NOT NULL,
  "email" text NOT NULL UNIQUE,
  "emailVerified" boolean NOT NULL DEFAULT false,
  "image" text,
  "createdAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "session" (
  "id" text NOT NULL PRIMARY KEY,
  "expiresAt" timestamptz NOT NULL,
  "token" text NOT NULL UNIQUE,
  "createdAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "ipAddress" text,
  "userAgent" text,
  "userId" text NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS "account" (
  "id" text NOT NULL PRIMARY KEY,
  "accountId" text NOT NULL,
  "providerId" text NOT NULL,
  "userId" text NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  "accessToken" text,
  "refreshToken" text,
  "idToken" text,
  "accessTokenExpiresAt" timestamptz,
  "refreshTokenExpiresAt" timestamptz,
  "scope" text,
  "password" text,
  "createdAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS "verification" (
  "id" text NOT NULL PRIMARY KEY,
  "identifier" text NOT NULL,
  "value" text NOT NULL,
  "expiresAt" timestamptz NOT NULL,
  "createdAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS "session_userId_idx" ON "session" ("userId");
CREATE INDEX IF NOT EXISTS "account_userId_idx" ON "account" ("userId");
CREATE INDEX IF NOT EXISTS "verification_identifier_idx" ON "verification" ("identifier");

-- ---------------------------------------------------------------------------
-- Multi-RUT Tenant / Legal Entity Memberships
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS tenant_memberships (
  id uuid PRIMARY KEY,
  user_id text NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  tenant_id uuid NOT NULL,
  legal_entity_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('owner', 'admin', 'cfo', 'controller', 'analyst', 'viewer')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (user_id, tenant_id, legal_entity_id),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES legal_entities(tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_tenant_memberships_user
  ON tenant_memberships (user_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_tenant_memberships_scope
  ON tenant_memberships (tenant_id, legal_entity_id);

-- ---------------------------------------------------------------------------
-- Scoped Read-Only + Draft-Proposal MCP API Keys (SHA-256 hashed at rest)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS mcp_api_keys (
  id uuid PRIMARY KEY,
  key_hash text NOT NULL UNIQUE,
  key_prefix text NOT NULL,
  label text NOT NULL,
  tenant_id uuid NOT NULL,
  legal_entity_id uuid NOT NULL,
  created_by_user_id text NOT NULL REFERENCES "user" ("id") ON DELETE CASCADE,
  scopes text[] NOT NULL
    CHECK (cardinality(scopes) > 0 AND scopes <@ ARRAY['mcp:read', 'mcp:draft']::text[]),
  expires_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES legal_entities(tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_mcp_api_keys_scope
  ON mcp_api_keys (tenant_id, legal_entity_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_mcp_api_keys_hash
  ON mcp_api_keys (key_hash);

-- ---------------------------------------------------------------------------
-- Scoped Read-Only Directory RLS Policies for `auth_runtime`
-- (Allows membership discovery across a user's legal entities without
-- granting ANY access to financial ledger tables.)
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public'
       AND tablename = 'tenants'
       AND policyname = 'tenants_auth_runtime_select'
  ) THEN
    CREATE POLICY tenants_auth_runtime_select ON tenants
      FOR SELECT TO auth_runtime
      USING (true);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public'
       AND tablename = 'legal_entities'
       AND policyname = 'legal_entities_auth_runtime_select'
  ) THEN
    CREATE POLICY legal_entities_auth_runtime_select ON legal_entities
      FOR SELECT TO auth_runtime
      USING (true);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public'
       AND tablename = 'tax_identifiers'
       AND policyname = 'tax_identifiers_auth_runtime_select'
  ) THEN
    CREATE POLICY tax_identifiers_auth_runtime_select ON tax_identifiers
      FOR SELECT TO auth_runtime
      USING (true);
  END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- Least-Privilege Grants
-- ---------------------------------------------------------------------------
GRANT USAGE ON SCHEMA public TO auth_runtime;

GRANT SELECT, INSERT, UPDATE, DELETE ON
  "user",
  "session",
  "account",
  "verification",
  tenant_memberships,
  mcp_api_keys
TO auth_runtime;

GRANT SELECT ON tenants, legal_entities, tax_identifiers TO auth_runtime;

-- `app_runtime` keeps strict append-only privileges on ledger tables from 001;
-- only read-only SELECT on membership/key tables if ever inspected.
GRANT SELECT ON tenant_memberships, mcp_api_keys TO app_runtime;
