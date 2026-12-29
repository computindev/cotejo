# Cotejo

> **Control Financiero Continuo por Excepción** — Open-core (Apache-2.0) bitemporal truth & decision infrastructure for Chile → LATAM (`v0.1.0` Pilot-Ready).

Cotejo inverts back-office financial verification: deterministic controls evaluate every Chilean DTE obligation into **`clean` (with explicit `clean_valid_until` TTL) | `exception` | `missing_evidence` | `not_applicable`** — **never** a false `clean` when official evidence (SII RCV, SII RPETC, or bank statement snapshots) is missing, partial, or stale.

Built **AX-First** ([docs/AX-FIRST-PRINCIPLES.md](docs/AX-FIRST-PRINCIPLES.md)): external AI agents (Claude, Gemini, Copilot, Codex) consume a strictly read-only + draft-proposal **Streamable HTTP MCP** surface (**12 tools**), while every binding decision requires authenticated human confirmation, compare-and-swap (`expectedAssessmentId`), and an immutable append-only audit trail.

[Distribution profiles](docs/DISTRIBUTION-PROFILES.md): `self-hosted` keeps the offline file workflow. `limited-sync` shows local service status only; it sends nothing.

[Índice completo de documentación](docs/INDEX.md) · [Visión 2027–2029](docs/vision/README.md) · [Diseño de seguridad](docs/vision/seguridad.md) · [API RPETC del SII](docs/vision/sii-rpetc.md) · [Matriz de compatibilidad de archivos](docs/FILE-COVERAGE-COMPATIBILITY.md) · [Comprobante verificable de revisión](docs/VERIFIABLE-REVIEW-RECEIPT.md) · [Plan de trabajo](https://github.com/computindev/cotejo/issues/2)

## 30-Second Local Demo (100% Local PostgreSQL 17 — Zero Cloud Dependencies)

```bash
git clone https://github.com/computindev/cotejo.git && cd cotejo
pnpm install
pnpm db:up && pnpm db:migrate && pnpm dev:seed
pnpm build:web && pnpm --filter @cotejo/server dev
```

1. **Open the single-origin Web UI:** visit [http://127.0.0.1:4100](http://127.0.0.1:4100).
2. **Sign in (local Better-auth PG17 session):**
   - Email: `cfo@grupoandino.cl`
   - Password: `CotejoDemo2026!`
3. **Switch Legal Entities (Multi-RUT BPO Isolation):** use the header entity switcher to toggle between **`Andino Logistica SpA`** and **`Andino Inmobiliaria Ltda`** — every query runs under PostgreSQL 17 `FORCE ROW LEVEL SECURITY` (`app_runtime`, `NOSUPERUSER NOBYPASSRLS`).
4. **Start on `Pagos` (the Semáforo):** green, yellow and red totals answer "what can I pay today?". Approve `Folio 4010`, then press **Preparar nómina** to download the verified batch. Also available:
   - **Cargar archivos:** drop SII purchases, SII cessions (RPETC) or bank statements (TXT, CSV, Excel, OFX), all at once. Cotejo detects each type, checks the company RUT and shows what changed. It also lists the exact months of cessions to request from the SII: an invoice turns green only when attested files, cover every day from its issue date to the latest download, and every file used is less than 24 hours old.
   - **Pedir aprobación:** share a single-use link by WhatsApp, email or Slack. The approver signs in and answers from a phone.
   - **Ayuda:** ask in Spanish. It runs locally with no API key, over the same read-only + draft MCP tools.
   - **Más → Conectar asistente (`/agentes`):** create a read-only key and copy the setup for Claude Desktop, Cursor or the CLI.
5. **Explore the expert views under `Más`, 4 Live Controls, Signed Audit Packs & Scoped MCP Keys:**
   - **Control #1 — Exception Inbox (`Bandeja`):** inspect ceded `Folio 4002` (`exception` → Factoring Austral S.A.), `Folio 4003` (`missing_evidence`), and `Folio 4001` (`clean` + active approval + duplicate ingestion badge). Press `J`/`K` to navigate and `Enter` to open the **Bitemporal Audit Drawer (`AS OF`)**, where you can download a tamper-evident **Signed Audit Pack (`.json`)** respecting the active `AS OF` cut with copyable `SHA-256` and `HMAC-SHA256` key fingerprints. Select an exception/missing row alongside `Folio 4001` and click **Exportar nómina bancaria** to observe fail-closed `409 PAYMENT_BATCH_BLOCKED`.
   - **Control #2 — Bank Reconciliation (`Conciliación`):** inspect `bank_feed` snapshot TTL coverage ("never false clean"), upload or paste Chilean CSV / OFX / QFX bank statements (or click **Cargar cartola demo (CSV)**), link partial `DTE 61` credit notes inline (`POST /api/obligations/:id/credit-notes`), and triage duplicate payments, overpayments ignoring credit notes, partial payments, and Ley 19.983 post-cession credit note blocks.
   - **Control #3 — Economic & Documentary Duplicates (`Duplicados`):** inspect `sii_rcv` snapshot coverage TTL, configure the economic duplicate window (`3`, `7`, `14`, `30` days), trigger on-demand scans (`POST /api/duplicates/scan`), and separate real economic duplicates (`Folio 4005` ↔ `Folio 4008`) & documentary amount conflicts from safe idempotent re-ingestions and re-invoices protected by full `DTE 61` credit-note annulments.
   - **Control #4 — Ley 19.983 8-Day Claim Window (`Plazo 8d`):** inspect `sii_rcv` coverage TTL, configure urgent deadline alerts (`1`, `2`, `3` days), run on-demand scans (`POST /api/claim-window/scan`), track 8-day claim countdowns & irrevocable acceptance (`Art. 3`), and flag post-cession credit notes that are legally unenforceable (`CREDIT_NOTE_INOPONIBLE_LEY_19983`, `Art. 9` — demonstrated live on ceded `Folio 4002` + `DTE 61 Folio 801`).
   - **Policy Engine (`Políticas` — `shadow → propose → enforce`):** create shadow rules, record `+ Match` / `+ Conflict` outcomes (including automatic `enforce → propose` demotion on conflict), test deterministic `409` lifecycle guards, and apply inline policy suggestions in `ExceptionInbox` with explicit human confirmation.
   - **Self-Service Scoped MCP Keys & Credential Vault (`Claves MCP`):** issue revocable SHA-256-hashed `ctk_...` API keys (`mcp:read`, `mcp:draft`) scoped to the active legal entity, copy a ready-to-paste Streamable HTTP MCP JSON snippet for Claude / Gemini / Codex, and govern private connector credentials under a **Credential Lock Policy** (create / narrow / CAS owner-confirmed widen / terminal revoke — zero ciphertext exposed over HTTP).

### Calling the Read-Only `/mcp` Surface with a Scoped API Key

`pnpm dev:seed` provisions a SHA-256-hashed, entity-scoped read-only `/mcp` API key for `Andino Logistica SpA`:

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
pnpm cli claim-window
pnpm cli audit <obligationId>
pnpm cli audit-bundle <obligationId> --out audit-4002.json
pnpm cli verify-bundle audit-4002.json   # 100% offline SHA-256 + optional HMAC-SHA256 verification
pnpm cli verify-receipt docs/vectors/review-receipt-v1/valid-receipt.synthetic.json --trust-store docs/vectors/review-receipt-v1/trust-store.synthetic.json --as-of 2026-12-28T15:00:00.000Z
pnpm cli policies
pnpm cli mcp-tools --api-key ctk_dev_andino_logistica_mcp_readonly_01
pnpm cli check-file <file> --kind auto   # 100% offline RCV / RPETC / Bank CSV & OFX check
pnpm cli catalog --pretty                # 100% offline versioned capability catalog (see docs/CAPABILITY-CATALOG.md)
```

## Production Deployment (Docker Compose)

Cotejo ships a self-contained, single-origin production stack ([Dockerfile](Dockerfile), [docker-compose.prod.yml](docker-compose.prod.yml), [.env.example](.env.example)) with a non-root container user (`cotejo`), an idempotent SHA-256-verified SQL migration runner (`scripts/migrate-db.mjs`), and least-privilege PostgreSQL 17 runtime roles (`app_runtime` + `auth_runtime`):

```bash
cp .env.example .env
# Edit .env and replace EVERY CHANGE_ME_* value with strong random secrets (openssl rand -hex 32)
docker compose -f docker-compose.prod.yml up -d --build
```

- **Idempotent Migrations (`pnpm db:migrate`):** tracks applied files and SHA-256 checksums in `schema_migrations`, safely baselines pre-initialized Docker dev databases, fails closed on checksum drift, and rotates `app_runtime` / `auth_runtime` / `dispatcher_role` / `vault_runtime` passwords from environment variables in production.
- **Health Check:** `GET /api/health` (wired into the Docker `HEALTHCHECK`).
- **Config Validation:** `docker compose --env-file .env.example -f docker-compose.prod.yml config -q` (running without `.env` intentionally fails closed when required secrets are unset).

## Key Capabilities (v0.1.0 Pilot-Ready — All 4 Controls Live)

- **Control #1 — SII DTE & RPETC Cession Gate (`cl.rpetc_cession`):** RCV CSV + SII cessions TXT parsers, Modulo-11 RUT normalization, strict `clean_valid_until` TTL enforcement, issue-date-to-today coverage across monthly files, automatic `superseded_by_recheck` on late cessions, and fail-closed payment batch CSV export.
- **Control #2 — Bank Statement CSV/OFX Reconciliation, Batch Reconciliation & Partial Credit Notes (`cl.bank_reconciliation`):** Chilean bank CSV & OFX/QFX parsers, deterministic obligation↔payment reconciliation, immutable batch-vs-statement reconciliation dossiers with 5-state model, account/currency control totals, ambiguity holds & human resolutions ([docs/BATCH-BANK-RECONCILIATION.md](docs/BATCH-BANK-RECONCILIATION.md)), formal `tla-ts` verification, live API (`GET /api/reconciliation`, `GET /api/reconciliation/batches`, `POST /api/reconciliation/statements/import`, `POST /api/reconciliation/resolutions`, `POST /api/ingest/bank-statement`, `POST /api/obligations/:id/credit-notes`), MCP tools (`check_reconciliation`, `get_reconciliation_queue`), and **Conciliación** UI.
- **Control #3 — Economic & Documentary Duplicate Detection (`cl.duplicate_obligation`):** Pure deterministic documentary-mismatch & economic near-duplicate engine with `DTE 61` full-annulment guard, formal `tla-ts` verification, live API (`GET /api/duplicates`, `POST /api/duplicates/scan`), MCP tools (`check_duplicates`, `get_duplicate_queue`), and **Duplicados** UI.
- **Control #4 — 8-Day SII Claim Window & Post-Cession Credit Note Inoponibilidad (`cl.sii_8day_claim_window` — Ley 19.983 Art. 3 & 9):** Pure deterministic evaluator + 5th formal `tla-ts` model, PG17 FORCE RLS repository, live API (`GET /api/claim-window`, `POST /api/claim-window/scan`), MCP tools (`check_claim_window`, `get_claim_window_queue`), `pnpm cli claim-window`, and **Plazo 8d** UI.
- **Tamper-Evident Signed Audit Pack Bundles (`cotejo.audit_bundle.v1`):** Canonical JSON + `SHA-256` + `HMAC-SHA256` bitemporal audit exports (`GET /api/obligations/:id/audit-bundle`, `POST /api/audit-bundles/verify`, one-click download in `AuditDrawer.tsx`, and offline CLI verification).
- **Local Better-auth PG17 Sessions & Self-Service Scoped `/mcp` API Keys:** `httpOnly` cookie sessions (`auth_runtime`), explicit JSON CSRF protection (`jsonCsrfGuard`), and revocable entity-scoped `ctk_...` API keys managed via **Claves MCP**.
- **Cumulative Policy Engine (`shadow → propose → enforce`):** Append-only versioned rules, formal `tla-ts` lifecycle model, live **Políticas** UI, and inline suggestions requiring authenticated human confirmation.
- **PG17 Credential Vault, Hardened Egress Broker & Formal TLA+ Suite (`004_credential_vault.sql`, `@cotejo/db/vault`, `@cotejo/adapters/broker`):** Private `vault` schema with strict 4-role isolation (`app_runtime` zero privileges, `auth_runtime` zero ciphertext `SELECT`, `vault_runtime` worker-only with zero ledger privileges, `dispatcher_role` 4-column discovery only), RSA-OAEP-SHA256 + AES-256-GCM envelope encryption into non-serializable `OpaqueCredentialHandle`, DNS/TLS IP-pinned SSRF-guarded egress broker, and 7 formal `tla-ts` models (`bitemporal_coverage`, `policy_lifecycle`, `reconciliation`, `economic_duplicate`, `claim_window`, `credential_vault`, `verified_batch`).
- **Honest-Coverage Pull Adapter SPI, `SyncDispatcher` & Zero-OTel `onEvent` Telemetry (`@cotejo/adapters/live`, `003_sync_coverage.sql`):** Pure fail-closed `deriveCoverage(proof)` (`fast-check` fault-injected), hardened `BancoChileProvider` (Node 22 `node:crypto` RS256, zero env reads, exhaustive pagination) and experimental `SiiPullAdapter` (both `readiness: 'fixture_only'`, writing `sync_runs` only so manual snapshots are never overwritten), membership `role` RBAC (`403 FORBIDDEN_ROLE`), and a zero-dependency redacted `onEvent` telemetry hook (route templates only, zero OTel/PII).
- **Real-Browser Playwright E2E Suite (`pnpm test:browser`):** Headless Chromium E2E across all 6 UI views, Multi-RUT FORCE RLS switching, fail-closed payment batch blocking, and signed audit bundle download.

## Monorepo Architecture (5 + 2)

| Package | Responsibility |
|---|---|
| `packages/core` (`@cotejo/core`) | Pure deterministic domain logic (cession, reconciliation, economic duplicates, 8-day claim window, policy engine, verified batch, multi-company isolation, fail-closed `deriveCoverage`) + 7 `tla-ts` formal TLA+ models + BDD/`fast-check` tests (zero I/O) |
| `packages/db` (`@cotejo/db`) | PostgreSQL 17 bitemporal append-only ledger + `FORCE ROW LEVEL SECURITY` (`app_runtime`) + least-privilege auth store (`auth_runtime`) + private `@cotejo/db/vault` subpath (`vault_runtime`) + tamper-evident signed audit bundle builder/verifier |
| `packages/adapters` (`@cotejo/adapters`) | Chilean RUT Modulo 11, SII RCV CSV, SII cessions TXT, RPETC CSV/XML, Chilean Bank CSV & OFX/QFX parsers, fail-closed payment batch CSV exporter, plus isolated `@cotejo/adapters/broker` & `@cotejo/adapters/live` subpaths (forbidden in MCP & Web UI) |
| `packages/mcp` (`@cotejo/mcp`) | Strictly read-only + signed draft-proposal MCP server — **12 tools** (`check_cession`, `check_claim_window`, `check_duplicates`, `check_reconciliation`, `get_audit_pack`, `get_claim_window_queue`, `get_duplicate_queue`, `get_exception_queue`, `get_reconciliation_queue`, `get_semaforo`, `list_policies`, `propose_decision_draft`) |
| `packages/cli` (`@cotejo/cli`) | AX-First Robot CLI with structured JSON output, deterministic exit codes (`0`/`2`/`1`), `claim-window`, `/mcp` caller, offline SII/Bank file parser, and offline signed audit bundle verification |
| `apps/server` (`@cotejo/server`) | Single-origin Hono API + Better-auth local PG17 sessions + explicit JSON CSRF guard + signed audit bundle endpoints + scoped `/mcp` API keys & Streamable HTTP mount |
| `apps/web` (`@cotejo/web`) | `Pagos` Semáforo home, universal upload, batch history, `/review` approval links and `Ayuda`, plus 6 expert views (`Bandeja`, `Conciliación`, `Duplicados`, `Plazo 8d`, `Políticas`, `Claves MCP`) + Bitemporal Signed Audit Drawer (React 19, TanStack Router w/ Zod `validateSearch`, TanStack Query, TanStack Table) |

## Full Verification Suite

```bash
pnpm verify:boundaries && pnpm test:tla && pnpm typecheck && pnpm test && pnpm build:web && pnpm build:server && pnpm verify:oss-package && pnpm verify:catalog && pnpm verify:rpetc-homologation && pnpm verify:omitted-revenue-13w && pnpm build:limited-sync && pnpm verify:profiles && pnpm db:migrate && pnpm db:migrate && pnpm test:db && pnpm test:e2e && pnpm dev:seed && pnpm test:browser && pnpm verify:autonomous-exit && pnpm verify:portability
```

## Contributing, Security & License

- Engineering invariants & PR guide: [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md)
- Vulnerability disclosure & security architecture: [SECURITY.md](SECURITY.md)
- License: Apache License 2.0 — see [LICENSE](LICENSE)
