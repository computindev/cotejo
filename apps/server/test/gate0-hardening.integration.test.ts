import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  assertRuntimeRole,
  createPool,
  listAllEntityObligationIds,
  upsertTenantMembership,
  withTenantTx,
} from '@cotejo/db';
import { createCotejoApp } from '../src/app.js';
import { createCotejoAuth } from '../src/auth.js';
import { BUYER_RUT, siiCessionsTxt } from './sii-fixtures.js';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';
const AUTH_RUNTIME_URL =
  process.env.DATABASE_AUTH_URL ??
  'postgres://auth_runtime:auth_runtime_dev_only@127.0.0.1:5439/cotejo_dev';
const DISPATCHER_URL =
  process.env.DATABASE_DISPATCHER_URL ??
  'postgres://dispatcher_role:dispatcher_dev_only@127.0.0.1:5439/cotejo_dev';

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

describe('Milestone 7 Gate 0 Hardening — No False Clean, Unmatched Cessions, Honest siiReceivedAt & Membership Role RBAC', () => {
  let adminPool: pg.Pool;
  let runtimePool: pg.Pool;
  let authPool: pg.Pool;
  let dispatcherPool: pg.Pool;

  const tenantA = crypto.randomUUID();
  const entityPartialRcv = crypto.randomUUID();
  const entityOutOfOrder = crypto.randomUUID();
  const entityNoReceipt = crypto.randomUUID();
  const entityRbac = crypto.randomUUID();
  const tenantB = crypto.randomUUID();
  const entityOtherTenant = crypto.randomUUID();

  const origin = 'http://localhost:5173';
  const authBaseUrl = 'http://127.0.0.1:4100';
  const draftSecret = 'gate0-hardening-draft-secret-32chars!';
  const betterAuthSecret = 'gate0-hardening-better-auth-secret-32!';

  beforeAll(async () => {
    adminPool = createPool(ADMIN_URL);
    runtimePool = createPool(RUNTIME_URL);
    authPool = createPool(AUTH_RUNTIME_URL);
    dispatcherPool = createPool(DISPATCHER_URL);

    await assertRuntimeRole(runtimePool, 'app_runtime');
    await assertRuntimeRole(authPool, 'auth_runtime');

    await adminPool.query(
      `INSERT INTO tenants (id, name) VALUES ($1, 'Gate0 Corp'), ($2, 'Gate0 Other Corp')`,
      [tenantA, tenantB],
    );

    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES
         ($1, $2, 'Gate0 Partial RCV SpA', 'CL'),
         ($1, $3, 'Gate0 OutOfOrder RPETC SpA', 'CL'),
         ($1, $4, 'Gate0 NoReceipt SpA', 'CL'),
         ($1, $5, 'Gate0 RBAC SpA', 'CL'),
         ($6, $7, 'Gate0 Other Tenant SpA', 'CL')`,
      [
        tenantA,
        entityPartialRcv,
        entityOutOfOrder,
        entityNoReceipt,
        entityRbac,
        tenantB,
        entityOtherTenant,
      ],
    );
    await adminPool.query(
      `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
       VALUES ($1, $2, $3, 'CL_RUT', $4)`,
      [tenantA, entityOutOfOrder, crypto.randomUUID(), BUYER_RUT],
    );
  });

  afterAll(async () => {
    await dispatcherPool.end();
    await authPool.end();
    await runtimePool.end();
    await adminPool.end();
  });

  function createScopedTestApp(legalEntityId: string, role?: string) {
    return createCotejoApp({
      pool: runtimePool,
      allowedOrigins: [origin],
      webBaseUrl: origin,
      draftSigningSecret: draftSecret,
      resolveSession: async (req) => {
        if (req.headers.get('authorization') !== 'Bearer gate0-session') return null;
        return {
          actorId: 'cfo@gate0.test',
          ...(role !== undefined ? { role } : {}),
          scope: { tenantId: tenantA, legalEntityId },
        };
      },
    });
  }

  it('1. RCV CSV with a malformed/skipped row records sii_rcv as partial (NEVER complete) and RPETC with malformed row downgrades complete -> partial', async () => {
    const app = createScopedTestApp(entityPartialRcv);
    const authHeaders = {
      authorization: 'Bearer gate0-session',
      'content-type': 'application/json',
      origin,
    };

    const rcvWithBadRow = [
      'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Fecha Recepcion;Monto Total',
      '33;76.086.428-5;Logistica Austral SpA;8101;01/11/2026;01/11/2026;4500000',
      '33;INVALID-RUT;Broken Supplier;8102;not-a-date;01/11/2026;not-a-number',
    ].join('\n');

    const rcvRes = await app.request('/api/ingest/rcv', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ csv: rcvWithBadRow }),
    });
    expect(rcvRes.status).toBe(200);
    const rcvJson = (await rcvRes.json()) as {
      ingestedCount: number;
      snapshotStatus: string;
      warnings: string[];
    };
    expect(rcvJson.ingestedCount).toBe(1);
    expect(rcvJson.warnings.length).toBeGreaterThan(0);
    expect(rcvJson.snapshotStatus).toBe('partial');

    // Verify in PG17 under app_runtime that sii_rcv snapshot is strictly 'partial'
    const rcvSnapRow = await withTenantTx(
      runtimePool,
      { tenantId: tenantA, legalEntityId: entityPartialRcv },
      async (client) => {
        const res = await client.query<{ status: string }>(
          `SELECT status FROM source_snapshots WHERE source = 'sii_rcv' ORDER BY recorded_at DESC LIMIT 1`,
        );
        return res.rows[0];
      },
    );
    expect(rcvSnapRow?.status).toBe('partial');

    // Control #4 MUST NOT evaluate Folio 8101 as false clean under a partial sii_rcv snapshot
    const cwRes = await app.request('/api/claim-window', {
      headers: { authorization: 'Bearer gate0-session' },
    });
    expect(cwRes.status).toBe(200);
    const cwJson = (await cwRes.json()) as {
      latestRcvSnapshot: { status: string } | null;
      items: Array<{ folio: string; latestAssessment: { result: string; reasonCode: string } }>;
    };
    expect(cwJson.latestRcvSnapshot?.status).toBe('partial');
    expect(cwJson.items.find((i) => i.folio === '8101')?.latestAssessment).toMatchObject({
      result: 'missing_evidence',
      reasonCode: 'RCV_SNAPSHOT_INCOMPLETE',
    });

    // RPETC CSV with a malformed row MUST downgrade requested status:'complete' -> 'partial'
    const rpetcWithBadRow = siiCessionsTxt([{ issuerRut: 'BAD-RUT', folio: '8999' }]);

    const rpetcRes = await app.request('/api/ingest/rpetc', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        format: 'csv',
        content: rpetcWithBadRow,
        status: 'complete',
        downloadedAt: new Date().toISOString(),
      }),
    });
    expect(rpetcRes.status).toBe(200);
    const rpetcJson = (await rpetcRes.json()) as {
      status: string;
      warnings: string[];
      reevaluated: Array<{ result: string }>;
    };
    expect(rpetcJson.warnings.length).toBeGreaterThan(0);
    expect(rpetcJson.status).toBe('partial');
    expect(rpetcJson.reevaluated[0]?.result).toBe('missing_evidence');
  });

  it('2. Out-of-order RPETC cession ingested BEFORE RCV CSV is persisted in unmatched_cessions and immediately evaluates as exception (NEVER false clean) when RCV arrives', async () => {
    const app = createScopedTestApp(entityOutOfOrder);
    const scope = { tenantId: tenantA, legalEntityId: entityOutOfOrder };
    const authHeaders = {
      authorization: 'Bearer gate0-session',
      'content-type': 'application/json',
      origin,
    };

    // 1. RPETC arrives FIRST — before Folio 9001 exists in obligations!
    const rpetcCsv = siiCessionsTxt([
      { issuerRut: '76555444-3', folio: '9001', cessionaire: 'Factoring Austral S.A.', cededOn: '2026-11-02' },
    ]);

    const rpetcRes = await app.request('/api/ingest/rpetc', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        format: 'csv',
        content: rpetcCsv,
        status: 'complete',
        downloadedAt: new Date().toISOString(),
      }),
    });
    expect(rpetcRes.status).toBe(200);
    const rpetcJson = (await rpetcRes.json()) as {
      snapshotId: string;
      status: string;
      parsedCessions: number;
      matchedCessions: number;
      unmatchedCessions: number;
    };
    expect(rpetcJson).toMatchObject({
      status: 'complete',
      parsedCessions: 1,
      matchedCessions: 0,
      unmatchedCessions: 1,
    });

    // Verify unmatched_cessions row exists under app_runtime + FORCE RLS, is append-only, and isolated from Tenant B
    const unmatchedCount = await withTenantTx(runtimePool, scope, async (client) => {
      const res = await client.query<{ cnt: string; source_snapshot_id: string }>(
        `SELECT count(*)::text AS cnt, min(source_snapshot_id::text) AS source_snapshot_id
           FROM unmatched_cessions
          WHERE folio = '9001'`,
      );
      return res.rows[0]!;
    });
    expect(Number(unmatchedCount.cnt)).toBe(1);
    expect(unmatchedCount.source_snapshot_id).toBe(rpetcJson.snapshotId);

    const otherTenantUnmatched = await withTenantTx(
      runtimePool,
      { tenantId: tenantB, legalEntityId: entityOtherTenant },
      async (client) => {
        const res = await client.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt FROM unmatched_cessions`,
        );
        return Number(res.rows[0]?.cnt ?? '0');
      },
    );
    expect(otherTenantUnmatched).toBe(0);

    // Append-only immutability on unmatched_cessions & sync_runs
    await expect(
      withTenantTx(runtimePool, scope, (client) =>
        client.query(`DELETE FROM unmatched_cessions`),
      ),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      withTenantTx(runtimePool, scope, (client) =>
        client.query(`UPDATE unmatched_cessions SET folio = '0'`),
      ),
    ).rejects.toThrow(/permission denied/i);

    // 2. Now RCV CSV arrives containing Folio 9001 plus 2 non-ceded folios (9002, 9003)
    const rcvCsv = [
      'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Fecha Recepcion;Monto Total',
      '33;76.555.444-3;Maestranza Central Ltda;9001;01/11/2026;01/11/2026;19500000',
      '33;76.086.428-5;Logistica Austral SpA;9002;01/11/2026;01/11/2026;2100000',
      '33;76.086.428-5;Logistica Austral SpA;9003;01/11/2026;01/11/2026;3100000',
    ].join('\n');

    const rcvRes = await app.request('/api/ingest/rcv', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ csv: rcvCsv }),
    });
    expect(rcvRes.status).toBe(200);
    const rcvJson = (await rcvRes.json()) as {
      ingestedCount: number;
      results: Array<{ obligationId: string; folio: string; assessmentResult: string }>;
    };
    expect(rcvJson.ingestedCount).toBe(3);

    // Folio 9001 MUST immediately evaluate as 'exception' (NEVER false 'clean'!)
    const res9001 = rcvJson.results.find((r) => r.folio === '9001')!;
    expect(res9001.assessmentResult).toBe('exception');

    // Non-ceded Folios 9002 & 9003 evaluate as 'clean' against the complete RPETC snapshot
    expect(rcvJson.results.find((r) => r.folio === '9002')?.assessmentResult).toBe('clean');
    expect(rcvJson.results.find((r) => r.folio === '9003')?.assessmentResult).toBe('clean');

    // Verify audit pack links the original RPETC snapshot on evidence(kind='sii_rpetc_cession')
    const auditRes = await app.request(`/api/obligations/${res9001.obligationId}/audit`, {
      headers: { authorization: 'Bearer gate0-session' },
    });
    expect(auditRes.status).toBe(200);
    const auditJson = (await auditRes.json()) as {
      assessments: Array<{ controlKey: string; result: string; reasonCode: string }>;
      evidence: Array<{ kind: string; sourceSnapshotId: string }>;
    };
    const cessionAss = auditJson.assessments.find(
      (a) => a.controlKey === 'cl.sii.rpetc_cession',
    )!;
    expect(cessionAss.result).toBe('exception');
    expect(['CESSION_DETECTED', 'LATE_CESSION_DETECTED']).toContain(cessionAss.reasonCode);
    expect(auditJson.evidence[0]).toMatchObject({
      kind: 'sii_rpetc_cession',
      sourceSnapshotId: rpetcJson.snapshotId,
    });

    // Verify keyset pagination fetches ALL obligations across pages (pageSize=2 -> 2 pages -> 3 IDs)
    const paginatedIds = await listAllEntityObligationIds(runtimePool, scope, {
      pageSize: 2,
    });
    expect(paginatedIds).toHaveLength(3);
    expect(new Set(paginatedIds)).toEqual(
      new Set(rcvJson.results.map((r) => r.obligationId)),
    );

    // Verify sync_runs append-only RLS + dispatcher_role read policy
    const syncRunId = crypto.randomUUID();
    const now = new Date();
    await withTenantTx(runtimePool, scope, (client) =>
      client.query(
        `INSERT INTO sync_runs
          (tenant_id, legal_entity_id, id, provider, source, readiness, status, coverage_proof, reason_code, started_at, completed_at)
         VALUES ($1, $2, $3, 'sii_rpetc_manual', 'sii_rpetc', 'fixture_only', 'complete', $4::jsonb, 'COMPLETE_VERIFIED', $5, $5)`,
        [
          scope.tenantId,
          scope.legalEntityId,
          syncRunId,
          JSON.stringify({ paginationExhausted: true, pagesFetched: 1 }),
          now,
        ],
      ),
    );
    await expect(
      withTenantTx(runtimePool, scope, (client) =>
        client.query(`DELETE FROM sync_runs WHERE id = $1`, [syncRunId]),
      ),
    ).rejects.toThrow(/permission denied/i);

    const dispRes = await dispatcherPool.query<{ id: string }>(
      `SELECT id FROM sync_runs WHERE id = $1`,
      [syncRunId],
    );
    expect(dispRes.rows[0]?.id).toBe(syncRunId);
  });

  it('3. Real Better-auth PG17 viewer member gets 403 FORBIDDEN_ROLE on mutating routes while GET /api/queue returns 200', async () => {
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
    });

    const viewerEmail = `viewer-${crypto.randomUUID().slice(0, 8)}@gate0.test`;
    const password = 'Gate0ViewerPass2026!';
    const viewerJar = new Map<string, string>();

    const signUpRes = await app.request('/api/auth/sign-up/email', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ email: viewerEmail, password, name: 'Viewer Member' }),
    });
    expect(signUpRes.status).toBe(200);
    const signUpJson = (await signUpRes.json()) as { user: { id: string } };
    mergeSetCookies(signUpRes, viewerJar);

    await upsertTenantMembership(authPool, {
      userId: signUpJson.user.id,
      tenantId: tenantA,
      legalEntityId: entityRbac,
      role: 'viewer',
    });

    const readHeaders = { cookie: cookieHeader(viewerJar) };
    const mutateHeaders = {
      'content-type': 'application/json',
      origin,
      cookie: cookieHeader(viewerJar),
    };

    // Viewer CAN read queue & claim window
    const queueRes = await app.request('/api/queue', { headers: readHeaders });
    expect(queueRes.status).toBe(200);

    // Viewer CANNOT record decisions -> 403 FORBIDDEN_ROLE
    const decRes = await app.request('/api/decisions', {
      method: 'POST',
      headers: mutateHeaders,
      body: JSON.stringify({
        obligationId: crypto.randomUUID(),
        expectedAssessmentId: crypto.randomUUID(),
        action: 'approve_for_payment',
        idempotencyKey: 'viewer-forbidden-test-1',
        rationale: 'Should be blocked by RBAC',
      }),
    });
    expect(decRes.status).toBe(403);
    expect(await decRes.json()).toMatchObject({
      error: 'FORBIDDEN_ROLE',
      currentRole: 'viewer',
    });

    // Viewer CANNOT export payment batches -> 403 FORBIDDEN_ROLE
    const exportRes = await app.request('/api/export/payment-batch', {
      method: 'POST',
      headers: mutateHeaders,
      body: JSON.stringify({ obligationIds: [crypto.randomUUID()] }),
    });
    expect(exportRes.status).toBe(403);
    expect(await exportRes.json()).toMatchObject({
      error: 'FORBIDDEN_ROLE',
      currentRole: 'viewer',
    });

    // Viewer CANNOT ingest RCV, create policies, run scans, or mint API keys -> 403 FORBIDDEN_ROLE
    const rcvRes = await app.request('/api/ingest/rcv', {
      method: 'POST',
      headers: mutateHeaders,
      body: JSON.stringify({ csv: 'a;b' }),
    });
    expect(rcvRes.status).toBe(403);
    expect(((await rcvRes.json()) as { error: string }).error).toBe('FORBIDDEN_ROLE');

    const policyRes = await app.request('/api/policies', {
      method: 'POST',
      headers: mutateHeaders,
      body: JSON.stringify({}),
    });
    expect(policyRes.status).toBe(403);

    const apiKeyRes = await app.request('/api/auth/api-keys', {
      method: 'POST',
      headers: mutateHeaders,
      body: JSON.stringify({ label: 'Viewer key attempt' }),
    });
    expect(apiKeyRes.status).toBe(403);
    expect(await apiKeyRes.json()).toMatchObject({
      error: 'FORBIDDEN_ROLE',
      currentRole: 'viewer',
    });

    // Promote membership to controller -> still blocked on API key creation (admin/owner/cfo only)
    await upsertTenantMembership(authPool, {
      userId: signUpJson.user.id,
      tenantId: tenantA,
      legalEntityId: entityRbac,
      role: 'controller',
    });
    const controllerKeyRes = await app.request('/api/auth/api-keys', {
      method: 'POST',
      headers: mutateHeaders,
      body: JSON.stringify({ label: 'Controller key attempt' }),
    });
    expect(controllerKeyRes.status).toBe(403);
    expect(await controllerKeyRes.json()).toMatchObject({
      error: 'FORBIDDEN_ROLE',
      currentRole: 'controller',
    });
  });

  it('4. Obligation ingested via RCV CSV without Fecha Recepcion gets missing_evidence (SII_RECEIPT_TIMESTAMP_MISSING) in Control #4', async () => {
    const app = createScopedTestApp(entityNoReceipt);
    const authHeaders = {
      authorization: 'Bearer gate0-session',
      'content-type': 'application/json',
      origin,
    };

    const rcvWithoutReceiptCol = [
      'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total',
      '33;76.086.428-5;Logistica Austral SpA;9501;01/11/2026;5200000',
    ].join('\n');

    const rcvRes = await app.request('/api/ingest/rcv', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ csv: rcvWithoutReceiptCol }),
    });
    expect(rcvRes.status).toBe(200);
    const rcvJson = (await rcvRes.json()) as { snapshotStatus: string; warnings: string[] };
    expect(rcvJson.warnings).toEqual([]);
    expect(rcvJson.snapshotStatus).toBe('complete');

    const cwRes = await app.request('/api/claim-window', {
      headers: { authorization: 'Bearer gate0-session' },
    });
    expect(cwRes.status).toBe(200);
    const cwJson = (await cwRes.json()) as {
      latestRcvSnapshot: { status: string } | null;
      items: Array<{
        folio: string;
        siiReceivedAt: string | null;
        claimDeadlineAt: string | null;
        latestAssessment: {
          result: string;
          reasonCode: string;
          cleanValidUntil: string | null;
        } | null;
      }>;
    };
    expect(cwJson.latestRcvSnapshot?.status).toBe('complete');
    const item9501 = cwJson.items.find((i) => i.folio === '9501')!;
    expect(item9501.siiReceivedAt).toBeNull();
    expect(item9501.claimDeadlineAt).toBeNull();
    expect(item9501.latestAssessment).toMatchObject({
      result: 'missing_evidence',
      reasonCode: 'SII_RECEIPT_TIMESTAMP_MISSING',
      cleanValidUntil: null,
    });
  });
});
