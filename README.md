# Cotejo

> **Estado actual · Demo local autónoma con datos sintéticos · Piloto cerrado (`HOLD_CLOSED`)**
>
> Este repositorio ejecuta **control financiero local y autónomo con datos sintéticos** (`self-hosted`), sin cuenta alojada, sin credenciales de terceros y sin conexiones en vivo al SII ni a bancos. La compuerta de habilitación para piloto real (`0.1.0-pilot-rc1`) permanece cerrada en **`HOLD_CLOSED`** por motivo `MISSING_INDEPENDENT_BOUNDARY_REVIEW` (`0/6` revisiones humanas independientes firmadas fuera de automatización) — véase el [Acta pública de habilitación previa al piloto](docs/PILOT-READINESS-ACT.md). Todos los formatos de archivo SII y bancarios figuran en **`uncorroborated_disabled`** para piloto real hasta completar corroboración privada autorizada — véase la [Matriz de compatibilidad y cobertura de archivos](docs/FILE-COVERAGE-COMPATIBILITY.md). **La firma bancaria y el movimiento de dinero permanecen siempre fuera de Cotejo.**

Cotejo (Apache-2.0) inverts back-office financial verification with deterministic, bitemporal controls over Chilean DTE obligations: **`clean` (with explicit `clean_valid_until` TTL) | `exception` | `missing_evidence` | `not_applicable`** — **never** a false `clean` when official evidence (`sii_rcv`, `sii_rpetc`, or `bank_feed` snapshots) is missing, partial, or stale.

Built **AX-First** ([docs/AX-FIRST-PRINCIPLES.md](docs/AX-FIRST-PRINCIPLES.md)): external AI agents (Claude, Gemini, Copilot, Codex) consume a strictly read-only + draft-proposal **Streamable HTTP MCP** surface (**12 tools**), while every binding decision requires authenticated human confirmation, compare-and-swap (`expectedAssessmentId`), and an immutable append-only audit trail.

**Distribution profiles & boundaries** ([docs/DISTRIBUTION-PROFILES.md](docs/DISTRIBUTION-PROFILES.md)):
- **`self-hosted` (default autonomous profile):** full local PostgreSQL 17 workflow (manual file import, deterministic controls, local sessions, read-only/draft MCP, and optional local Credential Vault). Operates 100% offline with synthetic data; real-data pilot remains `HOLD_CLOSED`.
- **`limited-sync` (isolated local status-only artifact):** compiled separately (`pnpm build:limited-sync`) with **no** vault, **no** file uploads, **no** sessions, **no** MCP, and **no** outbound sync transport — exposes only `GET /`, `GET /api/health`, and stdin schema check `preflight.cjs`.
- **Automatic RPETC query vs manual files vs mobile demo:** automatic SII RPETC API queries (`SiiPullAdapter`, `BancoChileProvider`, and `sii.rpetc.debtor.api_evaluation`) remain **`pendiente` / `fixture_only`** (`automaticChannelEnabled: false`, gated by [docs/RPETC-HOMOLOGATION-GATE.md](docs/RPETC-HOMOLOGATION-GATE.md)); manual file import works locally with synthetic fixtures (enforcing attested `downloadedAt` on `sii_rpetc`, while `sii_rcv` and `bank_feed` record server upload/ingestion time); the guided mobile demo (`/guia`) is a self-contained synthetic comprehension demo with `0/5` human usability sessions executed yet ([docs/MOBILE-GUIDED-REVIEW-USABILITY.md](docs/MOBILE-GUIDED-REVIEW-USABILITY.md)).

[Índice completo de documentación](docs/INDEX.md) · [Acta de habilitación (`HOLD_CLOSED`)](docs/PILOT-READINESS-ACT.md) · [Matriz de compatibilidad de archivos](docs/FILE-COVERAGE-COMPATIBILITY.md) · [Perfiles de distribución](docs/DISTRIBUTION-PROFILES.md) · [Compuerta RPETC](docs/RPETC-HOMOLOGATION-GATE.md) · [Comprobante verificable de revisión](docs/VERIFIABLE-REVIEW-RECEIPT.md) · [Visión 2027–2029](docs/vision/README.md)

