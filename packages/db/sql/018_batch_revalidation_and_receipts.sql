-- 018_batch_revalidation_and_receipts.sql
-- PostgreSQL 17 Append-Only Exported Batch Receipts, Replacement Batch Proposals,
-- Post-Export Lifecycle Events, and Privacy-Safe Post-Export Alerts with FORCE RLS.
--
-- Security & Bitemporal Invariants:
-- 1. Idempotent: safe for repeated `pnpm db:migrate` runs.
-- 2. Append-only immutability: `app_runtime` receives SELECT, INSERT ONLY
--    (zero UPDATE, zero DELETE) on all five tables.
-- 3. FORCE ROW LEVEL SECURITY bound to (app_current_tenant_id(), app_current_legal_entity_id())
--    on every table.
-- 4. Tenant-bound composite foreign keys prevent cross-tenant/cross-entity references.
-- 5. Exported receipts explicitly distinguish `export_file_generated` from bank confirmation.
-- 6. Post-export alerts carry zero sensitive financial or personal data (positive-listed payload).

CREATE TABLE IF NOT EXISTS payment_batch_receipts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  legal_entity_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  batch_revision_id text NOT NULL CHECK (batch_revision_id ~ '^batch_[0-9a-f]{64}$'),
  entity_rut text,
  policy_version integer NOT NULL CHECK (policy_version >= 1),
  bank_format text NOT NULL,
  row_count integer NOT NULL CHECK (row_count > 0),
  total_amount_clp bigint NOT NULL CHECK (total_amount_clp > 0),
  csv_sha256 text NOT NULL CHECK (csv_sha256 ~ '^[0-9a-f]{64}$'),
  exported_by_actor_ref text NOT NULL,
  receipt_kind text NOT NULL DEFAULT 'export_file_generated'
    CHECK (receipt_kind = 'export_file_generated'),
  is_bank_confirmation boolean NOT NULL DEFAULT false
    CHECK (is_bank_confirmation = false),
  bank_confirmation_status text NOT NULL DEFAULT 'not_confirmed_by_bank'
    CHECK (bank_confirmation_status = 'not_confirmed_by_bank'),
  disclaimer_es text NOT NULL,
  receipt_sha256 text NOT NULL CHECK (receipt_sha256 ~ '^[0-9a-f]{64}$'),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, legal_entity_id, id),
  UNIQUE (tenant_id, legal_entity_id, batch_id),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES legal_entities(tenant_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, batch_id)
    REFERENCES payment_batches(tenant_id, legal_entity_id, id)
);

CREATE TABLE IF NOT EXISTS payment_batch_lifecycle_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_seq bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  legal_entity_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  event_type text NOT NULL CHECK (
    event_type IN ('exported', 'superseded_post_export', 'reconciliation_confirmed')
  ),
  reason_code text NOT NULL,
  affected_obligation_ids uuid[] NOT NULL DEFAULT ARRAY[]::uuid[],
  caused_by_assessment_id uuid,
  reconciliation_required boolean NOT NULL DEFAULT false,
  reconciliation_outcome text CHECK (
    reconciliation_outcome IS NULL OR reconciliation_outcome IN (
      'not_submitted_to_bank',
      'recalled_at_bank',
      'settled_at_bank_confirmed'
    )
  ),
  cannot_recall_from_bank boolean NOT NULL DEFAULT true,
  actor_id text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES legal_entities(tenant_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, batch_id)
    REFERENCES payment_batches(tenant_id, legal_entity_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, caused_by_assessment_id)
    REFERENCES assessments(tenant_id, legal_entity_id, id)
);

CREATE TABLE IF NOT EXISTS payment_batch_alerts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  legal_entity_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  correlation_id text NOT NULL CHECK (correlation_id ~ '^alrt_[0-9a-f]{16,64}$'),
  recipient_actor_ref text NOT NULL,
  alert_kind text NOT NULL CHECK (alert_kind IN ('POST_EXPORT_CESSION_DETECTED')),
  severity text NOT NULL CHECK (severity IN ('critical', 'warning')),
  affected_obligation_count integer NOT NULL CHECK (affected_obligation_count > 0),
  cannot_recall_from_bank boolean NOT NULL DEFAULT true CHECK (cannot_recall_from_bank = true),
  reconciliation_required boolean NOT NULL DEFAULT true CHECK (reconciliation_required = true),
  payload jsonb NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, legal_entity_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES legal_entities(tenant_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, batch_id)
    REFERENCES payment_batches(tenant_id, legal_entity_id, id)
);

