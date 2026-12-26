import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import type { CotejoTelemetryEvent, VaultLockPolicy } from '@cotejo/core';
import {
  assertRuntimeRole,
  createPool,
  upsertTenantMembership,
  type TenantScope,
} from '@cotejo/db';
import { createCotejoApp } from '../src/app.js';
import { createCotejoAuth } from '../src/auth.js';
import {
  VaultPortError,
  type VaultCredentialMetadata,
  type VaultServicePort,
} from '../src/vault-routes.js';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';
const AUTH_RUNTIME_URL =
  process.env.DATABASE_AUTH_URL ??
  'postgres://auth_runtime:auth_runtime_dev_only@127.0.0.1:5439/cotejo_dev';

function mergeSetCookies(res: Response, jar: Map<string, string>): void {
  const rawList =
    typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : res.headers.get('set-cookie')
        ? [res.headers.get('set-cookie')!]
        : [];

  for (const raw of rawList) {
    const [pair, ...attrs] = raw.split(';').map((s) => s.trim());
    if (!pair) continue;
    const eqIdx = pair.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = pair.slice(0, eqIdx);
    const value = pair.slice(eqIdx + 1);
    const isExpired = attrs.some((a) => /^max-age=0$/i.test(a));
    if (isExpired || value === '') {
      jar.delete(name);
    } else {
      jar.set(name, value);
    }
  }
}

