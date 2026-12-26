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
4. **Explore live controls, Reconciliation, Policy Engine, Signed Audit Packs & MCP Keys:**
   - **Exception Inbox (`Bandeja`):** inspect ceded `Folio 4002` (`exception` → Factoring Austral S.A.), `Folio 4003` (`missing_evidence`), and `Folio 4001` (`clean` + active approval + duplicate ingestion badge). Press `J`/`K` to navigate and `Enter` to open the **Bitemporal Audit Drawer (`AS OF`)**, where you can also download a tamper-evident **Signed Audit Pack (`.json`)** respecting the active `AS OF` cut with copyable `SHA-256` and `HMAC-SHA256` key fingerprints.
   - **Fail-Closed Payment Export:** select an exception/missing row alongside `Folio 4001` and click **Exportar nómina bancaria** to observe `409 PAYMENT_BATCH_BLOCKED`.
   - **Control #2 Bank Reconciliation (`Conciliación`):** inspect `bank_feed` snapshot TTL coverage ("never false clean"), upload or paste Chilean CSV / OFX / QFX bank statements (or click **Cargar cartola demo (CSV)**), link partial `DTE 61` credit notes inline (`POST /api/obligations/:id/credit-notes`), and triage duplicate payments, overpayments ignoring credit notes, partial payments, and Ley 19.983 post-cession credit note blocks.
   - **Control #3 Economic & Documentary Duplicates (`Duplicados`):** inspect `sii_rcv` snapshot coverage TTL ("never false clean"), configure the economic duplicate window (`3`, `7`, `14`, `30` days), trigger on-demand scans (`POST /api/duplicates/scan`), and separate real economic duplicates (`Folio 4005` ↔ `Folio 4008`) & documentary amount conflicts from safe idempotent re-ingestions and re-invoices protected by full `DTE 61` credit-note annulments.
   - **Policy Engine (`Políticas` — `shadow → propose → enforce`):** create shadow rules, record `+ Match` / `+ Conflict` outcomes (including automatic `enforce → propose` demotion on conflict), test deterministic `409` lifecycle guards (`CANNOT_SKIP_PROPOSE_STAGE`, `INSUFFICIENT_SHADOW_EVIDENCE_FOR_PROPOSE`), and apply inline policy suggestions in `ExceptionInbox` with explicit human confirmation.
   - **Self-Service Scoped MCP Keys (`Claves MCP`):** issue revocable SHA-256-hashed `ctk_...` API keys (`mcp:read`, `mcp:draft`) scoped to the active legal entity, copy a ready-to-paste Streamable HTTP MCP JSON snippet for Claude / Gemini / Codex, and revoke keys in one click.

### Calling the Read-Only `/mcp` Surface with a Scoped API Key

`pnpm dev:seed` provisions a SHA-256-hashed, entity-scoped read-only `/mcp` API key for `Andino Logistica SpA` (you can also issue and revoke additional keys from the **Claves MCP** tab):

```bash
curl -s -X POST http://127.0.0.1:4100/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "Authorization: Bearer ctk_dev_andino_logistica_mcp_readonly_01" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}' | jq
```

### Using the AX-First Robot CLI (`@cotejo/cli`)

Structured JSON output by default (add `--pretty` for readable summaries) and deterministic exit codes (`0` = clean/ok, `2` = exceptions/missing evidence found, `1` = error):

```bash
pnpm cli health
pnpm cli queue
pnpm cli reconciliation
pnpm cli duplicates --window-days 7
pnpm cli audit <obligationId>
pnpm cli audit-bundle <obligationId> --out audit-4002.json
pnpm cli verify-bundle audit-4002.json   # 100% offline SHA-256 + optional HMAC-SHA256 verification
pnpm cli policies
pnpm cli mcp-tools --api-key ctk_dev_andino_logistica_mcp_readonly_01
pnpm cli check-file <file> --kind auto   # 100% offline RCV / RPETC / Bank CSV & OFX check
```

## Key Capabilities (Milestones 1, 2, 3, 4 & 5)

