# `@cotejo/cli` — AX-First Robot CLI

Zero-bloat, read-only / inspection CLI for **Cotejo**, built for both human operators (`--pretty`) and autonomous coding agents (default compact JSON + deterministic exit codes).

Strictly honors Cotejo's AX-First invariant: the CLI **never** bypasses authenticated human confirmation for financial mutations or payment batch exports. Agents inspect state, run offline file checks, and request non-binding HMAC-signed decision drafts via `/mcp`.

## Deterministic Exit Codes

| Exit Code | Meaning |
| --- | --- |
| `0` | Clean / OK (no exceptions or missing evidence) |
| `1` | Usage, network, authentication, HTTP, MCP, or parse error (JSON error envelope on `stderr`) |
| `2` | Exceptions or `missing_evidence` found (`queue`, `reconciliation`, `duplicates`), or `check-file` found a file the upload would refuse |

## Global Options & Environment Variables

| Option | Environment Variable | Default | Description |
| --- | --- | --- | --- |
| `--url <baseUrl>` | `COTEJO_URL` | `http://127.0.0.1:4100` | Cotejo API origin |
| `--api-key <key>` | `COTEJO_API_KEY` | — | Scoped `ctk_...` MCP Bearer API key |
| `--cookie <cookie>` | `COTEJO_COOKIE` | — | Better-auth session cookie for `/api/*` |
| `--pretty` | — | `false` | Human-readable aligned table/summary output |
| `-h`, `--help` | — | — | Show CLI help |
| `-v`, `--version` | — | — | Print CLI version |

## Usage Examples

Run from the monorepo root via `pnpm cli`:

```bash
# Help & health check
pnpm cli --help
pnpm cli health --pretty

# Exception-first control queues (exit 2 if any exception/missing_evidence exists, 0 if clean)
pnpm cli queue --cookie "$COTEJO_COOKIE"
pnpm cli queue --all --pretty --cookie "$COTEJO_COOKIE"
pnpm cli reconciliation --cookie "$COTEJO_COOKIE"
pnpm cli duplicates --window-days 7 --cookie "$COTEJO_COOKIE"

# Bitemporal audit pack (point-in-time AS OF)
pnpm cli audit <obligationId> --as-of 2026-11-01T12:00:00Z --cookie "$COTEJO_COOKIE"

# Policies
pnpm cli policies --include-archived --pretty --cookie "$COTEJO_COOKIE"

# Streamable HTTP MCP (scoped Bearer ctk_... API key)
pnpm cli mcp-tools --api-key "$COTEJO_API_KEY" --pretty
pnpm cli mcp-call check_cession --api-key "$COTEJO_API_KEY" --args '{"obligationId":"<uuid>"}'
pnpm cli mcp-call get_exception_queue --api-key "$COTEJO_API_KEY"
pnpm cli mcp-call propose_decision_draft --api-key "$COTEJO_API_KEY" --args '{"obligationId":"<uuid>","expectedAssessmentId":"<uuid>","proposedAction":"hold_payment","rationale":"Pending RPETC verification","agentLabel":"robot-cli"}'

# 100% OFFLINE deterministic file parsing & sanity check (no Postgres or server required)
pnpm cli check-file ./sii-rcv.csv
pnpm cli check-file ./rpetc-cessions.xml --kind rpetc-xml --pretty
pnpm cli check-file ./cartola-banco.ofx --kind bank
```