## Capability Status Matrix (Traceable to Published Decisions)

| Capability | Current Status | Executable Test / Verifier | Limit / Boundary | Stable Link |
| --- | --- | --- | --- | --- |
| **Autonomous local file workflow (`self-hosted`)** — 4 controls, 4 synthetic cycles & optional local Credential Vault | **Local synthetic demo** (real-pilot formats `uncorroborated_disabled`) | `pnpm --filter @cotejo/adapters test src/cycles/four-file-cycles.test.ts` · `pnpm test:db && pnpm test:e2e` | Synthetic data only; `sii_rpetc` enforces attested `downloadedAt` (max 24h, re-upload cannot renew TTL), while `sii_rcv` & `bank_feed` record server upload/ingestion time; real formats require private authorized corroboration | [docs/FILE-COVERAGE-COMPATIBILITY.md](docs/FILE-COVERAGE-COMPATIBILITY.md) · [docs/FOUR-SYNTHETIC-FILE-CYCLES.md](docs/FOUR-SYNTHETIC-FILE-CYCLES.md) |
| **Pilot enablement gate (`0.1.0-pilot-rc1`)** | **Closed (`HOLD_CLOSED`)** | `pnpm verify:autonomous-exit` | Blocked by `MISSING_INDEPENDENT_BOUNDARY_REVIEW` (`0/6` independent human boundary reviews signed outside automation); not open for real-data pilot | [docs/PILOT-READINESS-ACT.md](docs/PILOT-READINESS-ACT.md) |
| **Isolated status artifact (`limited-sync`)** | **Local status-only artifact** (zero sync transport) | `pnpm build:limited-sync && pnpm verify:profiles` | Separate build (`dist/limited-sync/`); exposes only `GET /`, `GET /api/health`, and stdin `preflight.cjs`; zero vault, files, sessions, MCP, or outbound delivery | [docs/DISTRIBUTION-PROFILES.md](docs/DISTRIBUTION-PROFILES.md) |
| **Automatic SII RPETC query & pull adapters (`SiiPullAdapter`, `BancoChileProvider`)** | **Closed / `pendiente`** (`automaticChannelEnabled: false`, `fixture_only`) | `pnpm verify:rpetc-homologation` · `pnpm verify:catalog` | Offline contract simulator and `fixture_only` pull adapters only; `UNK-RPETC-01..05` open, zero live holder authorization or SII homologation; manual files remain fallback | [docs/RPETC-HOMOLOGATION-GATE.md](docs/RPETC-HOMOLOGATION-GATE.md) · [docs/CAPABILITY-CATALOG.md](docs/CAPABILITY-CATALOG.md) |
| **Guided mobile review (`/guia`)** | **Local synthetic demo** (`0/5` human sessions executed) | `pnpm test:browser -- tests/e2e/mobile-guided-review.spec.ts` | Self-contained synthetic dossier (`Comercial del Pacífico SpA`), read-only comprehension guide; never requests third-party credentials or performs binding approvals/exports | [docs/MOBILE-GUIDED-REVIEW-USABILITY.md](docs/MOBILE-GUIDED-REVIEW-USABILITY.md) |
| **Portable Verifiable Review Receipt (`cotejo.review_receipt.v1`) vs Signed Audit Pack (`cotejo.audit_bundle.v1`)** | **Local synthetic verification** (Ed25519 offline + separate authenticated currency check) | `pnpm cli verify-receipt docs/vectors/review-receipt-v1/valid-receipt.synthetic.json --trust-store docs/vectors/review-receipt-v1/trust-store.synthetic.json --as-of 2026-12-28T15:00:00.000Z` | Portable receipt verifies Ed25519 offline without raw files or HMAC secrets (`currencyVerification.status: "unknown"` offline, `mayAuthorizePayment: false`); `cotejo.audit_bundle.v1` is the internal shared-secret HMAC historical bundle | [docs/VERIFIABLE-REVIEW-RECEIPT.md](docs/VERIFIABLE-REVIEW-RECEIPT.md) |
| **Open Sync Protocol (`cotejo.open_sync.v1`)** | **Simulated / fixture-only** (no live hosted service) | `pnpm --filter @cotejo/adapters test src/open-sync/open-sync.test.ts` | Offline synthetic vectors and simulated receiver only; passing conformance does not authorize a live service; binding approvals remain strictly local | [docs/OPEN-SYNC-PROTOCOL.md](docs/OPEN-SYNC-PROTOCOL.md) |
| **Read-only + draft MCP (`@cotejo/mcp`, 12 tools) & Robot CLI (`@cotejo/cli`)** | **Local autonomous demo** | `pnpm verify:boundaries` · `pnpm test` | Read-only + signed draft proposal (`propose_decision_draft`) only; zero binding approval, vault/signer access, or payment execution | [docs/AX-FIRST-PRINCIPLES.md](docs/AX-FIRST-PRINCIPLES.md) |
| **Banking signature & payment execution** | **Out of scope (external to Cotejo)** | `pnpm test:tla` · `pnpm test` | Cotejo exports fail-closed payment batch CSVs (`isBankConfirmation: false`); bank signing, custody, and money movement occur strictly outside Cotejo | [docs/DISTRIBUTION-PROFILES.md](docs/DISTRIBUTION-PROFILES.md) · [docs/vision/README.md](docs/vision/README.md) |

