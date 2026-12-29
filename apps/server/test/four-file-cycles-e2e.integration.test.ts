import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { loadAndVerifyFourFileCyclesBundle } from '@cotejo/adapters/cycles';
import { assertRuntimeRole, createPool, withTenantTx } from '@cotejo/db';
import { createCotejoApp } from '../src/app.js';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';
const ORIGIN = 'http://localhost:5173';
const DRAFT_SECRET = 'synthetic-four-cycles-e2e-secret-32bytes!';

function toDdMmYyyy(d: Date): string {
  const iso = d.toISOString().slice(0, 10);
  const [y, m, day] = iso.split('-');
  return `${day}${m}${y}`;
}

function toDdSlashMmSlashYyyy(d: Date): string {
  const iso = d.toISOString().slice(0, 10);
  const [y, m, day] = iso.split('-');
  return `${day}/${m}/${y}`;
}

/**
 * Re-anchors the published synthetic vector dates relative to `now` so the exact same
 * 34-invoice / RPETC / bank-statement fixtures remain valid on any calendar date in CI
 * while preserving the exact structure, RUTs, folios, and CLP amounts.
 */
function adaptDatesRelativeToNow(
  raw: string,
  now: Date,
  opts: { rpetcFromOffsetDays?: number; rpetcToOffsetDays?: number } = {},
): string {
  const issuedDate = new Date(now.getTime() - 4 * 24 * 60 * 60 * 1000);
  const fromDate = new Date(
    now.getTime() - (opts.rpetcFromOffsetDays ?? 14) * 24 * 60 * 60 * 1000,
  );
  const toDate = new Date(
    now.getTime() + (opts.rpetcToOffsetDays ?? 1) * 24 * 60 * 60 * 1000,
  );
  const missingEndDate = new Date(now.getTime() - 6 * 24 * 60 * 60 * 1000);
  const bankDay1 = new Date(now.getTime() - 3 * 24 * 60 * 60 * 1000);
  const bankDay2 = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000);
  const bankDay3 = new Date(now.getTime() - 1 * 24 * 60 * 60 * 1000);
  const cessionDay = new Date(now.getTime() - 1 * 24 * 60 * 60 * 1000);

  const replacements: Record<string, string> = {
    '24/12/2026': toDdSlashMmSlashYyyy(issuedDate),
    '25/12/2026': toDdSlashMmSlashYyyy(bankDay1),
    '26/12/2026': toDdSlashMmSlashYyyy(bankDay2),
    '27/12/2026': toDdSlashMmSlashYyyy(bankDay3),
    '28/12/2026': toDdSlashMmSlashYyyy(now),
    'DESDE_DDMMAAAA=01122026': `DESDE_DDMMAAAA=${toDdMmYyyy(fromDate)}`,
    'HASTA_DDMMAAAA=28122026': `HASTA_DDMMAAAA=${toDdMmYyyy(toDate)}`,
    'HASTA_DDMMAAAA=22122026': `HASTA_DDMMAAAA=${toDdMmYyyy(missingEndDate)}`,
    '2026-12-24': issuedDate.toISOString().slice(0, 10),
    '2026-12-26': cessionDay.toISOString().slice(0, 10),
    '2026-12-28': now.toISOString().slice(0, 10),
  };

  return raw.replace(
    /DESDE_DDMMAAAA=01122026|HASTA_DDMMAAAA=28122026|HASTA_DDMMAAAA=22122026|2[4-8]\/12\/2026|2026-12-2[468]/g,
    (match) => replacements[match] ?? match,
  );
}