CREATE TABLE IF NOT EXISTS payment_batch_proposals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  legal_entity_id uuid NOT NULL,
  previous_batch_revision_id text NOT NULL CHECK (previous_batch_revision_id ~ '^batch_[0-9a-f]{64}$'),
  proposed_batch_revision_id text NOT NULL CHECK (proposed_batch_revision_id ~ '^batch_[0-9a-f]{64}$'),
  bank_format text NOT NULL,
  requested_obligation_ids uuid[] NOT NULL CHECK (cardinality(requested_obligation_ids) > 0),
  proposed_obligation_ids uuid[] NOT NULL CHECK (cardinality(proposed_obligation_ids) > 0),
  excluded_obligation_ids uuid[] NOT NULL CHECK (cardinality(excluded_obligation_ids) > 0),
  proposed_row_count integer NOT NULL CHECK (proposed_row_count > 0),
  proposed_total_amount_clp bigint NOT NULL CHECK (proposed_total_amount_clp > 0),
  blocking_causes jsonb NOT NULL,
  created_by_actor_id text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (tenant_id, legal_entity_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES legal_entities(tenant_id, id)
);

CREATE TABLE IF NOT EXISTS payment_batch_proposal_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_seq bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id uuid NOT NULL REFERENCES tenants(id),
  legal_entity_id uuid NOT NULL,
  proposal_id uuid NOT NULL,
  event_type text NOT NULL CHECK (event_type IN ('proposed', 'approved', 'superseded')),
  actor_id text NOT NULL,
  actor_role text NOT NULL,
  rationale text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant_id, legal_entity_id)
    REFERENCES legal_entities(tenant_id, id),
  FOREIGN KEY (tenant_id, legal_entity_id, proposal_id)
    REFERENCES payment_batch_proposals(tenant_id, legal_entity_id, id)
);

CREATE INDEX IF NOT EXISTS idx_payment_batch_receipts_batch
  ON payment_batch_receipts (tenant_id, legal_entity_id, batch_id);

CREATE INDEX IF NOT EXISTS idx_payment_batch_lifecycle_batch_seq
  ON payment_batch_lifecycle_events (tenant_id, legal_entity_id, batch_id, event_seq DESC);

CREATE INDEX IF NOT EXISTS idx_payment_batch_alerts_entity_recorded
  ON payment_batch_alerts (tenant_id, legal_entity_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_payment_batch_proposals_rev
  ON payment_batch_proposals (tenant_id, legal_entity_id, proposed_batch_revision_id, recorded_at DESC);

CREATE INDEX IF NOT EXISTS idx_payment_batch_proposal_events_seq
  ON payment_batch_proposal_events (tenant_id, legal_entity_id, proposal_id, event_seq DESC);

-- Enable and FORCE Row Level Security on all five tables
ALTER TABLE payment_batch_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_batch_receipts FORCE ROW LEVEL SECURITY;

ALTER TABLE payment_batch_lifecycle_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_batch_lifecycle_events FORCE ROW LEVEL SECURITY;

ALTER TABLE payment_batch_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_batch_alerts FORCE ROW LEVEL SECURITY;

ALTER TABLE payment_batch_proposals ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_batch_proposals FORCE ROW LEVEL SECURITY;

ALTER TABLE payment_batch_proposal_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE payment_batch_proposal_events FORCE ROW LEVEL SECURITY;

DO $$
DECLARE
  tbl text;
  pol text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'payment_batch_receipts',
    'payment_batch_lifecycle_events',
    'payment_batch_alerts',
    'payment_batch_proposals',
    'payment_batch_proposal_events'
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
  payment_batch_receipts,
  payment_batch_lifecycle_events,
  payment_batch_alerts,
  payment_batch_proposals,
  payment_batch_proposal_events
FROM PUBLIC;

REVOKE ALL ON
  payment_batch_receipts,
  payment_batch_lifecycle_events,
  payment_batch_alerts,
  payment_batch_proposals,
  payment_batch_proposal_events
FROM app_runtime;

GRANT SELECT, INSERT ON
  payment_batch_receipts,
  payment_batch_lifecycle_events,
  payment_batch_alerts,
  payment_batch_proposals,
  payment_batch_proposal_events
TO app_runtime;