## 30-Second Local Synthetic Demo (`self-hosted` — PostgreSQL 17, Zero Cloud Dependencies)

```bash
git clone https://github.com/computindev/cotejo.git && cd cotejo
pnpm install
pnpm db:up && pnpm db:migrate && pnpm dev:seed
pnpm build:web && pnpm --filter @cotejo/server dev
```

1. **Open the single-origin Web UI:** visit [http://127.0.0.1:4100](http://127.0.0.1:4100) (or open `/guia` directly for the self-contained synthetic mobile comprehension demo without signing in).
2. **Sign in (local Better-auth PG17 session with synthetic seeded users):**
   - Email: `cfo@grupoandino.cl`
   - Password: `CotejoDemo2026!`
3. **Switch Legal Entities (Multi-RUT BPO Isolation):** use the header entity switcher to toggle between synthetic entities **`Andino Logistica SpA`** and **`Andino Inmobiliaria Ltda`** — every query runs under PostgreSQL 17 `FORCE ROW LEVEL SECURITY` (`app_runtime`, `NOSUPERUSER NOBYPASSRLS`).
4. **Start on `Pagos` (the Semáforo):** green, yellow and red totals answer "what can I pay today?" on the local synthetic dataset. Approve `Folio 4010`, then press **Preparar nómina** to download the verified batch CSV (`isBankConfirmation: false`; banking signature happens outside Cotejo). Also available:
   - **Cargar archivos:** drop synthetic SII purchases (`sii_rcv`), SII cessions (`sii_rpetc`) or bank statements (`bank_feed` — TXT, CSV, Excel, OFX). Cotejo detects each type, checks the company RUT and shows what changed. For `sii_rpetc`, it requires an attested download timestamp (`downloadedAt`, max 24h TTL, never renewed by re-uploading old bytes) and lists the exact missing periods from issue date to download date; for `sii_rcv` and `bank_feed`, manual uploads currently record server upload/ingestion time (`now`). All formats remain `uncorroborated_disabled` for real-data pilot ([docs/FILE-COVERAGE-COMPATIBILITY.md](docs/FILE-COVERAGE-COMPATIBILITY.md)).
   - **Pedir aprobación:** share a local single-use review link. The approver signs in and confirms or rejects from a phone; binding approval stays local and never moves money.
   - **Ayuda:** ask in Spanish. Runs locally with no external LLM API key, over the same read-only + draft MCP tools.
   - **Más → Conectar asistente (`/agentes`):** create a read-only key and copy the setup for Claude Desktop, Cursor or the CLI.
5. **Explore the expert views under `Más`, 4 Local Controls, Audit Artifacts & Scoped MCP Keys:**
   - **Control #1 — Exception Inbox (`Bandeja`):** inspect ceded `Folio 4002` (`exception` → Factoring Austral S.A.), `Folio 4003` (`missing_evidence`), and `Folio 4001` (`clean` + active approval + duplicate ingestion badge). Press `J`/`K` to navigate and `Enter` to open the **Bitemporal Audit Drawer (`AS OF`)**, where you can download a tamper-evident internal **Signed Audit Pack (`cotejo.audit_bundle.v1`, `.json`)** respecting the active `AS OF` cut with copyable `SHA-256` and shared-secret `HMAC-SHA256` key fingerprints (distinct from the portable Ed25519 **Verifiable Review Receipt `cotejo.review_receipt.v1`** in [docs/VERIFIABLE-REVIEW-RECEIPT.md](docs/VERIFIABLE-REVIEW-RECEIPT.md)). Select an exception/missing row alongside `Folio 4001` and click **Exportar nómina bancaria** to observe fail-closed `409 PAYMENT_BATCH_BLOCKED`.
   - **Control #2 — Bank Reconciliation (`Conciliación`):** inspect `bank_feed` snapshot TTL coverage ("never false clean"), upload or paste synthetic Chilean CSV / OFX / QFX bank statements (or click **Cargar cartola demo (CSV)**), link partial `DTE 61` credit notes inline (`POST /api/obligations/:id/credit-notes`), and triage duplicate payments, overpayments ignoring credit notes, partial payments, and Ley 19.983 post-cession credit note blocks.
   - **Control #3 — Economic & Documentary Duplicates (`Duplicados`):** inspect `sii_rcv` snapshot coverage TTL, configure the economic duplicate window (`3`, `7`, `14`, `30` days), trigger on-demand scans (`POST /api/duplicates/scan`), and separate real economic duplicates (`Folio 4005` ↔ `Folio 4008`) & documentary amount conflicts from safe idempotent re-ingestions and re-invoices protected by full `DTE 61` credit-note annulments.
   - **Control #4 — Ley 19.983 8-Day Claim Window (`Plazo 8d`):** inspect `sii_rcv` coverage TTL, configure urgent deadline alerts (`1`, `2`, `3` days), run on-demand scans (`POST /api/claim-window/scan`), track 8-day claim countdowns & irrevocable acceptance (`Art. 3`), and flag post-cession credit notes that are legally unenforceable (`CREDIT_NOTE_INOPONIBLE_LEY_19983`, `Art. 9` — demonstrated on synthetic ceded `Folio 4002` + `DTE 61 Folio 801`).
   - **Policy Engine (`Políticas` — `shadow → propose → enforce`):** create shadow rules, record `+ Match` / `+ Conflict` outcomes (including automatic `enforce → propose` demotion on conflict), test deterministic `409` lifecycle guards, and apply inline policy suggestions in `ExceptionInbox` with explicit human confirmation.
   - **Self-Service Scoped MCP Keys & Optional Local Credential Vault (`Claves MCP` — `self-hosted` only):** issue revocable SHA-256-hashed `ctk_...` API keys (`mcp:read`, `mcp:draft`) scoped to the active legal entity, copy a ready-to-paste Streamable HTTP MCP JSON snippet for Claude / Gemini / Codex, and inspect the optional local **Credential Lock Policy** (`self-hosted` only; completely absent from `limited-sync` — zero ciphertext exposed over HTTP).

### Calling the Read-Only `/mcp` Surface with a Scoped API Key

`pnpm dev:seed` provisions a SHA-256-hashed, entity-scoped read-only `/mcp` API key for synthetic entity `Andino Logistica SpA`:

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
pnpm cli verify-bundle audit-4002.json   # 100% offline internal HMAC audit-bundle verification (cotejo.audit_bundle.v1)
pnpm cli verify-receipt docs/vectors/review-receipt-v1/valid-receipt.synthetic.json --trust-store docs/vectors/review-receipt-v1/trust-store.synthetic.json --as-of 2026-12-28T15:00:00.000Z   # 100% offline Ed25519 portable receipt verification (cotejo.review_receipt.v1; offline currency=unknown)
pnpm cli policies
pnpm cli mcp-tools --api-key ctk_dev_andino_logistica_mcp_readonly_01
pnpm cli check-file <file> --kind auto   # 100% offline RCV / RPETC / Bank CSV & OFX check
pnpm cli catalog --pretty                # 100% offline versioned capability catalog (see docs/CAPABILITY-CATALOG.md)
```

## Self-Hosted Docker Stack (`self-hosted` Profile Only)

Cotejo ships a self-contained, single-origin container stack ([Dockerfile](Dockerfile), [docker-compose.prod.yml](docker-compose.prod.yml), [.env.example](.env.example)) strictly for the **`self-hosted`** profile (never `limited-sync`), with a non-root container user (`cotejo`), an idempotent SHA-256-verified SQL migration runner (`scripts/migrate-db.mjs`), and least-privilege PostgreSQL 17 runtime roles (`app_runtime` + `auth_runtime`). Note: packaging this container does **not** open a real-data pilot — pilot enablement remains `HOLD_CLOSED` ([docs/PILOT-READINESS-ACT.md](docs/PILOT-READINESS-ACT.md)) and all file formats remain `uncorroborated_disabled` ([docs/FILE-COVERAGE-COMPATIBILITY.md](docs/FILE-COVERAGE-COMPATIBILITY.md)).

```bash
cp .env.example .env
# Edit .env and replace EVERY CHANGE_ME_* value with strong random secrets (openssl rand -hex 32)
docker compose -f docker-compose.prod.yml up -d --build
```

- **Idempotent Migrations (`pnpm db:migrate`):** tracks applied files and SHA-256 checksums in `schema_migrations`, safely baselines pre-initialized Docker dev databases, fails closed on checksum drift, and rotates `app_runtime` / `auth_runtime` / `dispatcher_role` / `vault_runtime` passwords from environment variables when configured.
- **Health Check:** `GET /api/health` (wired into the Docker `HEALTHCHECK`).
- **Config Validation:** `docker compose --env-file .env.example -f docker-compose.prod.yml config -q` (running without `.env` intentionally fails closed when required secrets are unset).

## Implemented Capabilities (Local Autonomous & Simulated Scope — Pilot `HOLD_CLOSED`)

- **Control #1 — SII DTE & RPETC Cession Gate (`cl.rpetc_cession`):** RCV CSV + SII cessions TXT parsers, Modulo-11 RUT normalization, strict `clean_valid_until` TTL enforcement anchored to attested `downloadedAt` on `sii_rpetc` (re-uploading old bytes cannot renew TTL), issue-date-to-download-date coverage across monthly files, automatic `superseded_by_recheck` on late cessions, and fail-closed payment batch CSV export (`isBankConfirmation: false`; banking signature remains outside Cotejo).
- **Control #2 — Bank Statement CSV/OFX/XLSX Reconciliation, Batch Reconciliation & Partial Credit Notes (`cl.bank_reconciliation`):** Chilean bank CSV, safe XLSX & OFX/QFX parsers, deterministic obligation↔payment reconciliation, immutable batch-vs-statement reconciliation dossiers with 5-state model, account/currency control totals, ambiguity holds & human resolutions ([docs/BATCH-BANK-RECONCILIATION.md](docs/BATCH-BANK-RECONCILIATION.md)), formal `tla-ts` verification, local API, MCP tools (`check_reconciliation`, `get_reconciliation_queue`), and **Conciliación** UI.
- **Control #3 — Economic & Documentary Duplicate Detection (`cl.duplicate_obligation`):** Pure deterministic documentary-mismatch & economic near-duplicate engine with `DTE 61` full-annulment guard, formal `tla-ts` verification, local API (`GET /api/duplicates`, `POST /api/duplicates/scan`), MCP tools (`check_duplicates`, `get_duplicate_queue`), and **Duplicados** UI.
- **Control #4 — 8-Day SII Claim Window & Post-Cession Credit Note Inoponibilidad (`cl.sii_8day_claim_window` — Ley 19.983 Art. 3 & 9):** Pure deterministic evaluator + formal `tla-ts` model, PG17 FORCE RLS repository, local API (`GET /api/claim-window`, `POST /api/claim-window/scan`), MCP tools (`check_claim_window`, `get_claim_window_queue`), `pnpm cli claim-window`, and **Plazo 8d** UI.
- **Two Distinct Audit Artifacts — Portable Verifiable Review Receipt (`cotejo.review_receipt.v1`) vs Historical Signed Audit Pack (`cotejo.audit_bundle.v1`):**
  - **Portable Verifiable Review Receipt (`cotejo.review_receipt.v1`):** asymmetric Ed25519 JWS ([docs/VERIFIABLE-REVIEW-RECEIPT.md](docs/VERIFIABLE-REVIEW-RECEIPT.md)) verifiable 100% offline against an issuer public trust store without sharing raw bank statements or HMAC secrets; separates local integrity/provenance from authenticated online currency (`GET /api/review-receipts/status`) and always sets `mayAuthorizePayment: false`.
  - **Historical Signed Audit Pack (`cotejo.audit_bundle.v1`):** internal bitemporal export with canonical JSON + `SHA-256` + shared-secret `HMAC-SHA256` (`GET /api/obligations/:id/audit-bundle`, `POST /api/audit-bundles/verify`, `AuditDrawer.tsx`, `pnpm cli verify-bundle`), correlatable from a portable receipt via `auditBundleRef` without disclosing the HMAC secret.
- **Local Better-auth PG17 Sessions & Self-Service Scoped `/mcp` API Keys:** `httpOnly` cookie sessions (`auth_runtime`), explicit JSON CSRF protection (`jsonCsrfGuard`), and revocable entity-scoped `ctk_...` API keys managed via **Claves MCP**.
- **Cumulative Policy Engine (`shadow → propose → enforce`):** Append-only versioned rules, formal `tla-ts` lifecycle model, **Políticas** UI, and inline suggestions requiring authenticated human confirmation.
- **Optional Local PG17 Credential Vault (`self-hosted` only), Hardened Egress Broker & Formal TLA+ Suite (`004_credential_vault.sql`, `@cotejo/db/vault`, `@cotejo/adapters/broker`):** Private `vault` schema with strict 4-role isolation (`app_runtime` zero privileges, `auth_runtime` zero ciphertext `SELECT`, `vault_runtime` worker-only with zero ledger privileges, `dispatcher_role` 4-column discovery only), RSA-OAEP-SHA256 + AES-256-GCM envelope encryption into non-serializable `OpaqueCredentialHandle`, DNS/TLS IP-pinned SSRF-guarded egress broker, and 7 formal `tla-ts` models (`bitemporal_coverage`, `policy_lifecycle`, `reconciliation`, `economic_duplicate`, `claim_window`, `credential_vault`, `verified_batch`). Excluded completely from `limited-sync` builds.
- **Simulated / `fixture_only` Pull Adapters & RPETC Homologation Gate (`@cotejo/adapters/live`, `@cotejo/adapters/rpetc`, `003_sync_coverage.sql`):** Pure fail-closed `deriveCoverage(proof)` (`fast-check` fault-injected), `BancoChileProvider` and `SiiPullAdapter` (both `readiness: 'fixture_only'`, writing `sync_runs` only so manual snapshots are never overwritten), offline RPETC debtor contract simulator (`automaticChannelEnabled: false`, all API cells `pendiente` in [docs/RPETC-HOMOLOGATION-GATE.md](docs/RPETC-HOMOLOGATION-GATE.md)), membership `role` RBAC (`403 FORBIDDEN_ROLE`), and a zero-dependency redacted `onEvent` telemetry hook (route templates only, zero OTel/PII).
- **Real-Browser Playwright E2E Suite (`pnpm test:browser`):** Headless Chromium E2E across UI views, guided mobile synthetic demo (`/guia`), Multi-RUT FORCE RLS switching, fail-closed payment batch blocking, and signed audit bundle download.

## Monorepo Architecture (5 + 2)

| Package | Responsibility |
|---|---|
| `packages/core` (`@cotejo/core`) | Pure deterministic domain logic (cession, reconciliation, economic duplicates, 8-day claim window, policy engine, verified batch, review receipt schema, multi-company isolation, pilot readiness gate, fail-closed `deriveCoverage`) + 7 `tla-ts` formal TLA+ models + BDD/`fast-check` tests (zero I/O) |
| `packages/db` (`@cotejo/db`) | PostgreSQL 17 bitemporal append-only ledger + `FORCE ROW LEVEL SECURITY` (`app_runtime`) + least-privilege auth store (`auth_runtime`) + optional local `@cotejo/db/vault` subpath (`vault_runtime`, `self-hosted` only) + internal HMAC audit bundle & Ed25519 receipt status repositories |
| `packages/adapters` (`@cotejo/adapters`) | Chilean RUT Modulo 11, SII RCV CSV, SII cessions TXT, RPETC CSV/XML, Chilean Bank CSV/XLSX & OFX/QFX parsers, fail-closed payment batch CSV exporter, offline Ed25519 receipt verifier, offline RPETC simulator & homologation gate, offline Open Sync reference simulator, capability catalog, plus isolated `@cotejo/adapters/broker` & `@cotejo/adapters/live` (`fixture_only`) subpaths (forbidden in MCP & Web UI) |
| `packages/mcp` (`@cotejo/mcp`) | Strictly read-only + signed draft-proposal MCP server — **12 tools** (`check_cession`, `check_claim_window`, `check_duplicates`, `check_reconciliation`, `get_audit_pack`, `get_claim_window_queue`, `get_duplicate_queue`, `get_exception_queue`, `get_reconciliation_queue`, `get_semaforo`, `list_policies`, `propose_decision_draft`) |
| `packages/cli` (`@cotejo/cli`) | AX-First Robot CLI with structured JSON output, deterministic exit codes (`0`/`2`/`1`), `claim-window`, `/mcp` caller, offline SII/Bank file parser, offline internal audit-bundle verification (`verify-bundle`), offline Ed25519 receipt verification (`verify-receipt`), and offline capability catalog (`catalog`) |
| `apps/server` (`@cotejo/server`) | Single-origin Hono API (`self-hosted`) + Better-auth local PG17 sessions + explicit JSON CSRF guard + signed audit bundle & receipt status endpoints + scoped `/mcp` API keys & Streamable HTTP mount; separate `limited-sync` entrypoint (`dist/limited-sync/server.cjs`) |
| `apps/web` (`@cotejo/web`) | `Pagos` Semáforo home, universal upload, batch history, `/guia` local synthetic mobile demo, `/review` approval links and `Ayuda`, plus 6 expert views (`Bandeja`, `Conciliación`, `Duplicados`, `Plazo 8d`, `Políticas`, `Claves MCP`) + Bitemporal Signed Audit Drawer (React 19, `@ui-sdk/react`, TanStack Router w/ Zod `validateSearch`, TanStack Query, TanStack Table) |

## Full Verification Suite

```bash
pnpm verify:boundaries && pnpm test:tla && pnpm typecheck && pnpm test && pnpm build:web && pnpm build:server && pnpm verify:drills --offline && pnpm build:limited-sync && pnpm verify:profiles && pnpm db:migrate && pnpm db:migrate && pnpm test:db && pnpm test:e2e && pnpm dev:seed && pnpm test:browser && pnpm verify:autonomous-exit && pnpm verify:portability
```

## Contributing, Security & License

- Engineering invariants & PR guide: [CONTRIBUTING.md](CONTRIBUTING.md) and [AGENTS.md](AGENTS.md)
- Vulnerability disclosure & security architecture: [SECURITY.md](SECURITY.md)
- License: Apache License 2.0 — see [LICENSE](LICENSE)
