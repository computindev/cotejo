# Security Policy

## Supported Versions

Security fixes are applied to the `main` branch and released in `0.1.x` pilot builds.

| Version | Supported |
| --- | --- |
| `0.1.x` (`main`) | Yes |

## Reporting a Vulnerability

**Please do not report security vulnerabilities via public GitHub issues.**

Report suspected vulnerabilities privately using **GitHub Security Advisories**:

- https://github.com/computindev/cotejo/security/advisories/new

Include:
- Affected component, route, SQL policy, or invariant
- Clear reproduction steps or minimal proof-of-concept
- Estimated impact (e.g., tenant isolation bypass, CSRF, privilege escalation, audit tampering)

We aim to acknowledge reports within **48 hours** and coordinate remediation and disclosure once a fix is verified.

## Security Model & Enforced Invariants

Cotejo is designed as fail-closed financial control infrastructure with defense-in-depth enforced in PostgreSQL, HTTP middleware, and static boundary checks:

1. **PostgreSQL 17 `FORCE ROW LEVEL SECURITY` & Least-Privilege Role Separation**
   - `app_runtime` (`NOSUPERUSER NOBYPASSRLS`): granted `SELECT, INSERT` ONLY on financial ledger tables (zero `UPDATE`, zero `DELETE`). Every tenant query executes inside `withTenantTx` with transaction-local `app.tenant_id` and `app.legal_entity_id` settings; startup enforces non-superuser status via `assertRuntimeRole`.
   - `auth_runtime` (`NOSUPERUSER NOBYPASSRLS`): isolated to Better-auth session tables, `tenant_memberships`, and SHA-256-hashed `mcp_api_keys` (zero privileges on financial ledger tables).
   - `dispatcher_role` (`NOSUPERUSER NOBYPASSRLS`): read-only access to snapshot freshness metadata only (zero financial payloads).
2. **Read-Only + Draft-Proposal MCP Surface (`@cotejo/mcp`)**
   - Scoped `Bearer ctk_...` API keys are stored SHA-256 hashed at rest, bound to `(tenant_id, legal_entity_id)`, and restricted to `mcp:read` / `mcp:draft`.
   - MCP tools cannot approve payments, mutate ledger state, or bypass human confirmation; `propose_decision_draft` only produces a short-lived HMAC-signed human review link.
3. **Explicit JSON CSRF Protection (`jsonCsrfGuard`)**
   - Because standard CSRF checks skip `application/json`, `jsonCsrfGuard` explicitly validates trusted origins on all mutating `/api/*` endpoints (including Better-auth and financial decision endpoints).
4. **Fail-Closed Payment Export & Never False `clean`**
   - Missing, partial, or stale evidence never degrades to `clean`.
   - `buildPaymentBatchCsv` blocks the entire batch if any obligation is not `clean`, has an expired `clean_valid_until`, or lacks an active `approve_for_payment` decision.
5. **Tamper-Evident Signed Audit Bundles**
   - Bitemporal audit exports (`cotejo.audit_bundle.v1`) use canonical JSON serialization, `SHA-256` payload digests, and `HMAC-SHA256` signatures verifiable 100% offline via `pnpm cli verify-bundle`.

## Production Deployment Hardening Checklist

- Replace every `CHANGE_ME_*` value from `.env.example` with unique, cryptographically random secrets (>= 32 bytes).
- Serve Cotejo behind TLS (`WEB_BASE_URL=https://...`) so session cookies are automatically issued with the `Secure` attribute.
- Keep `DATABASE_ADMIN_URL` restricted to the one-shot migration job (`scripts/migrate-db.mjs`); never expose superuser credentials to the `cotejo` runtime container.
- Run the application container as the non-root `cotejo` user defined in [Dockerfile](Dockerfile).
- Rotate `APP_RUNTIME_PASSWORD`, `AUTH_RUNTIME_PASSWORD`, `BETTER_AUTH_SECRET`, and `DRAFT_SIGNING_SECRET` on a regular schedule.
