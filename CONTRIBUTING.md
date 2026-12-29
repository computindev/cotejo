# Contributing to Cotejo

Thank you for contributing to **Cotejo** (`https://github.com/computindev/cotejo`), an Apache-2.0 open-core bitemporal financial control engine.

## Local Development Setup

Requirements: **Node.js >= 22.12**, **pnpm 10.34.10**, and **Docker** (for PostgreSQL 17).

```bash
git clone https://github.com/computindev/cotejo.git && cd cotejo
pnpm install --frozen-lockfile
pnpm db:up
pnpm db:migrate
pnpm dev:seed
pnpm build:web
pnpm --filter @cotejo/server dev
```

## Non-Negotiable Engineering Guardrails

Every pull request MUST preserve all **7 Hard Invariants** defined in [AGENTS.md](AGENTS.md) (and explained in [docs/AX-FIRST-PRINCIPLES.md](docs/AX-FIRST-PRINCIPLES.md) and [docs/BDD-SPEC.md](docs/BDD-SPEC.md)):

1. **No False `clean`:** Controls MUST NEVER emit `clean` without fresh, `complete`, non-expired source evidence (`clean_valid_until IS NOT NULL`). Missing, partial, or stale evidence yields `missing_evidence`.
2. **Bitemporal Immutability:** Runtime role `app_runtime` has `SELECT, INSERT` ONLY on financial ledger tables (zero `UPDATE`, zero `DELETE`). Serialize per-entity writes via `pg_advisory_xact_lock` and read `clock_timestamp()` AFTER acquiring the lock.
3. **FORCE RLS Non-Superuser Verification:** Every DB integration test runs as `app_runtime` (`rolsuper = false`, `rolbypassrls = false`) inside `withTenantTx`.
4. **MCP is Read-Only + Draft-Proposal Only:** Never add binding write, approval, or payment execution tools to `@cotejo/mcp`. Agents propose drafts via `propose_decision_draft` for authenticated human sign-off.
5. **Explicit JSON CSRF Protection:** Keep `jsonCsrfGuard` active on every mutating `/api/*` route.
6. **Fail-Closed Payment Export:** `buildPaymentBatchCsv` MUST reject the entire batch if any obligation is not `clean`, expired, or lacks an `active` `approve_for_payment` decision.
7. **Strict Layer Boundaries:**
   - `packages/core`: pure TypeScript + Zod only (zero DB, HTTP, filesystem, or `Date.now()` / `new Date()`).
   - `apps/web`: React + `@ui-sdk/react` (`https://ui-sdk.dev/`) + TanStack Router/Query (optional Table) + Zod only (zero `effect`, zero `nuqs`, zero DB/server/MCP imports). Using React and the TanStack ecosystem does **not** preclude `@ui-sdk/react`, which is the designated accessible UI primitives layer (drawers, dialogs, switches, popovers, etc.) alongside TanStack Router/Query and Zod.

## Database Migrations

- Add new schema changes as append-only numbered files in `packages/db/sql/` (e.g., `003_...sql`).
- **Never edit an already-applied migration file** — `pnpm db:migrate` verifies SHA-256 checksums and fails closed on drift.
- Keep `app_runtime` strictly append-only on ledger tables and `auth_runtime` isolated from financial tables.

## Mandatory Pre-PR Verification

Run the full suite locally before opening a pull request (no `.skip` or `.only` in tests; `verify:boundaries` blocks both):

```bash
pnpm verify:boundaries
pnpm test:tla
pnpm typecheck
pnpm test
pnpm build:web
pnpm db:migrate && pnpm db:migrate
pnpm test:db
pnpm test:e2e
pnpm dev:seed && pnpm test:browser
```

## Pull Request & Licensing Standards

- **License:** All contributions are licensed under the **Apache License 2.0** ([LICENSE](LICENSE)).
- **DCO Sign-off:** Sign off commits with `git commit -s` (`Signed-off-by: Name <email>`) certifying you have the right to submit the work under Apache-2.0.
- **Keep PRs focused:** Avoid unrelated formatting churn or new npm dependencies unless strictly justified and discussed in the PR description.
- **No secrets:** Never commit `.env` files, credentials, tokens, or real customer financial data.
