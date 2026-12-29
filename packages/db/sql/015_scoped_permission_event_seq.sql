-- 015_scoped_permission_event_seq.sql
-- Monotonic identity sequence (`event_seq`) on append-only permission & delivery events
-- so latest-event resolution never breaks ties with random UUIDs when consecutive
-- serialized events share the same timestamp.
-- Idempotent and preserves least-privilege append-only grants for `app_runtime`.

ALTER TABLE scoped_permission_events
  ADD COLUMN IF NOT EXISTS event_seq bigint GENERATED ALWAYS AS IDENTITY;

ALTER TABLE permission_delivery_events
  ADD COLUMN IF NOT EXISTS event_seq bigint GENERATED ALWAYS AS IDENTITY;

CREATE INDEX IF NOT EXISTS idx_scoped_permission_events_perm_seq
  ON scoped_permission_events (tenant_id, legal_entity_id, permission_id, event_seq DESC);

CREATE INDEX IF NOT EXISTS idx_permission_delivery_events_deliv_seq
  ON permission_delivery_events (tenant_id, legal_entity_id, delivery_id, event_seq DESC);
