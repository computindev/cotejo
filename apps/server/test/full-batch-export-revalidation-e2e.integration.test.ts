import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  assertRuntimeRole,
  createPool,
  evaluateAndPersistCession,
  ingestObligation,
  recordCessionEvidence,
  recordDecision,
  recordSourceSnapshot,
  withTenantTx,
} from '@cotejo/db';
import { createCotejoApp } from '../src/app.js';
import { siiCessionsTxt } from './sii-fixtures.js';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';
const ORIGIN = 'http://localhost:5173';
const DRAFT_SECRET = 'synthetic-batch-reval-e2e-secret-32bytes!';

describe('Full Batch Export Revalidation E2E — Vision Scenario 34 -> 31 -> 30 ($17.150.000) & Post-Export Cession (Issue #14)', () => {
  let adminPool: pg.Pool;
  let runtimePool: pg.Pool;
  let app: ReturnType<typeof createCotejoApp>;

  const tenantId = crypto.randomUUID();
  const legalEntityId = crypto.randomUUID();
  const scope = { tenantId, legalEntityId };
  const entityRut = '77410001-2';
  const supplierRut = '76555444-3';

  function req(
    path: string,
    opts: { method?: string; actor?: string | null; origin?: string | null; body?: unknown } = {},
  ) {
    const headers: Record<string, string> = {};
    if (opts.actor !== null) headers['x-test-actor'] = opts.actor ?? 'cfo-lago';
    if (opts.origin !== null) headers['origin'] = opts.origin ?? ORIGIN;
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    return app.request(path, {
      method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'),
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
  }

  beforeAll(async () => {
    adminPool = createPool(ADMIN_URL);
    runtimePool = createPool(RUNTIME_URL);
    await assertRuntimeRole(runtimePool);

    await adminPool.query(`INSERT INTO tenants (id, name) VALUES ($1, 'Taller del Lago Org')`, [
      tenantId,
    ]);
    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES ($1, $2, 'Taller del Lago SpA', 'CL')`,
      [tenantId, legalEntityId],
    );
    await adminPool.query(
      `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
       VALUES ($1, $2, $3, 'CL_RUT', $4)`,
      [tenantId, legalEntityId, crypto.randomUUID(), entityRut],
    );

    app = createCotejoApp({
      pool: runtimePool,
      allowedOrigins: [ORIGIN],
      webBaseUrl: ORIGIN,
      draftSigningSecret: DRAFT_SECRET,
      resolveSession: async (request) => {
        const actor = request.headers.get('x-test-actor');
        if (!actor) return null;
        if (actor === 'viewer-lago') {
          return { actorId: 'viewer-lago', userId: 'usr-viewer-lago', role: 'viewer', scope };
        }
        return {
          actorId: 'cfo-lago@synthetic.invalid',
          userId: 'usr-cfo-lago',
          role: 'cfo',
          scope,
        };
      },
    });
  });

  afterAll(async () => {
    await runtimePool?.end();
    await adminPool?.end();
  });

  it('executes the full vision scenario: 34 docs ($22.320.000), 31 approved ($18.400.000), late cession ($1.250.000) -> 0 bytes on 31, 30 ($17.150.000) requires new approval, receipt vs bank confirmation, and post-export cession alert', async () => {
    const now = new Date();
    const issuedAt = new Date(now.getTime() - 24 * 60 * 60 * 1000);

    // 1. Seed complete RPETC coverage snapshot for the entity
    const snap = await recordSourceSnapshot(runtimePool, scope, {
      source: 'sii_rpetc',
      status: 'complete',
      windowStart: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000),
      windowEnd: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      effectiveAt: new Date(now.getTime() - 60_000),
      validUntil: new Date(now.getTime() + 6 * 60 * 60 * 1000),
      payloadSha256: crypto.randomBytes(32).toString('hex'),
    });

    // 2. Seed 34 documents totaling EXACTLY $22.320.000:
    //    - 30 invoices totaling $17.150.000 (29 x $550.000 = $15.950.000 + 1 x $1.200.000)
    //    - 1 invoice of $1.250.000 (folio 8041 -> approved initially, then ceded at 11:07)
    //    - 3 invoices in review totaling $3.920.000:
    //        * $2.400.000 ceded upfront
    //        * $980.000 marked duplicate
    //        * $540.000 pending approval (por_aprobar)
    const approved31: Array<{ obligationId: string; folio: string; amountClp: number }> = [];

    for (let i = 1; i <= 30; i += 1) {
      const amountClp = i === 30 ? 1_200_000 : 550_000;
      const folio = String(8000 + i);
      const ing = await ingestObligation(runtimePool, scope, {
        issuerRut: supplierRut,
        folio,
        documentType: 'dte_33',
        amountClp,
        issuedAt,
        effectiveAt: issuedAt,
        source: 'sii_rcv_csv',
        rawHash: crypto.randomBytes(32).toString('hex'),
      });
      const ass = await evaluateAndPersistCession(runtimePool, scope, ing.obligationId);
      expect(ass.assessment.result).toBe('clean');
      await recordDecision(runtimePool, scope, {
        obligationId: ing.obligationId,
        expectedAssessmentId: ass.id,
        actorId: 'cfo-lago@synthetic.invalid',
        action: 'approve_for_payment',
        idempotencyKey: `vision-app-${folio}-${crypto.randomUUID()}`,
        rationale: 'Aprobación viernes 09:00',
      });
      approved31.push({ obligationId: ing.obligationId, folio, amountClp });
    }

    // 31st approved invoice: folio 8041 for $1.250.000
    const folio8041 = '8041';
    const inv8041 = await ingestObligation(runtimePool, scope, {
      issuerRut: supplierRut,
      folio: folio8041,
      documentType: 'dte_33',
      amountClp: 1_250_000,
      issuedAt,
      effectiveAt: issuedAt,
      source: 'sii_rcv_csv',
      rawHash: crypto.randomBytes(32).toString('hex'),
    });
    const ass8041 = await evaluateAndPersistCession(runtimePool, scope, inv8041.obligationId);
    await recordDecision(runtimePool, scope, {
      obligationId: inv8041.obligationId,
      expectedAssessmentId: ass8041.id,
      actorId: 'cfo-lago@synthetic.invalid',
      action: 'approve_for_payment',
      idempotencyKey: `vision-app-8041-${crypto.randomUUID()}`,
      rationale: 'Aprobación viernes 09:00 (folio 8041)',
    });
    approved31.push({ obligationId: inv8041.obligationId, folio: folio8041, amountClp: 1_250_000 });

    // 3 review items totaling $3.920.000:
    // (a) $2.400.000 ceded upfront
    const revCeded = await ingestObligation(runtimePool, scope, {
      issuerRut: supplierRut,
      folio: '8101',
      documentType: 'dte_33',
      amountClp: 2_400_000,
      issuedAt,
      effectiveAt: issuedAt,
      source: 'sii_rcv_csv',
      rawHash: crypto.randomBytes(32).toString('hex'),
    });
    await recordCessionEvidence(runtimePool, scope, {
      obligationId: revCeded.obligationId,
      sourceSnapshotId: snap.id,
      cessionaireRut: '96888777-K',
      cessionaireName: 'Factoring Lago S.A.',
      effectiveAt: issuedAt,
    });
    await evaluateAndPersistCession(runtimePool, scope, revCeded.obligationId);

    // (b) $980.000 marked duplicate
    const revDup = await ingestObligation(runtimePool, scope, {
      issuerRut: supplierRut,
      folio: '8102',
      documentType: 'dte_33',
      amountClp: 980_000,
      issuedAt,
      effectiveAt: issuedAt,
      source: 'sii_rcv_csv',
      rawHash: crypto.randomBytes(32).toString('hex'),
    });
    const assDup = await evaluateAndPersistCession(runtimePool, scope, revDup.obligationId);
    await recordDecision(runtimePool, scope, {
      obligationId: revDup.obligationId,
      expectedAssessmentId: assDup.id,
      actorId: 'cfo-lago@synthetic.invalid',
      action: 'mark_duplicate',
      idempotencyKey: `vision-dup-${crypto.randomUUID()}`,
      rationale: 'Posible pago repetido',
    });

    // (c) $540.000 unapproved / pending review
    const revPending = await ingestObligation(runtimePool, scope, {
      issuerRut: supplierRut,
      folio: '8103',
      documentType: 'dte_33',
      amountClp: 540_000,
      issuedAt,
      effectiveAt: issuedAt,
      source: 'sii_rcv_csv',
      rawHash: crypto.randomBytes(32).toString('hex'),
    });
    await evaluateAndPersistCession(runtimePool, scope, revPending.obligationId);

    const ids31 = approved31.map((x) => x.obligationId);
    const ids30 = approved31
      .filter((x) => x.obligationId !== inv8041.obligationId)
      .map((x) => x.obligationId);

    // 3. Cross-surface consistency at 09:00: Semáforo, Digest, MCP get_semaforo, and Batch Preview
    const [semRes, digestRes, preview31Res, mcpRes] = await Promise.all([
      req('/api/semaforo?limit=100'),
      req('/api/digest/summary'),
      req('/api/payment-batches/preview', { body: { obligationIds: ids31 } }),
      app.request('/mcp', {
        method: 'POST',
        headers: {
          origin: ORIGIN,
          'x-test-actor': 'cfo-lago',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'get_semaforo', arguments: { limit: 1 } },
        }),
      }),
    ]);

    expect(semRes.status).toBe(200);
    expect(digestRes.status).toBe(200);
    expect(preview31Res.status).toBe(200);
    expect(mcpRes.status).toBe(200);

    const sem = (await semRes.json()) as {
      summary: { totalCount: number; totalNetClp: number; approvedReadyCount: number; approvedReadyClp: number };
      reviewRevision: { entityRevisionId: string; readyBatchRevisionId: string; readyCount: number; readyTotalClp: number };
    };
    const digest = (await digestRes.json()) as {
      reviewRevision: { entityRevisionId: string; readyBatchRevisionId: string; readyCount: number; readyTotalClp: number };
    };
    const preview31 = (await preview31Res.json()) as {
      batchRevisionId: string;
      exportable: boolean;
      readyCount: number;
      readyTotalClp: number;
    };
    const mcpRpc = (await mcpRes.json()) as {
      result: { content: Array<{ text: string }> };
    };
    const mcpSemaforo = JSON.parse(mcpRpc.result.content[0]!.text) as {
      summary: { totalCount: number; totalNetClp: number; approvedReadyCount: number; approvedReadyClp: number };
      reviewRevision: { entityRevisionId: string; readyBatchRevisionId: string; readyCount: number; readyTotalClp: number };
    };

    // Exact vision totals: 34 docs / $22.320.000, 31 approved / $18.400.000
    expect(sem.summary.totalCount).toBe(34);
    expect(sem.summary.totalNetClp).toBe(22_320_000);
    expect(sem.summary.approvedReadyCount).toBe(31);
    expect(sem.summary.approvedReadyClp).toBe(18_400_000);

    // Every surface reports the EXACT SAME revision!
    const rev31 = sem.reviewRevision.readyBatchRevisionId;
    expect(rev31).toMatch(/^batch_[0-9a-f]{64}$/);
    expect(digest.reviewRevision.readyBatchRevisionId).toBe(rev31);
    expect(digest.reviewRevision.entityRevisionId).toBe(sem.reviewRevision.entityRevisionId);
    expect(mcpSemaforo.reviewRevision.readyBatchRevisionId).toBe(rev31);
    expect(mcpSemaforo.reviewRevision.entityRevisionId).toBe(sem.reviewRevision.entityRevisionId);
    expect(preview31.batchRevisionId).toBe(rev31);
    expect(preview31.exportable).toBe(true);
    expect(preview31.readyCount).toBe(31);
    expect(preview31.readyTotalClp).toBe(18_400_000);

    // 4. 11:07 — Late cession arrives for folio 8041 ($1.250.000)
    const lateCessionCsv = siiCessionsTxt(
      [{ issuerRut: supplierRut, folio: folio8041, cessionaire: 'Factoring Austral S.A.' }],
      {
        rut: entityRut,
        from: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
        to: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
      },
    );
    const rpetcRes = await req('/api/ingest/rpetc', {
      body: {
        format: 'csv',
        content: lateCessionCsv,
        status: 'complete',
        validForHours: 24,
        downloadedAt: new Date().toISOString(),
      },
    });
    expect(rpetcRes.status).toBe(200);

    // 5. Attempt to export the obsolete 31-invoice version -> BLOCKED (409), ZERO CSV bytes, proposes 30-doc version ($17.150.000)
    const export31Res = await req('/api/export/payment-batch', {
      body: { obligationIds: ids31, expectedBatchRevisionId: rev31 },
    });
    expect(export31Res.status).toBe(409);
    expect(export31Res.headers.get('content-type')).toContain('application/json');
    expect(export31Res.headers.get('content-disposition')).toBeNull();

    const export31Body = (await export31Res.json()) as {
      error: string;
      blockedItems: Array<{ obligationId: string; folio: string; reason: string }>;
      proposedRevision: {
        proposalId: string;
        previousBatchRevisionId: string;
        proposedBatchRevisionId: string;
        rowCount: number;
        totalAmountClp: number;
        excludedObligationIds: string[];
        requiresNewApproval: boolean;
        status: string;
      };
    };
    expect(export31Body.error).toBe('PAYMENT_BATCH_BLOCKED');
    expect(export31Body.blockedItems.some((b) => b.obligationId === inv8041.obligationId)).toBe(true);
    expect(export31Body.proposedRevision).not.toBeNull();
    expect(export31Body.proposedRevision.rowCount).toBe(30);
    expect(export31Body.proposedRevision.totalAmountClp).toBe(17_150_000);
    expect(export31Body.proposedRevision.excludedObligationIds).toEqual([inv8041.obligationId]);
    expect(export31Body.proposedRevision.requiresNewApproval).toBe(true);
    expect(export31Body.proposedRevision.proposedBatchRevisionId).not.toBe(rev31);

    // Zero batches persisted (no partial file, no silent row dropping!)
    const batchesBeforeApproval = (await (await req('/api/payment-batches')).json()) as {
      count: number;
    };
    expect(batchesBeforeApproval.count).toBe(0);

    // 6. Trying to export the 30-invoice replacement version WITHOUT approving it first MUST fail closed (409)!
    const unapprovedExport30 = await req('/api/export/payment-batch', {
      body: { obligationIds: ids30 },
    });
    expect(unapprovedExport30.status).toBe(409);
    expect(unapprovedExport30.headers.get('content-type')).toContain('application/json');
    const unapprovedBody = (await unapprovedExport30.json()) as { error: string; proposalId: string };
    expect(unapprovedBody.error).toBe('BATCH_REVISION_REQUIRES_NEW_APPROVAL');
    expect(unapprovedBody.proposalId).toBe(export31Body.proposedRevision.proposalId);

    // Viewer cannot approve proposal (403); missing CSRF cannot approve (403)
    const viewerApprove = await req(
      `/api/payment-batches/proposals/${export31Body.proposedRevision.proposalId}/approve`,
      {
        actor: 'viewer-lago',
        body: {
          expectedBatchRevisionId: export31Body.proposedRevision.proposedBatchRevisionId,
          rationale: 'Intento viewer',
        },
      },
    );
    expect(viewerApprove.status).toBe(403);

    const noCsrfApprove = await req(
      `/api/payment-batches/proposals/${export31Body.proposedRevision.proposalId}/approve`,
      {
        origin: null,
        body: {
          expectedBatchRevisionId: export31Body.proposedRevision.proposedBatchRevisionId,
          rationale: 'Intento sin CSRF',
        },
      },
    );
    expect(noCsrfApprove.status).toBe(403);

    // 7. Authorized human explicitly approves the 30-invoice replacement revision ($17.150.000)
    const approve30 = await req(
      `/api/payment-batches/proposals/${export31Body.proposedRevision.proposalId}/approve`,
      {
        body: {
          expectedBatchRevisionId: export31Body.proposedRevision.proposedBatchRevisionId,
          rationale: 'Apruebo nueva versión de 30 facturas por $17.150.000 excluyendo folio 8041 cedido',
        },
      },
    );
    expect(approve30.status).toBe(200);
    expect(((await approve30.json()) as { status: string }).status).toBe('approved');

    // 8. Export the approved 30-invoice version -> 200 text/csv + receipt distinct from bank confirmation
    const export30Res = await req('/api/export/payment-batch', {
      body: {
        obligationIds: ids30,
        expectedBatchRevisionId: export31Body.proposedRevision.proposedBatchRevisionId,
      },
    });
    expect(export30Res.status).toBe(200);
    expect(export30Res.headers.get('content-type')).toContain('text/csv');
    expect(export30Res.headers.get('x-cotejo-exported-count')).toBe('30');
    expect(export30Res.headers.get('x-cotejo-total-clp')).toBe('17150000');
    expect(export30Res.headers.get('x-cotejo-receipt-kind')).toBe('export_file_generated');
    expect(export30Res.headers.get('x-cotejo-bank-confirmation')).toBe('not_confirmed_by_bank');
    const batch30Id = export30Res.headers.get('x-cotejo-batch-id')!;
    const csvText = await export30Res.text();
    expect(csvText.trim().split('\n').length).toBe(31); // 1 header + 30 rows
    expect(csvText).not.toContain(`,${folio8041},`);

    const receiptRes = await req(`/api/payment-batches/${batch30Id}/receipt`);
    expect(receiptRes.status).toBe(200);
    const receiptBody = (await receiptRes.json()) as {
      receipt: {
        receiptKind: string;
        isBankConfirmation: boolean;
        bankConfirmationStatus: string;
        rowCount: number;
        totalAmountClp: number;
        batchRevisionId: string;
      };
      lifecycleStatus: string;
      reconciliationRequired: boolean;
    };
    expect(receiptBody.receipt.receiptKind).toBe('export_file_generated');
    expect(receiptBody.receipt.isBankConfirmation).toBe(false);
    expect(receiptBody.receipt.bankConfirmationStatus).toBe('not_confirmed_by_bank');
    expect(receiptBody.receipt.rowCount).toBe(30);
    expect(receiptBody.receipt.totalAmountClp).toBe(17_150_000);
    expect(receiptBody.receipt.batchRevisionId).toBe(
      export31Body.proposedRevision.proposedBatchRevisionId,
    );
    expect(receiptBody.lifecycleStatus).toBe('exported');
    expect(receiptBody.reconciliationRequired).toBe(false);

    // 9. Post-export cession arrives on one of the 30 already-exported invoices (folio 8001)
    const postExportCessionCsv = siiCessionsTxt(
      [
        { issuerRut: supplierRut, folio: folio8041, cessionaire: 'Factoring Austral S.A.' },
        { issuerRut: supplierRut, folio: '8001', cessionaire: 'Factoring PostSalida S.A.' },
      ],
      {
        rut: entityRut,
        from: new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
        to: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
      },
    );
    const postExportRpetc = await req('/api/ingest/rpetc', {
      body: {
        format: 'csv',
        content: postExportCessionCsv,
        status: 'complete',
        validForHours: 24,
        downloadedAt: new Date().toISOString(),
      },
    });
    expect(postExportRpetc.status).toBe(200);

    // Exported batch is now marked superseded_post_export, cannot recall from bank, privacy-safe alert emitted
    const afterPostExport = (await (
      await req(`/api/payment-batches/${batch30Id}/receipt`)
    ).json()) as {
      lifecycleStatus: string;
      reconciliationRequired: boolean;
      cannotRecallFromBank: boolean;
      alerts: Array<{ payload: Record<string, unknown> }>;
    };
    expect(afterPostExport.lifecycleStatus).toBe('superseded_post_export');
    expect(afterPostExport.reconciliationRequired).toBe(true);
    expect(afterPostExport.cannotRecallFromBank).toBe(true);
    expect(afterPostExport.alerts.length).toBeGreaterThanOrEqual(1);

    const alertsRes = await req('/api/payment-batches/alerts');
    expect(alertsRes.status).toBe(200);
    const alertsJson = (await alertsRes.json()) as {
      count: number;
      alerts: Array<{ payload: Record<string, unknown> }>;
    };
    expect(alertsJson.count).toBeGreaterThanOrEqual(1);
    const alertPayloadStr = JSON.stringify(alertsJson.alerts[0]!.payload);
    expect(alertPayloadStr).not.toContain(supplierRut);
    expect(alertPayloadStr).not.toContain(entityRut);
    expect(alertPayloadStr).not.toContain('8001');
    expect(alertPayloadStr).not.toContain('550000');
    expect(alertPayloadStr).not.toContain('@');
    expect(alertPayloadStr).not.toContain(batch30Id);

    // Re-downloading CSV of superseded batch is blocked (409, zero CSV bytes)
    const csvBlocked = await req(`/api/payment-batches/${batch30Id}/csv`);
    expect(csvBlocked.status).toBe(409);
    expect(csvBlocked.headers.get('content-type')).toContain('application/json');
    expect(await csvBlocked.json()).toMatchObject({
      error: 'PAYMENT_BATCH_BLOCKED',
      reason: 'PAYMENT_BATCH_SUPERSEDED_RECONCILIATION_REQUIRED',
      cannotRecallFromBank: true,
      reconciliationRequired: true,
    });

    // Re-exporting an unaffected invoice from that superseded batch without reconciling first is ALSO blocked
    const reexportBlocked = await req('/api/export/payment-batch', {
      body: { obligationIds: [ids30[1]!], allowReexport: true },
    });
    expect(reexportBlocked.status).toBe(409);

    // Explicit human reconciliation confirmation clears the post-export block and preserves history
    const reconcileRes = await req(`/api/payment-batches/${batch30Id}/reconcile`, {
      body: {
        outcome: 'not_submitted_to_bank',
        rationale: 'Tesorería confirmó que la nómina no fue cargada al banco',
      },
    });
    expect(reconcileRes.status).toBe(200);
    const reconciledJson = (await reconcileRes.json()) as {
      lifecycleStatus: string;
      reconciliationRequired: boolean;
      lifecycleEvents: Array<{ eventType: string }>;
    };
    expect(reconciledJson.lifecycleStatus).toBe('reconciliation_confirmed');
    expect(reconciledJson.reconciliationRequired).toBe(false);
    expect(reconciledJson.lifecycleEvents.map((e) => e.eventType)).toEqual([
      'exported',
      'superseded_post_export',
      'reconciliation_confirmed',
    ]);
  });

  it('blocks export with zero CSV bytes on concurrent TTL expiration at post-lock DB clock_timestamp()', async () => {
    const expEntityId = crypto.randomUUID();
    const expScope = { tenantId, legalEntityId: expEntityId };
    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES ($1, $2, 'Entidad Vencimiento Concurrente SpA', 'CL')`,
      [tenantId, expEntityId],
    );
    await adminPool.query(
      `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
       VALUES ($1, $2, $3, 'CL_RUT', $4)`,
      [tenantId, expEntityId, crypto.randomUUID(), '77410099-3'],
    );

    const expApp = createCotejoApp({
      pool: runtimePool,
      allowedOrigins: [ORIGIN],
      webBaseUrl: ORIGIN,
      draftSigningSecret: DRAFT_SECRET,
      resolveSession: async () => ({
        actorId: 'cfo-exp@synthetic.invalid',
        userId: 'usr-cfo-exp',
        role: 'cfo',
        scope: expScope,
      }),
    });

    const now = new Date();
    const issuedAt = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const ing = await ingestObligation(runtimePool, expScope, {
      issuerRut: supplierRut,
      folio: '9901',
      documentType: 'dte_33',
      amountClp: 750_000,
      issuedAt,
      effectiveAt: issuedAt,
      source: 'sii_rcv_csv',
      rawHash: crypto.randomBytes(32).toString('hex'),
    });
    // RPETC snapshot valid for only 1.2s
    await recordSourceSnapshot(runtimePool, expScope, {
      source: 'sii_rpetc',
      status: 'complete',
      windowStart: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000),
      windowEnd: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      effectiveAt: new Date(now.getTime() - 10_000),
      validUntil: new Date(now.getTime() + 1_200),
      payloadSha256: crypto.randomBytes(32).toString('hex'),
    });
    const ass = await evaluateAndPersistCession(runtimePool, expScope, ing.obligationId);
    expect(ass.assessment.result).toBe('clean');
    await recordDecision(runtimePool, expScope, {
      obligationId: ing.obligationId,
      expectedAssessmentId: ass.id,
      actorId: 'cfo-exp@synthetic.invalid',
      action: 'approve_for_payment',
      idempotencyKey: `exp-conc-${crypto.randomUUID()}`,
      rationale: 'Aprobación justo antes de vencer TTL',
    });

    // Wait past snapshot/assessment TTL so concurrent expiration triggers at post-lock DB clock
    await new Promise((resolve) => setTimeout(resolve, 1_450));

    const exportRes = await expApp.request('/api/export/payment-batch', {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify({ obligationIds: [ing.obligationId] }),
    });
    expect(exportRes.status).toBe(409);
    expect(exportRes.headers.get('content-type')).toContain('application/json');
    expect(exportRes.headers.get('content-disposition')).toBeNull();

    // Confirm zero rows persisted in payment_batches for this entity
    const batchCount = await withTenantTx(
      runtimePool,
      expScope,
      async (client) => {
        const r = await client.query<{ cnt: string }>('SELECT count(*)::text AS cnt FROM payment_batches');
        return Number(r.rows[0]!.cnt);
      },
      { readOnly: true },
    );
    expect(batchCount).toBe(0);
  });

  it('requires renewed exact-revision approval when an approved replacement changes revision before export (even without expectedBatchRevisionId)', async () => {
    const revEntityId = crypto.randomUUID();
    const revScope = { tenantId, legalEntityId: revEntityId };
    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES ($1, $2, 'Entidad Revision Reemplazo SpA', 'CL')`,
      [tenantId, revEntityId],
    );
    await adminPool.query(
      `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
       VALUES ($1, $2, $3, 'CL_RUT', $4)`,
      [tenantId, revEntityId, crypto.randomUUID(), '77410088-8'],
    );

    const revApp = createCotejoApp({
      pool: runtimePool,
      allowedOrigins: [ORIGIN],
      webBaseUrl: ORIGIN,
      draftSigningSecret: DRAFT_SECRET,
      resolveSession: async () => ({
        actorId: 'cfo-rev@synthetic.invalid',
        userId: 'usr-cfo-rev',
        role: 'cfo',
        scope: revScope,
      }),
    });

    const revReq = (path: string, body?: unknown) =>
      revApp.request(path, {
        method: body === undefined ? 'GET' : 'POST',
        headers:
          body === undefined
            ? {}
            : { origin: ORIGIN, 'content-type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });

    const now = new Date();
    const issuedAt = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const o1 = await ingestObligation(runtimePool, revScope, {
      issuerRut: supplierRut,
      folio: '8801',
      documentType: 'dte_33',
      amountClp: 1_000_000,
      issuedAt,
      effectiveAt: issuedAt,
      source: 'sii_rcv_csv',
      rawHash: crypto.randomBytes(32).toString('hex'),
    });
    const o2 = await ingestObligation(runtimePool, revScope, {
      issuerRut: supplierRut,
      folio: '8802',
      documentType: 'dte_33',
      amountClp: 500_000,
      issuedAt,
      effectiveAt: issuedAt,
      source: 'sii_rcv_csv',
      rawHash: crypto.randomBytes(32).toString('hex'),
    });

    await recordSourceSnapshot(runtimePool, revScope, {
      source: 'sii_rpetc',
      status: 'complete',
      windowStart: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000),
      windowEnd: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      effectiveAt: new Date(now.getTime() - 60_000),
      validUntil: new Date(now.getTime() + 6 * 60 * 60 * 1000),
      payloadSha256: crypto.randomBytes(32).toString('hex'),
    });
    const a1 = await evaluateAndPersistCession(runtimePool, revScope, o1.obligationId);
    const a2 = await evaluateAndPersistCession(runtimePool, revScope, o2.obligationId);
    await recordDecision(runtimePool, revScope, {
      obligationId: o1.obligationId,
      expectedAssessmentId: a1.id,
      actorId: 'cfo-rev@synthetic.invalid',
      action: 'approve_for_payment',
      idempotencyKey: `rev-o1-${crypto.randomUUID()}`,
      rationale: 'Aprobación inicial o1',
    });
    await recordDecision(runtimePool, revScope, {
      obligationId: o2.obligationId,
      expectedAssessmentId: a2.id,
      actorId: 'cfo-rev@synthetic.invalid',
      action: 'approve_for_payment',
      idempotencyKey: `rev-o2-${crypto.randomUUID()}`,
      rationale: 'Aprobación inicial o2',
    });

    // Capture 2-doc batch revision
    const semBefore = (await (await revReq('/api/semaforo')).json()) as {
      reviewRevision: { readyBatchRevisionId: string };
    };
    const rev2Docs = semBefore.reviewRevision.readyBatchRevisionId;

    // Cession arrives on o2 -> exporting [o1, o2] with rev2Docs fails closed & creates replacement proposal P1 for [o1]
    const snapCede = await recordSourceSnapshot(runtimePool, revScope, {
      source: 'sii_rpetc',
      status: 'complete',
      windowStart: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000),
      windowEnd: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      effectiveAt: new Date(),
      validUntil: new Date(Date.now() + 6 * 60 * 60 * 1000),
      payloadSha256: crypto.randomBytes(32).toString('hex'),
    });
    await recordCessionEvidence(runtimePool, revScope, {
      obligationId: o2.obligationId,
      sourceSnapshotId: snapCede.id,
      cessionaireRut: '96777555-2',
      cessionaireName: 'Factoring Regresión S.A.',
      effectiveAt: new Date(),
    });
    await evaluateAndPersistCession(runtimePool, revScope, o2.obligationId);

    const blocked2 = await revReq('/api/export/payment-batch', {
      obligationIds: [o1.obligationId, o2.obligationId],
      expectedBatchRevisionId: rev2Docs,
    });
    expect(blocked2.status).toBe(409);
    const blocked2Json = (await blocked2.json()) as {
      proposedRevision: { proposalId: string; proposedBatchRevisionId: string };
    };
    const p1Id = blocked2Json.proposedRevision.proposalId;
    const rev1DocOld = blocked2Json.proposedRevision.proposedBatchRevisionId;

    // Human approves P1 for exact revision rev1DocOld
    const approveP1 = await revReq(`/api/payment-batches/proposals/${p1Id}/approve`, {
      expectedBatchRevisionId: rev1DocOld,
      rationale: 'Apruebo reemplazo de 1 documento antes del refresh',
    });
    expect(approveP1.status).toBe(200);

    // Before exporting, fresh RPETC snapshot + re-assessment + renewed individual approval changes [o1]'s live batch revision!
    await recordSourceSnapshot(runtimePool, revScope, {
      source: 'sii_rpetc',
      status: 'complete',
      windowStart: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000),
      windowEnd: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      effectiveAt: new Date(),
      validUntil: new Date(Date.now() + 8 * 60 * 60 * 1000),
      payloadSha256: crypto.randomBytes(32).toString('hex'),
    });
    const a1Refreshed = await evaluateAndPersistCession(runtimePool, revScope, o1.obligationId);
    await recordDecision(runtimePool, revScope, {
      obligationId: o1.obligationId,
      expectedAssessmentId: a1Refreshed.id,
      actorId: 'cfo-rev@synthetic.invalid',
      action: 'approve_for_payment',
      idempotencyKey: `rev-o1-renewed-${crypto.randomUUID()}`,
      rationale: 'Aprobación renovada tras refresh RPETC',
    });

    // Attempting to export [o1] WITHOUT expectedBatchRevisionId MUST fail closed with 409 & zero CSV bytes
    const blockedChanged = await revReq('/api/export/payment-batch', {
      obligationIds: [o1.obligationId],
    });
    expect(blockedChanged.status).toBe(409);
    expect(blockedChanged.headers.get('content-disposition')).toBeNull();
    const blockedChangedJson = (await blockedChanged.json()) as {
      error: string;
      proposalId: string;
      proposedBatchRevisionId: string;
    };
    expect(blockedChangedJson.error).toBe('BATCH_REVISION_REQUIRES_NEW_APPROVAL');
    expect(blockedChangedJson.proposalId).not.toBe(p1Id);
    expect(blockedChangedJson.proposedBatchRevisionId).not.toBe(rev1DocOld);

    // Old proposal P1 is now superseded and cannot be reused
    const reApproveOld = await revReq(`/api/payment-batches/proposals/${p1Id}/approve`, {
      expectedBatchRevisionId: rev1DocOld,
      rationale: 'Intento tardío sobre propuesta superada',
    });
    expect(reApproveOld.status).toBe(409);

    // Direct lookup by ID (`GET /api/payment-batches/proposals/:id`) returns exact proposal under entity FORCE RLS
    const getP2Res = await revReq(`/api/payment-batches/proposals/${blockedChangedJson.proposalId}`);
    expect(getP2Res.status).toBe(200);
    const getP2Json = (await getP2Res.json()) as {
      id: string;
      status: string;
      proposedBatchRevisionId: string;
    };
    expect(getP2Json.id).toBe(blockedChangedJson.proposalId);
    expect(getP2Json.status).toBe('proposed');
    expect(getP2Json.proposedBatchRevisionId).toBe(blockedChangedJson.proposedBatchRevisionId);

    // Cross-entity lookup of another entity's proposal ID fails closed with 404 (FORCE RLS)
    const crossEntityGetP2 = await req(
      `/api/payment-batches/proposals/${blockedChangedJson.proposalId}`,
    );
    expect(crossEntityGetP2.status).toBe(404);

    // Explicitly approving the new proposal P2 for the live revision unblocks export
    const approveP2 = await revReq(
      `/api/payment-batches/proposals/${blockedChangedJson.proposalId}/approve`,
      {
        expectedBatchRevisionId: blockedChangedJson.proposedBatchRevisionId,
        rationale: 'Apruebo la nueva revisión vigente tras refresh RPETC',
      },
    );
    expect(approveP2.status).toBe(200);

    const exportRenewed = await revReq('/api/export/payment-batch', {
      obligationIds: [o1.obligationId],
    });
    expect(exportRenewed.status).toBe(200);
    expect(exportRenewed.headers.get('x-cotejo-batch-revision-id')).toBe(
      blockedChangedJson.proposedBatchRevisionId,
    );
  });

  it('keeps unaffected obligations of a settled_at_bank_confirmed batch permanently blocked from re-export even with allowReexport: true', async () => {
    const setEntityId = crypto.randomUUID();
    const setScope = { tenantId, legalEntityId: setEntityId };
    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES ($1, $2, 'Entidad Banco Pagado SpA', 'CL')`,
      [tenantId, setEntityId],
    );
    await adminPool.query(
      `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
       VALUES ($1, $2, $3, 'CL_RUT', $4)`,
      [tenantId, setEntityId, crypto.randomUUID(), '77410077-2'],
    );

    const setApp = createCotejoApp({
      pool: runtimePool,
      allowedOrigins: [ORIGIN],
      webBaseUrl: ORIGIN,
      draftSigningSecret: DRAFT_SECRET,
      resolveSession: async () => ({
        actorId: 'cfo-set@synthetic.invalid',
        userId: 'usr-cfo-set',
        role: 'cfo',
        scope: setScope,
      }),
    });

    const setReq = (path: string, body?: unknown) =>
      setApp.request(path, {
        method: body === undefined ? 'GET' : 'POST',
        headers:
          body === undefined
            ? {}
            : { origin: ORIGIN, 'content-type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });

    const now = new Date();
    const issuedAt = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const oClean = await ingestObligation(runtimePool, setScope, {
      issuerRut: supplierRut,
      folio: '7701',
      documentType: 'dte_33',
      amountClp: 900_000,
      issuedAt,
      effectiveAt: issuedAt,
      source: 'sii_rcv_csv',
      rawHash: crypto.randomBytes(32).toString('hex'),
    });
    const oLateCede = await ingestObligation(runtimePool, setScope, {
      issuerRut: supplierRut,
      folio: '7702',
      documentType: 'dte_33',
      amountClp: 600_000,
      issuedAt,
      effectiveAt: issuedAt,
      source: 'sii_rcv_csv',
      rawHash: crypto.randomBytes(32).toString('hex'),
    });

    await recordSourceSnapshot(runtimePool, setScope, {
      source: 'sii_rpetc',
      status: 'complete',
      windowStart: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000),
      windowEnd: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      effectiveAt: new Date(now.getTime() - 60_000),
      validUntil: new Date(now.getTime() + 6 * 60 * 60 * 1000),
      payloadSha256: crypto.randomBytes(32).toString('hex'),
    });
    const aClean = await evaluateAndPersistCession(runtimePool, setScope, oClean.obligationId);
    const aLate = await evaluateAndPersistCession(runtimePool, setScope, oLateCede.obligationId);
    await recordDecision(runtimePool, setScope, {
      obligationId: oClean.obligationId,
      expectedAssessmentId: aClean.id,
      actorId: 'cfo-set@synthetic.invalid',
      action: 'approve_for_payment',
      idempotencyKey: `set-clean-${crypto.randomUUID()}`,
      rationale: 'Aprobación limpia',
    });
    await recordDecision(runtimePool, setScope, {
      obligationId: oLateCede.obligationId,
      expectedAssessmentId: aLate.id,
      actorId: 'cfo-set@synthetic.invalid',
      action: 'approve_for_payment',
      idempotencyKey: `set-late-${crypto.randomUUID()}`,
      rationale: 'Aprobación limpia',
    });

    // Export both obligations
    const exported = await setReq('/api/export/payment-batch', {
      obligationIds: [oClean.obligationId, oLateCede.obligationId],
    });
    expect(exported.status).toBe(200);
    const batchId = exported.headers.get('x-cotejo-batch-id')!;

    // Post-export cession hits oLateCede -> batch becomes superseded_post_export
    const snapCede = await recordSourceSnapshot(runtimePool, setScope, {
      source: 'sii_rpetc',
      status: 'complete',
      windowStart: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000),
      windowEnd: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      effectiveAt: new Date(),
      validUntil: new Date(Date.now() + 6 * 60 * 60 * 1000),
      payloadSha256: crypto.randomBytes(32).toString('hex'),
    });
    await recordCessionEvidence(runtimePool, setScope, {
      obligationId: oLateCede.obligationId,
      sourceSnapshotId: snapCede.id,
      cessionaireRut: '96222111-9',
      cessionaireName: 'Factoring PostPago S.A.',
      effectiveAt: new Date(),
    });
    await evaluateAndPersistCession(runtimePool, setScope, oLateCede.obligationId);

    // Regression (PR #45 Codex P2): even if a fresh post-export approval is recorded on the
    // unaffected member while the batch is awaiting reconciliation, Semáforo items AND summary
    // MUST project it as non-exportable (`retenida` / POST_EXPORT_RECONCILIATION_REQUIRED).
    await recordDecision(runtimePool, setScope, {
      obligationId: oClean.obligationId,
      expectedAssessmentId: aClean.id,
      actorId: 'cfo-set@synthetic.invalid',
      action: 'approve_for_payment',
      idempotencyKey: `set-clean-reapprove-${crypto.randomUUID()}`,
      rationale: 'Re-aprobación mientras la nómina anterior exige conciliación',
    });

    const semWhileUnreconciled = (await (await setReq('/api/semaforo')).json()) as {
      summary: { approvedReadyCount: number };
      reviewRevision: { readyCount: number; readyBatchRevisionId: string | null };
      items: Array<{
        obligationId: string;
        readiness: { state: string; exportable: boolean; blockers: string[] };
      }>;
    };
    const cleanWhileUnreconciled = semWhileUnreconciled.items.find(
      (i) => i.obligationId === oClean.obligationId,
    )!;
    expect(cleanWhileUnreconciled.readiness.exportable).toBe(false);
    expect(cleanWhileUnreconciled.readiness.state).toBe('retenida');
    expect(cleanWhileUnreconciled.readiness.blockers).toContain(
      'POST_EXPORT_RECONCILIATION_REQUIRED',
    );
    expect(semWhileUnreconciled.summary.approvedReadyCount).toBe(0);
    expect(semWhileUnreconciled.reviewRevision.readyCount).toBe(0);
    expect(semWhileUnreconciled.reviewRevision.readyBatchRevisionId).toBeNull();

    // Reconcile batch as settled_at_bank_confirmed (bank already paid before bank statement import!)
    const reconcileRes = await setReq(`/api/payment-batches/${batchId}/reconcile`, {
      outcome: 'settled_at_bank_confirmed',
      rationale: 'Banco confirmó que la nómina ya fue ejecutada y pagada',
    });
    expect(reconcileRes.status).toBe(200);

    // After settled_at_bank_confirmed, Semáforo items AND summary MUST project oClean as
    // `pagada` (`exportable: false`, ALREADY_SETTLED_AT_BANK_CONFIRMED) despite the fresh approval.
    const semAfterSettled = (await (await setReq('/api/semaforo')).json()) as {
      summary: { approvedReadyCount: number };
      reviewRevision: { readyCount: number; readyBatchRevisionId: string | null };
      items: Array<{
        obligationId: string;
        readiness: { state: string; exportable: boolean; blockers: string[] };
      }>;
    };
    const cleanAfterSettled = semAfterSettled.items.find(
      (i) => i.obligationId === oClean.obligationId,
    )!;
    expect(cleanAfterSettled.readiness.exportable).toBe(false);
    expect(cleanAfterSettled.readiness.state).toBe('pagada');
    expect(cleanAfterSettled.readiness.blockers).toContain('ALREADY_SETTLED_AT_BANK_CONFIRMED');
    expect(semAfterSettled.summary.approvedReadyCount).toBe(0);
    expect(semAfterSettled.reviewRevision.readyCount).toBe(0);
    expect(semAfterSettled.reviewRevision.readyBatchRevisionId).toBeNull();

    // Attempting to re-export the unaffected clean obligation with allowReexport: true MUST be blocked (0 CSV bytes)
    const reexportAttempt = await setReq('/api/export/payment-batch', {
      obligationIds: [oClean.obligationId],
      allowReexport: true,
    });
    expect(reexportAttempt.status).toBe(409);
    expect(reexportAttempt.headers.get('content-disposition')).toBeNull();
    const reexportJson = (await reexportAttempt.json()) as {
      error: string;
      blockedItems: Array<{ obligationId: string; reason: string }>;
    };
    expect(reexportJson.error).toBe('PAYMENT_BATCH_BLOCKED');
    expect(reexportJson.blockedItems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          obligationId: oClean.obligationId,
          reason: 'ALREADY_SETTLED_AT_BANK_CONFIRMED',
        }),
      ]),
    );

    // Even preview reports the settled obligation as non-exportable
    const previewRes = await setReq('/api/payment-batches/preview', {
      obligationIds: [oClean.obligationId],
    });
    expect(previewRes.status).toBe(200);
    const previewJson = (await previewRes.json()) as {
      exportable: boolean;
      blockedItems: Array<{ obligationId: string; reason: string }>;
    };
    expect(previewJson.exportable).toBe(false);
    expect(previewJson.blockedItems).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          obligationId: oClean.obligationId,
          reason: 'ALREADY_SETTLED_AT_BANK_CONFIRMED',
        }),
      ]),
    );
  });
});