function cookieHeader(jar: Map<string, string>): string {
  return Array.from(jar.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function isStrictSubsetPolicy(
  current: VaultLockPolicy,
  candidate: VaultLockPolicy,
): boolean {
  const hostSet = new Set(current.hosts);
  const opSet = new Set(current.operations);
  if (!candidate.hosts.every((h) => hostSet.has(h))) return false;
  if (!candidate.operations.every((o) => opSet.has(o))) return false;
  if (current.expiresAt !== null) {
    if (candidate.expiresAt === null) return false;
    if (new Date(candidate.expiresAt).getTime() > new Date(current.expiresAt).getTime()) {
      return false;
    }
  }
  return true;
}

/**
 * Kody-Lock stateful test harness implementing `VaultServicePort` with
 * per-scope isolation, monotonic narrowing, CAS widen confirmation, and
 * terminal revocation (never returning ciphertext).
 */
function createTestKodyVaultPort(): VaultServicePort & {
  storedCiphertexts: Map<string, string>;
} {
  interface StoredRecord {
    scopeKey: string;
    meta: VaultCredentialMetadata;
    pendingWidenPolicy: VaultLockPolicy | null;
  }

  const records = new Map<string, StoredRecord>();
  const storedCiphertexts = new Map<string, string>();
  const scopeKey = (s: TenantScope) => `${s.tenantId}:${s.legalEntityId}`;

  function getOrThrow(scope: TenantScope, id: string): StoredRecord {
    const rec = records.get(id);
    if (!rec || rec.scopeKey !== scopeKey(scope)) {
      throw new VaultPortError('VAULT_CREDENTIAL_NOT_FOUND', `Credential ${id} not found`);
    }
    return rec;
  }

  return {
    storedCiphertexts,
    async listCredentials(scope) {
      const key = scopeKey(scope);
      return Array.from(records.values())
        .filter((r) => r.scopeKey === key)
        .map((r) => ({
          ...r.meta,
          // Deliberately attach an unexpected field to prove route sanitizer strips it!
          ...({ ciphertext: 'SHOULD_BE_STRIPPED_BY_ROUTE' } as unknown as Record<
            string,
            never
          >),
        }));
    },
    async createCredential(scope, input) {
      const id = crypto.randomUUID();
      const nowIso = new Date().toISOString();
      const serializedSecret =
        typeof input.secretPayload === 'string'
          ? input.secretPayload
          : JSON.stringify(input.secretPayload);
      storedCiphertexts.set(
        id,
        `wrapped:${crypto.createHash('sha256').update(serializedSecret).digest('hex')}`,
      );
      const meta: VaultCredentialMetadata = {
        id,
        provider: input.provider,
        label: input.label,
        status: 'active',
        createdBy: input.actorId,
        createdAt: nowIso,
        updatedAt: nowIso,
        lock: {
          credentialId: id,
          seq: 1,
          lastEventKind: 'created',
          policy: {
            hosts: [...input.policy.hosts],
            operations: [...input.policy.operations],
            expiresAt: input.policy.expiresAt,
          },
          revoked: false,
          pendingWidenSeq: null,
        },
      };
      records.set(id, { scopeKey: scopeKey(scope), meta, pendingWidenPolicy: null });
      return meta;
    },
    async narrowCredential(scope, input) {
      const rec = getOrThrow(scope, input.credentialId);
      if (rec.meta.lock.revoked) {
        throw new VaultPortError(
          'VAULT_CREDENTIAL_REVOKED',
          'Cannot narrow a revoked credential',
        );
      }
      if (!isStrictSubsetPolicy(rec.meta.lock.policy, input.policy)) {
        throw new VaultPortError(
          'VAULT_INVALID_NARROW_POLICY',
          'Narrow policy must be a subset of current policy',
        );
      }
      const nextSeq = rec.meta.lock.seq + 1;
      rec.pendingWidenPolicy = null; // Intervening narrow voids any pending widen!
      rec.meta = {
        ...rec.meta,
        updatedAt: new Date().toISOString(),
        lock: {
          ...rec.meta.lock,
          seq: nextSeq,
          lastEventKind: 'narrowed',
          policy: {
            hosts: [...input.policy.hosts],
            operations: [...input.policy.operations],
            expiresAt: input.policy.expiresAt,
          },
          pendingWidenSeq: null,
        },
      };
      return rec.meta;
    },
    async requestWiden(scope, input) {
      const rec = getOrThrow(scope, input.credentialId);
      if (rec.meta.lock.revoked) {
        throw new VaultPortError(
          'VAULT_CREDENTIAL_REVOKED',
          'Cannot widen a revoked credential',
        );
      }
      const nextSeq = rec.meta.lock.seq + 1;
      rec.pendingWidenPolicy = {
        hosts: [...input.proposedPolicy.hosts],
        operations: [...input.proposedPolicy.operations],
        expiresAt: input.proposedPolicy.expiresAt,
      };
      rec.meta = {
        ...rec.meta,
        updatedAt: new Date().toISOString(),
        lock: {
          ...rec.meta.lock,
          seq: nextSeq,
          lastEventKind: 'widen_requested',
          pendingWidenSeq: nextSeq,
        },
      };
      return rec.meta;
    },
    async confirmWiden(scope, input) {
      const rec = getOrThrow(scope, input.credentialId);
      if (rec.meta.lock.revoked) {
        throw new VaultPortError(
          'VAULT_CREDENTIAL_REVOKED',
          'Cannot confirm widen on a revoked credential',
        );
      }
      if (
        rec.pendingWidenPolicy === null ||
        rec.meta.lock.pendingWidenSeq !== input.baseSeq ||
        rec.meta.lock.seq !== input.baseSeq
      ) {
        throw new VaultPortError(
          'VAULT_STALE_WIDEN_CAS',
          `Stale widen CAS: expected seq=${rec.meta.lock.pendingWidenSeq ?? 'none'}, received baseSeq=${input.baseSeq}`,
        );
      }
      const nextSeq = rec.meta.lock.seq + 1;
      const widenedPolicy = rec.pendingWidenPolicy;
      rec.pendingWidenPolicy = null;
      rec.meta = {
        ...rec.meta,
        updatedAt: new Date().toISOString(),
        lock: {
          ...rec.meta.lock,
          seq: nextSeq,
          lastEventKind: 'widen_confirmed',
          policy: widenedPolicy,
          pendingWidenSeq: null,
        },
      };
      return rec.meta;
    },
    async revokeCredential(scope, input) {
      const rec = getOrThrow(scope, input.credentialId);
      if (rec.meta.lock.revoked) {
        throw new VaultPortError(
          'VAULT_CREDENTIAL_REVOKED',
          'Credential is already revoked (terminal)',
        );
      }
      storedCiphertexts.delete(input.credentialId);
      rec.pendingWidenPolicy = null;
      rec.meta = {
        ...rec.meta,
        status: 'revoked',
        updatedAt: new Date().toISOString(),
        lock: {
          ...rec.meta.lock,
          seq: rec.meta.lock.seq + 1,
          lastEventKind: 'revoked',
          revoked: true,
          pendingWidenSeq: null,
        },
      };
      return rec.meta;
    },
  };
}

describe('Vault HTTP Routes, RBAC, CSRF, CAS Widening, Terminal Revocation & Telemetry Integration', () => {
  let adminPool: pg.Pool;
  let runtimePool: pg.Pool;
  let authPool: pg.Pool;

  const tenantId = crypto.randomUUID();
  const legalEntityId = crypto.randomUUID();
  const origin = 'http://localhost:5173';
  const authBaseUrl = 'http://127.0.0.1:4100';
  const draftSecret = 'vault-routes-draft-secret-32chars!!';
  const betterAuthSecret = 'vault-routes-better-auth-secret-32!';

  beforeAll(async () => {
    adminPool = createPool(ADMIN_URL);
    runtimePool = createPool(RUNTIME_URL);
    authPool = createPool(AUTH_RUNTIME_URL);

    await assertRuntimeRole(runtimePool, 'app_runtime');
    await assertRuntimeRole(authPool, 'auth_runtime');

    await adminPool.query(`INSERT INTO tenants (id, name) VALUES ($1, 'Vault E2E Corp')`, [
      tenantId,
    ]);
    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES ($1, $2, 'Vault E2E SpA', 'CL')`,
      [tenantId, legalEntityId],
    );
  });

  afterAll(async () => {
    await authPool.end();
    await runtimePool.end();
    await adminPool.end();
  });

  it('1. Fails closed with 503 VAULT_NOT_CONFIGURED when vault port is omitted', async () => {
    const app = createCotejoApp({
      pool: runtimePool,
      allowedOrigins: [origin],
      webBaseUrl: origin,
      draftSigningSecret: draftSecret,
      resolveSession: async () => ({
        actorId: 'owner@vault.test',
        role: 'owner',
        scope: { tenantId, legalEntityId },
      }),
    });

    const healthRes = await app.request('/api/health');
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toMatchObject({ ok: true, vaultConfigured: false });

    const listRes = await app.request('/api/vault/credentials');
    expect(listRes.status).toBe(503);
    expect(await listRes.json()).toEqual({ error: 'VAULT_NOT_CONFIGURED' });

    const createRes = await app.request('/api/vault/credentials', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({
        provider: 'banco_chile',
        label: 'Test',
        secretPayload: 'secret',
        policy: { hosts: ['api.bancochile.cl'], operations: ['read'], expiresAt: null },
      }),
    });
    expect(createRes.status).toBe(503);
    expect(await createRes.json()).toEqual({ error: 'VAULT_NOT_CONFIGURED' });
  });

  it('2. Enforces real Better-auth RBAC (viewer/controller/cfo/owner), JSON CSRF 403, CAS baseSeq 409, terminal revoke, zero ciphertext leak, and redacted onEvent', async () => {
    const vaultPort = createTestKodyVaultPort();
    const telemetryEvents: CotejoTelemetryEvent[] = [];

    const auth = createCotejoAuth({
      authPool,
      secret: betterAuthSecret,
      baseURL: authBaseUrl,
      trustedOrigins: [origin, authBaseUrl],
    });

    const app = createCotejoApp({
      pool: runtimePool,
      auth,
      authPool,
      allowedOrigins: [origin, authBaseUrl],
      webBaseUrl: origin,
      draftSigningSecret: draftSecret,
      vault: vaultPort,
      onEvent: (ev) => {
        telemetryEvents.push(ev);
      },
    });

    async function registerUserWithRole(
      role: 'owner' | 'admin' | 'cfo' | 'controller' | 'analyst' | 'viewer',
    ) {
      const email = `${role}-${crypto.randomUUID().slice(0, 8)}@vault.test`;
      const jar = new Map<string, string>();
      const res = await app.request('/api/auth/sign-up/email', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify({
          email,
          password: 'VaultRolePass2026!',
          name: `${role} user`,
        }),
      });
      expect(res.status).toBe(200);
      const json = (await res.json()) as { user: { id: string } };
      mergeSetCookies(res, jar);
      await upsertTenantMembership(authPool, {
        userId: json.user.id,
        tenantId,
        legalEntityId,
        role,
      });
      return {
        email,
        readHeaders: { cookie: cookieHeader(jar) },
        mutateHeaders: {
          'content-type': 'application/json',
          origin,
          cookie: cookieHeader(jar),
        },
      };
    }

    const owner = await registerUserWithRole('owner');
    const cfo = await registerUserWithRole('cfo');
    const controller = await registerUserWithRole('controller');
    const viewer = await registerUserWithRole('viewer');

    // Cross-origin JSON POST MUST be blocked by jsonCsrfGuard with 403 CSRF_BLOCKED
    const csrfRes = await app.request('/api/vault/credentials', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://evil.example.com',
        cookie: owner.readHeaders.cookie,
      },
      body: JSON.stringify({
        provider: 'banco_chile',
        label: 'CSRF Attempt',
        secretPayload: 'secret-value',
        policy: { hosts: ['api.bancochile.cl'], operations: ['read'], expiresAt: null },
      }),
    });
    expect(csrfRes.status).toBe(403);
    expect(await csrfRes.json()).toMatchObject({ error: 'CSRF_BLOCKED' });

    // Viewer blocked with 403 FORBIDDEN_ROLE on create
    const viewerCreateRes = await app.request('/api/vault/credentials', {
      method: 'POST',
      headers: viewer.mutateHeaders,
      body: JSON.stringify({
        provider: 'banco_chile',
        label: 'Viewer Attempt',
        secretPayload: 'secret-value',
        policy: { hosts: ['api.bancochile.cl'], operations: ['read'], expiresAt: null },
      }),
    });
    expect(viewerCreateRes.status).toBe(403);
    expect(await viewerCreateRes.json()).toMatchObject({
      error: 'FORBIDDEN_ROLE',
      currentRole: 'viewer',
    });

    // Owner creates a credential with a large PEM-like payload (> 1024 chars, no 512-char cap!)
    const largePemPayload = `-----BEGIN PRIVATE KEY-----\n${'A'.repeat(1400)}\n-----END PRIVATE KEY-----`;
    const createRes = await app.request('/api/vault/credentials', {
      method: 'POST',
      headers: owner.mutateHeaders,
      body: JSON.stringify({
        provider: 'banco_chile',
        label: 'Banco de Chile Producción',
        secretPayload: { clientId: 'bc-prod-1', pem: largePemPayload },
        policy: {
          hosts: ['api.bancochile.cl', 'oauth.bancochile.cl'],
          operations: ['statements:read', 'balances:read'],
          expiresAt: '2027-01-01T00:00:00.000Z',
        },
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as VaultCredentialMetadata;
    expect(created.provider).toBe('banco_chile');
    expect(created.status).toBe('active');
    expect(created.lock.seq).toBe(1);
    expect(created.lock.lastEventKind).toBe('created');
    expect(JSON.stringify(created)).not.toContain('BEGIN PRIVATE KEY');
    expect(JSON.stringify(created)).not.toContain('ciphertext');

    // GET /api/vault/credentials returns metadata only — sanitizer strips accidental ciphertext!
    const listRes = await app.request('/api/vault/credentials', {
      headers: viewer.readHeaders,
    });
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).not.toContain('SHOULD_BE_STRIPPED_BY_ROUTE');
    expect(listText).not.toContain('ciphertext');
    expect(listText).not.toContain('BEGIN PRIVATE KEY');

    // Viewer blocked on narrow, widen-request, widen-confirm, and revoke
    for (const suffix of ['narrow', 'widen-request', 'widen-confirm', 'revoke']) {
      const blocked = await app.request(`/api/vault/credentials/${created.id}/${suffix}`, {
        method: 'POST',
        headers: viewer.mutateHeaders,
        body: JSON.stringify({}),
      });
      expect(blocked.status).toBe(403);
      expect(await blocked.json()).toMatchObject({
        error: 'FORBIDDEN_ROLE',
        currentRole: 'viewer',
      });
    }

    // Controller CAN narrow (strict subset) -> seq 2
    const narrowRes = await app.request(`/api/vault/credentials/${created.id}/narrow`, {
      method: 'POST',
      headers: controller.mutateHeaders,
      body: JSON.stringify({
        policy: {
          hosts: ['api.bancochile.cl'],
          operations: ['statements:read'],
          expiresAt: '2027-01-01T00:00:00.000Z',
        },
        reason: 'Restrict to statements endpoint only',
      }),
    });
    expect(narrowRes.status).toBe(200);
    const narrowed = (await narrowRes.json()) as VaultCredentialMetadata;
    expect(narrowed.lock.seq).toBe(2);
    expect(narrowed.lock.lastEventKind).toBe('narrowed');
    expect(narrowed.lock.policy.hosts).toEqual(['api.bancochile.cl']);

    // Controller CANNOT widen via narrow (400 VAULT_INVALID_NARROW_POLICY)
    const badNarrowRes = await app.request(`/api/vault/credentials/${created.id}/narrow`, {
      method: 'POST',
      headers: controller.mutateHeaders,
      body: JSON.stringify({
        policy: {
          hosts: ['api.bancochile.cl', 'oauth.bancochile.cl'],
          operations: ['statements:read'],
          expiresAt: '2027-01-01T00:00:00.000Z',
        },
      }),
    });
    expect(badNarrowRes.status).toBe(400);
    expect(await badNarrowRes.json()).toMatchObject({
      error: 'VAULT_INVALID_NARROW_POLICY',
    });

    // Controller gets 403 FORBIDDEN_ROLE on widen-confirm
    const controllerWidenConfirm = await app.request(
      `/api/vault/credentials/${created.id}/widen-confirm`,
      {
        method: 'POST',
        headers: controller.mutateHeaders,
        body: JSON.stringify({ baseSeq: 2 }),
      },
    );
    expect(controllerWidenConfirm.status).toBe(403);
    expect(await controllerWidenConfirm.json()).toMatchObject({
      error: 'FORBIDDEN_ROLE',
      currentRole: 'controller',
    });

    // CFO requests widen -> seq 3, pendingWidenSeq = 3
    const widenReqRes = await app.request(
      `/api/vault/credentials/${created.id}/widen-request`,
      {
        method: 'POST',
        headers: cfo.mutateHeaders,
        body: JSON.stringify({
          proposedPolicy: {
            hosts: ['api.bancochile.cl', 'oauth.bancochile.cl'],
            operations: ['statements:read', 'balances:read'],
            expiresAt: '2027-01-01T00:00:00.000Z',
          },
          reason: 'Re-enable OAuth token refresh host for daily pull',
        }),
      },
    );
    expect(widenReqRes.status).toBe(200);
    const widenRequested = (await widenReqRes.json()) as VaultCredentialMetadata;
    expect(widenRequested.lock.seq).toBe(3);
    expect(widenRequested.lock.pendingWidenSeq).toBe(3);

    // CFO CANNOT confirm widen -> 403 FORBIDDEN_ROLE (strictly owner/admin!)
    const cfoConfirmRes = await app.request(
      `/api/vault/credentials/${created.id}/widen-confirm`,
      {
        method: 'POST',
        headers: cfo.mutateHeaders,
        body: JSON.stringify({ baseSeq: 3 }),
      },
    );
    expect(cfoConfirmRes.status).toBe(403);
    expect(await cfoConfirmRes.json()).toMatchObject({
      error: 'FORBIDDEN_ROLE',
      currentRole: 'cfo',
    });

    // Owner with STALE baseSeq gets 409 VAULT_STALE_WIDEN_CAS
    const staleCasRes = await app.request(
      `/api/vault/credentials/${created.id}/widen-confirm`,
      {
        method: 'POST',
        headers: owner.mutateHeaders,
        body: JSON.stringify({ baseSeq: 2 }),
      },
    );
    expect(staleCasRes.status).toBe(409);
    expect(await staleCasRes.json()).toMatchObject({
      error: 'VAULT_STALE_WIDEN_CAS',
    });

    // Owner with EXACT baseSeq=3 succeeds -> seq 4, hosts widened
    const confirmRes = await app.request(
      `/api/vault/credentials/${created.id}/widen-confirm`,
      {
        method: 'POST',
        headers: owner.mutateHeaders,
        body: JSON.stringify({ baseSeq: 3, reason: 'Owner approved OAuth host' }),
      },
    );
    expect(confirmRes.status).toBe(200);
    const widened = (await confirmRes.json()) as VaultCredentialMetadata;
    expect(widened.lock.seq).toBe(4);
    expect(widened.lock.lastEventKind).toBe('widen_confirmed');
    expect(widened.lock.pendingWidenSeq).toBeNull();
    expect(widened.lock.policy.hosts).toEqual([
      'api.bancochile.cl',
      'oauth.bancochile.cl',
    ]);

    // Intervening narrow voids pending widen so stale baseSeq fails with 409 VAULT_STALE_WIDEN_CAS
    const widenReq2 = await app.request(
      `/api/vault/credentials/${created.id}/widen-request`,
      {
        method: 'POST',
        headers: owner.mutateHeaders,
        body: JSON.stringify({
          proposedPolicy: {
            hosts: ['api.bancochile.cl', 'oauth.bancochile.cl'],
            operations: ['statements:read', 'balances:read', 'accounts:list'],
            expiresAt: '2027-06-01T00:00:00.000Z',
          },
          reason: 'Add accounts list operation',
        }),
      },
    );
    const req2Json = (await widenReq2.json()) as VaultCredentialMetadata;
    expect(req2Json.lock.pendingWidenSeq).toBe(5);

    const interveningNarrow = await app.request(
      `/api/vault/credentials/${created.id}/narrow`,
      {
        method: 'POST',
        headers: controller.mutateHeaders,
        body: JSON.stringify({
          policy: {
            hosts: ['api.bancochile.cl'],
            operations: ['statements:read'],
            expiresAt: '2027-01-01T00:00:00.000Z',
          },
        }),
      },
    );
    expect(interveningNarrow.status).toBe(200);

    const voidedConfirm = await app.request(
      `/api/vault/credentials/${created.id}/widen-confirm`,
      {
        method: 'POST',
        headers: owner.mutateHeaders,
        body: JSON.stringify({ baseSeq: 5 }),
      },
    );
    expect(voidedConfirm.status).toBe(409);
    expect(await voidedConfirm.json()).toMatchObject({
      error: 'VAULT_STALE_WIDEN_CAS',
    });

    // Revoke is TERMINAL: deletes ciphertext and blocks all subsequent mutations with 409
    const revokeRes = await app.request(`/api/vault/credentials/${created.id}/revoke`, {
      method: 'POST',
      headers: owner.mutateHeaders,
      body: JSON.stringify({ reason: 'Rotating bank certificate' }),
    });
    expect(revokeRes.status).toBe(200);
    const revoked = (await revokeRes.json()) as VaultCredentialMetadata;
    expect(revoked.status).toBe('revoked');
    expect(revoked.lock.revoked).toBe(true);
    expect(revoked.lock.lastEventKind).toBe('revoked');
    expect(vaultPort.storedCiphertexts.has(created.id)).toBe(false);

    const afterRevokeNarrow = await app.request(
      `/api/vault/credentials/${created.id}/narrow`,
      {
        method: 'POST',
        headers: owner.mutateHeaders,
        body: JSON.stringify({
          policy: {
            hosts: ['api.bancochile.cl'],
            operations: ['statements:read'],
            expiresAt: '2027-01-01T00:00:00.000Z',
          },
        }),
      },
    );
    expect(afterRevokeNarrow.status).toBe(409);
    expect(await afterRevokeNarrow.json()).toMatchObject({
      error: 'VAULT_CREDENTIAL_REVOKED',
    });

    const afterRevokeAgain = await app.request(
      `/api/vault/credentials/${created.id}/revoke`,
      {
        method: 'POST',
        headers: owner.mutateHeaders,
        body: JSON.stringify({ reason: 'Double revoke attempt' }),
      },
    );
    expect(afterRevokeAgain.status).toBe(409);
    expect(await afterRevokeAgain.json()).toMatchObject({
      error: 'VAULT_CREDENTIAL_REVOKED',
    });

    // Verify telemetry emitted strictly route templates (zero credential UUIDs or secrets!)
    const httpRoutes = telemetryEvents
      .filter((e): e is Extract<CotejoTelemetryEvent, { type: 'http.request' }> => e.type === 'http.request')
      .map((e) => e.route);
    expect(httpRoutes).toContain('/api/vault/credentials');
    expect(httpRoutes).toContain('/api/vault/credentials/:id/narrow');
    expect(httpRoutes).toContain('/api/vault/credentials/:id/widen-confirm');
    expect(httpRoutes).toContain('/api/vault/credentials/:id/revoke');
    const serializedTelemetry = JSON.stringify(telemetryEvents);
    expect(serializedTelemetry).not.toContain(created.id);
    expect(serializedTelemetry).not.toContain('BEGIN PRIVATE KEY');
  });
});
