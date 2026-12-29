import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  assertRuntimeRole,
  createPool,
  evaluateAndPersistCession,
  hashMcpApiKey,
  ingestObligation,
  upsertTenantMembership,
} from '@cotejo/db';
import { createCotejoApp } from '../src/app.js';
import { ACTIVE_ENTITY_COOKIE_NAME, createCotejoAuth } from '../src/auth.js';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';
const AUTH_RUNTIME_URL =
  process.env.DATABASE_AUTH_URL ??
  'postgres://auth_runtime:auth_runtime_dev_only@127.0.0.1:5439/cotejo_dev';

/**
 * Extracts `Set-Cookie` headers from a Fetch `Response` and merges `name=value`
 * pairs into a mutable cookie jar (handling `Max-Age=0` deletions).
 */
function mergeSetCookies(res: Response, jar: Map<string, string>): string[] {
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

  return rawList;
}

function cookieHeaderFromJar(jar: Map<string, string>): string {
  return Array.from(jar.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

describe('Better-auth Local PG17 Sessions, Multi-RUT Switching & Scoped MCP API Keys (Integration)', () => {
  let adminPool: pg.Pool;
  let runtimePool: pg.Pool;
  let authPool: pg.Pool;

  const tenantA = crypto.randomUUID();
  const entityA1 = crypto.randomUUID();
  const entityA2 = crypto.randomUUID();
  const tenantB = crypto.randomUUID();
  const entityB1 = crypto.randomUUID();

  const origin = 'http://localhost:5173';
  const authBaseUrl = 'http://127.0.0.1:4100';
  const draftSecret = 'auth-e2e-draft-secret-32-chars-min!';
  const betterAuthSecret = 'auth-e2e-better-auth-secret-32-chars!';

  const testEmail = `cfo-${crypto.randomUUID().slice(0, 8)}@andino-auth.test`;
  const testPassword = 'CotejoAuthTest2026!';
  const testName = 'CFO Auth Test';

  let app: ReturnType<typeof createCotejoApp>;

  beforeAll(async () => {
    adminPool = createPool(ADMIN_URL);
    runtimePool = createPool(RUNTIME_URL);
    authPool = createPool(AUTH_RUNTIME_URL);

    // Bootstrap two tenants + three legal entities with CL_RUT identifiers
    await adminPool.query(
      `INSERT INTO tenants (id, name)
       VALUES ($1, 'Grupo Andino Auth'), ($2, 'Grupo Rival S.A.')`,
      [tenantA, tenantB],
    );

    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES
         ($1, $2, 'Andino Entidad Uno SpA', 'CL'),
         ($1, $3, 'Andino Entidad Dos Ltda', 'CL'),
         ($4, $5, 'Rival Retail SpA', 'CL')`,
      [tenantA, entityA1, entityA2, tenantB, entityB1],
    );

    await adminPool.query(
      `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
       VALUES
         ($1, $2, $6, 'CL_RUT', $9),
         ($1, $3, $7, 'CL_RUT', $10),
         ($4, $5, $8, 'CL_RUT', $11)`,
      [
        tenantA,
        entityA1,
        entityA2,
        tenantB,
        entityB1,
        crypto.randomUUID(),
        crypto.randomUUID(),
        crypto.randomUUID(),
        '76111222-K',
        '76111333-1',
        '76999888-5',
      ],
    );

    // Seed one distinct obligation per legal entity under app_runtime (FORCE RLS)
    const oblA1 = await ingestObligation(runtimePool, { tenantId: tenantA, legalEntityId: entityA1 }, {
      issuerRut: '76086428-5',
      folio: '101',
      documentType: 'dte_33',
      amountClp: 5_000_000,
      issuedAt: new Date('2026-11-01T10:00:00Z'),
      effectiveAt: new Date('2026-11-01T10:00:00Z'),
      source: 'sii_rcv_csv',
      rawHash: `hash-a1-${tenantA}`,
    });
    await evaluateAndPersistCession(
      runtimePool,
      { tenantId: tenantA, legalEntityId: entityA1 },
      oblA1.obligationId,
    );

    const oblA2 = await ingestObligation(runtimePool, { tenantId: tenantA, legalEntityId: entityA2 }, {
      issuerRut: '76555444-3',
      folio: '202',
      documentType: 'dte_33',
      amountClp: 9_500_000,
      issuedAt: new Date('2026-11-02T10:00:00Z'),
      effectiveAt: new Date('2026-11-02T10:00:00Z'),
      source: 'sii_rcv_csv',
      rawHash: `hash-a2-${tenantA}`,
    });
    await evaluateAndPersistCession(
      runtimePool,
      { tenantId: tenantA, legalEntityId: entityA2 },
      oblA2.obligationId,
    );

    const oblB1 = await ingestObligation(runtimePool, { tenantId: tenantB, legalEntityId: entityB1 }, {
      issuerRut: '77890123-4',
      folio: '999',
      documentType: 'dte_33',
      amountClp: 42_000_000,
      issuedAt: new Date('2026-11-03T10:00:00Z'),
      effectiveAt: new Date('2026-11-03T10:00:00Z'),
      source: 'sii_rcv_csv',
      rawHash: `hash-b1-${tenantB}`,
    });
    await evaluateAndPersistCession(
      runtimePool,
      { tenantId: tenantB, legalEntityId: entityB1 },
      oblB1.obligationId,
    );

    const auth = createCotejoAuth({
      authPool,
      secret: betterAuthSecret,
      baseURL: authBaseUrl,
      trustedOrigins: [origin, authBaseUrl],
    });

    app = createCotejoApp({
      pool: runtimePool,
      auth,
      authPool,
      allowedOrigins: [origin, authBaseUrl],
      webBaseUrl: origin,
      draftSigningSecret: draftSecret,
    });
  });

  afterAll(async () => {
    await authPool.end();
    await runtimePool.end();
    await adminPool.end();
  });

  it('verifies least-privilege DB roles: auth_runtime cannot touch ledger tables & app_runtime stays append-only', async () => {
    expect(await assertRuntimeRole(runtimePool, 'app_runtime')).toEqual({
      currentUser: 'app_runtime',
      sessionUser: 'app_runtime',
    });
    expect(await assertRuntimeRole(authPool, 'auth_runtime')).toEqual({
      currentUser: 'auth_runtime',
      sessionUser: 'auth_runtime',
    });

    // Ledger assertRuntimeRole must reject auth_runtime
    await expect(assertRuntimeRole(authPool, 'app_runtime')).rejects.toThrow(
      /UNSAFE_DB_RUNTIME_ROLE/,
    );

    // auth_runtime has ZERO access to financial ledger tables
    await expect(authPool.query('SELECT id FROM obligations LIMIT 1')).rejects.toThrow(
      /permission denied/i,
    );
    await expect(authPool.query('SELECT id FROM assessments LIMIT 1')).rejects.toThrow(
      /permission denied/i,
    );
    await expect(authPool.query('SELECT id FROM decisions LIMIT 1')).rejects.toThrow(
      /permission denied/i,
    );

    // app_runtime still cannot UPDATE or DELETE ledger tables
    await expect(
      runtimePool.query(`UPDATE assessments SET summary = 'tampered'`),
    ).rejects.toThrow(/permission denied/i);
    await expect(runtimePool.query(`DELETE FROM obligations`)).rejects.toThrow(
      /permission denied/i,
    );
  });

  it('rejects unauthenticated requests with 401 and blocks cross-origin mutations with 403 CSRF_BLOCKED', async () => {
    // Unauthenticated GETs
    expect((await app.request('/api/session')).status).toBe(401);
    expect((await app.request('/api/queue')).status).toBe(401);
    expect((await app.request('/api/auth/api-keys')).status).toBe(401);

    // Unauthenticated MCP request without Origin is blocked by jsonCsrfGuard (403);
    // with allowed Origin (no session) it fails closed with 401.
    const mcpMissingOrigin = await app.request('/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(mcpMissingOrigin.status).toBe(403);
    expect(((await mcpMissingOrigin.json()) as { error: string }).error).toBe('CSRF_BLOCKED');

    const mcpUnauth = await app.request('/mcp', {
      method: 'POST',
      headers: {
        origin,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(mcpUnauth.status).toBe(401);

    // Cross-origin mutation on Better-auth sign-in blocked by jsonCsrfGuard
    const csrfSignIn = await app.request('/api/auth/sign-in/email', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://evil-attacker.example',
      },
      body: JSON.stringify({ email: testEmail, password: testPassword }),
    });
    expect(csrfSignIn.status).toBe(403);
    expect(((await csrfSignIn.json()) as { error: string }).error).toBe('CSRF_BLOCKED');

    // Missing Origin header on active-entity mutation blocked by jsonCsrfGuard
    const csrfNoOrigin = await app.request('/api/session/active-entity', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
      },
      body: JSON.stringify({ tenantId: tenantA, legalEntityId: entityA1 }),
    });
    expect(csrfNoOrigin.status).toBe(403);
    expect(((await csrfNoOrigin.json()) as { error: string }).error).toBe('CSRF_BLOCKED');
  });

  it('executes full Better-auth lifecycle: sign-up/sign-in -> httpOnly cookie -> entity 1 queue -> switch entity 2 -> cross-tenant 403 -> MCP API key create/use/revoke -> sign-out', async () => {
    const cookieJar = new Map<string, string>();

    // 1. Sign up via Better-auth POST /api/auth/sign-up/email (same-origin)
    const signUpRes = await app.request('/api/auth/sign-up/email', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin,
      },
      body: JSON.stringify({
        email: testEmail,
        password: testPassword,
        name: testName,
      }),
    });
    expect(signUpRes.status).toBe(200);
    const signUpJson = (await signUpRes.json()) as {
      user: { id: string; email: string; name: string };
    };
    expect(signUpJson.user.email).toBe(testEmail);
    const signUpCookies = mergeSetCookies(signUpRes, cookieJar);
    expect(signUpCookies.some((c) => /httponly/i.test(c))).toBe(true);

    // 2. Sign in with wrong password -> 401
    const badLogin = await app.request('/api/auth/sign-in/email', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin,
      },
      body: JSON.stringify({
        email: testEmail,
        password: 'WrongPassword123!',
      }),
    });
    expect(badLogin.status).toBe(401);

    // 3. Real sign-in with valid password -> fresh httpOnly session cookie
    cookieJar.clear();
    const signInRes = await app.request('/api/auth/sign-in/email', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin,
      },
      body: JSON.stringify({
        email: testEmail,
        password: testPassword,
      }),
    });
    expect(signInRes.status).toBe(200);
    const signInCookies = mergeSetCookies(signInRes, cookieJar);
    expect(signInCookies.length).toBeGreaterThanOrEqual(1);
    expect(signInCookies.some((c) => /httponly/i.test(c))).toBe(true);
    expect(cookieJar.size).toBeGreaterThanOrEqual(1);

    // 4. Before memberships are granted: /api/session shows authenticated with activeScope=null,
    //    while /api/queue fails closed with 403 NO_ACTIVE_ENTITY_MEMBERSHIP.
    const sessEmptyRes = await app.request('/api/session', {
      headers: { cookie: cookieHeaderFromJar(cookieJar) },
    });
    expect(sessEmptyRes.status).toBe(200);
    const sessEmptyJson = (await sessEmptyRes.json()) as {
      authenticated: boolean;
      activeScope: unknown;
      memberships: unknown[];
    };
    expect(sessEmptyJson.authenticated).toBe(true);
    expect(sessEmptyJson.activeScope).toBeNull();
    expect(sessEmptyJson.memberships).toEqual([]);

    const queueNoMember = await app.request('/api/queue', {
      headers: { cookie: cookieHeaderFromJar(cookieJar) },
    });
    expect(queueNoMember.status).toBe(403);

    // 5. Grant memberships to Entity A1 (first/default) and Entity A2 (NOT Tenant B!)
    await upsertTenantMembership(authPool, {
      userId: signUpJson.user.id,
      tenantId: tenantA,
      legalEntityId: entityA1,
      role: 'cfo',
    });
    await upsertTenantMembership(authPool, {
      userId: signUpJson.user.id,
      tenantId: tenantA,
      legalEntityId: entityA2,
      role: 'admin',
    });

    // 6. GET /api/session returns authenticated user, default activeScope=Entity A1, and 2 memberships
    const sess1Res = await app.request('/api/session', {
      headers: { cookie: cookieHeaderFromJar(cookieJar) },
    });
    expect(sess1Res.status).toBe(200);
    const sess1Json = (await sess1Res.json()) as {
      authenticated: boolean;
      user: { id: string; email: string; name: string };
      activeScope: { tenantId: string; legalEntityId: string; legalName: string; rut: string };
      memberships: Array<{
        tenantId: string;
        tenantName: string;
        legalEntityId: string;
        legalName: string;
        rut: string;
        role: string;
      }>;
    };
    expect(sess1Json).toMatchObject({
      authenticated: true,
      user: {
        id: signUpJson.user.id,
        email: testEmail,
        name: testName,
      },
      activeScope: {
        tenantId: tenantA,
        legalEntityId: entityA1,
        legalName: 'Andino Entidad Uno SpA',
        rut: '76111222-K',
      },
    });
    expect(sess1Json.memberships).toHaveLength(2);

    // 7. GET /api/queue returns ONLY Entity A1's obligation (folio 101)
    const queueA1Res = await app.request('/api/queue', {
      headers: { cookie: cookieHeaderFromJar(cookieJar) },
    });
    expect(queueA1Res.status).toBe(200);
    const queueA1Json = (await queueA1Res.json()) as {
      count: number;
      items: Array<{ folio: string }>;
    };
    expect(queueA1Json.count).toBe(1);
    expect(queueA1Json.items[0]?.folio).toBe('101');

    // 8. POST /api/session/active-entity switches to Entity A2 & sets httpOnly cookie
    const switchA2Res = await app.request('/api/session/active-entity', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin,
        cookie: cookieHeaderFromJar(cookieJar),
      },
      body: JSON.stringify({ tenantId: tenantA, legalEntityId: entityA2 }),
    });
    expect(switchA2Res.status).toBe(200);
    const switchCookies = mergeSetCookies(switchA2Res, cookieJar);
    expect(
      switchCookies.some(
        (c) =>
          c.includes(`${ACTIVE_ENTITY_COOKIE_NAME}=${tenantA}:${entityA2}`) &&
          /httponly/i.test(c) &&
          /samesite=lax/i.test(c),
      ),
    ).toBe(true);
    const switchA2Json = (await switchA2Res.json()) as {
      activeScope: { legalEntityId: string; legalName: string };
    };
    expect(switchA2Json.activeScope).toMatchObject({
      legalEntityId: entityA2,
      legalName: 'Andino Entidad Dos Ltda',
    });

    // 9. GET /api/queue with updated cookies now returns ONLY Entity A2's obligation (folio 202)
    const queueA2Res = await app.request('/api/queue', {
      headers: { cookie: cookieHeaderFromJar(cookieJar) },
    });
    expect(queueA2Res.status).toBe(200);
    const queueA2Json = (await queueA2Res.json()) as {
      count: number;
      items: Array<{ folio: string }>;
    };
    expect(queueA2Json.count).toBe(1);
    expect(queueA2Json.items[0]?.folio).toBe('202');

    // 10. Cross-tenant switch attempt to Tenant B / Entity B1 MUST return 403 FORBIDDEN_ENTITY_SCOPE
    const crossTenantSwitch = await app.request('/api/session/active-entity', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin,
        cookie: cookieHeaderFromJar(cookieJar),
      },
      body: JSON.stringify({ tenantId: tenantB, legalEntityId: entityB1 }),
    });
    expect(crossTenantSwitch.status).toBe(403);
    expect(((await crossTenantSwitch.json()) as { error: string }).error).toBe(
      'FORBIDDEN_ENTITY_SCOPE',
    );

    // Tampered active-entity cookie targeting Tenant B MUST be rejected fail-closed with 403
    // (never silently falling back to another legal entity or leaking Tenant B data)
    const tamperedJar = new Map(cookieJar);
    tamperedJar.set(ACTIVE_ENTITY_COOKIE_NAME, `${tenantB}:${entityB1}`);
    const tamperedQueueRes = await app.request('/api/queue', {
      headers: { cookie: cookieHeaderFromJar(tamperedJar) },
    });
    expect(tamperedQueueRes.status).toBe(403);
    expect(((await tamperedQueueRes.json()) as { error: string }).error).toBe(
      'FORBIDDEN_ENTITY_SCOPE',
    );

    // Malformed active-entity cookie MUST also be rejected with 403 FORBIDDEN_ENTITY_SCOPE
    const malformedJar = new Map(cookieJar);
    malformedJar.set(ACTIVE_ENTITY_COOKIE_NAME, 'not-a-valid-uuid-pair');
    const malformedQueueRes = await app.request('/api/queue', {
      headers: { cookie: cookieHeaderFromJar(malformedJar) },
    });
    expect(malformedQueueRes.status).toBe(403);
    expect(((await malformedQueueRes.json()) as { error: string }).error).toBe(
      'FORBIDDEN_ENTITY_SCOPE',
    );

    // 11. Create scoped read-only + draft-proposal /mcp API key for active Entity A2
    const createKeyRes = await app.request('/api/auth/api-keys', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin,
        cookie: cookieHeaderFromJar(cookieJar),
      },
      body: JSON.stringify({
        label: 'Claude Finance Agent (Entity A2)',
        scopes: ['mcp:read', 'mcp:draft'],
        expiresInDays: 30,
      }),
    });
    expect(createKeyRes.status).toBe(201);
    const createdKey = (await createKeyRes.json()) as {
      id: string;
      rawKey: string;
      keyPrefix: string;
      label: string;
      tenantId: string;
      legalEntityId: string;
      scopes: string[];
    };
    expect(createdKey.rawKey.startsWith('ctk_')).toBe(true);
    expect(createdKey.tenantId).toBe(tenantA);
    expect(createdKey.legalEntityId).toBe(entityA2);
    expect(createdKey.scopes).toEqual(['mcp:read', 'mcp:draft']);

    // Verify PG17 stores SHA-256 hash, NEVER plaintext rawKey
    const dbKeyRow = await authPool.query<{ key_hash: string }>(
      `SELECT key_hash FROM mcp_api_keys WHERE id = $1`,
      [createdKey.id],
    );
    expect(dbKeyRow.rows[0]?.key_hash).toBe(hashMcpApiKey(createdKey.rawKey));
    expect(dbKeyRow.rows[0]?.key_hash).not.toBe(createdKey.rawKey);

    // GET /api/auth/api-keys lists key metadata without rawKey or keyHash
    const listKeysRes = await app.request('/api/auth/api-keys', {
      headers: { cookie: cookieHeaderFromJar(cookieJar) },
    });
    expect(listKeysRes.status).toBe(200);
    const listKeysJson = (await listKeysRes.json()) as {
      count: number;
      apiKeys: Array<Record<string, unknown>>;
    };
    expect(listKeysJson.count).toBe(1);
    expect(listKeysJson.apiKeys[0]?.id).toBe(createdKey.id);
    expect(listKeysJson.apiKeys[0]?.rawKey).toBeUndefined();
    expect(listKeysJson.apiKeys[0]?.keyHash).toBeUndefined();

    // 12. Call /mcp with `Authorization: Bearer ctk_...` -> succeeds & scoped strictly to Entity A2!
    const mcpWithKeyRes = await app.request('/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${createdKey.rawKey}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'get_exception_queue',
          arguments: { includeClean: true },
        },
      }),
    });
    expect(mcpWithKeyRes.status).toBe(200);
    const mcpWithKeyJson = (await mcpWithKeyRes.json()) as {
      result: { content: Array<{ text: string }> };
    };
    const mcpQueuePayload = JSON.parse(mcpWithKeyJson.result.content[0]!.text) as {
      count: number;
      items: Array<{ folio: string }>;
    };
    expect(mcpQueuePayload.count).toBe(1);
    expect(mcpQueuePayload.items[0]?.folio).toBe('202');

    // MCP API keys MUST NOT authenticate human mutating/session /api/* routes (401)
    const apiWithMcpKey = await app.request('/api/queue', {
      headers: { authorization: `Bearer ${createdKey.rawKey}` },
    });
    expect(apiWithMcpKey.status).toBe(401);

    // 13. Revoke API key -> subsequent /mcp call MUST fail with 401
    const revokeRes = await app.request(`/api/auth/api-keys/${createdKey.id}/revoke`, {
      method: 'POST',
      headers: {
        origin,
        cookie: cookieHeaderFromJar(cookieJar),
      },
    });
    expect(revokeRes.status).toBe(200);
    const revokedJson = (await revokeRes.json()) as { revokedAt: string | null };
    expect(revokedJson.revokedAt).not.toBeNull();

    const mcpRevokedRes = await app.request('/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${createdKey.rawKey}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/list',
        params: {},
      }),
    });
    expect(mcpRevokedRes.status).toBe(401);

    // 14. Valid Better-auth human cookie also works on /mcp (when no Bearer header is sent)
    //     provided it satisfies jsonCsrfGuard (same-origin Origin header).
    const mcpWithCookieRes = await app.request('/mcp', {
      method: 'POST',
      headers: {
        origin,
        cookie: cookieHeaderFromJar(cookieJar),
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/list',
        params: {},
      }),
    });
    expect(mcpWithCookieRes.status).toBe(200);

    // 14b. Enforce MCP API key scope isolation (mcp:read-only vs mcp:draft-only)
    const readOnlyKeyRes = await app.request('/api/auth/api-keys', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin,
        cookie: cookieHeaderFromJar(cookieJar),
      },
      body: JSON.stringify({
        label: 'Read-Only MCP Auditor',
        scopes: ['mcp:read'],
      }),
    });
    expect(readOnlyKeyRes.status).toBe(201);
    const readOnlyKey = (await readOnlyKeyRes.json()) as { rawKey: string; scopes: string[] };
    expect(readOnlyKey.scopes).toEqual(['mcp:read']);

    const mcpReadListRes = await app.request('/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${readOnlyKey.rawKey}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 101, method: 'tools/list', params: {} }),
    });
    expect(mcpReadListRes.status).toBe(200);
    const mcpReadTools = (
      (await mcpReadListRes.json()) as { result: { tools: Array<{ name: string }> } }
    ).result.tools.map((t) => t.name);
    expect(mcpReadTools).toHaveLength(11);
    expect(mcpReadTools).not.toContain('propose_decision_draft');

    // Calling propose_decision_draft with mcp:read-only key MUST fail
    const mcpReadDraftAttempt = await app.request('/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${readOnlyKey.rawKey}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 102,
        method: 'tools/call',
        params: {
          name: 'propose_decision_draft',
          arguments: {
            obligationId: crypto.randomUUID(),
            expectedAssessmentId: crypto.randomUUID(),
            proposedAction: 'hold_payment',
            rationale: 'Must be blocked under mcp:read scope',
          },
        },
      }),
    });
    const mcpReadDraftJson = (await mcpReadDraftAttempt.json()) as {
      error?: { code?: number; message?: string };
      result?: { isError?: boolean };
    };
    expect(Boolean(mcpReadDraftJson.error) || mcpReadDraftJson.result?.isError === true).toBe(true);

    // Draft-only key sees ONLY propose_decision_draft
    const draftOnlyKeyRes = await app.request('/api/auth/api-keys', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin,
        cookie: cookieHeaderFromJar(cookieJar),
      },
      body: JSON.stringify({
        label: 'Draft-Only MCP Proposer',
        scopes: ['mcp:draft'],
      }),
    });
    expect(draftOnlyKeyRes.status).toBe(201);
    const draftOnlyKey = (await draftOnlyKeyRes.json()) as { rawKey: string; scopes: string[] };
    expect(draftOnlyKey.scopes).toEqual(['mcp:draft']);

    const mcpDraftListRes = await app.request('/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${draftOnlyKey.rawKey}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 103, method: 'tools/list', params: {} }),
    });
    expect(mcpDraftListRes.status).toBe(200);
    const mcpDraftTools = (
      (await mcpDraftListRes.json()) as { result: { tools: Array<{ name: string }> } }
    ).result.tools.map((t) => t.name);
    expect(mcpDraftTools).toEqual(['propose_decision_draft']);

    // 15. Sign-out revokes Better-auth session & clears cotejo_active_entity cookie
    const signOutRes = await app.request('/api/auth/sign-out', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin,
        cookie: cookieHeaderFromJar(cookieJar),
      },
      body: JSON.stringify({}),
    });
    expect(signOutRes.status).toBe(200);
    const signOutCookies = mergeSetCookies(signOutRes, cookieJar);
    expect(
      signOutCookies.some(
        (c) => c.includes(`${ACTIVE_ENTITY_COOKIE_NAME}=`) && /max-age=0/i.test(c),
      ),
    ).toBe(true);

    // Subsequent /api/session call is now 401 UNAUTHENTICATED
    const sessAfterSignOut = await app.request('/api/session', {
      headers: { cookie: cookieHeaderFromJar(cookieJar) },
    });
    expect(sessAfterSignOut.status).toBe(401);
  });
});
