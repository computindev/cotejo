import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  assertRuntimeRole,
  createPool,
  recordCessionEvidence,
  recordSourceSnapshot,
  withTenantTx,
} from '@cotejo/db';
import { createCotejoApp } from '../src/app.js';
import { BUYER_RUT, siiCessionsTxt } from './sii-fixtures.js';

const BULK_RUT = '76086428-5';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';

describe('Milestone 9 Server Payment Batches Ledger & O(1) Bulk RCV Ingest (PG17 + FORCE RLS)', () => {
  let adminPool: pg.Pool;
  let runtimePool: pg.Pool;

  const tenantA = crypto.randomUUID();
  const entityBatches = crypto.randomUUID();
  const entityBulk = crypto.randomUUID();
  const tenantB = crypto.randomUUID();
  const entityRival = crypto.randomUUID();

  const origin = 'http://localhost:5173';
  const draftSecret = 'm9-server-batches-draft-secret-32!!';

  beforeAll(async () => {
    adminPool = createPool(ADMIN_URL);
    runtimePool = createPool(RUNTIME_URL);

    await assertRuntimeRole(runtimePool, 'app_runtime');

    await adminPool.query(
      `INSERT INTO tenants (id, name) VALUES ($1, 'M9 Server Corp'), ($2, 'M9 Rival Corp')`,
      [tenantA, tenantB],
    );

    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES
         ($1, $2, 'M9 Batches SpA', 'CL'),
         ($1, $3, 'M9 Bulk RCV SpA', 'CL'),
         ($4, $5, 'M9 Rival SpA', 'CL')`,
      [tenantA, entityBatches, entityBulk, tenantB, entityRival],
    );
    for (const [entity, rut] of [[entityBatches, BUYER_RUT], [entityBulk, BULK_RUT]]) {
      await adminPool.query(
        `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
         VALUES ($1, $2, $3, 'CL_RUT', $4)`,
        [tenantA, entity, crypto.randomUUID(), rut],
      );
    }
  });

  afterAll(async () => {
    await runtimePool.end();
    await adminPool.end();
  });

  function createScopedApp(
    tenantId: string,
    legalEntityId: string,
    options: { role?: string; userId?: string; actorId?: string } = {},
  ) {
    return createCotejoApp({
      pool: runtimePool,
      allowedOrigins: [origin],
      webBaseUrl: origin,
      draftSigningSecret: draftSecret,
      resolveSession: async (req) => {
        if (req.headers.get('authorization') !== 'Bearer m9-session') return null;
        return {
          actorId: options.actorId ?? 'cfo@m9.test',
          userId: options.userId ?? 'user-cfo-m9',
          role: options.role ?? 'owner',
          scope: { tenantId, legalEntityId },
        };
      },
    });
  }

  it('1-4. records immutable payment batches, blocks accidental re-export (409), replays matching idempotencyKey without duplicate rows, rejects mismatched idempotencyKey (409), supports explicit allowReexport, and enforces tenant isolation on GET /api/export/payment-batches', async () => {
    const app = createScopedApp(tenantA, entityBatches);
    const rivalApp = createScopedApp(tenantB, entityRival, {
      actorId: 'rival@m9.test',
      userId: 'user-rival-m9',
    });
    const scope = { tenantId: tenantA, legalEntityId: entityBatches };

    const authHeaders = {
      authorization: 'Bearer m9-session',
      'content-type': 'application/json',
      origin,
    };
    const readHeaders = { authorization: 'Bearer m9-session' };

    // Ingest 3 clean DTE 33s + 1 DTE 61 credit note (for folio 4102)
    const rcvCsv = [
      'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Fecha Recepcion;Monto Total',
      '33;76.086.428-5;Logistica Austral SpA;4101;01/11/2026;01/11/2026;5000000',
      '33;76.555.444-3;Maestranza Central Ltda;4102;01/11/2026;01/11/2026;3000000',
      '61;76.555.444-3;Maestranza Central Ltda;64102;02/11/2026;02/11/2026;500000',
      '33;77.234.567-6;Servicios Cordillera SpA;4103;01/11/2026;01/11/2026;2200000',
    ].join('\n');

    const rcvRes = await app.request('/api/ingest/rcv', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ csv: rcvCsv }),
    });
    expect(rcvRes.status).toBe(200);
    const rcvJson = (await rcvRes.json()) as {
      ingestedCount: number;
      results: Array<{ obligationId: string; folio: string }>;
    };
    expect(rcvJson.ingestedCount).toBe(4);
    const idByFolio = new Map(rcvJson.results.map((r) => [r.folio, r.obligationId]));

    // Complete empty RPETC snapshot -> all DTE 33s become clean
    const rpetcRes = await app.request('/api/ingest/rpetc', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        format: 'csv',
        content: siiCessionsTxt(),
        status: 'complete',
        downloadedAt: new Date().toISOString(),
      }),
    });
    expect(rpetcRes.status).toBe(200);

    // Link credit note 64102 (500,000) to folio 4102 (3,000,000) -> net payable = 2,500,000
    const linkRes = await app.request(`/api/obligations/${idByFolio.get('4102')}/credit-notes`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ creditNoteObligationId: idByFolio.get('64102') }),
    });
    expect(linkRes.status).toBe(201);

    // Approve all three DTE 33s
    const queueRes = await app.request('/api/queue?limit=20', { headers: readHeaders });
    expect(queueRes.status).toBe(200);
    const queueJson = (await queueRes.json()) as {
      items: Array<{ obligationId: string; folio: string; latestAssessment: { id: string } }>;
    };
    const assByFolio = new Map(queueJson.items.map((i) => [i.folio, i.latestAssessment.id]));

    for (const folio of ['4101', '4102', '4103']) {
      const decRes = await app.request('/api/decisions', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          obligationId: idByFolio.get(folio),
          expectedAssessmentId: assByFolio.get(folio),
          action: 'approve_for_payment',
          idempotencyKey: `m9-approve-${folio}`,
          rationale: `Approved folio ${folio} for M9 payment batch test`,
        }),
      });
      expect(decRes.status).toBe(201);
    }

    const obl4101 = idByFolio.get('4101')!;
    const obl4102 = idByFolio.get('4102')!;
    const obl4103 = idByFolio.get('4103')!;

    // 1. Export batch #1 (4101 + 4102) with idempotencyKey -> 200 CSV + batch headers
    const export1Res = await app.request('/api/export/payment-batch', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        obligationIds: [obl4102, obl4101],
        idempotencyKey: 'm9-batch-idem-001',
        bankFormat: 'banco_chile_nomina_v1',
      }),
    });
    expect(export1Res.status).toBe(200);
    expect(export1Res.headers.get('content-type')).toContain('text/csv');
    expect(export1Res.headers.get('x-cotejo-exported-count')).toBe('2');
    expect(export1Res.headers.get('x-cotejo-total-clp')).toBe('7500000');
    expect(export1Res.headers.get('x-cotejo-batch-replayed')).toBe('false');

    const batch1Id = export1Res.headers.get('x-cotejo-batch-id')!;
    const batch1Sha256 = export1Res.headers.get('x-cotejo-batch-sha256')!;
    expect(batch1Id).toMatch(/^[0-9a-f-]{36}$/i);
    expect(batch1Sha256).toMatch(/^[0-9a-f]{64}$/);

    const batch1Csv = await export1Res.text();
    const expectedSha256 = crypto.createHash('sha256').update(batch1Csv, 'utf8').digest('hex');
    expect(batch1Sha256).toBe(expectedSha256);
    expect(batch1Csv).toContain(';4101;5000000;');
    expect(batch1Csv).toContain(';4102;2500000;');

    // Verify GET /api/export/payment-batches exposes the immutable batch record
    const list1Res = await app.request('/api/export/payment-batches', { headers: readHeaders });
    expect(list1Res.status).toBe(200);
    const list1Json = (await list1Res.json()) as {
      count: number;
      batches: Array<{
        id: string;
        idempotencyKey: string | null;
        bankFormat: string;
        rowCount: number;
        totalAmountClp: number;
        csvSha256: string;
        exportedByUserId: string;
        exportedByEmail: string;
      }>;
    };
    expect(list1Json.count).toBe(1);
    expect(list1Json.batches[0]).toMatchObject({
      id: batch1Id,
      idempotencyKey: 'm9-batch-idem-001',
      bankFormat: 'banco_chile_nomina_v1',
      rowCount: 2,
      totalAmountClp: 7_500_000,
      csvSha256: batch1Sha256,
      exportedByUserId: 'user-cfo-m9',
      exportedByEmail: 'cfo@m9.test',
    });

    // Verify payment_batch_items persisted gross / credit note deduction / net amounts in PG17
    const dbItems = await withTenantTx(runtimePool, scope, async (client) => {
      const res = await client.query<{
        obligation_id: string;
        gross_amount_clp: string;
        credit_note_deduction_clp: string;
        net_amount_clp: string;
      }>(
        `SELECT obligation_id, gross_amount_clp, credit_note_deduction_clp, net_amount_clp
           FROM payment_batch_items
          WHERE batch_id = $1`,
        [batch1Id],
      );
      return res.rows;
    });
    expect(dbItems).toHaveLength(2);
    const item4102 = dbItems.find((r) => r.obligation_id === obl4102)!;
    expect(Number(item4102.gross_amount_clp)).toBe(3_000_000);
    expect(Number(item4102.credit_note_deduction_clp)).toBe(500_000);
    expect(Number(item4102.net_amount_clp)).toBe(2_500_000);

    // Cross-tenant FORCE RLS isolation on GET /api/export/payment-batches
    const rivalListRes = await rivalApp.request('/api/export/payment-batches', {
      headers: readHeaders,
    });
    expect(rivalListRes.status).toBe(200);
    expect(await rivalListRes.json()).toEqual({ count: 0, batches: [] });

    // 2. Re-exporting an already-exported obligation (even mixed with fresh 4103) WITHOUT allowReexport MUST fail closed with 409 ALREADY_EXPORTED_OBLIGATIONS
    const reexportBlockedRes = await app.request('/api/export/payment-batch', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        obligationIds: [obl4101, obl4103],
      }),
    });
    expect(reexportBlockedRes.status).toBe(409);
    const reexportBlockedJson = (await reexportBlockedRes.json()) as {
      error: string;
      message: string;
      alreadyExported: Array<{ obligationId: string; batchId: string; netAmountClp: number }>;
    };
    expect(reexportBlockedJson.error).toBe('ALREADY_EXPORTED_OBLIGATIONS');
    expect(reexportBlockedJson.alreadyExported).toHaveLength(1);
    expect(reexportBlockedJson.alreadyExported[0]).toMatchObject({
      obligationId: obl4101,
      batchId: batch1Id,
      netAmountClp: 5_000_000,
    });

    // Confirm ENTIRE mixed batch was blocked (4103 was NOT exported)
    const listAfterBlocked = (await (
      await app.request('/api/export/payment-batches', { headers: readHeaders })
    ).json()) as { count: number };
    expect(listAfterBlocked.count).toBe(1);

    // 3a. Replaying with the SAME idempotencyKey + SAME obligations + SAME bankFormat returns 200 with X-Cotejo-Batch-Replayed: true and NO duplicate DB row
    const replayRes = await app.request('/api/export/payment-batch', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        obligationIds: [obl4102, obl4101],
        idempotencyKey: 'm9-batch-idem-001',
        bankFormat: 'banco_chile_nomina_v1',
      }),
    });
    expect(replayRes.status).toBe(200);
    expect(replayRes.headers.get('x-cotejo-batch-id')).toBe(batch1Id);
    expect(replayRes.headers.get('x-cotejo-batch-sha256')).toBe(batch1Sha256);
    expect(replayRes.headers.get('x-cotejo-batch-replayed')).toBe('true');
    expect(replayRes.headers.get('x-cotejo-exported-count')).toBe('2');
    expect(replayRes.headers.get('x-cotejo-total-clp')).toBe('7500000');
    const replayCsv = await replayRes.text();
    expect(replayCsv).toBe(batch1Csv);

    // Still only 1 batch in DB!
    const listAfterReplay = (await (
      await app.request('/api/export/payment-batches', { headers: readHeaders })
    ).json()) as { count: number };
    expect(listAfterReplay.count).toBe(1);

    // 3b. Replaying with the SAME idempotencyKey + DIFFERENT obligations -> 409 IDEMPOTENCY_CONFLICT
    const conflictOblRes = await app.request('/api/export/payment-batch', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        obligationIds: [obl4101, obl4103],
        idempotencyKey: 'm9-batch-idem-001',
        bankFormat: 'banco_chile_nomina_v1',
      }),
    });
    expect(conflictOblRes.status).toBe(409);
    expect(await conflictOblRes.json()).toMatchObject({
      error: 'IDEMPOTENCY_CONFLICT',
      batchId: batch1Id,
    });

    // 3c. Replaying with the SAME idempotencyKey + SAME obligations + DIFFERENT bankFormat -> 409 IDEMPOTENCY_CONFLICT
    const conflictFmtRes = await app.request('/api/export/payment-batch', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        obligationIds: [obl4102, obl4101],
        idempotencyKey: 'm9-batch-idem-001',
        bankFormat: 'santander_tef_v1',
      }),
    });
    expect(conflictFmtRes.status).toBe(409);
    expect(await conflictFmtRes.json()).toMatchObject({
      error: 'IDEMPOTENCY_CONFLICT',
      batchId: batch1Id,
    });

    // 4. Re-exporting with allowReexport: true succeeds and appends a NEW immutable batch row
    const reexportOkRes = await app.request('/api/export/payment-batch', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        obligationIds: [obl4101, obl4103],
        allowReexport: true,
        idempotencyKey: 'm9-batch-idem-002',
      }),
    });
    expect(reexportOkRes.status).toBe(200);
    const batch2Id = reexportOkRes.headers.get('x-cotejo-batch-id')!;
    const batch2Sha256 = reexportOkRes.headers.get('x-cotejo-batch-sha256')!;
    expect(batch2Id).not.toBe(batch1Id);
    expect(reexportOkRes.headers.get('x-cotejo-batch-replayed')).toBe('false');
    expect(reexportOkRes.headers.get('x-cotejo-exported-count')).toBe('2');
    expect(reexportOkRes.headers.get('x-cotejo-total-clp')).toBe('7200000');
    const batch2Csv = await reexportOkRes.text();
    expect(batch2Sha256).toBe(crypto.createHash('sha256').update(batch2Csv, 'utf8').digest('hex'));

    // GET /api/export/payment-batches returns both batches newest-first and honors ?limit=1
    const listAllRes = await app.request('/api/export/payment-batches', { headers: readHeaders });
    expect(listAllRes.status).toBe(200);
    const listAllJson = (await listAllRes.json()) as {
      count: number;
      batches: Array<{ id: string }>;
    };
    expect(listAllJson.count).toBe(2);
    expect(listAllJson.batches[0]?.id).toBe(batch2Id);
    expect(listAllJson.batches[1]?.id).toBe(batch1Id);

    const listLimitedRes = await app.request('/api/export/payment-batches?limit=1', {
      headers: readHeaders,
    });
    expect(listLimitedRes.status).toBe(200);
    const listLimitedJson = (await listLimitedRes.json()) as {
      count: number;
      batches: Array<{ id: string }>;
    };
    expect(listLimitedJson.count).toBe(1);
    expect(listLimitedJson.batches[0]?.id).toBe(batch2Id);
  });

  it('5. POST /api/ingest/rcv ingests & evaluates multi-invoice CSV atomically via ingestObligationsBatchAtomic, preserving response shape, unmatched cession linking, and superseded_by_recheck semantics', async () => {
    const app = createScopedApp(tenantA, entityBulk);
    const scope = { tenantId: tenantA, legalEntityId: entityBulk };
    const authHeaders = {
      authorization: 'Bearer m9-session',
      'content-type': 'application/json',
      origin,
    };
    const readHeaders = { authorization: 'Bearer m9-session' };

    // 1. Pre-seed an out-of-order complete RPETC snapshot containing a cession for folio 5202
    const preRpetcCsv = siiCessionsTxt([
      { issuerRut: '76555444-3', folio: '5202', cessionaire: 'Factoring M9 S.A.', cededOn: '2026-11-02' },
    ], { rut: BULK_RUT });
    const preRpetcRes = await app.request('/api/ingest/rpetc', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        format: 'csv',
        content: preRpetcCsv,
        status: 'complete',
        downloadedAt: new Date().toISOString(),
      }),
    });
    expect(preRpetcRes.status).toBe(200);

    // 2. Bulk ingest a 10-invoice RCV CSV via POST /api/ingest/rcv
    const rcvLines = [
      'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Fecha Recepcion;Monto Total',
      '33;76.086.428-5;Logistica Austral SpA;5201;01/11/2026;01/11/2026;1100000',
      '33;76.555.444-3;Maestranza Central Ltda;5202;01/11/2026;01/11/2026;2200000',
      '33;77.234.567-6;Servicios Cordillera SpA;5203;01/11/2026;01/11/2026;3300000',
      '33;77.890.123-4;Transportes Pacifico S.A.;5204;01/11/2026;01/11/2026;4400000',
      '33;76.086.428-5;Logistica Austral SpA;5205;01/11/2026;01/11/2026;5500000',
      '33;76.555.444-3;Maestranza Central Ltda;5206;01/11/2026;01/11/2026;6600000',
      '33;77.234.567-6;Servicios Cordillera SpA;5207;01/11/2026;01/11/2026;7700000',
      '33;77.890.123-4;Transportes Pacifico S.A.;5208;01/11/2026;01/11/2026;8800000',
      '33;76.086.428-5;Logistica Austral SpA;5209;01/11/2026;01/11/2026;9900000',
      '33;76.555.444-3;Maestranza Central Ltda;5210;01/11/2026;01/11/2026;10100000',
    ];

    const rcvRes = await app.request('/api/ingest/rcv', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ csv: rcvLines.join('\n') }),
    });
    expect(rcvRes.status).toBe(200);
    const rcvJson = (await rcvRes.json()) as {
      ingestedCount: number;
      snapshotStatus: string;
      warnings: string[];
      payloadSha256: string;
      results: Array<{
        obligationId: string;
        folio: string;
        isDuplicate: boolean;
        assessmentResult: string;
        assessmentId: string;
      }>;
    };

    expect(rcvJson.ingestedCount).toBe(10);
    expect(rcvJson.snapshotStatus).toBe('complete');
    expect(rcvJson.warnings).toEqual([]);
    expect(rcvJson.payloadSha256).toHaveLength(64);
    expect(rcvJson.results).toHaveLength(10);

    // Folio 5202 MUST immediately link the prior unmatched cession and evaluate as 'exception' (NEVER false clean!)
    const row5202 = rcvJson.results.find((r) => r.folio === '5202')!;
    expect(row5202.isDuplicate).toBe(false);
    expect(row5202.assessmentResult).toBe('exception');

    // Non-ceded folio 5201 evaluates as 'clean' against the fresh complete RPETC snapshot
    const row5201 = rcvJson.results.find((r) => r.folio === '5201')!;
    expect(row5201.isDuplicate).toBe(false);
    expect(row5201.assessmentResult).toBe('clean');

    // 3. Approve clean folio 5201 (active approve_for_payment decision D1)
    const decRes = await app.request('/api/decisions', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        obligationId: row5201.obligationId,
        expectedAssessmentId: row5201.assessmentId,
        action: 'approve_for_payment',
        idempotencyKey: `m9-bulk-approve-${row5201.obligationId}`,
        rationale: 'Clean RPETC prior to recheck supersession test',
      }),
    });
    expect(decRes.status).toBe(201);
    const decJson = (await decRes.json()) as { id: string };

    // 4. Record late RPETC cession evidence for folio 5201 and re-ingest via POST /api/ingest/rcv
    //    -> ingestObligationsBatchAtomic MUST re-evaluate 5201 as exception AND emit superseded_by_recheck on D1!
    const lateSnap = await recordSourceSnapshot(runtimePool, scope, {
      source: 'sii_rpetc',
      status: 'complete',
      windowStart: new Date('2026-01-01T00:00:00Z'),
      windowEnd: new Date(Date.now() + 24 * 60 * 60 * 1000),
      effectiveAt: new Date(),
      validUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
      payloadSha256: crypto.createHash('sha256').update('late-cession-rpetc-m9').digest('hex'),
    });
    await recordCessionEvidence(runtimePool, scope, {
      obligationId: row5201.obligationId,
      sourceSnapshotId: lateSnap.id,
      cessionaireRut: '96.999.888-7',
      cessionaireName: 'Factoring Late M9 S.A.',
      effectiveAt: new Date('2026-11-02T00:00:00Z'),
    });

    const reingestCsv = [
      'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Fecha Recepcion;Monto Total',
      '33;76.086.428-5;Logistica Austral SpA;5201;01/11/2026;01/11/2026;1100000',
      '33;77.234.567-6;Servicios Cordillera SpA;5211;02/11/2026;02/11/2026;1500000',
    ].join('\n');

    const reingestRes = await app.request('/api/ingest/rcv', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ csv: reingestCsv }),
    });
    expect(reingestRes.status).toBe(200);
    const reingestJson = (await reingestRes.json()) as {
      ingestedCount: number;
      results: Array<{
        obligationId: string;
        folio: string;
        isDuplicate: boolean;
        assessmentResult: string;
      }>;
    };
    expect(reingestJson.ingestedCount).toBe(2);

    const re5201 = reingestJson.results.find((r) => r.folio === '5201')!;
    expect(re5201.obligationId).toBe(row5201.obligationId);
    expect(re5201.isDuplicate).toBe(true);
    expect(re5201.assessmentResult).toBe('exception');

    const new5211 = reingestJson.results.find((r) => r.folio === '5211')!;
    expect(new5211.isDuplicate).toBe(false);
    expect(new5211.assessmentResult).toBe('clean');

    // Audit pack for 5201 MUST show D1 transitioned to superseded_by_recheck
    const auditRes = await app.request(`/api/obligations/${row5201.obligationId}/audit`, {
      headers: readHeaders,
    });
    expect(auditRes.status).toBe(200);
    const auditJson = (await auditRes.json()) as {
      decisions: Array<{
        id: string;
        events: Array<{ status: string }>;
      }>;
    };
    const d1Audit = auditJson.decisions.find((d) => d.id === decJson.id)!;
    expect(d1Audit.events.map((e) => e.status)).toContain('superseded_by_recheck');

    // Fail-closed: payment batch export for 5201 MUST be blocked even with allowReexport: true
    const blockedExpRes = await app.request('/api/export/payment-batch', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        obligationIds: [row5201.obligationId],
        allowReexport: true,
      }),
    });
    expect(blockedExpRes.status).toBe(409);
    expect(await blockedExpRes.json()).toMatchObject({
      error: 'PAYMENT_BATCH_BLOCKED',
    });
  });
});
