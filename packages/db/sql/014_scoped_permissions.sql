-- 014_scoped_permissions.sql
-- Migration numbers 008-013 are reserved; scoped entity permissions start at 014.
-- PostgreSQL 17 Append-Only Scoped Permissions & Delivery Ledger with FORCE ROW LEVEL SECURITY.
--
-- Security & Bitemporal Invariants:
-- 1. Idempotent: safe for repeated `pnpm db:migrate` runs.
-- 2. Append-only immutability: `app_runtime` receives SELECT, INSERT ONLY
--    (zero UPDATE, zero DELETE) on all four tables.
-- 3. FORCE ROW LEVEL SECURITY bound to (app_current_tenant_id(), app_current_legal_entity_id())
--    on every table.
-- 4. Tenant-bound composite foreign keys prevent cross-tenant/cross-entity references.
-- 5. Never permits approval/payment-execution operations to be delegated via scoped permissions.

CREATE TABLE IF NOT EXISTS scoped_permissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  legal_entity_id uuid NOT NULL,
  entity_rut text NOT NULL,
  subject_person_id text NOT NULL,
  application_id text NOT NULL,
  device_id text NOT NULL,
  environment text NOT NULL CHECK (environment IN ('local', 'certification', 'production')),
  purpose text NOT NULL CHECK (
    purpose IN ('review_obligations', 'share_evidence', 'export_batch', 'background_sync', 'deliver_results')
  ),
  operations text[] NOT NULL CHECK (
    cardinality(operations) > 0
    AND operations <@ ARRAY[
      'start_review',
      'resume_review',
      'share_evidence',
      'export_batch',
      'deliver_results'
    ]::text[]
  ),
  allowed_fields text[] NOT NULL CHECK (cardinality(allowed_fields) > 0),
  granted_by_actor_id text NOT NULL,
  valid_from timestamptz NOT NULL,
  valid_until timestamptz NOT NULL CHECK (valid_until > valid_from),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, legal_entity_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES legal_entities(tenant_id, id)
);

CREATE TABLE IF NOT EXISTS scoped_permission_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  legal_entity_id uuid NOT NULL,
  permission_id uuid NOT NULL,
  event_type text NOT NULL CHECK (event_type IN ('granted', 'updated', 'revoked')),
  actor_id text NOT NULL,
  operations text[] NOT NULL CHECK (
    cardinality(operations) > 0
    AND operations <@ ARRAY[
      'start_review',
      'resume_review',
      'share_evidence',
      'export_batch',
      'deliver_results'
    ]::text[]
  ),
  allowed_fields text[] NOT NULL CHECK (cardinality(allowed_fields) > 0),
  valid_from timestamptz NOT NULL,
  valid_until timestamptz NOT NULL CHECK (valid_until > valid_from),
  reason_code text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES legal_entities(tenant_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, permission_id)
    REFERENCES scoped_permissions(tenant_id, legal_entity_id, id)
);

CREATE TABLE IF NOT EXISTS permission_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  legal_entity_id uuid NOT NULL,
  permission_id uuid NOT NULL,
  operation text NOT NULL CHECK (
    operation IN ('start_review', 'resume_review', 'share_evidence', 'export_batch', 'deliver_results')
  ),
  purpose text NOT NULL CHECK (
    purpose IN ('review_obligations', 'share_evidence', 'export_batch', 'background_sync', 'deliver_results')
  ),
  requested_fields text[] NOT NULL CHECK (cardinality(requested_fields) > 0),
  environment text NOT NULL CHECK (environment IN ('local', 'certification', 'production')),
  payload_ref text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, legal_entity_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES legal_entities(tenant_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, permission_id)
    REFERENCES scoped_permissions(tenant_id, legal_entity_id, id)
);

CREATE TABLE IF NOT EXISTS permission_delivery_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  legal_entity_id uuid NOT NULL,
  delivery_id uuid NOT NULL,
  permission_id uuid NOT NULL,
  event_type text NOT NULL CHECK (
    event_type IN (
      'queued',
      'revalidated',
      'delivered',
      'cancelled_on_revocation',
      'blocked_expired',
      'blocked_scope'
    )
  ),
  reason_code text NOT NULL,
  actor_id text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES legal_entities(tenant_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, delivery_id)
    REFERENCES permission_deliveries(tenant_id, legal_entity_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, permission_id)
    REFERENCES scoped_permissions(tenant_id, legal_entity_id, id)
);

-- FORCE-RLS composite indexes
CREATE INDEX IF NOT EXISTS idx_scoped_permissions_entity_recorded
  ON scoped_permissions (tenant_id, legal_entity_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_scoped_permission_events_perm_recorded
  ON scoped_permission_events (tenant_id, legal_entity_id, permission_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_permission_deliveries_perm_recorded
  ON permission_deliveries (tenant_id, legal_entity_id, permission_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_permission_delivery_events_deliv_recorded
  ON permission_delivery_events (tenant_id, legal_entity_id, delivery_id, recorded_at DESC);

-- Enable and FORCE Row Level Security on all four tables
ALTER TABLE scoped_permissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE scoped_permissions FORCE ROW LEVEL SECURITY;

ALTER TABLE scoped_permission_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE scoped_permission_events FORCE ROW LEVEL SECURITY;

ALTER TABLE permission_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE permission_deliveries FORCE ROW LEVEL SECURITY;

ALTER TABLE permission_delivery_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE permission_delivery_events FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
  tbl text;
  pol text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'scoped_permissions',
    'scoped_permission_events',
    'permission_deliveries',
    'permission_delivery_events'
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
REVOKE ALL ON scoped_permissions, scoped_permission_events, permission_deliveries, permission_delivery_events FROM PUBLIC;
REVOKE ALL ON scoped_permissions, scoped_permission_events, permission_deliveries, permission_delivery_events FROM app_runtime;
GRANT SELECT, INSERT ON scoped_permissions, scoped_permission_events, permission_deliveries, permission_delivery_events TO app_runtime;