- **Control #1 — SII DTE & RPETC Cession Gate:** RCV CSV + RPETC CSV/XML parsers, Modulo-11 RUT normalization, strict `clean_valid_until` TTL enforcement, automatic `superseded_by_recheck` on late cessions, and fail-closed payment batch CSV export.
- **Control #2 — Bank Statement CSV/OFX Reconciliation & Partial Credit Notes (End-to-End Live):** Chilean bank CSV and OFX/QFX parsers (`packages/adapters/src/bank-statement-parser.ts`), deterministic obligation↔payment reconciliation (`packages/core/src/reconcile-payments.ts`), formal verification (`packages/core/models/reconciliation.tla.ts`), live Hono endpoints (`GET /api/reconciliation`, `POST /api/ingest/bank-statement`, `POST /api/obligations/:id/credit-notes`), read-only MCP tools (`check_reconciliation`, `get_reconciliation_queue`), and Exception-First Reconciliation UI (`apps/web/src/ReconciliationPanel.tsx`).
- **Control #3 — Economic & Documentary Duplicate Detection (`cl.duplicate_obligation` — End-to-End Live):** Pure deterministic documentary-mismatch & economic near-duplicate engine with `DTE 61` full-annulment guard (`packages/core/src/evaluate-duplicate.ts`, `packages/core/models/economic_duplicate.tla.ts`), PG17 FORCE RLS persistence (`packages/db/src/duplicate-repo.ts`), live API endpoints (`GET /api/duplicates`, `POST /api/duplicates/scan`), read-only MCP tools (`check_duplicates`, `get_duplicate_queue` — **9 read-only/draft tools total**), and Exception-First **Duplicados** Web UI (`apps/web/src/DuplicatesPanel.tsx`).
- **Control #4 — 8-Day SII Claim Window & Post-Cession Credit Note Inoponibilidad (`cl.sii_8day_claim_window` — Ley 19.983 Art. 3 & 9):** Pure deterministic evaluator (`packages/core/src/evaluate-claim-window.ts`) and 5th formal `tla-ts` model (`packages/core/models/claim_window.tla.ts`) enforcing `not_applicable` for `DTE 61`/`DTE 34`, never-false-`clean` `sii_rcv` receipt coverage, urgent 8-day claim deadline alerts (`CLAIM_WINDOW_EXPIRING_URGENT`), irrevocable acceptance after 8 calendar days, and `CREDIT_NOTE_INOPONIBLE_LEY_19983` blocks on post-cession credit notes.
- **Tamper-Evident Signed Audit Pack Bundles (Canonical JSON + SHA-256 + HMAC-SHA256):** Portable bitemporal audit exports (`GET /api/obligations/:id/audit-bundle`, `POST /api/audit-bundles/verify`, `AuditDrawer.tsx` one-click `.json` download with inline copyable SHA-256 & HMAC key fingerprints, and offline CLI verification via `pnpm cli audit-bundle` / `pnpm cli verify-bundle`).
- **Real-Browser Playwright E2E Suite (`pnpm test:browser`):** Headless Chromium end-to-end verification (`tests/e2e/single-origin.spec.ts`) wired into CI against the built single-origin server (`http://127.0.0.1:4100`) and seeded PostgreSQL 17, covering fail-closed sign-in, Multi-RUT FORCE RLS switching, all 5 UI tabs, fail-closed payment batch blocking, and the Bitemporal Audit Drawer.
- **Robot CLI (`@cotejo/cli`):** Read-only, agent-ergonomic structured JSON CLI (`pnpm cli health`, `queue`, `reconciliation`, `duplicates`, `audit <id>`, `audit-bundle <id>`, offline `verify-bundle <file>`, `policies`, `mcp-tools`, `mcp-call <tool>`, and offline `check-file <file>`) for ops scripts and autonomous coding agents without UI scraping or bypassing human approval gates.
- **Local Better-auth PG17 Sessions & Self-Service Scoped `/mcp` API Keys:** `httpOnly` cookie sessions backed by PostgreSQL 17 (`GET /api/session`, `POST /api/session/active-entity`), explicit JSON CSRF protection (`jsonCsrfGuard`), revocable SHA-256-hashed `/mcp` API keys (`Authorization: Bearer ctk_...`) scoped to `(tenantId, legalEntityId)` — strictly read-only + draft-proposal only — managed live via `apps/web/src/ApiKeysPanel.tsx` (`/api/auth/api-keys*`).
- **Cumulative Policy Engine (`shadow → propose → enforce`):** Append-only versioned rules (`packages/core/src/policy-engine.ts`, `packages/core/models/policy_lifecycle.tla.ts`), live Policy Management UI (`apps/web/src/PolicyPanel.tsx`), and inline suggestions in `ExceptionInbox` that never relax `cl.rpetc_cession` and always require authenticated human confirmation.

## Monorepo Architecture (5 + 2)

| Package | Responsibility |
|---|---|
| `packages/core` (`@cotejo/core`) | Pure deterministic domain logic (cession, reconciliation, economic duplicates, 8-day claim window, policy engine) + 5 `tla-ts` formal TLA+ models + BDD/`fast-check` tests (zero I/O) |
| `packages/db` (`@cotejo/db`) | PostgreSQL 17 bitemporal append-only ledger + `FORCE ROW LEVEL SECURITY` (`app_runtime`) + least-privilege auth store (`auth_runtime`) + tamper-evident signed audit bundle builder/verifier |
| `packages/adapters` (`@cotejo/adapters`) | Chilean RUT Modulo 11, SII RCV CSV, SII RPETC CSV/XML, Chilean Bank CSV & OFX/QFX parsers, fail-closed payment batch CSV exporter |
| `packages/mcp` (`@cotejo/mcp`) | Strictly read-only + signed draft-proposal MCP server — 9 tools (`check_cession`, `check_reconciliation`, `check_duplicates`, `get_exception_queue`, `get_reconciliation_queue`, `get_duplicate_queue`, `get_audit_pack`, `list_policies`, `propose_decision_draft`) |
| `packages/cli` (`@cotejo/cli`) | AX-First Robot CLI with structured JSON output, deterministic exit codes (`0`/`2`/`1`), `/mcp` caller, offline SII/Bank file parser, and offline signed audit bundle verification |
| `apps/server` (`@cotejo/server`) | Single-origin Hono API + Better-auth local PG17 sessions + explicit JSON CSRF guard + signed audit bundle endpoints + scoped `/mcp` API keys & Streamable HTTP mount |
| `apps/web` (`@cotejo/web`) | Exception-First Inbox, Bitemporal Signed Audit Drawer, Bank Reconciliation, Economic Duplicates, Policy Engine & Scoped MCP API Keys UI (React 19, TanStack Router w/ Zod `validateSearch`, TanStack Query, TanStack Table) |

## Full Verification Suite

```bash
pnpm verify:boundaries && pnpm test:tla && pnpm typecheck && pnpm test && pnpm build:web && pnpm test:db && pnpm test:e2e && pnpm dev:seed && pnpm test:browser
```

## License

Apache License 2.0 — see [LICENSE](LICENSE).
