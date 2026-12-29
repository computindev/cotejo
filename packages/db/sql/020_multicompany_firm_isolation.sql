-- 020_multicompany_firm_isolation.sql
-- Migration 019 is reserved for reconciliation (#21); multi-company RUT isolation (#22) uses 020.
-- PostgreSQL 17 Append-Only Multi-Company Invitations, Declarative Routine Templates,
-- Device Sync Heartbeats, and Zero-Leakage External Notice Dispatches with FORCE ROW LEVEL SECURITY.
--
-- Security & Bitemporal Invariants:
-- 1. Idempotent: safe for repeated `pnpm db:migrate` runs.
-- 2. Append-only immutability: `app_runtime` receives SELECT, INSERT ONLY
--    (zero UPDATE, zero DELETE) on all ledger tables.
-- 3. FORCE ROW LEVEL SECURITY bound to (app_current_tenant_id(), app_current_legal_entity_id())
--    on every new table.
-- 4. Preserves migration 005 hardening: `app_runtime` NEVER receives access to `tenant_memberships`.
-- 5. Extends `tenant_memberships.role` idempotently to allow `'document_contributor'` so
--    read (`viewer`), document contribution (`document_contributor`), review (`analyst`),
--    and approval (`owner`/`admin`/`cfo`/`controller`) are strictly separated.

DO $$
DECLARE
  con_name text;
  con_def text;
BEGIN
  SELECT c.conname, pg_get_constraintdef(c.oid)
    INTO con_name, con_def
    FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = t.relnamespace
   WHERE n.nspname = 'public'
     AND t.relname = 'tenant_memberships'
     AND c.contype = 'c'
     AND pg_get_constraintdef(c.oid) LIKE '%role%'
   LIMIT 1;

  IF con_name IS NOT NULL AND con_def NOT LIKE '%document_contributor%' THEN
    EXECUTE format('ALTER TABLE public.tenant_memberships DROP CONSTRAINT %I', con_name);
    ALTER TABLE public.tenant_memberships
      ADD CONSTRAINT tenant_memberships_role_check
      CHECK (
        role IN (
          'owner',
          'admin',
          'cfo',
          'controller',
          'analyst',
          'document_contributor',
          'viewer'
        )
      );
  ELSIF con_name IS NULL THEN
    ALTER TABLE public.tenant_memberships
      ADD CONSTRAINT tenant_memberships_role_check
      CHECK (
        role IN (
          'owner',
          'admin',
          'cfo',
          'controller',
          'analyst',
          'document_contributor',
          'viewer'
        )
      );
  END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- 1. Separate Per-Company Invitations (scope, capabilities, mobile fields, validity)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS entity_invitations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  legal_entity_id uuid NOT NULL,
  entity_rut text NOT NULL,
  firm_id text NOT NULL,
  firm_name text NOT NULL,
  invitee_user_id text NOT NULL,
  invitee_email text NOT NULL,
  role text NOT NULL CHECK (
    role IN ('viewer', 'document_contributor', 'analyst', 'controller', 'cfo', 'admin', 'owner')
  ),
  capabilities text[] NOT NULL CHECK (
    cardinality(capabilities) > 0
    AND capabilities <@ ARRAY['read', 'contribute_documents', 'review', 'approve']::text[]
  ),
  allowed_mobile_fields text[] NOT NULL CHECK (
    cardinality(allowed_mobile_fields) > 0
    AND allowed_mobile_fields <@ ARRAY[
      'status',
      'urgency',
      'responsible',
      'validity',
      'coverage',
      'last_sync',
      'amounts',
      'supplier_name',
      'folio'
    ]::text[]
  ),
  valid_from timestamptz NOT NULL,
  valid_until timestamptz NOT NULL CHECK (valid_until > valid_from),
  invited_by_actor_id text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, legal_entity_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES legal_entities(tenant_id, id)
);

CREATE TABLE IF NOT EXISTS entity_invitation_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_seq bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  legal_entity_id uuid NOT NULL,
  invitation_id uuid NOT NULL,
  event_type text NOT NULL CHECK (
    event_type IN ('invited', 'accepted', 'revoked', 'removed', 'expired')
  ),
  reason_code text NOT NULL,
  actor_id text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES legal_entities(tenant_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, invitation_id)
    REFERENCES entity_invitations(tenant_id, legal_entity_id, id)
);

