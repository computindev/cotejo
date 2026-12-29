import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PORTABLE_EXPORT_MAX_BYTES } from '@cotejo/core';
import {
  assertRuntimeRole,
  createMcpApiKey,
  createPool,
  evaluateAndPersistCession,
  ingestObligation,
  recordSourceSnapshot,
  upsertTenantMembership,
  type TenantScope,
} from '@cotejo/db';
import { signDecisionDraftToken } from '@cotejo/mcp';
import { createCotejoApp } from '../src/app.js';
import { createCotejoAuth } from '../src/auth.js';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';
const AUTH_URL =
  process.env.DATABASE_AUTH_URL ??
  process.env.AUTH_DATABASE_URL ??
  'postgres://auth_runtime:auth_runtime_dev_only@127.0.0.1:5439/cotejo_dev';

const ORIGIN = 'http://localhost:5173';
const AUTH_BASE_URL = 'http://localhost:4100';
const AUTH_SECRET = 'sec-p2-better-auth-secret-32bytes-minimum!';
const DRAFT_SECRET = 'sec-p2-draft-signing-secret-32bytes-minim!';
const TEST_PASSWORD = 'SyntheticSecP2Password2026!';

function computeRutDv(digits: string): string {
  let sum = 0;
  let mul = 2;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    sum += Number(digits[i]) * mul;
    mul = mul === 7 ? 2 : mul + 1;
  }
  const rem = 11 - (sum % 11);
  if (rem === 11) return '0';
  if (rem === 10) return 'K';
  return String(rem);
}

function makeUniqueRut(seedNum: number): string {
  const digits = String(77_500_000 + (seedNum % 1_900_000));
  return `${digits}-${computeRutDv(digits)}`;
}

class CookieJarClient {
  private readonly cookies = new Map<string, string>();

  constructor(private readonly app: ReturnType<typeof createCotejoApp>) {}

  private absorb(res: Response): void {
    const raw =
      typeof res.headers.getSetCookie === 'function'
        ? res.headers.getSetCookie()
        : res.headers.get('set-cookie')
          ? [res.headers.get('set-cookie')!]
          : [];
    for (const item of raw) {
      const first = item.split(';')[0]?.trim();
      if (!first) continue;
      const eq = first.indexOf('=');
      if (eq <= 0) continue;
      const name = first.slice(0, eq).trim();
      const val = first.slice(eq + 1).trim();
      if (!val) this.cookies.delete(name);
      else this.cookies.set(name, val);
    }
  }

  cookieHeader(): string {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }

