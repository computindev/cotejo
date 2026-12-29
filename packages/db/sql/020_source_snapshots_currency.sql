-- 020_source_snapshots_currency.sql
-- Carries explicit currency scope on `source_snapshots` (defaults to 'CLP' for existing SII/bank rows)
-- so foreign-currency bank statements (e.g. USD) never override or clear CLP statement coverage
-- in shared readiness (`readiness-repo.ts`) and Control #2 (`reconciliation-repo.ts`, `batch-reconciliation-repo.ts`)
-- consumers. Idempotent: safe for fresh initdb AND repeated `pnpm db:migrate` runs.

ALTER TABLE source_snapshots
  ADD COLUMN IF NOT EXISTS currency text NOT NULL DEFAULT 'CLP';

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
      FROM pg_constraint
     WHERE conname = 'source_snapshots_currency_check'
       AND conrelid = 'source_snapshots'::regclass
  ) THEN
    ALTER TABLE source_snapshots
      ADD CONSTRAINT source_snapshots_currency_check
      CHECK (currency ~ '^[A-Z]{2,5}$');
  END IF;
END
$$;
