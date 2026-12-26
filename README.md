# Cotejo

> **Control Financiero Continuo por Excepción** — Open-core (Apache-2.0) bitemporal truth & decision infrastructure for Chile → LATAM.

Cotejo inverts back-office financial verification: deterministic controls evaluate every Chilean DTE obligation into **`clean` (with explicit `clean_valid_until` TTL) | `exception` | `missing_evidence` | `not_applicable`** — **never** a false `clean` when official evidence (e.g., SII RPETC or bank statement snapshots) is missing, partial, or stale.

Built **AX-First** ([docs/AX-FIRST-PRINCIPLES.md](docs/AX-FIRST-PRINCIPLES.md)): external AI agents (Claude, Gemini, Copilot) consume a strictly read-only + draft-proposal **Streamable HTTP MCP** surface, while every binding decision requires authenticated human confirmation, compare-and-swap (`expectedAssessmentId`), and an immutable append-only audit trail.

## 30-Second Local Demo (100% Local PostgreSQL 17 — Zero Cloud Dependencies)

```bash
git clone https://github.com/computindev/cotejo.git && cd cotejo
pnpm install
pnpm db:up && pnpm dev:seed
pnpm build:web && pnpm --filter @cotejo/server dev
```

1. **Open the single-origin Web UI:** visit [http://127.0.0.1:4100](http://127.0.0.1:4100).
2. **Sign in (local Better-auth PG17 session):**
   - Email: `cfo@grupoandino.cl`
   - Password: `CotejoDemo2026!`
3. **Switch Legal Entities (Multi-RUT BPO Isolation):** use the header entity switcher to toggle between **`Andino Logistica SpA`** and **`Andino Inmobiliaria Ltda`** — every query runs under PostgreSQL 17 `FORCE ROW LEVEL SECURITY` (`app_runtime`, `NOSUPERUSER NOBYPASSRLS`).
4. **Explore live controls & Policy Engine:**
   - **Exception Inbox:** inspect ceded `Folio 4002` (`exception` → Factoring Austral S.A.), `Folio 4003` (`missing_evidence`), and `Folio 4001` (`clean` + active approval + duplicate ingestion badge). Press `J`/`K` to navigate and `Enter` to open the **Bitemporal Audit Drawer (`AS OF`)**.
   - **Fail-Closed Payment Export:** select an exception/missing row alongside `Folio 4001` and click **Exportar nómina bancaria** to observe `409 PAYMENT_BATCH_BLOCKED`.
   - **Policy Engine (`shadow → propose → enforce`):** open the **Políticas** tab to create shadow rules, record `+ Match` / `+ Conflict` outcomes (including automatic `enforce → propose` demotion on conflict), test deterministic `409` lifecycle guards (`CANNOT_SKIP_PROPOSE_STAGE`, `INSUFFICIENT_SHADOW_EVIDENCE_FOR_PROPOSE`), and apply inline policy suggestions in `ExceptionInbox` with explicit human confirmation.

### Calling the Read-Only `/mcp` Surface with a Scoped API Key

`pnpm dev:seed` provisions a SHA-256-hashed, entity-scoped read-only `/mcp` API key for `Andino Logistica SpA`:

```bash
curl -s -X POST http://127.0.0.1:4100/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "Authorization: Bearer ctk_dev_andino_logistica_mcp_readonly_01" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' | jq
```

## Key Capabilities (Milestones 1 & 2)

- **Control #1 — SII DTE & RPETC Cession Gate:** RCV CSV + RPETC CSV/XML parsers, Modulo-11 RUT normalization, strict `clean_valid_until` TTL enforcement, automatic `superseded_by_recheck` on late cessions, and fail-closed payment batch CSV export.
- **Control #2 — Bank Statement CSV/OFX Reconciliation & Partial Credit Notes:** Chilean bank CSV and OFX/QFX parsers (`packages/adapters/src/bank-statement-parser.ts`), deterministic obligation↔payment reconciliation (`packages/core/src/reconcile-payments.ts`), duplicate payment detection, partial credit note (`dte_61`) net-payable computation, and exhaustive formal verification (`packages/core/models/reconciliation.tla.ts`).
- **Local Better-auth PG17 Sessions & Scoped `/mcp` API Keys:** `httpOnly` cookie sessions backed by PostgreSQL 17 (`GET /api/session`, `POST /api/session/active-entity`), explicit JSON CSRF protection (`jsonCsrfGuard`), and revocable SHA-256-hashed `/mcp` API keys (`Authorization: Bearer ctk_...`) scoped to `(tenantId, legalEntityId)` — read-only + draft-proposal only.
- **Cumulative Policy Engine (`shadow → propose → enforce`):** Append-only versioned rules (`packages/core/src/policy-engine.ts`, `packages/core/models/policy_lifecycle.tla.ts`), live Policy Management UI (`apps/web/src/PolicyPanel.tsx`), and inline suggestions in `ExceptionInbox` that never relax `cl.rpetc_cession` and always require authenticated human confirmation.

## Monorepo Architecture (4 + 2)

| Package | Responsibility |
|---|---|
| `packages/core` (`@cotejo/core`) | Pure deterministic domain logic (cession, reconciliation, policy engine) + `tla-ts` formal TLA+ models + BDD/`fast-check` tests (zero I/O) |
| `packages/db` (`@cotejo/db`) | PostgreSQL 17 bitemporal append-only ledger + `FORCE ROW LEVEL SECURITY` (`app_runtime`) + least-privilege auth store (`auth_runtime`) |
| `packages/adapters` (`@cotejo/adapters`) | Chilean RUT Modulo 11, SII RCV CSV, SII RPETC CSV/XML, Chilean Bank CSV & OFX/QFX parsers, fail-closed payment batch CSV exporter |
| `packages/mcp` (`@cotejo/mcp`) | Strictly read-only + signed draft-proposal MCP server (`check_cession`, `get_exception_queue`, `get_audit_pack`, `propose_decision_draft`) |
| `apps/server` (`@cotejo/server`) | Single-origin Hono API + Better-auth local PG17 sessions + explicit JSON CSRF guard + scoped `/mcp` API keys & Streamable HTTP mount |
| `apps/web` (`@cotejo/web`) | Exception-First Inbox & Policy Engine UI (React 19, TanStack Router w/ Zod `validateSearch`, TanStack Query, TanStack Table) |

## Full Verification Suite

```bash
pnpm verify:boundaries && pnpm test:tla && pnpm typecheck && pnpm test && pnpm build:web && pnpm test:db && pnpm test:e2e
```

## License

Apache License 2.0 — see [LICENSE](LICENSE).
