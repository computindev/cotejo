-- 007_m10_normie_ux.sql
-- Milestone 10 (Normie-first UX): two optional, nullable, append-only columns.
--
-- * obligation_ingestions.issuer_name — supplier "Razón Social" as read from the RCV row
--   (previously discarded at persistence). Per-ingestion, immutable; readers take the latest
--   non-null value per obligation.
-- * source_snapshots.recorded_by — who/what recorded the snapshot (user email, `cli`,
--   `upload:<user>`, connector id). Purely informational provenance; never used for authz.
--
-- Idempotent (IF NOT EXISTS / guarded DO blocks). Keeps FORCE RLS and the runtime grants
-- untouched: `app_runtime` retains table-level SELECT, INSERT only (zero UPDATE, zero DELETE),
-- which automatically covers the new columns.

ALTER TABLE obligation_ingestions
  ADD COLUMN IF NOT EXISTS issuer_name text;

ALTER TABLE source_snapshots
  ADD COLUMN IF NOT EXISTS recorded_by text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'obligation_ingestions_issuer_name_len'
       AND conrelid = 'public.obligation_ingestions'::regclass
  ) THEN
    ALTER TABLE obligation_ingestions
      ADD CONSTRAINT obligation_ingestions_issuer_name_len
      CHECK (issuer_name IS NULL OR char_length(issuer_name) <= 300);
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'source_snapshots_recorded_by_len'
       AND conrelid = 'public.source_snapshots'::regclass
  ) THEN
    ALTER TABLE source_snapshots
      ADD CONSTRAINT source_snapshots_recorded_by_len
      CHECK (recorded_by IS NULL OR char_length(recorded_by) <= 320);
  END IF;
END
$$;

-- Latest non-null issuer name per obligation (Semáforo / payment batch detail lookups).
CREATE INDEX IF NOT EXISTS idx_ingestions_obl_issuer_name
  ON obligation_ingestions (tenant_id, legal_entity_id, obligation_id, recorded_at DESC)
  WHERE issuer_name IS NOT NULL;
