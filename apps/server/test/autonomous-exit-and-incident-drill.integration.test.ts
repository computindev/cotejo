import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  evaluatePilotReadinessGate,
  REQUIRED_INCIDENT_DRILL_PHASES,
  REQUIRED_REVIEW_BOUNDARIES,
  REQUIRED_VERIFICATION_SUITES,
} from '@cotejo/core';
import {
  assertRuntimeRole,
  createPool,
  evaluateAndPersistCession,
  ingestObligation,
  recordDecision,
  recordSourceSnapshot,
  withTenantTx,
} from '@cotejo/db';
import { signDecisionDraftToken } from '@cotejo/mcp';
import { createCotejoApp } from '../src/app.js';
import { createCotejoAuth } from '../src/auth.js';
import { siiCessionsTxt } from './sii-fixtures.js';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';
const AUTH_URL =
  process.env.DATABASE_AUTH_URL ??
  'postgres://auth_runtime:auth_runtime_dev_only@127.0.0.1:5439/cotejo_dev';

const ORIGIN = 'http://127.0.0.1:4199';
const BETTER_AUTH_SECRET = 'autonomous-exit-e2e-auth-secret-32-chars-min!';
const DRAFT_SIGNING_SECRET = 'autonomous-exit-e2e-draft-secret-32-chars-min!';
const BUYER_RUT = '76111222-8';
const SUPPLIER_RUT = '76.086.428-5';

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
    if (attrs.some((a) => /^max-age=0$/i.test(a)) || value === '') {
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

function santiagoIsoDay(date: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Santiago',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

function addDaysToIso(isoDay: string, deltaDays: number): string {
  const [y, m, d] = isoDay.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! + deltaDays)).toISOString().slice(0, 10);
}

function isoToDdmmyyyySlash(isoDay: string): string {
  const [y, m, d] = isoDay.split('-');
  return `${d}/${m}/${y}`;
}

function makeRcvCsv(invoices: Array<{ folio: string; date: string; amount: number }>): string {
  const header = 'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Fecha Recepcion;Monto Total';
  return [
    header,
    ...invoices.map(
      (inv) =>
        `33;${SUPPLIER_RUT};Proveedor Autonomo SpA;${inv.folio};${inv.date};${inv.date};${inv.amount}`,
    ),
  ].join('\n');
}