  async signUpAndSignIn(email: string, name: string): Promise<string> {
    const signUp = await this.app.request(`${AUTH_BASE_URL}/api/auth/sign-up/email`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ email, password: TEST_PASSWORD, name }),
    });
    expect(signUp.status).toBe(200);
    this.absorb(signUp);
    const json = (await signUp.json()) as { user: { id: string } };
    return json.user.id;
  }

  async postJson(
    path: string,
    body: unknown,
    opts?: { origin?: string | null; extraHeaders?: Record<string, string> },
  ): Promise<{ status: number; json: Record<string, unknown> }> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      cookie: this.cookieHeader(),
      ...(opts?.extraHeaders ?? {}),
    };
    if (opts?.origin !== null) {
      headers.origin = opts?.origin ?? ORIGIN;
    }
    const res = await this.app.request(`${AUTH_BASE_URL}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    this.absorb(res);
    const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: res.status, json };
  }
}

describe('Server Security Hardening P2: MCP draft role gate, MCP CSRF + bodyLimit, and openDraft invitation gate (PG17 + FORCE RLS)', () => {
  const adminPool = createPool(ADMIN_URL);
  const runtimePool = createPool(RUNTIME_URL);
  const authPool = createPool(AUTH_URL);

  const auth = createCotejoAuth({
    authPool,
    secret: AUTH_SECRET,
    baseURL: AUTH_BASE_URL,
    trustedOrigins: [ORIGIN, AUTH_BASE_URL],
  });

  const app = createCotejoApp({
    pool: runtimePool,
    auth,
    authPool,
    allowedOrigins: [ORIGIN, AUTH_BASE_URL],
    webBaseUrl: ORIGIN,
    draftSigningSecret: DRAFT_SECRET,
  });

  const tenantId = crypto.randomUUID();
  const entityA = crypto.randomUUID();
  const entityB = crypto.randomUUID();
  const scopeA: TenantScope = { tenantId, legalEntityId: entityA };
  const scopeB: TenantScope = { tenantId, legalEntityId: entityB };

  let ownerClient: CookieJarClient;
  let ownerUserId: string;
  let viewerClient: CookieJarClient;
  let contributorClient: CookieJarClient;
  let analystClient: CookieJarClient;
  let invitedUserClient: CookieJarClient;
  let invitedUserId: string;

  let obligationAId: string;
  let assessmentAId: string;
  let obligationBId: string;
  let assessmentBId: string;
  let draftBearerKey: string;
  let readOnlyBearerKey: string;

  beforeAll(async () => {
    await assertRuntimeRole(runtimePool);

    const seed = crypto.randomInt(10_000, 999_999);
    const rutA = makeUniqueRut(seed);
    const rutB = makeUniqueRut(seed + 17);
    const supplierRut = makeUniqueRut(seed + 53);

    await adminPool.query(`INSERT INTO tenants (id, name) VALUES ($1, 'Grupo Andino SecP2')`, [
      tenantId,
    ]);
    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES ($1, $2, 'Andino Logistica SecP2 SpA', 'CL'),
              ($1, $3, 'Cordillera Servicios SecP2 SpA', 'CL')`,
      [tenantId, entityA, entityB],
    );
    await adminPool.query(
      `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
       VALUES ($1, $2, $3, 'CL_RUT', $4),
              ($1, $5, $6, 'CL_RUT', $7)`,
      [tenantId, entityA, crypto.randomUUID(), rutA, entityB, crypto.randomUUID(), rutB],
    );

    const suffix = crypto.randomUUID().slice(0, 8);
    ownerClient = new CookieJarClient(app);
    viewerClient = new CookieJarClient(app);
    contributorClient = new CookieJarClient(app);
    analystClient = new CookieJarClient(app);
    invitedUserClient = new CookieJarClient(app);

    ownerUserId = await ownerClient.signUpAndSignIn(`owner-${suffix}@andino.invalid`, 'Owner SecP2');
    const viewerUserId = await viewerClient.signUpAndSignIn(
      `viewer-${suffix}@andino.invalid`,
      'Viewer SecP2',
    );
    const contributorUserId = await contributorClient.signUpAndSignIn(
      `contrib-${suffix}@andino.invalid`,
      'Contributor SecP2',
    );
    const analystUserId = await analystClient.signUpAndSignIn(
      `analyst-${suffix}@andino.invalid`,
      'Analyst SecP2',
    );
    invitedUserId = await invitedUserClient.signUpAndSignIn(
      `invited-${suffix}@andino.invalid`,
      'Invited SecP2',
    );

    // Direct memberships on Entity A (no invitation rows)
    await upsertTenantMembership(authPool, {
      userId: ownerUserId,
      tenantId,
      legalEntityId: entityA,
      role: 'owner',
    });
    await upsertTenantMembership(authPool, {
      userId: ownerUserId,
      tenantId,
      legalEntityId: entityB,
      role: 'owner',
    });
    await upsertTenantMembership(authPool, {
      userId: viewerUserId,
      tenantId,
      legalEntityId: entityA,
      role: 'viewer',
    });
    await upsertTenantMembership(authPool, {
      userId: contributorUserId,
      tenantId,
      legalEntityId: entityA,
      role: 'document_contributor',
    });
    await upsertTenantMembership(authPool, {
      userId: analystUserId,
      tenantId,
      legalEntityId: entityA,
      role: 'analyst',
    });
    // Invited user has direct membership on Entity A; Entity B access will be governed by invitation
    await upsertTenantMembership(authPool, {
      userId: invitedUserId,
      tenantId,
      legalEntityId: entityA,
      role: 'cfo',
    });

    const now = new Date();
    const seedInvoice = async (scope: TenantScope, folio: string) => {
      const ing = await ingestObligation(runtimePool, scope, {
        issuerRut: supplierRut,
        folio,
        documentType: 'dte_33',
        amountClp: 1_250_000,
        issuedAt: new Date(now.getTime() - 24 * 60 * 60 * 1000),
        effectiveAt: new Date(now.getTime() - 24 * 60 * 60 * 1000),
        source: 'sii_rcv_csv',
        rawHash: crypto.createHash('sha256').update(`${scope.legalEntityId}:${folio}`).digest('hex'),
      });
      await recordSourceSnapshot(runtimePool, scope, {
        source: 'sii_rpetc',
        status: 'complete',
        windowStart: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000),
        windowEnd: new Date(now.getTime() + 24 * 60 * 60 * 1000),
        effectiveAt: new Date(now.getTime() - 60_000),
        validUntil: new Date(now.getTime() + 6 * 60 * 60 * 1000),
        payloadSha256: crypto.randomBytes(32).toString('hex'),
      });
      const assessment = await evaluateAndPersistCession(runtimePool, scope, ing.obligationId);
      return { obligationId: ing.obligationId, assessmentId: assessment.id };
    };

    const a = await seedInvoice(scopeA, '8041');
    obligationAId = a.obligationId;
    assessmentAId = a.assessmentId;
    const b = await seedInvoice(scopeB, '8042');
    obligationBId = b.obligationId;
    assessmentBId = b.assessmentId;

    draftBearerKey = (
      await createMcpApiKey(authPool, {
        tenantId,
        legalEntityId: entityA,
        createdByUserId: ownerUserId,
        label: 'SecP2 Draft Key',
        scopes: ['mcp:read', 'mcp:draft'],
      })
    ).rawKey;
    readOnlyBearerKey = (
      await createMcpApiKey(authPool, {
        tenantId,
        legalEntityId: entityA,
        createdByUserId: ownerUserId,
        label: 'SecP2 ReadOnly Key',
        scopes: ['mcp:read'],
      })
    ).rawKey;
  });

  afterAll(async () => {
    await Promise.all([adminPool.end(), runtimePool.end(), authPool.end()]);
  });

  it('1. gates mcp:draft on REVIEW_PROPOSAL_ROLES for direct-membership cookie sessions while preserving owner/analyst and scoped Bearer keys', async () => {
    const mcpAccept = { accept: 'application/json, text/event-stream' };
    const listBody = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
    const draftBody = {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'propose_decision_draft',
        arguments: {
          obligationId: obligationAId,
          expectedAssessmentId: assessmentAId,
          proposedAction: 'hold_payment',
          rationale: 'Intento de borrador via MCP',
        },
      },
    };

    // Direct-membership `viewer` and `document_contributor` cookie sessions MUST NOT get `mcp:draft`
    for (const [label, client] of [
      ['viewer', viewerClient],
      ['document_contributor', contributorClient],
    ] as const) {
      const listRes = await client.postJson('/mcp', listBody, { extraHeaders: mcpAccept });
      expect(listRes.status, `${label} tools/list`).toBe(200);
      const toolNames = (
        (listRes.json.result as { tools: Array<{ name: string }> }).tools ?? []
      ).map((t) => t.name);
      expect(toolNames, `${label} tool list`).toHaveLength(11);
      expect(toolNames, `${label} must not see propose_decision_draft`).not.toContain(
        'propose_decision_draft',
      );

      const draftAttempt = await client.postJson('/mcp', draftBody, { extraHeaders: mcpAccept });
      const rpcError = Boolean(draftAttempt.json.error);
      const toolError =
        (draftAttempt.json.result as { isError?: boolean } | undefined)?.isError === true;
      expect(rpcError || toolError, `${label} propose_decision_draft must be denied`).toBe(true);
    }

    // Direct-membership `owner` and `analyst` cookie sessions keep `mcp:draft`
    for (const [label, client] of [
      ['owner', ownerClient],
      ['analyst', analystClient],
    ] as const) {
      const listRes = await client.postJson('/mcp', listBody, { extraHeaders: mcpAccept });
      expect(listRes.status, `${label} tools/list`).toBe(200);
      const toolNames = (
        (listRes.json.result as { tools: Array<{ name: string }> }).tools ?? []
      ).map((t) => t.name);
      expect(toolNames, `${label} must see propose_decision_draft`).toContain(
        'propose_decision_draft',
      );

      const draftRes = await client.postJson('/mcp', draftBody, { extraHeaders: mcpAccept });
      expect(draftRes.status, `${label} propose_decision_draft`).toBe(200);
      const draftPayload = JSON.parse(
        (draftRes.json.result as { content: Array<{ text: string }> }).content[0]!.text,
      ) as { binding: boolean; reviewUrl: string };
      expect(draftPayload.binding).toBe(false);
      expect(draftPayload.reviewUrl).toContain('/review#draft=');
    }

    // Scoped Bearer API keys keep their exact key scopes (`mcp:draft` allowed vs `mcp:read` denied)
    const bearerDraftRes = await app.request(`${AUTH_BASE_URL}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${draftBearerKey}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(draftBody),
    });
    expect(bearerDraftRes.status).toBe(200);
    const bearerDraftJson = (await bearerDraftRes.json()) as {
      result: { content: Array<{ text: string }> };
    };
    expect(JSON.parse(bearerDraftJson.result.content[0]!.text)).toMatchObject({ binding: false });

    const bearerReadOnlyRes = await app.request(`${AUTH_BASE_URL}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${readOnlyBearerKey}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(draftBody),
    });
    const bearerReadOnlyJson = (await bearerReadOnlyRes.json()) as {
      error?: unknown;
      result?: { isError?: boolean };
    };
    expect(
      Boolean(bearerReadOnlyJson.error) || bearerReadOnlyJson.result?.isError === true,
    ).toBe(true);
  });

  it('2. enforces jsonCsrfGuard on cookie-authenticated POST /mcp, bodyLimit (413) on /mcp, and allows Bearer API keys without Origin', async () => {
    const mcpAccept = { accept: 'application/json, text/event-stream' };
    const listBody = { jsonrpc: '2.0', id: 10, method: 'tools/list', params: {} };

    // (a) Cookie-authenticated POST /mcp with missing Origin -> 403 CSRF_BLOCKED
    const missingOrigin = await ownerClient.postJson('/mcp', listBody, {
      origin: null,
      extraHeaders: mcpAccept,
    });
    expect(missingOrigin.status).toBe(403);
    expect(missingOrigin.json.error).toBe('CSRF_BLOCKED');

    // (a) Cookie-authenticated POST /mcp with disallowed Origin -> 403 CSRF_BLOCKED
    const badOrigin = await ownerClient.postJson('/mcp', listBody, {
      origin: 'https://evil-attacker.invalid',
      extraHeaders: mcpAccept,
    });
    expect(badOrigin.status).toBe(403);
    expect(badOrigin.json.error).toBe('CSRF_BLOCKED');

    // (a) Cookie-authenticated POST /mcp with Sec-Fetch-Site: cross-site -> 403 CSRF_BLOCKED
    const crossSite = await ownerClient.postJson('/mcp', listBody, {
      origin: ORIGIN,
      extraHeaders: { ...mcpAccept, 'sec-fetch-site': 'cross-site' },
    });
    expect(crossSite.status).toBe(403);
    expect(crossSite.json.error).toBe('CSRF_BLOCKED');

    // (b) Oversized POST /mcp payload (> PORTABLE_EXPORT_MAX_BYTES) -> 413 PAYLOAD_TOO_LARGE
    const oversizedBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/list',
      params: { pad: 'A'.repeat(PORTABLE_EXPORT_MAX_BYTES + 1024) },
    });
    const oversizedCookie = await app.request(`${AUTH_BASE_URL}/mcp`, {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        cookie: ownerClient.cookieHeader(),
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: oversizedBody,
    });
    expect(oversizedCookie.status).toBe(413);
    expect(((await oversizedCookie.json()) as { error: string }).error).toBe('PAYLOAD_TOO_LARGE');

    const oversizedBearer = await app.request(`${AUTH_BASE_URL}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${readOnlyBearerKey}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: oversizedBody,
    });
    expect(oversizedBearer.status).toBe(413);
    expect(((await oversizedBearer.json()) as { error: string }).error).toBe('PAYLOAD_TOO_LARGE');

    // (c) Bearer MCP API key POST /mcp without Origin header still succeeds (200)
    const bearerNoOrigin = await app.request(`${AUTH_BASE_URL}/mcp`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${readOnlyBearerKey}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify(listBody),
    });
    expect(bearerNoOrigin.status).toBe(200);
  });

  it('3. omits switchTo.legalName on 403 DRAFT_SCOPE_MISMATCH when the caller invitation on the target entity is revoked or expired', async () => {
    const nowMs = Date.now();
    const tokenForB = signDecisionDraftToken(
      {
        tenantId,
        legalEntityId: entityB,
        obligationId: obligationBId,
        expectedAssessmentId: assessmentBId,
        proposedAction: 'hold_payment',
        rationale: 'Borrador sintetico empresa B',
        agentLabel: 'Cotejo',
        issuedAtEpochMs: nowMs,
        expiresAtEpochMs: nowMs + 60 * 60 * 1000,
      },
      DRAFT_SECRET,
    );

    // Owner switches active entity to Entity B to manage invitations on Entity B
    expect((await ownerClient.postJson('/api/session/active-entity', scopeB)).status).toBe(200);

    // Step A: Create an ACTIVE invitation for `invitedUser` on Entity B -> `switchTo` IS returned
    const activeFrom = new Date(Date.now() - 60_000).toISOString();
    const activeUntil = new Date(Date.now() + 3_600_000).toISOString();
    const activeInvRes = await ownerClient.postJson('/api/multicompany/invitations', {
      firmId: 'firm-sec-p2',
      firmName: 'Estudio SecP2',
      inviteeUserId: invitedUserId,
      inviteeEmail: 'invited-secp2@andino.invalid',
      role: 'analyst',
      capabilities: ['read', 'review'],
      validFrom: activeFrom,
      validUntil: activeUntil,
    });
    expect(activeInvRes.status).toBe(201);
    const activeInvId = (activeInvRes.json.invitation as { id: string }).id;

    // Invited user is scoped to Entity A and verifies draft for Entity B -> 403 with switchTo
    const activeMismatch = await invitedUserClient.postJson('/api/drafts/verify', {
      token: tokenForB,
    });
    expect(activeMismatch.status).toBe(403);
    expect(activeMismatch.json).toEqual({
      error: 'DRAFT_SCOPE_MISMATCH',
      switchTo: {
        tenantId,
        legalEntityId: entityB,
        legalName: 'Cordillera Servicios SecP2 SpA',
      },
    });

    // Step B: Revoke the invitation AND leave a stale `tenant_memberships` row for Entity B
    // (proving `openDraft` enforces `evaluateUserEntityInvitation`, not only membership deletion).
    const revokeRes = await ownerClient.postJson(
      `/api/multicompany/invitations/${activeInvId}/revoke`,
      { reasonCode: 'SEC_P2_REVOKE_TEST', mode: 'revoked' },
    );
    expect(revokeRes.status).toBe(200);

    await upsertTenantMembership(authPool, {
      userId: invitedUserId,
      tenantId,
      legalEntityId: entityB,
      role: 'analyst',
    });

    const revokedVerify = await invitedUserClient.postJson('/api/drafts/verify', {
      token: tokenForB,
    });
    expect(revokedVerify.status).toBe(403);
    expect(revokedVerify.json).toEqual({ error: 'DRAFT_SCOPE_MISMATCH' });
    expect(revokedVerify.json.switchTo).toBeUndefined();

    const revokedDecide = await invitedUserClient.postJson('/api/drafts/decide', {
      token: tokenForB,
      outcome: 'accept',
    });
    expect(revokedDecide.status).toBe(403);
    expect(revokedDecide.json).toEqual({ error: 'DRAFT_SCOPE_MISMATCH' });
    expect(revokedDecide.json.switchTo).toBeUndefined();

    // Step C: Fresh user with an EXPIRED invitation on Entity B (membership row still present)
    // MUST also receive 403 DRAFT_SCOPE_MISMATCH WITHOUT switchTo.legalName.
    const expiredClient = new CookieJarClient(app);
    const expiredUserId = await expiredClient.signUpAndSignIn(
      `expired-${crypto.randomUUID().slice(0, 8)}@andino.invalid`,
      'Expired Invite SecP2',
    );
    await upsertTenantMembership(authPool, {
      userId: expiredUserId,
      tenantId,
      legalEntityId: entityA,
      role: 'cfo',
    });
    const expiredFrom = new Date(Date.now() - 2 * 3_600_000).toISOString();
    const expiredUntil = new Date(Date.now() - 60_000).toISOString();
    const expiredInvRes = await ownerClient.postJson('/api/multicompany/invitations', {
      firmId: 'firm-sec-p2',
      firmName: 'Estudio SecP2',
      inviteeUserId: expiredUserId,
      inviteeEmail: 'expired-secp2@andino.invalid',
      role: 'analyst',
      capabilities: ['read', 'review'],
      validFrom: expiredFrom,
      validUntil: expiredUntil,
    });
    expect(expiredInvRes.status).toBe(201);

    const expiredVerify = await expiredClient.postJson('/api/drafts/verify', {
      token: tokenForB,
    });
    expect(expiredVerify.status).toBe(403);
    expect(expiredVerify.json).toEqual({ error: 'DRAFT_SCOPE_MISMATCH' });
    expect(expiredVerify.json.switchTo).toBeUndefined();
  });

  it('4. fails closed on mcp:draft when a custom resolveSession omits role', async () => {
    const customApp = createCotejoApp({
      pool: runtimePool,
      allowedOrigins: [AUTH_BASE_URL],
      webBaseUrl: AUTH_BASE_URL,
      draftSigningSecret: DRAFT_SECRET,
      resolveSession: async () => ({
        actorId: 'custom-roleless@andino.invalid',
        scope: scopeA,
      }),
    });

    const headers = {
      origin: AUTH_BASE_URL,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };
    const listRes = await customApp.request(`${AUTH_BASE_URL}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      result: { tools: Array<{ name: string }> };
    };
    const toolNames = listJson.result.tools.map((t) => t.name);
    expect(toolNames).toHaveLength(11);
    expect(toolNames).not.toContain('propose_decision_draft');

    const draftAttempt = await customApp.request(`${AUTH_BASE_URL}/mcp`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'propose_decision_draft',
          arguments: {
            obligationId: obligationAId,
            expectedAssessmentId: assessmentAId,
            proposedAction: 'hold_payment',
            rationale: 'Debe rechazarse cuando resolveSession omite role',
          },
        },
      }),
    });
    const draftJson = (await draftAttempt.json()) as {
      error?: unknown;
      result?: { isError?: boolean };
    };
    expect(Boolean(draftJson.error) || draftJson.result?.isError === true).toBe(true);
  });
});
