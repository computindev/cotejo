import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  OPEN_SYNC_ALLOWED_OPERATIONS,
  OPEN_SYNC_ALLOWED_PAYLOAD_FIELDS,
  buildDeviceBindingConfirmationScopeRef,
  createDeviceSyncOutbox,
  createDisclosureAcknowledgement,
  createOpenSyncSimulatedReceiver,
  createStrongConfirmationProof,
  generateDeviceEd25519KeyPair,
  signOpenSyncEnvelope,
} from '@cotejo/adapters/open-sync';
import {
  PORTABLE_EXPORT_EXCLUDED_CATEGORIES,
  PORTABLE_EXPORT_SCHEMA_ID,
  canonicalizePortableJson,
  compareInstallationSnapshots,
  computeExportReceiptDigest,
  sealPortableExportPayload,
  type InstallationDomainSnapshot,
  type PortableEntityExportBundle,
} from '@cotejo/core';
import {
  assertRuntimeRole,
  createPool,
  grantScopedPermission,
  ingestObligation,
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

const ORIGIN_A = 'http://127.0.0.1:4211';
const ORIGIN_B = 'http://127.0.0.1:4212';
const AUTH_SECRET_A = 'install-a-better-auth-secret-unique-32-bytes!';
const AUTH_SECRET_B = 'install-b-better-auth-secret-unique-32-bytes!';
const DRAFT_SECRET_A = 'install-a-draft-signing-secret-unique-32-bytes!';
const DRAFT_SECRET_B = 'install-b-draft-signing-secret-unique-32-bytes!';

const COMPANY_RUT = '77410001-6';
const SUPPLIER_RUT = '76.555.444-6';
const FACTORING_RUT = '96888777-7';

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
        `33;${SUPPLIER_RUT};Proveedor Sintetico Portabilidad SpA;${inv.folio};${inv.date};${inv.date};${inv.amount}`,
    ),
  ].join('\n');
}