describe('Autonomous Exit Cycle, Expiration, Revocation, Crash Recovery & Pilot Gate (Issue #16)', () => {
  let adminPool: pg.Pool;
  let runtimePool: pg.Pool;
  let authPool: pg.Pool;

  beforeAll(async () => {
    adminPool = createPool(ADMIN_URL);
    runtimePool = createPool(RUNTIME_URL);
    authPool = createPool(AUTH_URL);
    const verifiedApp = await assertRuntimeRole(runtimePool, 'app_runtime');
    expect(verifiedApp.currentUser).toBe('app_runtime');
    expect(verifiedApp.sessionUser).toBe('app_runtime');
    await assertRuntimeRole(authPool, 'auth_runtime');

    // Hard Invariant #3: verify PostgreSQL 17+, non-superuser/non-bypassrls app_runtime,
    // and effective FORCE ROW LEVEL SECURITY on core ledger tables.
    const pgCheck = await adminPool.query<{ version_num: number }>(
      `SELECT current_setting('server_version_num')::int AS version_num`,
    );
    expect(pgCheck.rows[0]?.version_num).toBeGreaterThanOrEqual(170000);

    const roleCheck = await adminPool.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
      `SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'app_runtime'`,
    );
    expect(roleCheck.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });

    const rlsCheck = await adminPool.query<{
      relname: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(
      `SELECT relname, relrowsecurity, relforcerowsecurity
         FROM pg_class
        WHERE relnamespace = 'public'::regnamespace
          AND relname = ANY($1::text[])
        ORDER BY relname ASC`,
      [['assessments', 'decisions', 'obligations', 'source_snapshots']],
    );
    expect(rlsCheck.rows).toHaveLength(4);
    for (const row of rlsCheck.rows) {
      expect(row.relrowsecurity).toBe(true);
      expect(row.relforcerowsecurity).toBe(true);
    }
  });

  afterAll(async () => {
    await Promise.all([runtimePool.end(), authPool.end(), adminPool.end()]);
  });

  function buildAutonomousApp(pool: pg.Pool, aPool: pg.Pool) {
    const auth = createCotejoAuth({
      authPool: aPool,
      secret: BETTER_AUTH_SECRET,
      baseURL: ORIGIN,
      trustedOrigins: [ORIGIN],
    });
    return createCotejoApp({
      pool,
      auth,
      authPool: aPool,
      allowedOrigins: [ORIGIN],
      webBaseUrl: ORIGIN,
      draftSigningSecret: DRAFT_SIGNING_SECRET,
      // Explicitly NO vault and NO external assistantLlm (pure offline file mode)
    });
  }

  it('executes full offline file cycle, blocks missing evidence, survives mid-review restart, and never revives revoked/expired authorizations', async () => {
    const suffix = crypto.randomUUID().slice(0, 8);
    const tenantId = crypto.randomUUID();
    const entityId = crypto.randomUUID();

    await adminPool.query(`INSERT INTO tenants (id, name) VALUES ($1, $2)`, [
      tenantId,
      `Autonomous Exit Tenant ${suffix}`,
    ]);
    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES ($1, $2, 'Entidad Ciclo Autonomo SpA', 'CL')`,
      [tenantId, entityId],
    );
    await adminPool.query(
      `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
       VALUES ($1, $2, $3, 'CL_RUT', $4)`,
      [tenantId, entityId, crypto.randomUUID(), BUYER_RUT],
    );

    // Hard Invariant #3: verify tenant/entity GUCs are bound inside withTenantTx as app_runtime
    const gucCheck = await withTenantTx(
      runtimePool,
      { tenantId, legalEntityId: entityId },
      async (client) => {
        const res = await client.query<{
          current_user: string;
          tenant_guc: string;
          entity_guc: string;
        }>(
          `SELECT current_user,
                  current_setting('app.tenant_id', true) AS tenant_guc,
                  current_setting('app.legal_entity_id', true) AS entity_guc`,
        );
        return res.rows[0];
      },
    );
    expect(gucCheck).toEqual({
      current_user: 'app_runtime',
      tenant_guc: tenantId,
      entity_guc: entityId,
    });

    let app = buildAutonomousApp(runtimePool, authPool);
    const jar = new Map<string, string>();

    const post = async (route: string, body: unknown, opts: { withOrigin?: boolean } = {}) => {
      const headers: Record<string, string> = {
        'content-type': 'application/json',
        cookie: cookieHeader(jar),
      };
      if (opts.withOrigin !== false) headers.origin = ORIGIN;
      const res = await app.request(route, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
      mergeSetCookies(res, jar);
      return res;
    };
    const get = async (route: string) => {
      const res = await app.request(route, { headers: { cookie: cookieHeader(jar) } });
      mergeSetCookies(res, jar);
      return res;
    };

    // 1. Health confirms zero vault / zero hosted dependency
    const health = (await (await app.request('/api/health')).json()) as {
      ok: boolean;
      vaultConfigured: boolean;
    };
    expect(health).toMatchObject({ ok: true, vaultConfigured: false });

    // 2. Local Better-Auth sign-up + local membership
    const email = `owner-${suffix}@autonomous-exit.invalid`;
    const password = `ExitDrill!${suffix}2026`;
    const signUp = await post('/api/auth/sign-up/email', {
      email,
      password,
      name: 'Owner Autonomo',
    });
    expect(signUp.status).toBe(200);
    const signUpJson = (await signUp.json()) as { user: { id: string } };
    await authPool.query(
      `INSERT INTO tenant_memberships (id, tenant_id, legal_entity_id, user_id, role)
       VALUES ($1, $2, $3, $4, 'owner')`,
      [crypto.randomUUID(), tenantId, entityId, signUpJson.user.id],
    );
    expect((await post('/api/session/active-entity', { tenantId, legalEntityId: entityId })).status).toBe(200);

    // 3. Explicit JSON CSRF guard rejects missing Origin
    const csrfRes = await post(
      '/api/uploads/preview',
      { filename: 'probe.csv', contentBase64: 'YQ==' },
      { withOrigin: false },
    );
    expect(csrfRes.status).toBe(403);

    // 4. Upload synthetic RCV CSV + RPETC file covering Nov-Dec 2026 (invoice 6003 is Sep 2026 -> missing evidence!)
    const upload = async (filename: string, text: string, extra: Record<string, unknown> = {}) => {
      const payload = { filename, contentBase64: Buffer.from(text, 'utf8').toString('base64') };
      const prev = (await (await post('/api/uploads/preview', payload)).json()) as {
        canCommit: boolean;
        tenantId: string;
        legalEntityId: string;
        file: { payloadSha256: string; kind: string };
      };
      expect(prev.canCommit).toBe(true);
      const committed = await post('/api/uploads/commit', {
        ...payload,
        expectedSha256: prev.file.payloadSha256,
        expectedKind: prev.file.kind,
        expectedTenantId: prev.tenantId,
        expectedLegalEntityId: prev.legalEntityId,
        ...extra,
      });
      expect(committed.status).toBe(200);
    };

    // 4. Derive execution-relative dates in America/Santiago (6001 & 6002 inside [today-30d, today], 6003 outside at today-75d)
    const testNow = new Date();
    const todaySantiago = santiagoIsoDay(testNow);
    const rpetcFrom = addDaysToIso(todaySantiago, -30);
    const rpetcTo = todaySantiago;

    await upload(
      'rcv.csv',
      makeRcvCsv([
        { folio: '6001', date: isoToDdmmyyyySlash(addDaysToIso(todaySantiago, -14)), amount: 1_100_000 },
        { folio: '6002', date: isoToDdmmyyyySlash(addDaysToIso(todaySantiago, -13)), amount: 700_000 },
        { folio: '6003', date: isoToDdmmyyyySlash(addDaysToIso(todaySantiago, -75)), amount: 400_000 },
      ]),
    );
    await upload('rpetc.txt', siiCessionsTxt([], { rut: BUYER_RUT, from: rpetcFrom, to: rpetcTo }), {
      downloadedAt: testNow.toISOString(),
      attestComplete: true,
    });

    const sem = (await (await get('/api/semaforo')).json()) as {
      reviewRevision: { entityRevisionId: string; readyBatchRevisionId: string | null };
      items: Array<{
        obligationId: string;
        folio: string;
        cessionAssessmentId: string;
        readiness: { state: string; exportable: boolean };
      }>;
    };
    const inv6001 = sem.items.find((i) => i.folio === '6001')!;
    const inv6002 = sem.items.find((i) => i.folio === '6002')!;
    const inv6003 = sem.items.find((i) => i.folio === '6003')!;
    expect(inv6001.readiness.state).toBe('por_aprobar');
    expect(inv6003.readiness.state).toBe('sin_verificar');

    // 5. MCP read-only + draft proposal via scoped API key
    const keyRes = await post('/api/auth/api-keys', {
      label: 'Agente Exit E2E',
      scopes: ['mcp:read', 'mcp:draft'],
      expiresInDays: 7,
    });
    expect(keyRes.status).toBe(201);
    const apiKey = (await keyRes.json()) as { id: string; rawKey: string };

    const callMcp = async (name: string, args: Record<string, unknown>) =>
      app.request('/mcp', {
        method: 'POST',
        headers: {
          authorization: `Bearer ${apiKey.rawKey}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: crypto.randomUUID(),
          method: 'tools/call',
          params: { name, arguments: args },
        }),
      });

    const draft6001Res = await callMcp('propose_decision_draft', {
      obligationId: inv6001.obligationId,
      expectedAssessmentId: inv6001.cessionAssessmentId,
      proposedAction: 'approve_for_payment',
      rationale: 'Borrador MCP para 6001',
    });
    expect(draft6001Res.status).toBe(200);
    const draft6001Payload = JSON.parse(
      ((await draft6001Res.json()) as { result: { content: Array<{ text: string }> } }).result
        .content[0]!.text,
    ) as { reviewUrl: string };
    const token6001 = new URLSearchParams(
      new URL(draft6001Payload.reviewUrl).hash.replace(/^#/, ''),
    ).get('draft')!;
    expect(token6001).toBeTruthy();

    const draft6002Res = await callMcp('propose_decision_draft', {
      obligationId: inv6002.obligationId,
      expectedAssessmentId: inv6002.cessionAssessmentId,
      proposedAction: 'approve_for_payment',
      rationale: 'Borrador MCP para 6002 antes de caída',
    });
    expect(draft6002Res.status).toBe(200);
    const draft6002Payload = JSON.parse(
      ((await draft6002Res.json()) as { result: { content: Array<{ text: string }> } }).result
        .content[0]!.text,
    ) as { reviewUrl: string };
    const token6002 = new URLSearchParams(
      new URL(draft6002Payload.reviewUrl).hash.replace(/^#/, ''),
    ).get('draft')!;
    expect(token6002).toBeTruthy();

    // 6. Expired draft token fails closed (400 DRAFT_TOKEN_EXPIRED)
    const expiredToken = signDecisionDraftToken(
      {
        tenantId,
        legalEntityId: entityId,
        obligationId: inv6001.obligationId,
        expectedAssessmentId: inv6001.cessionAssessmentId,
        proposedAction: 'approve_for_payment',
        rationale: 'Borrador vencido',
        agentLabel: 'Cotejo',
        issuedAtEpochMs: Date.now() - 3_600_000,
        expiresAtEpochMs: Date.now() - 60_000,
      },
      DRAFT_SIGNING_SECRET,
    );
    const expiredVerify = await post('/api/drafts/verify', { token: expiredToken });
    expect(expiredVerify.status).toBe(400);

    // 7. Human consumes draft 6001 -> approves -> exports CSV + receipt
    expect(
      (
        await post('/api/drafts/decide', {
          token: token6001,
          outcome: 'accept',
          rationale: 'Aprobación humana 6001',
        })
      ).status,
    ).toBe(201);

    const semAfterApprove = (await (await get('/api/semaforo')).json()) as {
      reviewRevision: { readyBatchRevisionId: string };
    };
    const export6001 = await post('/api/export/payment-batch', {
      obligationIds: [inv6001.obligationId],
      expectedBatchRevisionId: semAfterApprove.reviewRevision.readyBatchRevisionId,
    });
    expect(export6001.status).toBe(200);
    expect(export6001.headers.get('x-cotejo-receipt-kind')).toBe('export_file_generated');
    expect(export6001.headers.get('x-cotejo-bank-confirmation')).toBe('not_confirmed_by_bank');

    // 8. Missing mandatory RPETC evidence (6003) -> 409, zero CSV bytes, zero batches enabled
    const export6003 = await post('/api/export/payment-batch', {
      obligationIds: [inv6003.obligationId],
    });
    expect(export6003.status).toBe(409);
    expect(export6003.headers.get('content-disposition')).toBeNull();

    // 9. Grant and revoke scoped permission + revoke MCP API key
    const grantRes = await post('/api/permissions', {
      subjectPersonId: 'agent-exit-e2e',
      applicationId: 'cotejo-web',
      deviceId: 'dev-exit-e2e',
      environment: 'local',
      purpose: 'review_obligations',
      operations: ['start_review', 'export_batch'],
      allowedFields: ['obligation.folio'],
      validFrom: new Date(Date.now() - 60_000).toISOString(),
      validUntil: new Date(Date.now() + 3_600_000).toISOString(),
    });
    expect(grantRes.status).toBe(201);
    const perm = (await grantRes.json()) as { id: string };
    expect(
      (await post(`/api/permissions/${perm.id}/revoke`, { reasonCode: 'MANUAL_REVOCATION' }))
        .status,
    ).toBe(200);
    expect((await post(`/api/auth/api-keys/${apiKey.id}/revoke`, {})).status).toBe(200);

    // Capture pre-crash audit bundle
    const bundleBefore = (await (
      await get(`/api/obligations/${inv6001.obligationId}/audit-bundle`)
    ).json()) as { bundleSha256: string };

    // 10. Simulate mid-review process crash & cold restart with fresh pools + fresh Hono instance
    const freshRuntimePool = createPool(RUNTIME_URL);
    const freshAuthPool = createPool(AUTH_URL);
    try {
      app = buildAutonomousApp(freshRuntimePool, freshAuthPool);

      // History preserved identically after restart
      const bundleAfter = (await (
        await get(`/api/obligations/${inv6001.obligationId}/audit-bundle`)
      ).json()) as { bundleSha256: string };
      expect(bundleAfter.bundleSha256).toBe(bundleBefore.bundleSha256);

      // Consumed draft 6001 cannot be replayed after restart
      expect(
        (
          await post('/api/drafts/decide', {
            token: token6001,
            outcome: 'accept',
            rationale: 'Replay tras reinicio',
          })
        ).status,
      ).toBe(409);

      // Unconsumed draft 6002 survives restart intact
      expect((await post('/api/drafts/verify', { token: token6002 })).status).toBe(200);

      // Revoked scoped permission NEVER revives after restart
      const revalAfterRestart = await post(`/api/permissions/${perm.id}/revalidate`, {
        subjectPersonId: 'agent-exit-e2e',
        applicationId: 'cotejo-web',
        deviceId: 'dev-exit-e2e',
        environment: 'local',
        purpose: 'review_obligations',
        checkpoint: 'before_export',
        operation: 'export_batch',
        requestedFields: ['obligation.folio'],
      });
      const revalJson = (await revalAfterRestart.json()) as { allowed?: boolean };
      expect(revalJson.allowed).not.toBe(true);

      // Revoked MCP API key NEVER revives after restart
      const mcpAfterRestart = await callMcp('get_semaforo', {});
      expect(mcpAfterRestart.status).toBe(401);

      // Sign-out immediately revokes session
      expect((await post('/api/auth/sign-out', {})).status).toBe(200);
      expect((await get('/api/semaforo')).status).toBe(401);
    } finally {
      await Promise.all([freshRuntimePool.end(), freshAuthPool.end()]);
    }

    // 11. Pilot readiness gate holds closed without independent reviews & leaks zero PII/RUTs
    const gate = evaluatePilotReadinessGate({
      releaseVersion: '0.1.0-e2e',
      commitSha: 'c51677b1234567890abcdef1234567890abcdef1',
      bundleSha256: 'b'.repeat(64),
      scopeDescription: 'Ciclo autonomo por archivos, suites y ensayo de incidentes E2E.',
      outboundEgressBlockedVerified: true,
      zeroHostedDependenciesVerified: true,
      safeInterruptionPrioritized: true,
      batchesEnabledWithMissingEvidence: 0,
      suites: REQUIRED_VERIFICATION_SUITES.map((suite) => ({
        suite,
        passed: true,
        elapsedMs: 100,
      })),
      incidentDrillPhases: REQUIRED_INCIDENT_DRILL_PHASES.map((phase) => ({
        phase,
        ownerRole: 'ops-ti',
        elapsedMs: 100,
        passed: true,
        historyPreserved: true,
        obsoleteAuthorizationsRevived: 0,
      })),
      independentReviews: REQUIRED_REVIEW_BOUNDARIES.map((boundary) => ({
        boundary,
        reviewerRoleRef: 'pending-reviewer',
        reviewerKind: 'independent_human',
        independentOfAuthor: true,
        status: 'pending',
        openCriticalFindings: 0,
        resolvedCriticalFindings: 0,
        criticalFindingsChannel: 'private_security_channel',
        reviewedAt: null,
        validUntil: null,
        reviewedReleaseVersion: null,
        reviewedCommitSha: null,
        reviewedBundleSha256: null,
      })),
      evaluatedAt: new Date().toISOString(),
    });
    expect(gate.decision).toBe('HOLD_CLOSED');
    expect(JSON.stringify(gate.publicAct)).not.toContain(BUYER_RUT);
    expect(JSON.stringify(gate.publicAct)).not.toContain(email);
  });

  it('blocks export with zero bytes when RPETC TTL expires before export', async () => {
    const tenantId = crypto.randomUUID();
    const entityId = crypto.randomUUID();
    const scope = { tenantId, legalEntityId: entityId };
    await adminPool.query(`INSERT INTO tenants (id, name) VALUES ($1, 'TTL Exit Tenant')`, [
      tenantId,
    ]);
    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES ($1, $2, 'Entidad TTL Exit SpA', 'CL')`,
      [tenantId, entityId],
    );
    await adminPool.query(
      `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
       VALUES ($1, $2, $3, 'CL_RUT', '77410055-1')`,
      [tenantId, entityId, crypto.randomUUID()],
    );

    const app = createCotejoApp({
      pool: runtimePool,
      allowedOrigins: [ORIGIN],
      webBaseUrl: ORIGIN,
      draftSigningSecret: DRAFT_SIGNING_SECRET,
      resolveSession: async () => ({
        actorId: 'cfo-ttl@synthetic.invalid',
        userId: 'usr-cfo-ttl',
        role: 'cfo',
        scope,
      }),
    });

    const now = new Date();
    const issuedAt = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const ing = await ingestObligation(runtimePool, scope, {
      issuerRut: SUPPLIER_RUT,
      folio: '6901',
      documentType: 'dte_33',
      amountClp: 500_000,
      issuedAt,
      effectiveAt: issuedAt,
      source: 'sii_rcv_csv',
      rawHash: crypto.randomBytes(32).toString('hex'),
    });
    await recordSourceSnapshot(runtimePool, scope, {
      source: 'sii_rpetc',
      status: 'complete',
      windowStart: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000),
      windowEnd: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      effectiveAt: new Date(now.getTime() - 10_000),
      validUntil: new Date(now.getTime() + 1_100),
      payloadSha256: crypto.randomBytes(32).toString('hex'),
    });
    const ass = await evaluateAndPersistCession(runtimePool, scope, ing.obligationId);
    await recordDecision(runtimePool, scope, {
      obligationId: ing.obligationId,
      expectedAssessmentId: ass.id,
      actorId: 'cfo-ttl@synthetic.invalid',
      action: 'approve_for_payment',
      idempotencyKey: `ttl-exit-${crypto.randomUUID()}`,
      rationale: 'Aprobación justo antes de caducidad',
    });

    await new Promise((r) => setTimeout(r, 1_300));
    const res = await app.request('/api/export/payment-batch', {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ obligationIds: [ing.obligationId] }),
    });
    expect(res.status).toBe(409);
    expect(res.headers.get('content-disposition')).toBeNull();

    const batchCount = await withTenantTx(
      runtimePool,
      scope,
      async (client) => {
        const r = await client.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM payment_batches');
        return Number(r.rows[0]!.cnt);
      },
      { readOnly: true },
    );
    expect(batchCount).toBe(0);
  });
});