-- ---------------------------------------------------------------------------
-- 2. Declarative Routine Templates (definitions ONLY, zero entity data)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS routine_templates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  legal_entity_id uuid NOT NULL,
  template_key text NOT NULL,
  version int NOT NULL CHECK (version >= 1),
  name text NOT NULL,
  description text NOT NULL,
  schedule_cadence text NOT NULL CHECK (
    schedule_cadence IN ('daily', 'weekly', 'monthly', 'manual')
  ),
  required_sources text[] NOT NULL CHECK (
    cardinality(required_sources) > 0
    AND required_sources <@ ARRAY['sii_rcv', 'sii_rpetc', 'bank_feed']::text[]
  ),
  rule_specs jsonb NOT NULL DEFAULT '[]'::jsonb,
  replicated_from_template_key text,
  created_by_actor_id text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, legal_entity_id, template_key, version),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES legal_entities(tenant_id, id)
);

-- ---------------------------------------------------------------------------
-- 3. Entity Sync & Device-Offline Heartbeats
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS entity_sync_heartbeats (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  heartbeat_seq bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  legal_entity_id uuid NOT NULL,
  device_id text NOT NULL,
  device_state text NOT NULL CHECK (
    device_state IN ('online', 'device_offline', 'connector_off_files_only')
  ),
  last_sync_at timestamptz,
  reported_by_actor_id text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES legal_entities(tenant_id, id)
);

-- ---------------------------------------------------------------------------
-- 4. Zero-Leakage External Notice Dispatches (opaque technical trail only)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS external_notice_dispatches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  legal_entity_id uuid NOT NULL,
  correlation_id text NOT NULL,
  event_category text NOT NULL CHECK (
    event_category IN (
      'pending_review',
      'evidence_expired',
      'late_change_detected',
      'sync_offline',
      'access_revoked'
    )
  ),
  urgency text NOT NULL CHECK (urgency IN ('critical', 'high', 'medium', 'low')),
  recipient_user_id text NOT NULL,
  authenticated_entry_url text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES legal_entities(tenant_id, id)
);

-- ---------------------------------------------------------------------------
-- Composite FORCE-RLS Indexes
-- ---------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_entity_invitations_entity_user_recorded
  ON entity_invitations (tenant_id, legal_entity_id, invitee_user_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_entity_invitation_events_inv_seq
  ON entity_invitation_events (tenant_id, legal_entity_id, invitation_id, event_seq DESC);

CREATE INDEX IF NOT EXISTS idx_routine_templates_entity_key_version
  ON routine_templates (tenant_id, legal_entity_id, template_key, version DESC);

CREATE INDEX IF NOT EXISTS idx_entity_sync_heartbeats_entity_seq
  ON entity_sync_heartbeats (tenant_id, legal_entity_id, heartbeat_seq DESC);

CREATE INDEX IF NOT EXISTS idx_external_notice_dispatches_entity_recorded
  ON external_notice_dispatches (tenant_id, legal_entity_id, recorded_at DESC);

-- ---------------------------------------------------------------------------
-- Enable and FORCE Row Level Security on all five new tables
-- ---------------------------------------------------------------------------
ALTER TABLE entity_invitations ENABLE ROW LEVEL SECURITY;
ALTER TABLE entity_invitations FORCE ROW LEVEL SECURITY;

ALTER TABLE entity_invitation_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE entity_invitation_events FORCE ROW LEVEL SECURITY;

ALTER TABLE routine_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE routine_templates FORCE ROW LEVEL SECURITY;

ALTER TABLE entity_sync_heartbeats ENABLE ROW LEVEL SECURITY;
ALTER TABLE entity_sync_heartbeats FORCE ROW LEVEL SECURITY;

ALTER TABLE external_notice_dispatches ENABLE ROW LEVEL SECURITY;
ALTER TABLE external_notice_dispatches FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
  tbl text;
  pol text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'entity_invitations',
    'entity_invitation_events',
    'routine_templates',
    'entity_sync_heartbeats',
    'external_notice_dispatches'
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
  entity_invitations,
  entity_invitation_events,
  routine_templates,
  entity_sync_heartbeats,
  external_notice_dispatches
FROM PUBLIC;

REVOKE ALL ON
  entity_invitations,
  entity_invitation_events,
  routine_templates,
  entity_sync_heartbeats,
  external_notice_dispatches
FROM app_runtime;

GRANT SELECT, INSERT ON
  entity_invitations,
  entity_invitation_events,
  routine_templates,
  entity_sync_heartbeats,
  external_notice_dispatches
TO app_runtime;