async function callMcpTool(
  app: ReturnType<typeof createCotejoApp>,
  origin: string,
  bearerToken: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const res = await app.request('/mcp', {
    method: 'POST',
    headers: {
      origin,
      authorization: `Bearer ${bearerToken}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: toolName, arguments: args },
    }),
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    result?: { content?: Array<{ text?: string }>; isError?: boolean };
  };
  const text = body.result?.content?.[0]?.text ?? '{}';
  return JSON.parse(text) as Record<string, unknown>;
}

describe('Two-Isolated-Installations Portable Restore, Rejection Matrix & Sync-Disabled Exit E2E (Issue #26)', () => {
  let adminPool: pg.Pool;
  let runtimePool: pg.Pool;
  let authPool: pg.Pool;

  const runSuffix = crypto.randomUUID().slice(0, 8);

  // Installation A (Source)
  const tenantA = crypto.randomUUID();
  const entityA = crypto.randomUUID();
  const scopeA = { tenantId: tenantA, legalEntityId: entityA };

  // Installation B (Clean Isolated Target)
  const tenantB = crypto.randomUUID();
  const entityB = crypto.randomUUID();
  const scopeB = { tenantId: tenantB, legalEntityId: entityB };

  // Installation B2 (Pre-existing State Entity for Rejection Matrix & Atomic Rollback)
  const tenantPre = crypto.randomUUID();
  const entityPre = crypto.randomUUID();
  const scopePre = { tenantId: tenantPre, legalEntityId: entityPre };

  let appA: ReturnType<typeof createCotejoApp>;
  let appB: ReturnType<typeof createCotejoApp>;
  let jarOwnerA: Map<string, string>;
  let jarViewerA: Map<string, string>;
  let jarOwnerB: Map<string, string>;
  let jarOwnerPre: Map<string, string>;

  async function provisionUserAndSignIn(
    app: ReturnType<typeof createCotejoApp>,
    origin: string,
    email: string,
    password: string,
    name: string,
    scope: { tenantId: string; legalEntityId: string },
    role: 'owner' | 'viewer',
  ): Promise<Map<string, string>> {
    const jar = new Map<string, string>();
    const signUpRes = await app.request('/api/auth/sign-up/email', {
      method: 'POST',
      headers: { origin, 'content-type': 'application/json' },
      body: JSON.stringify({ email, password, name }),
    });
    expect(signUpRes.status).toBe(200);
    mergeSetCookies(signUpRes, jar);
    const signUpJson = (await signUpRes.json()) as { user: { id: string } };
    const userId = signUpJson.user.id;

    await adminPool.query(
      `INSERT INTO tenant_memberships (id, user_id, tenant_id, legal_entity_id, role)
       VALUES ($1, $2, $3, $4, $5)`,
      [crypto.randomUUID(), userId, scope.tenantId, scope.legalEntityId, role],
    );

    // Select active entity explicitly so cookie matches target scope
    const selectRes = await app.request('/api/session/active-entity', {
      method: 'POST',
      headers: {
        origin,
        'content-type': 'application/json',
        cookie: cookieHeader(jar),
      },
      body: JSON.stringify(scope),
    });
    expect(selectRes.status).toBe(200);
    mergeSetCookies(selectRes, jar);
    return jar;
  }

  beforeAll(async () => {
    adminPool = createPool(ADMIN_URL);
    runtimePool = createPool(RUNTIME_URL);
    authPool = createPool(AUTH_URL);
    await assertRuntimeRole(runtimePool, 'app_runtime');
    await assertRuntimeRole(authPool, 'auth_runtime');

    // Provision 3 isolated tenant/entity pairs (Install A, Install B Clean, Install B Preexisting)
    for (const [tid, tname, eid, ename] of [
      [tenantA, `Install A Org ${runSuffix}`, entityA, 'Taller del Lago Sintetico SpA'],
      [tenantB, `Install B Org ${runSuffix}`, entityB, 'Taller del Lago Sintetico SpA'],
      [tenantPre, `Install Pre Org ${runSuffix}`, entityPre, 'Taller del Lago Sintetico SpA'],
    ] as const) {
      await adminPool.query(`INSERT INTO tenants (id, name) VALUES ($1, $2)`, [tid, tname]);
      await adminPool.query(
        `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
         VALUES ($1, $2, $3, 'CL')`,
        [tid, eid, ename],
      );
    }

    await adminPool.query(
      `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
       VALUES ($1, $2, $3, 'CL_RUT', $4)`,
      [tenantA, entityA, crypto.randomUUID(), COMPANY_RUT],
    );

    const authA = createCotejoAuth({
      authPool,
      baseURL: ORIGIN_A,
      secret: AUTH_SECRET_A,
      trustedOrigins: [ORIGIN_A],
    });
    const authB = createCotejoAuth({
      authPool,
      baseURL: ORIGIN_B,
      secret: AUTH_SECRET_B,
      trustedOrigins: [ORIGIN_B],
    });

    appA = createCotejoApp({
      pool: runtimePool,
      auth: authA,
      authPool,
      allowedOrigins: [ORIGIN_A],
      webBaseUrl: ORIGIN_A,
      draftSigningSecret: DRAFT_SECRET_A,
    });
    appB = createCotejoApp({
      pool: runtimePool,
      auth: authB,
      authPool,
      allowedOrigins: [ORIGIN_B],
      webBaseUrl: ORIGIN_B,
      draftSigningSecret: DRAFT_SECRET_B,
    });

    jarOwnerA = await provisionUserAndSignIn(
      appA,
      ORIGIN_A,
      `owner-a-${runSuffix}@install-a.test`,
      'InstallA-Pass-2026!',
      'Owner Install A',
      scopeA,
      'owner',
    );
    jarViewerA = await provisionUserAndSignIn(
      appA,
      ORIGIN_A,
      `viewer-a-${runSuffix}@install-a.test`,
      'ViewerA-Pass-2026!',
      'Viewer Install A',
      scopeA,
      'viewer',
    );
    jarOwnerB = await provisionUserAndSignIn(
      appB,
      ORIGIN_B,
      `owner-b-${runSuffix}@install-b.test`,
      'InstallB-Pass-2026!',
      'Owner Install B',
      scopeB,
      'owner',
    );
    jarOwnerPre = await provisionUserAndSignIn(
      appB,
      ORIGIN_B,
      `owner-pre-${runSuffix}@install-b.test`,
      'InstallPre-Pass-2026!',
      'Owner Install Pre',
      scopePre,
      'owner',
    );
  });

  afterAll(async () => {
    await authPool?.end();
    await runtimePool?.end();
    await adminPool?.end();
  });

  it('reproduces identical rules, sources, cuts, and decisions across two isolated installations with new identities, zero credential/session/permission/expired-review revival, and sync-disabled local exit continuity', async () => {
    // 0. Compatibility matrix endpoint + RBAC + CSRF guards
    const compatRes = await appA.request('/api/portability/compatibility-matrix', {
      headers: { cookie: cookieHeader(jarViewerA) },
    });
    expect(compatRes.status).toBe(200);
    const compatJson = (await compatRes.json()) as {
      schemaId: string;
      scopeManifest: unknown[];
      compatibilityMatrix: unknown[];
    };
    expect(compatJson.schemaId).toBe(PORTABLE_EXPORT_SCHEMA_ID);
    expect(compatJson.scopeManifest.length).toBeGreaterThanOrEqual(11);
    expect(compatJson.compatibilityMatrix.length).toBeGreaterThanOrEqual(10);

    // Viewer MUST get 403 on export & restore
    const viewerExport = await appA.request('/api/portability/export', {
      headers: { cookie: cookieHeader(jarViewerA) },
    });
    expect(viewerExport.status).toBe(403);
    const viewerRestore = await appA.request('/api/portability/restore', {
      method: 'POST',
      headers: {
        origin: ORIGIN_A,
        'content-type': 'application/json',
        cookie: cookieHeader(jarViewerA),
      },
      body: '{}',
    });
    expect(viewerRestore.status).toBe(403);

    // Missing Origin MUST get 403 CSRF rejection on restore
    const noOriginRestore = await appB.request('/api/portability/restore', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: cookieHeader(jarOwnerB),
      },
      body: '{}',
    });
    expect(noOriginRestore.status).toBe(403);

    // 1. Build rich state on Installation A (rules, files, active & superseded decisions,
    //    expired cut, exported batch, MCP key A, scoped permission A, draft A)
    const now = new Date();
    const todaySantiago = santiagoIsoDay(now);
    const rpetcFrom = addDaysToIso(todaySantiago, -30);
    const rpetcTo = todaySantiago;

    // 1a. Create & promote policy rule on Installation A
    const createPol = await appA.request('/api/policies', {
      method: 'POST',
      headers: {
        origin: ORIGIN_A,
        'content-type': 'application/json',
        cookie: cookieHeader(jarOwnerA),
      },
      body: JSON.stringify({
        ruleKey: 'hold_high_value_dte33',
        definition: {
          recommendedAction: 'hold_payment',
          rationaleTemplate: 'Retener DTE 33 de alto monto para doble aprobacion',
          matchDocumentType: 'dte_33',
          maxAmountClp: 5_000_000,
        },
      }),
    });
    expect(createPol.status).toBe(201);
    for (let i = 0; i < 3; i += 1) {
      const shRes = await appA.request('/api/policies/hold_high_value_dte33/shadow-outcome', {
        method: 'POST',
        headers: {
          origin: ORIGIN_A,
          'content-type': 'application/json',
          cookie: cookieHeader(jarOwnerA),
        },
        body: JSON.stringify({ matched: true }),
      });
      expect(shRes.status).toBe(200);
    }
    const promoRes = await appA.request('/api/policies/hold_high_value_dte33/transition', {
      method: 'POST',
      headers: {
        origin: ORIGIN_A,
        'content-type': 'application/json',
        cookie: cookieHeader(jarOwnerA),
      },
      body: JSON.stringify({ targetMode: 'propose' }),
    });
    expect(promoRes.status).toBe(200);

    // 1b. Upload synthetic RCV & RPETC on Installation A
    const rcvCsvA = makeRcvCsv([
      { folio: '8101', date: isoToDdmmyyyySlash(addDaysToIso(todaySantiago, -14)), amount: 1_200_000 },
      { folio: '8102', date: isoToDdmmyyyySlash(addDaysToIso(todaySantiago, -13)), amount: 850_000 },
      { folio: '8103', date: isoToDdmmyyyySlash(addDaysToIso(todaySantiago, -12)), amount: 640_000 },
    ]);
    const commitUpload = async (
      app: ReturnType<typeof createCotejoApp>,
      origin: string,
      jar: Map<string, string>,
      scope: { tenantId: string; legalEntityId: string },
      filename: string,
      content: string,
      opts: { downloadedAt?: string; attestComplete?: boolean } = {},
    ) => {
      const contentBase64 = Buffer.from(content, 'utf8').toString('base64');
      const prev = await app.request('/api/uploads/preview', {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json', cookie: cookieHeader(jar) },
        body: JSON.stringify({
          filename,
          contentBase64,
        }),
      });
      expect(prev.status).toBe(200);
      const previewJson = (await prev.json()) as {
        file: { kind: string; payloadSha256: string };
      };
      const comm = await app.request('/api/uploads/commit', {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json', cookie: cookieHeader(jar) },
        body: JSON.stringify({
          filename,
          contentBase64,
          expectedKind: previewJson.file.kind,
          expectedSha256: previewJson.file.payloadSha256,
          expectedTenantId: scope.tenantId,
          expectedLegalEntityId: scope.legalEntityId,
          ...opts,
        }),
      });
      expect(comm.status).toBe(200);
      return comm.json();
    };

    await commitUpload(appA, ORIGIN_A, jarOwnerA, scopeA, 'rcv-install-a.csv', rcvCsvA);
    await commitUpload(
      appA,
      ORIGIN_A,
      jarOwnerA,
      scopeA,
      'rpetc-install-a.txt',
      siiCessionsTxt([], { rut: COMPANY_RUT, from: rpetcFrom, to: rpetcTo }),
      { downloadedAt: now.toISOString(), attestComplete: true },
    );

    // Seed an extra invoice 8104 issued 45d ago (outside the fresh 30d RPETC window),
    // covered ONLY by an expired historical snapshot/assessment in Installation A.
    const pastValidUntil = new Date(now.getTime() - 4 * 3_600_000);
    const expiredObl = await ingestObligation(runtimePool, scopeA, {
      issuerRut: '76555444-6',
      folio: '8104',
      documentType: 'dte_33',
      amountClp: 500_000,
      issuedAt: new Date(now.getTime() - 45 * 86_400_000),
      effectiveAt: new Date(now.getTime() - 45 * 86_400_000),
      siiReceivedAt: new Date(now.getTime() - 45 * 86_400_000),
      source: 'sii_rcv',
      rawHash: 'e'.repeat(64),
      issuerName: 'Proveedor Corte Vencido SpA',
    });
    const expiredSnapId = crypto.randomUUID();
    const expiredSnapRecordedAt = new Date(pastValidUntil.getTime() - 24 * 3_600_000);
    await withTenantTx(runtimePool, scopeA, async (client) => {
      await client.query(
        `INSERT INTO source_snapshots
          (tenant_id, legal_entity_id, id, source, status, effective_at, recorded_at,
           valid_until, payload_sha256, window_start, window_end)
         VALUES ($1, $2, $3, 'sii_rpetc', 'complete', $4, $4, $5, $6, $7, $8)`,
        [
          scopeA.tenantId,
          scopeA.legalEntityId,
          expiredSnapId,
          expiredSnapRecordedAt,
          pastValidUntil,
          'd'.repeat(64),
          new Date(now.getTime() - 50 * 86_400_000),
          new Date(now.getTime() - 40 * 86_400_000),
        ],
      );
      const expAsmId = crypto.randomUUID();
      await client.query(
        `INSERT INTO assessments
          (tenant_id, legal_entity_id, id, obligation_id, control_key, result, reason_code,
           summary, clean_valid_until, effective_at, recorded_at)
         VALUES ($1, $2, $3, $4, 'cl.sii.rpetc_cession', 'clean', 'NO_CESSION_FOUND',
                 'Corte historico caducado', $5, $6, $6)`,
        [
          scopeA.tenantId,
          scopeA.legalEntityId,
          expAsmId,
          expiredObl.obligationId,
          pastValidUntil,
          new Date(pastValidUntil.getTime() - 12 * 3_600_000),
        ],
      );
      await client.query(
        `INSERT INTO assessment_evidence
          (tenant_id, legal_entity_id, assessment_id, source_snapshot_id, evidence_id)
         VALUES ($1, $2, $3, $4, NULL)`,
        [scopeA.tenantId, scopeA.legalEntityId, expAsmId, expiredSnapId],
      );
    });

    // 1c. Create MCP API key A and Scoped Permission A on Installation A
    const mcpKeyResA = await appA.request('/api/auth/api-keys', {
      method: 'POST',
      headers: { origin: ORIGIN_A, 'content-type': 'application/json', cookie: cookieHeader(jarOwnerA) },
      body: JSON.stringify({ label: 'install-a-mcp-key', scopes: ['mcp:read', 'mcp:draft'] }),
    });
    expect(mcpKeyResA.status).toBe(201);
    const mcpKeyJsonA = (await mcpKeyResA.json()) as { id: string; rawKey: string };
    const mcpKeyA = mcpKeyJsonA.rawKey;
    const mcpKeyIdA = mcpKeyJsonA.id;

    await grantScopedPermission(runtimePool, scopeA, {
      subjectPersonId: 'person-owner-a',
      applicationId: 'cotejo-sync-client',
      deviceId: 'dev-install-a-01',
      environment: 'certification',
      purpose: 'background_sync',
      operations: ['start_review', 'deliver_results'],
      allowedFields: ['version', 'case_id', 'state', 'revision', 'valid_until'],
      validFrom: new Date(now.getTime() - 60_000),
      validUntil: new Date(now.getTime() + 12 * 3_600_000),
      grantedByActorId: `owner-a-${runSuffix}@install-a.test`,
    });

    // 1d. Semáforo on Install A -> approve 8101 (export batch), approve 8102 (then late cession supersedes!),
    //     and issue a pending + expired signed draft for 8103 on Install A (MUST NOT work on Install B!)
    const semARes1 = await appA.request('/api/semaforo', {
      headers: { cookie: cookieHeader(jarOwnerA) },
    });
    expect(semARes1.status).toBe(200);
    const semA1 = (await semARes1.json()) as {
      items: Array<{ obligationId: string; folio: string; cessionAssessmentId: string }>;
    };
    const inv8101 = semA1.items.find((i) => i.folio === '8101')!;
    const inv8102 = semA1.items.find((i) => i.folio === '8102')!;
    const inv8103 = semA1.items.find((i) => i.folio === '8103')!;

    // Propose & confirm 8101 and 8102 via MCP + human decide on Install A
    for (const inv of [inv8101, inv8102]) {
      const draft = await callMcpTool(appA, ORIGIN_A, mcpKeyA, 'propose_decision_draft', {
        obligationId: inv.obligationId,
        expectedAssessmentId: inv.cessionAssessmentId,
        proposedAction: 'approve_for_payment',
        rationale: `Aprobacion inicial folio ${inv.folio} en Instalacion A`,
      });
      const reviewUrl = String(draft.reviewUrl);
      const token = new URL(reviewUrl).hash.replace(/^#draft=/, '');
      const decRes = await appA.request('/api/drafts/decide', {
        method: 'POST',
        headers: { origin: ORIGIN_A, 'content-type': 'application/json', cookie: cookieHeader(jarOwnerA) },
        body: JSON.stringify({ token, outcome: 'accept' }),
      });
      expect(decRes.status).toBe(201);
    }

    // Export payment batch for 8101 on Install A
    const batchARes = await appA.request('/api/export/payment-batch', {
      method: 'POST',
      headers: { origin: ORIGIN_A, 'content-type': 'application/json', cookie: cookieHeader(jarOwnerA) },
      body: JSON.stringify({
        obligationIds: [inv8101.obligationId],
        bankFormat: 'bci_csv',
        idempotencyKey: `batch-a-${runSuffix}`,
      }),
    });
    expect(batchARes.status).toBe(200);

    // Late cession arrives on 8102 -> supersedes its approval!
    const lateRpetc = siiCessionsTxt(
      [
        {
          issuerRut: '76555444-6',
          folio: '8102',
          cessionaire: 'Factoring Tardia Portabilidad S.A.',
          cededOn: todaySantiago,
        },
      ],
      { rut: COMPANY_RUT, from: rpetcFrom, to: rpetcTo },
    );
    await commitUpload(appA, ORIGIN_A, jarOwnerA, scopeA, 'rpetc-late-a.txt', lateRpetc, {
      downloadedAt: new Date(now.getTime() + 1_000).toISOString(),
      attestComplete: true,
    });

    // Reload Semáforo after late RPETC so 8103 carries its current assessmentId
    const semAAfterLate = (await (
      await appA.request('/api/semaforo', { headers: { cookie: cookieHeader(jarOwnerA) } })
    ).json()) as {
      items: Array<{ obligationId: string; folio: string; cessionAssessmentId: string }>;
    };
    const inv8103Latest = semAAfterLate.items.find((i) => i.folio === '8103')!;

    // Pending & expired draft tokens signed by Install A for 8103 (must NEVER work on Install B)
    const pendingDraftA = await callMcpTool(appA, ORIGIN_A, mcpKeyA, 'propose_decision_draft', {
      obligationId: inv8103Latest.obligationId,
      expectedAssessmentId: inv8103Latest.cessionAssessmentId,
      proposedAction: 'approve_for_payment',
      rationale: 'Borrador pendiente en Instalacion A',
    });
    const pendingTokenA = new URL(String(pendingDraftA.reviewUrl)).hash.replace(/^#draft=/, '');
    const expiredTokenA = signDecisionDraftToken(
      {
        tenantId: tenantA,
        legalEntityId: entityA,
        obligationId: inv8103Latest.obligationId,
        expectedAssessmentId: inv8103Latest.cessionAssessmentId,
        proposedAction: 'approve_for_payment',
        rationale: 'Borrador vencido en Instalacion A',
        agentLabel: 'install-a-agent',
        issuedAtEpochMs: now.getTime() - 2 * 3_600_000,
        expiresAtEpochMs: now.getTime() - 3_600_000,
      },
      DRAFT_SECRET_A,
    );

    // 2. Exit, Device Retirement & Sync-Disabled Rehearsal via @cotejo/adapters/open-sync (Criterion 4)
    let simNow = new Date('2026-12-28T12:00:00.000Z');
    const receiver = createOpenSyncSimulatedReceiver({ clock: () => simNow });
    const deviceKeysA = generateDeviceEd25519KeyPair();
    const validFromIso = '2026-12-28T11:00:00.000Z';
    const validUntilIso = '2026-12-29T11:00:00.000Z';
    const bindRes = receiver.bindDevice({
      protocolVersion: 'cotejo.open_sync.v1',
      bindingId: crypto.randomUUID(),
      tenantId: tenantA,
      legalEntityId: entityA,
      deviceId: 'dev-install-a-01',
      deviceLabel: 'Laptop Tesoreria A',
      actorId: 'owner-a',
      environment: 'local_simulator',
      publicKeyJwk: deviceKeysA.publicKeyJwk,
      keyThumbprint: deviceKeysA.keyThumbprint,
      visibleScope: {
        allowedFields: [...OPEN_SYNC_ALLOWED_PAYLOAD_FIELDS],
        operations: [...OPEN_SYNC_ALLOWED_OPERATIONS],
        bindingApprovalRemainsLocal: true,
        cloudCanChooseDestination: false,
        cloudCanSignForUser: false,
        cloudCanOrderExecution: false,
        validFrom: validFromIso,
        validUntil: validUntilIso,
      },
      disclosureAcknowledgement: createDisclosureAcknowledgement({
        acknowledgedByActorId: 'owner-a',
        acknowledgedAt: '2026-12-28T11:55:00.000Z',
      }),
      strongConfirmation: createStrongConfirmationProof({
        action: 'bind_device',
        tenantId: tenantA,
        legalEntityId: entityA,
        targetId: 'dev-install-a-01',
        keyOrScopeRef: buildDeviceBindingConfirmationScopeRef({
          keyThumbprint: deviceKeysA.keyThumbprint,
          validFrom: validFromIso,
          validUntil: validUntilIso,
        }),
        method: 'passkey_webauthn',
        challengeHash: 'a'.repeat(64),
        confirmedByActorId: 'owner-a',
        confirmedAt: '2026-12-28T11:58:00.000Z',
      }),
      boundAt: '2026-12-28T12:00:00.000Z',
      status: 'active',
      statusChangedAt: '2026-12-28T12:00:00.000Z',
      statusReason: null,
    });
    expect(bindRes.ok).toBe(true);

    const outboxA = createDeviceSyncOutbox('dev-install-a-01');
    const signedEnv = signOpenSyncEnvelope(
      {
        protocolVersion: 'cotejo.open_sync.v1',
        messageId: crypto.randomUUID(),
        tenantId: tenantA,
        legalEntityId: entityA,
        deviceId: 'dev-install-a-01',
        keyThumbprint: deviceKeysA.keyThumbprint,
        sequence: 1,
        sentAt: '2026-12-28T12:00:00.000Z',
        expiresAt: '2026-12-28T12:10:00.000Z',
        payload: {
          version: 1,
          caseId: inv8101.obligationId,
          state: 'ready',
          revision: 1,
          validUntil: '2026-12-29T12:00:00.000Z',
        },
      },
      deviceKeysA.privateKeyPem,
    );
    outboxA.enqueue(signedEnv);
    expect(outboxA.deliverNext(receiver)?.status).toBe('delivered');

    // Take backup snapshot BEFORE retiring device to verify recovery never revives retired device
    const syncBackupBeforeExit = receiver.exportBackupSnapshot([inv8101.obligationId]);

    // Retire device, pause sync for entity, and delete synced projections
    simNow = new Date('2026-12-28T12:05:00.000Z');
    const retireRes = receiver.retireDevice({
      tenantId: tenantA,
      legalEntityId: entityA,
      deviceId: 'dev-install-a-01',
      actorId: 'owner-a',
      reason: 'Salida a instalacion autonoma sin sincronizacion',
    });
    expect(retireRes.ok).toBe(true);
    expect(retireRes.autonomousReturnReady).toBe(true);

    const pauseRes = receiver.pauseProtocol({
      scope: 'entity',
      tenantId: tenantA,
      legalEntityId: entityA,
      actorId: 'owner-a',
      reason: 'Sincronizacion desactivada para operacion 100% local',
    });
    expect(pauseRes.paused).toBe(true);

    const delProjRes = receiver.deleteSyncedProjections({
      tenantId: tenantA,
      legalEntityId: entityA,
      actorId: 'owner-a',
    });
    expect(delProjRes.tombstonesPreserved).toBe(true);
    expect(delProjRes.revokedPermissionsRestored).toBe(false);
    expect(delProjRes.localDossiersAffected).toBe(false);

    // Recovering from pre-retirement backup MUST NOT revive the retired device!
    const syncRecovery = receiver.recoverFromBackupSnapshot(syncBackupBeforeExit);
    expect(syncRecovery.revokedPermissionsRestored).toBe(0);
    expect(receiver.getDeviceBinding(tenantA, entityA, 'dev-install-a-01')?.status).toBe('retired');

    // 3. Export portable bundle from Installation A via HTTP
    const exportRes = await appA.request('/api/portability/export', {
      headers: { cookie: cookieHeader(jarOwnerA) },
    });
    expect(exportRes.status).toBe(200);
    const bundleRaw = await exportRes.text();
    const bundle = JSON.parse(bundleRaw) as PortableEntityExportBundle;
    expect(bundle.schemaId).toBe(PORTABLE_EXPORT_SCHEMA_ID);
    expect(bundle.payload.portabilityBoundary.credentialsIncluded).toBe(false);
    expect(bundle.payload.portabilityBoundary.sessionsIncluded).toBe(false);
    expect(bundle.payload.portabilityBoundary.permissionsIncluded).toBe(false);
    expect(bundle.payload.portabilityBoundary.deviceKeysIncluded).toBe(false);
    expect(bundle.payload.portabilityBoundary.excludedCategories).toEqual([
      ...PORTABLE_EXPORT_EXCLUDED_CATEGORIES,
    ]);
    // Zero secrets, session tokens, MCP keys, or source emails in exported file
    expect(bundleRaw).not.toContain(mcpKeyA);
    expect(bundleRaw).not.toContain(`owner-a-${runSuffix}@install-a.test`);
    expect(bundleRaw).not.toContain(AUTH_SECRET_A);
    expect(bundleRaw).not.toContain(DRAFT_SECRET_A);
    expect(bundleRaw).not.toContain('BEGIN PRIVATE KEY');

    // 4. Verify Installation A credentials/sessions/keys/drafts DO NOT WORK on Installation B!
    const sessionAOnB = await appB.request('/api/semaforo', {
      headers: { cookie: cookieHeader(jarOwnerA) },
    });
    expect(sessionAOnB.status).toBe(401);

    // Installation B starts with ZERO MCP keys (Key A was never transferred!)
    const keysOnBBeforeReauth = await appB.request('/api/auth/api-keys', {
      headers: { cookie: cookieHeader(jarOwnerB) },
    });
    expect(keysOnBBeforeReauth.status).toBe(200);
    const keysBJson = (await keysOnBBeforeReauth.json()) as { apiKeys?: unknown[]; keys?: unknown[] } | unknown[];
    const keysBList = Array.isArray(keysBJson)
      ? keysBJson
      : (keysBJson.apiKeys ?? keysBJson.keys ?? []);
    expect(keysBList).toHaveLength(0);

    // Revoke Key A on Installation A as part of clean exit -> 401 on /mcp everywhere
    const revokeKeyARes = await appA.request(`/api/auth/api-keys/${mcpKeyIdA}/revoke`, {
      method: 'POST',
      headers: { origin: ORIGIN_A, cookie: cookieHeader(jarOwnerA) },
    });
    expect(revokeKeyARes.status).toBe(200);

    const mcpKeyAOnB = await appB.request('/mcp', {
      method: 'POST',
      headers: {
        origin: ORIGIN_B,
        authorization: `Bearer ${mcpKeyA}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(mcpKeyAOnB.status).toBe(401);

    // 5. Restore portable bundle into Installation B under brand-new identity Owner B
    const restoreRes = await appB.request('/api/portability/restore', {
      method: 'POST',
      headers: {
        origin: ORIGIN_B,
        'content-type': 'application/json',
        cookie: cookieHeader(jarOwnerB),
      },
      body: bundleRaw,
    });
    expect(restoreRes.status).toBe(200);
    const restoreBody = (await restoreRes.json()) as {
      ok: boolean;
      targetTenantId: string;
      targetLegalEntityId: string;
      reauthorizationRequired: boolean;
      remappedRecordIdsCount: number;
    };
    expect(restoreBody.ok).toBe(true);
    expect(restoreBody.targetTenantId).toBe(tenantB);
    expect(restoreBody.targetLegalEntityId).toBe(entityB);
    expect(restoreBody.reauthorizationRequired).toBe(true);
    expect(restoreBody.remappedRecordIdsCount).toBeGreaterThan(0);

    // Pending & expired draft links from Install A MUST fail on Install B!
    for (const foreignToken of [pendingTokenA, expiredTokenA]) {
      const foreignDraftRes = await appB.request('/api/drafts/decide', {
        method: 'POST',
        headers: {
          origin: ORIGIN_B,
          'content-type': 'application/json',
          cookie: cookieHeader(jarOwnerB),
        },
        body: JSON.stringify({ token: foreignToken, outcome: 'accept' }),
      });
      expect([400, 401, 403]).toContain(foreignDraftRes.status);
    }

    // 6. Compare domain snapshots AND Semáforo across Installation A and Installation B
    const snapARes = await appA.request('/api/portability/domain-snapshot', {
      headers: { cookie: cookieHeader(jarOwnerA) },
    });
    const snapBRes = await appB.request('/api/portability/domain-snapshot', {
      headers: { cookie: cookieHeader(jarOwnerB) },
    });
    expect(snapARes.status).toBe(200);
    expect(snapBRes.status).toBe(200);
    const snapA = (await snapARes.json()) as InstallationDomainSnapshot;
    const snapB = (await snapBRes.json()) as InstallationDomainSnapshot;
    const parity = compareInstallationSnapshots(snapA, snapB);
    expect(parity.parityPassed).toBe(true);
    expect(parity.differences).toEqual([]);
    expect(snapA.activePermissionsCount).toBe(1);
    expect(snapB.activePermissionsCount).toBe(0); // Scoped permissions NOT transferred!

    // Compare live Semáforo results folio by folio
    const semAFinal = (await (
      await appA.request('/api/semaforo', { headers: { cookie: cookieHeader(jarOwnerA) } })
    ).json()) as {
      items: Array<{
        obligationId: string;
        folio: string;
        cessionAssessmentId: string;
        latestDecisionStatus: string | null;
        readiness: { light: string; state: string; recommendedAction: string };
      }>;
    };
    const semBFinal = (await (
      await appB.request('/api/semaforo', { headers: { cookie: cookieHeader(jarOwnerB) } })
    ).json()) as typeof semAFinal;

    expect(semBFinal.items.length).toBe(semAFinal.items.length);
    for (const itemA of semAFinal.items) {
      const itemB = semBFinal.items.find((i) => i.folio === itemA.folio)!;
      expect(itemB).toBeDefined();
      expect(itemB.obligationId).not.toBe(itemA.obligationId); // Remapped UUIDs!
      expect(itemB.readiness.light).toBe(itemA.readiness.light);
      expect(itemB.readiness.state).toBe(itemA.readiness.state);
      expect(itemB.readiness.recommendedAction).toBe(itemA.readiness.recommendedAction);
      expect(itemB.latestDecisionStatus).toBe(itemA.latestDecisionStatus);
    }

    // Verify restored payment batch receipt digest matches its restored batchId and anonymized actorRef (Codex P2)
    const inv8101B = semBFinal.items.find((i) => i.folio === '8101') as
      | (typeof semBFinal.items)[number] & { latestBatchId?: string | null }
      | undefined;
    expect(inv8101B?.latestBatchId).toBeTruthy();
    const restoredReceiptRes = await appB.request(
      `/api/payment-batches/${inv8101B!.latestBatchId}/receipt`,
      { headers: { cookie: cookieHeader(jarOwnerB) } },
    );
    expect(restoredReceiptRes.status).toBe(200);
    const restoredReceiptBody = (await restoredReceiptRes.json()) as {
      receipt: {
        batchId: string;
        batchRevisionId: string;
        entityRut: string | null;
        policyVersion: number;
        bankFormat: string;
        rowCount: number;
        totalAmountClp: number;
        csvSha256: string;
        exportedAt: string;
        exportedByActorRef: string;
        receiptSha256: string;
        isBankConfirmation: boolean;
      };
    };
    const rr = restoredReceiptBody.receipt;
    expect(rr.isBankConfirmation).toBe(false);
    expect(rr.receiptSha256).toBe(
      computeExportReceiptDigest({
        batchId: rr.batchId,
        batchRevisionId: rr.batchRevisionId,
        entityRut: rr.entityRut,
        policyVersion: rr.policyVersion,
        bankFormat: rr.bankFormat,
        rowCount: rr.rowCount,
        totalAmountClp: rr.totalAmountClp,
        csvSha256: rr.csvSha256,
        exportedAtIso: rr.exportedAt,
        exportedByActorRef: rr.exportedByActorRef,
      }),
    );

    // Superseded decision (8102) & expired cut (8104) MUST remain blocked (409, 0 bytes CSV) on Install B
    const inv8102B = semBFinal.items.find((i) => i.folio === '8102')!;
    const inv8103B = semBFinal.items.find((i) => i.folio === '8103')!;
    const inv8104B = semBFinal.items.find((i) => i.folio === '8104')!;
    expect(inv8102B.latestDecisionStatus).toBe('superseded_by_recheck');
    expect(inv8104B.readiness.light).not.toBe('verde');

    const blockedSupB = await appB.request('/api/export/payment-batch', {
      method: 'POST',
      headers: { origin: ORIGIN_B, 'content-type': 'application/json', cookie: cookieHeader(jarOwnerB) },
      body: JSON.stringify({ obligationIds: [inv8102B.obligationId], bankFormat: 'bci_csv' }),
    });
    expect(blockedSupB.status).toBe(409);

    const blockedExpB = await appB.request('/api/export/payment-batch', {
      method: 'POST',
      headers: { origin: ORIGIN_B, 'content-type': 'application/json', cookie: cookieHeader(jarOwnerB) },
      body: JSON.stringify({ obligationIds: [inv8104B.obligationId], bankFormat: 'bci_csv' }),
    });
    expect(blockedExpB.status).toBe(409);

    // 7. Re-authorize a NEW local MCP key on Installation B (sync disabled) and prove
    //    controls, review, audit, and local export ALL continue working autonomously!
    const healthB = (await (await appB.request('/api/health')).json()) as {
      ok: boolean;
      vaultConfigured: boolean;
    };
    expect(healthB.ok).toBe(true);
    expect(healthB.vaultConfigured).toBe(false);

    const mcpKeyResB = await appB.request('/api/auth/api-keys', {
      method: 'POST',
      headers: { origin: ORIGIN_B, 'content-type': 'application/json', cookie: cookieHeader(jarOwnerB) },
      body: JSON.stringify({ label: 'install-b-local-key', scopes: ['mcp:read', 'mcp:draft'] }),
    });
    expect(mcpKeyResB.status).toBe(201);
    const mcpKeyB = ((await mcpKeyResB.json()) as { rawKey: string }).rawKey;

    // 7a. Controls via MCP read-only on Install B
    const mcpSemB = await callMcpTool(appB, ORIGIN_B, mcpKeyB, 'get_semaforo', {});
    expect(Number(mcpSemB.totalObligations ?? (mcpSemB.items as unknown[])?.length ?? 0)).toBeGreaterThanOrEqual(4);

    // 7b. Review via MCP draft + human confirmation on Install B for folio 8103
    const draftB = await callMcpTool(appB, ORIGIN_B, mcpKeyB, 'propose_decision_draft', {
      obligationId: inv8103B.obligationId,
      expectedAssessmentId: inv8103B.cessionAssessmentId,
      proposedAction: 'approve_for_payment',
      rationale: 'Aprobacion local autonoma en Instalacion B con sync desactivada',
    });
    const tokenB = new URL(String(draftB.reviewUrl)).hash.replace(/^#draft=/, '');
    const decideB = await appB.request('/api/drafts/decide', {
      method: 'POST',
      headers: { origin: ORIGIN_B, 'content-type': 'application/json', cookie: cookieHeader(jarOwnerB) },
      body: JSON.stringify({ token: tokenB, outcome: 'accept' }),
    });
    expect(decideB.status).toBe(201);

    // 7c. Local Audit Bundle & Verification on Install B
    const auditResB = await appB.request(`/api/obligations/${inv8103B.obligationId}/audit-bundle`, {
      headers: { cookie: cookieHeader(jarOwnerB) },
    });
    expect(auditResB.status).toBe(200);
    const auditBundleB = await auditResB.json();
    const verifyAuditB = await appB.request('/api/audit-bundles/verify', {
      method: 'POST',
      headers: { origin: ORIGIN_B, 'content-type': 'application/json', cookie: cookieHeader(jarOwnerB) },
      body: JSON.stringify({ bundle: auditBundleB }),
    });
    expect(verifyAuditB.status).toBe(200);
    expect((await verifyAuditB.json()) as { valid: boolean }).toMatchObject({ valid: true });

    // 7d. Local Payment Batch Export on Install B for newly approved folio 8103
    const exportBatchB = await appB.request('/api/export/payment-batch', {
      method: 'POST',
      headers: { origin: ORIGIN_B, 'content-type': 'application/json', cookie: cookieHeader(jarOwnerB) },
      body: JSON.stringify({
        obligationIds: [inv8103B.obligationId],
        bankFormat: 'bci_csv',
        idempotencyKey: `batch-b-local-${runSuffix}`,
      }),
    });
    expect(exportBatchB.status).toBe(200);
    const csvB = await exportBatchB.text();
    expect(csvB).toContain('8103');
    const batchIdB = exportBatchB.headers.get('x-cotejo-batch-id');
    expect(batchIdB).toBeTruthy();
    const receiptResB = await appB.request(`/api/payment-batches/${batchIdB}/receipt`, {
      headers: { cookie: cookieHeader(jarOwnerB) },
    });
    expect(receiptResB.status).toBe(200);
    const receiptB = (await receiptResB.json()) as {
      receipt?: { receiptKind: string; isBankConfirmation: boolean };
      receiptKind?: string;
      isBankConfirmation?: boolean;
    };
    expect(receiptB.receipt?.isBankConfirmation ?? receiptB.isBankConfirmation).toBe(false);
  });

  it('stops restore atomically across the complete HTTP rejection matrix and leaves pre-existing destination state byte-identical', async () => {
    // Export valid bundle from Install A
    const validRaw = await (
      await appA.request('/api/portability/export', {
        headers: { cookie: cookieHeader(jarOwnerA) },
      })
    ).text();
    const validBundle = JSON.parse(validRaw) as PortableEntityExportBundle;

    // Seed pre-existing canary state on Entity Pre
    const now = new Date();
    await ingestObligation(runtimePool, scopePre, {
      issuerRut: '76555444-6',
      folio: '6001',
      documentType: 'dte_33',
      amountClp: 333_000,
      issuedAt: new Date(now.getTime() - 12 * 86_400_000),
      effectiveAt: new Date(now.getTime() - 12 * 86_400_000),
      siiReceivedAt: new Date(now.getTime() - 12 * 86_400_000),
      source: 'sii_rcv',
      rawHash: '6'.repeat(64),
      issuerName: 'Estado Previo Protegido SpA',
    });

    const getPreSnap = async () =>
      canonicalizePortableJson(
        await (
          await appB.request('/api/portability/domain-snapshot', {
            headers: { cookie: cookieHeader(jarOwnerPre) },
          })
        ).json(),
      );
    const preDigest = await getPreSnap();

    const postRestore = async (body: string) =>
      appB.request('/api/portability/restore', {
        method: 'POST',
        headers: {
          origin: ORIGIN_B,
          'content-type': 'application/json',
          cookie: cookieHeader(jarOwnerPre),
        },
        body,
      });

    // Build all expected rejection cases
    const missingSection = JSON.parse(validRaw) as Record<string, unknown>;
    delete ((missingSection.payload as Record<string, unknown>).sections as Record<string, unknown>).ruleVersions;

    const tampered = JSON.parse(validRaw) as PortableEntityExportBundle;
    tampered.payload.sections.obligations[0]!.amountClp += 1;

    const mixedPayload = JSON.parse(JSON.stringify(validBundle.payload)) as PortableEntityExportBundle['payload'];
    mixedPayload.sections.obligations[0]!.sourceLegalEntityId = entityB;
    const mixedBundle = sealPortableExportPayload(mixedPayload);

    const danglingPayload = JSON.parse(JSON.stringify(validBundle.payload)) as PortableEntityExportBundle['payload'];
    danglingPayload.sections.decisions[0]!.assessmentId = crypto.randomUUID();
    const danglingBundle = sealPortableExportPayload(danglingPayload);

    const rejectionCases: Array<{
      name: string;
      body: string;
      expectedStatus: number;
      expectedError: string;
    }> = [
      {
        name: 'truncated_json',
        body: validRaw.slice(0, 150),
        expectedStatus: 400,
        expectedError: 'INVALID_JSON_OR_TRUNCATED',
      },
      {
        name: 'duplicate_json_key',
        body: `{"schemaId":"${PORTABLE_EXPORT_SCHEMA_ID}","schemaId":"${PORTABLE_EXPORT_SCHEMA_ID}"}`,
        expectedStatus: 400,
        expectedError: 'DUPLICATE_JSON_KEY',
      },
      {
        name: 'incomplete_missing_section',
        body: JSON.stringify(missingSection),
        expectedStatus: 400,
        expectedError: 'INCOMPLETE_BUNDLE',
      },
      {
        name: 'tampered_integrity_hash',
        body: JSON.stringify(tampered),
        expectedStatus: 400,
        expectedError: 'INTEGRITY_HASH_MISMATCH',
      },
      {
        name: 'unsupported_schema_id',
        body: JSON.stringify({ ...validBundle, schemaId: 'cotejo.audit_bundle.v1' }),
        expectedStatus: 422,
        expectedError: 'UNSUPPORTED_SCHEMA_ID',
      },
      {
        name: 'incompatible_format_major_v2',
        body: JSON.stringify({ ...validBundle, formatVersion: { major: 2, minor: 0 } }),
        expectedStatus: 422,
        expectedError: 'INCOMPATIBLE_FORMAT_VERSION',
      },
      {
        name: 'incompatible_format_minor_v1_1',
        body: JSON.stringify({ ...validBundle, formatVersion: { major: 1, minor: 1 } }),
        expectedStatus: 422,
        expectedError: 'INCOMPATIBLE_FORMAT_VERSION',
      },
      {
        name: 'mixed_entity_bundle',
        body: JSON.stringify(mixedBundle),
        expectedStatus: 422,
        expectedError: 'MIXED_ENTITY_BUNDLE',
      },
      {
        name: 'forbidden_credentials_embedded',
        body: JSON.stringify({
          ...validBundle,
          credentials: { api_key: 'ctk_must_never_be_restored_123456' },
        }),
        expectedStatus: 422,
        expectedError: 'FORBIDDEN_NON_PORTABLE_DATA',
      },
      {
        name: 'dangling_internal_reference',
        body: JSON.stringify(danglingBundle),
        expectedStatus: 422,
        expectedError: 'DANGLING_REFERENCE',
      },
      {
        name: 'non_empty_target_entity',
        body: validRaw,
        expectedStatus: 409,
        expectedError: 'TARGET_ENTITY_NOT_EMPTY',
      },
    ];

    for (const tc of rejectionCases) {
      const res = await postRestore(tc.body);
      expect(res.status, `case=${tc.name}`).toBe(tc.expectedStatus);
      const body = (await res.json()) as { error: string; rolledBackAtomically: boolean };
      expect(body.error, `case=${tc.name}`).toBe(tc.expectedError);
      expect(body.rolledBackAtomically, `case=${tc.name}`).toBe(true);
    }

    // Pre-existing state on Entity Pre MUST remain 100% intact & recoverable!
    const postDigest = await getPreSnap();
    expect(postDigest).toBe(preDigest);
  });
});