describe('Four Synthetic File Cycles E2E — Server + Web Read-Model + MCP Parity & Fail-Closed Gates (Issue #20)', () => {
  let adminPool: pg.Pool;
  let runtimePool: pg.Pool;
  let app: ReturnType<typeof createCotejoApp>;

  const tenantId = crypto.randomUUID();
  const entityMain = crypto.randomUUID();
  const entityMissingPeriod = crypto.randomUUID();
  const entityExpiredReimport = crypto.randomUUID();
  const entityRut = '77410001-6';
  const entityMissingRut = '77410002-4';
  const entityExpiredRut = '77410003-2';

  const scopesByKey: Record<string, { tenantId: string; legalEntityId: string }> = {
    main: { tenantId, legalEntityId: entityMain },
    missing: { tenantId, legalEntityId: entityMissingPeriod },
    expired: { tenantId, legalEntityId: entityExpiredReimport },
  };

  function req(
    routePath: string,
    opts: {
      method?: string;
      entityKey?: 'main' | 'missing' | 'expired';
      body?: unknown;
    } = {},
  ) {
    const headers: Record<string, string> = {
      'x-test-entity': opts.entityKey ?? 'main',
      origin: ORIGIN,
    };
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    return app.request(routePath, {
      method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'),
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
  }

  async function callMcpTool<T>(
    toolName: string,
    args: Record<string, unknown>,
    entityKey: 'main' | 'missing' | 'expired' = 'main',
  ): Promise<T> {
    const res = await app.request('/mcp', {
      method: 'POST',
      headers: {
        origin: ORIGIN,
        'x-test-entity': entityKey,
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
    const rpc = (await res.json()) as { result: { content: Array<{ text: string }> } };
    return JSON.parse(rpc.result.content[0]!.text) as T;
  }

  beforeAll(async () => {
    adminPool = createPool(ADMIN_URL);
    runtimePool = createPool(RUNTIME_URL);
    await assertRuntimeRole(runtimePool);

    await adminPool.query(
      `INSERT INTO tenants (id, name) VALUES ($1, 'Four Cycles Synthetic Org')`,
      [tenantId],
    );
    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES
         ($1, $2, 'Taller del Lago Sintetico SpA', 'CL'),
         ($1, $3, 'Taller Missing Period Sintetico SpA', 'CL'),
         ($1, $4, 'Taller Expired Reimport Sintetico SpA', 'CL')`,
      [tenantId, entityMain, entityMissingPeriod, entityExpiredReimport],
    );
    await adminPool.query(
      `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
       VALUES
         ($1, $2, $3, 'CL_RUT', $4),
         ($1, $5, $6, 'CL_RUT', $7),
         ($1, $8, $9, 'CL_RUT', $10)`,
      [
        tenantId,
        entityMain,
        crypto.randomUUID(),
        entityRut,
        entityMissingPeriod,
        crypto.randomUUID(),
        entityMissingRut,
        entityExpiredReimport,
        crypto.randomUUID(),
        entityExpiredRut,
      ],
    );

    app = createCotejoApp({
      pool: runtimePool,
      allowedOrigins: [ORIGIN],
      webBaseUrl: ORIGIN,
      draftSigningSecret: DRAFT_SECRET,
      resolveSession: async (request) => {
        const key = (request.headers.get('x-test-entity') ?? 'main') as keyof typeof scopesByKey;
        const scope = scopesByKey[key];
        if (!scope) return null;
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

  it('reproduces all 4 file-only cycles end-to-end across Server, Web read-model, and MCP with zero automatic connection, fail-closed blocks, and idempotent re-imports', async () => {
    const bundle = loadAndVerifyFourFileCyclesBundle();
    const now = new Date();

    const rcvCsv = adaptDatesRelativeToNow(bundle.rawFiles.cycle1Rcv, now);
    const rpetcInitial = adaptDatesRelativeToNow(bundle.rawFiles.cycle1Rpetc, now);
    const bankComplete = adaptDatesRelativeToNow(bundle.rawFiles.cycle1Bank, now);
    const bankIncomplete = adaptDatesRelativeToNow(bundle.rawFiles.cycle2BankIncomplete, now);
    const rpetcLate8041 = adaptDatesRelativeToNow(bundle.rawFiles.cycle3RpetcLateCession, now);
    const bankCorrected = adaptDatesRelativeToNow(bundle.rawFiles.cycle4BankCorrected, now);

    // =========================================================================
    // CYCLE 1: Initial Payroll — 34 docs ($22.320.000), 31 approved ($18.400.000)
    // =========================================================================
    const connBefore = (await (await req('/api/connections')).json()) as {
      connectors: Array<{ id: string; availability: string }>;
    };
    expect(connBefore.connectors).toEqual(
      expect.arrayContaining([
        { id: 'files', availability: 'available' },
        { id: 'sii', availability: 'coming_soon' },
        { id: 'banco_chile', availability: 'coming_soon' },
      ]),
    );

    const rcvRes1 = await req('/api/ingest/rcv', { body: { csv: rcvCsv } });
    expect(rcvRes1.status).toBe(200);
    const rcvJson1 = (await rcvRes1.json()) as {
      results: Array<{ obligationId: string; folio: string }>;
    };
    expect(rcvJson1.results).toHaveLength(34);

    const rpetcRes1 = await req('/api/ingest/rpetc', {
      body: {
        format: 'csv',
        content: rpetcInitial,
        status: 'complete',
        validForHours: 24,
        downloadedAt: new Date(now.getTime() - 60_000).toISOString(),
      },
    });
    expect(rpetcRes1.status).toBe(200);
    const rpetcJson1 = (await rpetcRes1.json()) as { status: string; matchedCessions: number };
    expect(rpetcJson1.status).toBe('complete');
    expect(rpetcJson1.matchedCessions).toBe(1); // Folio 8101 ceded upfront

    const bankRes1 = await req('/api/ingest/bank-statement', {
      body: { format: 'csv', content: bankComplete, status: 'complete', validForHours: 24 },
    });
    expect(bankRes1.status).toBe(200);
    expect(((await bankRes1.json()) as { status: string }).status).toBe('complete');

    // Fetch Semáforo items to approve 31 clean invoices (8001..8030 + 8041), mark 8102 duplicate
    const semPreApprove = (await (await req('/api/semaforo?limit=100')).json()) as {
      items: Array<{
        obligationId: string;
        folio: string;
        cessionAssessmentId: string;
        cessionSources: Array<{ snapshotId: string; downloadedAt: string }>;
      }>;
    };
    const byFolio = new Map(semPreApprove.items.map((i) => [i.folio, i]));
    const ids31: string[] = [];
    const ids30: string[] = [];

    for (const item of semPreApprove.items) {
      if (Number(item.folio) <= 8041) {
        const dRes = await req('/api/decisions', {
          body: {
            obligationId: item.obligationId,
            expectedAssessmentId: item.cessionAssessmentId,
            action: 'approve_for_payment',
            idempotencyKey: `c1-approve-${item.folio}`,
            rationale: 'Aprobacion inicial ciclo 1 por archivos',
          },
        });
        expect(dRes.status).toBe(201);
        ids31.push(item.obligationId);
        if (item.folio !== '8041') ids30.push(item.obligationId);
      } else if (item.folio === '8102') {
        const dupRes = await req('/api/decisions', {
          body: {
            obligationId: item.obligationId,
            expectedAssessmentId: item.cessionAssessmentId,
            action: 'mark_duplicate',
            idempotencyKey: 'c1-dup-8102',
            rationale: 'Posible duplicado ciclo 1',
          },
        });
        expect(dupRes.status).toBe(201);
      }
    }
    expect(ids31).toHaveLength(31);
    expect(ids30).toHaveLength(30);

    // Cross-surface comparison at Cycle 1: Server (/api/semaforo, /api/digest/summary, /api/payment-batches/preview) + MCP (get_semaforo)
    const [semC1Res, digestC1Res, previewC1Res, mcpSemC1] = await Promise.all([
      req('/api/semaforo?limit=100'),
      req('/api/digest/summary'),
      req('/api/payment-batches/preview', { body: { obligationIds: ids31 } }),
      callMcpTool<{
        summary: { totalCount: number; totalNetClp: number; approvedReadyCount: number; approvedReadyClp: number };
        reviewRevision: { entityRevisionId: string; readyBatchRevisionId: string; readyCount: number; readyTotalClp: number };
      }>('get_semaforo', { limit: 1 }),
    ]);

    const semC1 = (await semC1Res.json()) as {
      coverage: {
        sii_rcv: { snapshotId: string; status: string; validUntil: string };
        sii_rpetc: { snapshotId: string; status: string; validUntil: string };
        bank_feed: { snapshotId: string; status: string; validUntil: string };
      };
      summary: { totalCount: number; totalNetClp: number; approvedReadyCount: number; approvedReadyClp: number };
      reviewRevision: { entityRevisionId: string; readyBatchRevisionId: string; readyCount: number; readyTotalClp: number };
      items: Array<{ folio: string; cessionSources: Array<{ snapshotId: string }> }>;
    };
    const digestC1 = (await digestC1Res.json()) as {
      reviewRevision: { entityRevisionId: string; readyBatchRevisionId: string };
    };
    const previewC1 = (await previewC1Res.json()) as {
      exportable: boolean;
      readyCount: number;
      readyTotalClp: number;
      batchRevisionId: string;
    };

    expect(semC1.summary.totalCount).toBe(34);
    expect(semC1.summary.totalNetClp).toBe(22_320_000);
    expect(semC1.summary.approvedReadyCount).toBe(31);
    expect(semC1.summary.approvedReadyClp).toBe(18_400_000);
    expect(semC1.coverage.sii_rcv.status).toBe('complete');
    expect(semC1.coverage.sii_rpetc.status).toBe('complete');
    expect(semC1.coverage.bank_feed.status).toBe('complete');
    expect(semC1.items.find((i) => i.folio === '8001')?.cessionSources.length).toBeGreaterThan(0);

    const rev31 = semC1.reviewRevision.readyBatchRevisionId;
    expect(digestC1.reviewRevision.entityRevisionId).toBe(semC1.reviewRevision.entityRevisionId);
    expect(digestC1.reviewRevision.readyBatchRevisionId).toBe(rev31);
    expect(mcpSemC1.reviewRevision.entityRevisionId).toBe(semC1.reviewRevision.entityRevisionId);
    expect(mcpSemC1.reviewRevision.readyBatchRevisionId).toBe(rev31);
    expect(mcpSemC1.summary.approvedReadyCount).toBe(31);
    expect(mcpSemC1.summary.approvedReadyClp).toBe(18_400_000);
    expect(previewC1.exportable).toBe(true);
    expect(previewC1.batchRevisionId).toBe(rev31);

    // Repeat Cycle 1 RCV + bank import -> zero duplicate obligations or payment batches!
    const rcvReplayRes = await req('/api/ingest/rcv', { body: { csv: rcvCsv } });
    expect(rcvReplayRes.status).toBe(200);
    const semAfterReplay = (await (await req('/api/semaforo?limit=100')).json()) as {
      summary: { totalCount: number; totalNetClp: number; approvedReadyCount: number; approvedReadyClp: number };
    };
    expect(semAfterReplay.summary.totalCount).toBe(34);
    expect(semAfterReplay.summary.totalNetClp).toBe(22_320_000);
    expect(semAfterReplay.summary.approvedReadyCount).toBe(31);
    expect(semAfterReplay.summary.approvedReadyClp).toBe(18_400_000);

    // =========================================================================
    // CYCLE 2a: Incomplete Bank Statement blocks the ENTIRE batch (409, 0 bytes)
    // =========================================================================
    const bankPartialRes = await req('/api/ingest/bank-statement', {
      body: { format: 'csv', content: bankIncomplete, status: 'complete', validForHours: 24 },
    });
    expect(bankPartialRes.status).toBe(200);
    const bankPartialJson = (await bankPartialRes.json()) as {
      status: string;
      warnings: string[];
    };
    expect(bankPartialJson.warnings.length).toBeGreaterThan(0);
    expect(bankPartialJson.status).toBe('partial');

    const [semC2Res, mcpSemC2, exportC2BankRes] = await Promise.all([
      req('/api/semaforo?limit=100'),
      callMcpTool<{
        summary: { approvedReadyCount: number; approvedReadyClp: number };
        reviewRevision: { entityRevisionId: string; readyBatchRevisionId: string | null };
      }>('get_semaforo', { limit: 1 }),
      req('/api/export/payment-batch', { body: { obligationIds: ids31 } }),
    ]);

    const semC2 = (await semC2Res.json()) as {
      coverage: { bank_feed: { status: string } };
      summary: { approvedReadyCount: number; approvedReadyClp: number };
      reviewRevision: { entityRevisionId: string; readyBatchRevisionId: string | null };
      items: Array<{ folio: string; readiness: { state: string; blockers: string[] } }>;
    };
    expect(semC2.coverage.bank_feed.status).toBe('partial');
    expect(semC2.summary.approvedReadyCount).toBe(0);
    expect(semC2.summary.approvedReadyClp).toBe(0);
    expect(semC2.items.find((i) => i.folio === '8001')?.readiness.blockers).toContain(
      'BANK_STATEMENT_PARTIAL',
    );
    expect(mcpSemC2.summary.approvedReadyCount).toBe(0);
    expect(mcpSemC2.reviewRevision.entityRevisionId).toBe(semC2.reviewRevision.entityRevisionId);
    expect(exportC2BankRes.status).toBe(409);
    expect(exportC2BankRes.headers.get('content-type')).toContain('application/json');
    expect(exportC2BankRes.headers.get('content-disposition')).toBeNull();

    // =========================================================================
    // CYCLE 2b: Missing RPETC Period blocks the entire batch (isolated entity)
    // =========================================================================
    const rcvMissingRes = await req('/api/ingest/rcv', {
      entityKey: 'missing',
      body: { csv: rcvCsv },
    });
    expect(rcvMissingRes.status).toBe(200);
    const rpetcMissingContent = adaptDatesRelativeToNow(
      bundle.rawFiles.cycle2RpetcMissingPeriod.replaceAll(entityRut, entityMissingRut),
      now,
    );
    const rpetcMissingRes = await req('/api/ingest/rpetc', {
      entityKey: 'missing',
      body: {
        format: 'csv',
        content: rpetcMissingContent,
        status: 'complete',
        validForHours: 24,
        downloadedAt: now.toISOString(),
      },
    });
    expect(rpetcMissingRes.status).toBe(200);
    const semMissing = (await (
      await req('/api/semaforo?limit=100', { entityKey: 'missing' })
    ).json()) as {
      summary: { approvedReadyCount: number; pendingApprovalCount: number };
      items: Array<{ obligationId: string; cessionReasonCode: string | null }>;
    };
    expect(semMissing.summary.approvedReadyCount).toBe(0);
    expect(semMissing.summary.pendingApprovalCount).toBe(0);
    expect(semMissing.items[0]?.cessionReasonCode).toBe('RPETC_PERIOD_NOT_COVERED');

    // =========================================================================
    // CYCLE 2c: Re-importing Expired RPETC bytes CANNOT renew validity
    // =========================================================================
    const rcvExpRes = await req('/api/ingest/rcv', {
      entityKey: 'expired',
      body: { csv: rcvCsv },
    });
    expect(rcvExpRes.status).toBe(200);
    const rpetcExpContent = adaptDatesRelativeToNow(
      bundle.rawFiles.cycle1Rpetc.replaceAll(entityRut, entityExpiredRut),
      now,
    );
    const downloaded26hAgo = new Date(now.getTime() - 26 * 60 * 60 * 1000).toISOString();
    const firstExpiredUpload = await req('/api/ingest/rpetc', {
      entityKey: 'expired',
      body: {
        format: 'csv',
        content: rpetcExpContent,
        status: 'complete',
        validForHours: 24,
        downloadedAt: downloaded26hAgo,
      },
    });
    expect(firstExpiredUpload.status).toBe(200);

    // Attempt to re-import identical expired bytes claiming downloadedAt = now
    const reimportExpired = await req('/api/ingest/rpetc', {
      entityKey: 'expired',
      body: {
        format: 'csv',
        content: rpetcExpContent,
        status: 'complete',
        validForHours: 24,
        downloadedAt: now.toISOString(),
      },
    });
    expect(reimportExpired.status).toBe(200);
    const reimportJson = (await reimportExpired.json()) as { warnings: string[] };
    expect(reimportJson.warnings.some((w) => w.includes('RPETC_REIMPORTED_PAYLOAD'))).toBe(true);

    const semExpired = (await (
      await req('/api/semaforo?limit=100', { entityKey: 'expired' })
    ).json()) as {
      summary: { approvedReadyCount: number; pendingApprovalCount: number };
    };
    expect(semExpired.summary.approvedReadyCount).toBe(0);
    expect(semExpired.summary.pendingApprovalCount).toBe(0);

    // =========================================================================
    // CYCLE 3: Restore complete bank statement + Late Cession on Folio 8041 ($1.250.000)
    // =========================================================================
    const bankFixedRes = await req('/api/ingest/bank-statement', {
      body: { format: 'csv', content: bankCorrected, status: 'complete', validForHours: 24 },
    });
    expect(bankFixedRes.status).toBe(200);
    expect(((await bankFixedRes.json()) as { status: string }).status).toBe('complete');

    const rpetcLateRes = await req('/api/ingest/rpetc', {
      body: {
        format: 'csv',
        content: rpetcLate8041,
        status: 'complete',
        validForHours: 24,
        downloadedAt: now.toISOString(),
      },
    });
    expect(rpetcLateRes.status).toBe(200);

    // Cross-surface check at Cycle 3: Server + Digest + MCP (get_semaforo + check_cession on 8041)
    const obl8041Id = byFolio.get('8041')!.obligationId;
    const [semC3Res, digestC3Res, mcpSemC3, mcpCession8041] = await Promise.all([
      req('/api/semaforo?limit=100'),
      req('/api/digest/summary'),
      callMcpTool<{
        summary: { approvedReadyCount: number; approvedReadyClp: number };
        reviewRevision: { entityRevisionId: string; readyBatchRevisionId: string };
      }>('get_semaforo', { limit: 1 }),
      callMcpTool<{
        latestAssessment: { result: string; reasonCode: string };
      }>('check_cession', { obligationId: obl8041Id }),
    ]);

    const semC3 = (await semC3Res.json()) as {
      summary: { approvedReadyCount: number; approvedReadyClp: number };
      reviewRevision: { entityRevisionId: string; readyBatchRevisionId: string };
    };
    const digestC3 = (await digestC3Res.json()) as {
      reviewRevision: { entityRevisionId: string; readyBatchRevisionId: string };
    };
    expect(semC3.summary.approvedReadyCount).toBe(30);
    expect(semC3.summary.approvedReadyClp).toBe(17_150_000);
    expect(digestC3.reviewRevision.entityRevisionId).toBe(semC3.reviewRevision.entityRevisionId);
    expect(mcpSemC3.reviewRevision.entityRevisionId).toBe(semC3.reviewRevision.entityRevisionId);
    expect(mcpSemC3.reviewRevision.readyBatchRevisionId).toBe(
      semC3.reviewRevision.readyBatchRevisionId,
    );
    expect(mcpCession8041.latestAssessment.result).toBe('exception');
    expect(mcpCession8041.latestAssessment.reasonCode).toBe('LATE_CESSION_DETECTED');

    // Attempt to export obsolete 31-invoice batch -> 409 PAYMENT_BATCH_BLOCKED, 0 CSV bytes, proposes 30-doc revision ($17.150.000)
    const exportObsolete31 = await req('/api/export/payment-batch', {
      body: { obligationIds: ids31, expectedBatchRevisionId: rev31 },
    });
    expect(exportObsolete31.status).toBe(409);
    const obsoleteBody = (await exportObsolete31.json()) as {
      error: string;
      proposedRevision: {
        proposalId: string;
        proposedBatchRevisionId: string;
        rowCount: number;
        totalAmountClp: number;
        requiresNewApproval: boolean;
      };
    };
    expect(obsoleteBody.error).toBe('PAYMENT_BATCH_BLOCKED');
    expect(obsoleteBody.proposedRevision.rowCount).toBe(30);
    expect(obsoleteBody.proposedRevision.totalAmountClp).toBe(17_150_000);
    expect(obsoleteBody.proposedRevision.requiresNewApproval).toBe(true);
    expect(obsoleteBody.proposedRevision.proposedBatchRevisionId).not.toBe(rev31);

    // Attempting to export the 30-invoice replacement BEFORE explicit new approval MUST fail closed (409)
    const unapproved30 = await req('/api/export/payment-batch', {
      body: { obligationIds: ids30 },
    });
    expect(unapproved30.status).toBe(409);
    expect(((await unapproved30.json()) as { error: string }).error).toBe(
      'BATCH_REVISION_REQUIRES_NEW_APPROVAL',
    );

    // =========================================================================
    // CYCLE 4: Explicit New Approval -> Export 30 docs ($17.150.000) + Idempotent Replay
    // =========================================================================
    const approveProposalRes = await req(
      `/api/payment-batches/proposals/${obsoleteBody.proposedRevision.proposalId}/approve`,
      {
        body: {
          expectedBatchRevisionId: obsoleteBody.proposedRevision.proposedBatchRevisionId,
          rationale: 'Aprobacion ciclo 4: 30 facturas por $17.150.000 excluyendo folio 8041 cedido',
        },
      },
    );
    expect(approveProposalRes.status).toBe(200);

    const exportIdempotencyKey = `cycle4-export-30-${crypto.randomUUID()}`;
    const export30Res = await req('/api/export/payment-batch', {
      body: {
        obligationIds: ids30,
        expectedBatchRevisionId: obsoleteBody.proposedRevision.proposedBatchRevisionId,
        idempotencyKey: exportIdempotencyKey,
      },
    });
    expect(export30Res.status).toBe(200);
    expect(export30Res.headers.get('content-type')).toContain('text/csv');
    expect(export30Res.headers.get('x-cotejo-exported-count')).toBe('30');
    expect(export30Res.headers.get('x-cotejo-total-clp')).toBe('17150000');
    expect(export30Res.headers.get('x-cotejo-receipt-kind')).toBe('export_file_generated');
    expect(export30Res.headers.get('x-cotejo-bank-confirmation')).toBe('not_confirmed_by_bank');
    const batch30Id = export30Res.headers.get('x-cotejo-batch-id')!;
    const csv30 = await export30Res.text();
    expect(csv30.trim().split('\n')).toHaveLength(31);
    expect(csv30).not.toContain(';8041;');

    // Replay same export idempotencyKey + re-import files -> ZERO duplicate payment batches or obligations
    const replayExport30 = await req('/api/export/payment-batch', {
      body: {
        obligationIds: ids30,
        expectedBatchRevisionId: obsoleteBody.proposedRevision.proposedBatchRevisionId,
        idempotencyKey: exportIdempotencyKey,
      },
    });
    expect(replayExport30.status).toBe(200);
    expect(replayExport30.headers.get('x-cotejo-batch-id')).toBe(batch30Id);
    expect(await replayExport30.text()).toBe(csv30);

    const batchesAfter = (await (await req('/api/payment-batches')).json()) as { count: number };
    expect(batchesAfter.count).toBe(1);

    const receiptRes = await req(`/api/payment-batches/${batch30Id}/receipt`);
    expect(receiptRes.status).toBe(200);
    const receiptBody = (await receiptRes.json()) as {
      receipt: {
        receiptKind: string;
        isBankConfirmation: boolean;
        bankConfirmationStatus: string;
        rowCount: number;
        totalAmountClp: number;
      };
      lifecycleStatus: string;
    };
    expect(receiptBody.receipt.receiptKind).toBe('export_file_generated');
    expect(receiptBody.receipt.isBankConfirmation).toBe(false);
    expect(receiptBody.receipt.bankConfirmationStatus).toBe('not_confirmed_by_bank');
    expect(receiptBody.receipt.rowCount).toBe(30);
    expect(receiptBody.receipt.totalAmountClp).toBe(17_150_000);
    expect(receiptBody.lifecycleStatus).toBe('exported');

    // Verify exact obligation count in PG17 under FORCE RLS remains 34 (zero duplicates)
    const oblCount = await withTenantTx(runtimePool, scopesByKey.main!, async (client) => {
      const r = await client.query<{ c: string }>(
        `SELECT count(*)::text AS c FROM obligations WHERE tenant_id = $1 AND legal_entity_id = $2`,
        [tenantId, entityMain],
      );
      return Number(r.rows[0]?.c ?? 0);
    });
    expect(oblCount).toBe(34);
  });
});
