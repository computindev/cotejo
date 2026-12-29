import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  assertRuntimeRole,
  createPool,
  evaluateAndPersistCession,
  evaluateAndPersistDuplicates,
  findAlreadyExportedObligations,
  findPaymentBatchByIdempotencyKey,
  ingestObligation,
  ingestObligationsBatchAtomic,
  listPaymentBatches,
  queryObligationAsOf,
  recordCessionEvidence,
  recordDecision,
  recordPaymentBatch,
  recordRpetcBatchAtomic,
  recordSourceSnapshot,
  withTenantTx,
} from '../src/index.js';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';

describe('PostgreSQL 17 Payment Batches Ledger (006) & O(1) Bulk Ingest (FORCE RLS)', () => {
  let adminPool: pg.Pool;
  let runtimePool: pg.Pool;

  const tenantA = crypto.randomUUID();
  const entityA1 = crypto.randomUUID();
  const entityA2 = crypto.randomUUID();
  const entityA3 = crypto.randomUUID();

  const tenantB = crypto.randomUUID();
  const entityB1 = crypto.randomUUID();

  beforeAll(async () => {
    adminPool = createPool(ADMIN_URL);
    runtimePool = createPool(RUNTIME_URL);

    await assertRuntimeRole(runtimePool);

    await adminPool.query(
      `INSERT INTO tenants (id, name) VALUES ($1, 'M9 Tenant A'), ($2, 'M9 Tenant B')`,
      [tenantA, tenantB],
    );
    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES
         ($1, $2, 'M9 Entity A1 SpA', 'CL'),
         ($1, $3, 'M9 Entity A2 Ltda', 'CL'),
         ($1, $4, 'M9 Entity A3 S.A.', 'CL'),
         ($5, $6, 'M9 Entity B1 SpA', 'CL')`,
      [tenantA, entityA1, entityA2, entityA3, tenantB, entityB1],
    );
  });

  afterAll(async () => {
    await runtimePool.end();
    await adminPool.end();
  });

  async function seedApprovedObligation(
    scope: { tenantId: string; legalEntityId: string },
    folio: string,
    amountClp: number,
  ) {
    const obl = await ingestObligation(runtimePool, scope, {
      issuerRut: '76.111.222-3',
      folio,
      documentType: 'dte_33',
      amountClp,
      issuedAt: new Date('2026-11-10T12:00:00Z'),
      effectiveAt: new Date('2026-11-10T12:00:00Z'),
      source: 'sii_rcv',
      rawHash: `sha256:pb-${folio}`,
    });
    const ass = await evaluateAndPersistCession(runtimePool, scope, obl.obligationId);
    expect(ass.assessment.result).toBe('clean');
    const dec = await recordDecision(runtimePool, scope, {
      obligationId: obl.obligationId,
      expectedAssessmentId: ass.id,
      actorId: 'user-treasury-1',
      action: 'approve_for_payment',
      idempotencyKey: `approve-${scope.legalEntityId}-${folio}`,
      rationale: 'Approved for batch payment test',
    });
    return {
      obligationId: obl.obligationId,
      assessmentId: ass.id,
      decisionId: dec.id,
      amountClp,
    };
  }

  it('Enforces FORCE RLS cross-tenant/entity isolation and rejects UPDATE/DELETE on payment_batches & payment_batch_items', async () => {
    const scopeA1 = { tenantId: tenantA, legalEntityId: entityA1 };
    const scopeA2 = { tenantId: tenantA, legalEntityId: entityA2 };
    const scopeB1 = { tenantId: tenantB, legalEntityId: entityB1 };

    // Record complete fresh RPETC snapshot for A1 and B1
    for (const sc of [scopeA1, scopeB1]) {
      await recordSourceSnapshot(runtimePool, sc, {
        source: 'sii_rpetc',
        status: 'complete',
        windowStart: new Date('2026-01-01T00:00:00Z'),
        windowEnd: new Date(Date.now() + 24 * 60 * 60 * 1000),
        effectiveAt: new Date(),
        validUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
        payloadSha256: `sha256:rpetc-${sc.legalEntityId}`,
      });
    }

    const obl1 = await seedApprovedObligation(scopeA1, '1001', 5_000_000);
    const obl2 = await seedApprovedObligation(scopeA1, '1002', 3_000_000);
    const obl3 = await seedApprovedObligation(scopeA1, '1003', 2_000_000);

    // Record batch 1 with idempotency key and credit note deduction on obl2
    const batch1 = await withTenantTx(
      runtimePool,
      scopeA1,
      (client) =>
        recordPaymentBatch(client, scopeA1, {
          idempotencyKey: 'batch-idem-001',
          bankFormat: 'banco_chile_nomina_v1',
          csvSha256: 'a'.repeat(64),
          exportedByUserId: 'user-cfo-1',
          exportedByEmail: 'cfo@alfa.cl',
          items: [
            {
              obligationId: obl2.obligationId,
              decisionId: obl2.decisionId,
              assessmentId: obl2.assessmentId,
              grossAmountClp: 3_000_000,
              creditNoteDeductionClp: 500_000,
              netAmountClp: 2_500_000,
            },
            {
              obligationId: obl1.obligationId,
              decisionId: obl1.decisionId,
              assessmentId: obl1.assessmentId,
              grossAmountClp: 5_000_000,
              creditNoteDeductionClp: 0,
              netAmountClp: 5_000_000,
            },
          ],
        }),
      { serializeEntityWrites: true },
    );

    expect(batch1.rowCount).toBe(2);
    expect(batch1.totalAmountClp).toBe(7_500_000);
    expect(batch1.idempotencyKey).toBe('batch-idem-001');
    expect(batch1.items).toHaveLength(2);
    // Deterministic obligationId ascending sort
    expect(batch1.items[0]!.obligationId < batch1.items[1]!.obligationId).toBe(true);

    // findPaymentBatchByIdempotencyKey returns identical batch + sorted items
    const foundByKey = await withTenantTx(runtimePool, scopeA1, (client) =>
      findPaymentBatchByIdempotencyKey(client, scopeA1, 'batch-idem-001'),
    );
    expect(foundByKey).not.toBeNull();
    expect(foundByKey?.id).toBe(batch1.id);
    expect(foundByKey?.totalAmountClp).toBe(7_500_000);
    expect(foundByKey?.items).toEqual(batch1.items);

    // Unknown or blank key returns null
    const notFound = await withTenantTx(runtimePool, scopeA1, (client) =>
      findPaymentBatchByIdempotencyKey(client, scopeA1, 'non-existent-key'),
    );
    expect(notFound).toBeNull();

    // Duplicate idempotency key in same entity fails unique index (23505)
    await expect(
      withTenantTx(
        runtimePool,
        scopeA1,
        (client) =>
          recordPaymentBatch(client, scopeA1, {
            idempotencyKey: 'batch-idem-001',
            bankFormat: 'banco_chile_nomina_v1',
            csvSha256: 'b'.repeat(64),
            exportedByUserId: 'user-cfo-1',
            exportedByEmail: 'cfo@alfa.cl',
            items: [
              {
                obligationId: obl3.obligationId,
                decisionId: obl3.decisionId,
                assessmentId: obl3.assessmentId,
                grossAmountClp: 2_000_000,
                creditNoteDeductionClp: 0,
                netAmountClp: 2_000_000,
              },
            ],
          }),
        { serializeEntityWrites: true },
      ),
    ).rejects.toThrow(/duplicate key|idx_payment_batches_idempotency/i);

    // findAlreadyExportedObligations detects obl1 & obl2, ignores obl3
    const alreadyExported = await withTenantTx(runtimePool, scopeA1, (client) =>
      findAlreadyExportedObligations(client, scopeA1, [
        obl1.obligationId,
        obl2.obligationId,
        obl3.obligationId,
      ]),
    );
    expect(alreadyExported).toHaveLength(2);
    const exportedMap = new Map(alreadyExported.map((r) => [r.obligationId, r]));
    expect(exportedMap.get(obl1.obligationId)).toEqual({
      obligationId: obl1.obligationId,
      batchId: batch1.id,
      recordedAt: batch1.recordedAt,
      netAmountClp: 5_000_000,
    });
    expect(exportedMap.get(obl2.obligationId)).toEqual({
      obligationId: obl2.obligationId,
      batchId: batch1.id,
      recordedAt: batch1.recordedAt,
      netAmountClp: 2_500_000,
    });
    expect(exportedMap.has(obl3.obligationId)).toBe(false);

    // Record second batch with null idempotency key (allowed multiple times)
    const batch2 = await withTenantTx(
      runtimePool,
      scopeA1,
      (client) =>
        recordPaymentBatch(client, scopeA1, {
          idempotencyKey: null,
          bankFormat: 'santander_tef_v1',
          csvSha256: 'c'.repeat(64),
          exportedByUserId: 'user-cfo-1',
          exportedByEmail: 'cfo@alfa.cl',
          items: [
            {
              obligationId: obl3.obligationId,
              decisionId: obl3.decisionId,
              assessmentId: obl3.assessmentId,
              grossAmountClp: 2_000_000,
              creditNoteDeductionClp: 0,
              netAmountClp: 2_000_000,
            },
          ],
        }),
      { serializeEntityWrites: true },
    );
    expect(batch2.idempotencyKey).toBeNull();

    // listPaymentBatches returns newest first & respects limit
    const listedAll = await listPaymentBatches(runtimePool, scopeA1);
    expect(listedAll.map((b) => b.id)).toEqual([batch2.id, batch1.id]);

    const listedOne = await listPaymentBatches(runtimePool, scopeA1, { limit: 1 });
    expect(listedOne).toHaveLength(1);
    expect(listedOne[0]!.id).toBe(batch2.id);

    // FORCE RLS isolation: Tenant B and Entity A2 see 0 batches & 0 items
    expect(await listPaymentBatches(runtimePool, scopeA2)).toEqual([]);
    expect(await listPaymentBatches(runtimePool, scopeB1)).toEqual([]);

    const crossTenantLookup = await withTenantTx(runtimePool, scopeB1, (client) =>
      findPaymentBatchByIdempotencyKey(client, scopeB1, 'batch-idem-001'),
    );
    expect(crossTenantLookup).toBeNull();

    const crossTenantExported = await withTenantTx(runtimePool, scopeB1, (client) =>
      findAlreadyExportedObligations(client, scopeB1, [obl1.obligationId]),
    );
    expect(crossTenantExported).toEqual([]);

    // Same idempotency key in Tenant B succeeds independently (tenant-scoped partial unique index)
    const oblB1 = await seedApprovedObligation(scopeB1, '2001', 1_200_000);
    const batchB1 = await withTenantTx(
      runtimePool,
      scopeB1,
      (client) =>
        recordPaymentBatch(client, scopeB1, {
          idempotencyKey: 'batch-idem-001',
          bankFormat: 'banco_chile_nomina_v1',
          csvSha256: 'd'.repeat(64),
          exportedByUserId: 'user-beta-1',
          exportedByEmail: 'cfo@beta.cl',
          items: [
            {
              obligationId: oblB1.obligationId,
              decisionId: oblB1.decisionId,
              assessmentId: oblB1.assessmentId,
              grossAmountClp: 1_200_000,
              creditNoteDeductionClp: 0,
              netAmountClp: 1_200_000,
            },
          ],
        }),
      { serializeEntityWrites: true },
    );
    expect(batchB1.id).not.toBe(batch1.id);

    // Fail-closed when no tenant GUC context is set
    const noCtxBatches = await runtimePool.query<{ c: string }>(
      'SELECT count(*) AS c FROM payment_batches',
    );
    expect(Number(noCtxBatches.rows[0]!.c)).toBe(0);
    const noCtxItems = await runtimePool.query<{ c: string }>(
      'SELECT count(*) AS c FROM payment_batch_items',
    );
    expect(Number(noCtxItems.rows[0]!.c)).toBe(0);

    // Append-only immutability: UPDATE and DELETE MUST be rejected with permission denied
    await expect(
      withTenantTx(runtimePool, scopeA1, (client) =>
        client.query(`UPDATE payment_batches SET total_amount_clp = 1 WHERE id = $1`, [batch1.id]),
      ),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      withTenantTx(runtimePool, scopeA1, (client) =>
        client.query(`DELETE FROM payment_batches WHERE id = $1`, [batch1.id]),
      ),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      withTenantTx(runtimePool, scopeA1, (client) =>
        client.query(`UPDATE payment_batch_items SET net_amount_clp = 1 WHERE batch_id = $1`, [
          batch1.id,
        ]),
      ),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      withTenantTx(runtimePool, scopeA1, (client) =>
        client.query(`DELETE FROM payment_batch_items WHERE batch_id = $1`, [batch1.id]),
      ),
    ).rejects.toThrow(/permission denied/i);
  });

  it('ingestObligationsBatchAtomic: enforces no false clean without fresh complete RPETC snapshot', async () => {
    const scopeA2 = { tenantId: tenantA, legalEntityId: entityA2 };

    // 1. No RPETC snapshot at all -> cedible DTE 33/34 get missing_evidence, DTE 61 gets not_applicable
    const noSnapRes = await ingestObligationsBatchAtomic(runtimePool, scopeA2, {
      source: 'sii_rcv',
      items: [
        {
          issuerRut: '76.333.444-5',
          folio: '00010',
          documentType: 'dte_33',
          amountClp: 1_000_000,
          issuedAt: new Date('2026-11-01T12:00:00Z'),
          effectiveAt: new Date('2026-11-01T12:00:00Z'),
          rawHash: 'sha256:no-snap-10',
        },
        {
          issuerRut: '76.333.444-5',
          folio: '00011',
          documentType: 'dte_61',
          amountClp: 200_000,
          issuedAt: new Date('2026-11-01T12:00:00Z'),
          effectiveAt: new Date('2026-11-01T12:00:00Z'),
          rawHash: 'sha256:no-snap-11',
        },
      ],
    });

    expect(noSnapRes.ingestedCount).toBe(2);
    expect(noSnapRes.createdCount).toBe(2);
    expect(noSnapRes.duplicateCount).toBe(0);
    expect(noSnapRes.results[0]!.canonicalFolio).toBe('10');
    expect(noSnapRes.results[0]!.assessmentResult).toBe('missing_evidence');
    expect(noSnapRes.results[0]!.reasonCode).toBe('RPETC_SNAPSHOT_MISSING');
    expect(noSnapRes.results[0]!.cleanValidUntil).toBeNull();
    expect(noSnapRes.results[1]!.assessmentResult).toBe('not_applicable');
    expect(noSnapRes.results[1]!.reasonCode).toBe('DOCUMENT_TYPE_NOT_CEDIBLE');

    // 2. Partial RPETC snapshot -> STILL missing_evidence (NEVER false clean!)
    await recordSourceSnapshot(runtimePool, scopeA2, {
      source: 'sii_rpetc',
      status: 'partial',
      effectiveAt: new Date(Date.now() - 72 * 60 * 60 * 1000),
      validUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
      payloadSha256: 'sha256:rpetc-partial-a2',
    });

    const partialRes = await ingestObligationsBatchAtomic(runtimePool, scopeA2, {
      source: 'sii_rcv',
      items: [
        {
          issuerRut: '76.333.444-5',
          folio: '12',
          documentType: 'dte_34',
          amountClp: 800_000,
          issuedAt: new Date('2026-11-02T12:00:00Z'),
          effectiveAt: new Date('2026-11-02T12:00:00Z'),
          rawHash: 'sha256:partial-12',
        },
      ],
    });
    expect(partialRes.results[0]!.assessmentResult).toBe('missing_evidence');
    expect(partialRes.results[0]!.reasonCode).toBe('RPETC_SNAPSHOT_INCOMPLETE');
    expect(partialRes.results[0]!.cleanValidUntil).toBeNull();

    // 3. Expired complete RPETC snapshot -> STILL missing_evidence (NEVER false clean!)
    await recordSourceSnapshot(runtimePool, scopeA2, {
      source: 'sii_rpetc',
      status: 'complete',
      windowStart: new Date('2026-01-01T00:00:00Z'),
      windowEnd: new Date(Date.now() + 24 * 60 * 60 * 1000),
      effectiveAt: new Date(Date.now() - 48 * 60 * 60 * 1000),
      validUntil: new Date(Date.now() - 60 * 1000),
      payloadSha256: 'sha256:rpetc-expired-a2',
    });

    const expiredRes = await ingestObligationsBatchAtomic(runtimePool, scopeA2, {
      source: 'sii_rcv',
      items: [
        {
          issuerRut: '76.333.444-5',
          folio: '13',
          documentType: 'dte_33',
          amountClp: 900_000,
          issuedAt: new Date('2026-11-03T12:00:00Z'),
          effectiveAt: new Date('2026-11-03T12:00:00Z'),
          rawHash: 'sha256:expired-13',
        },
      ],
    });
    expect(expiredRes.results[0]!.assessmentResult).toBe('missing_evidence');
    expect(expiredRes.results[0]!.reasonCode).toBe('RPETC_SNAPSHOT_STALE');
    expect(expiredRes.results[0]!.cleanValidUntil).toBeNull();
  });

  it('ingestObligationsBatchAtomic: ingests 100 obligations atomically with parity, amount_clp mismatch preservation, unmatched cession linking, and superseded_by_recheck', async () => {
    const scopeA3 = { tenantId: tenantA, legalEntityId: entityA3 };

    // Record complete fresh RPETC snapshot with 1 pre-existing unmatched cession for folio 000050
    const rpetc = await recordRpetcBatchAtomic(runtimePool, scopeA3, {
      status: 'complete',
      windowStart: new Date('2026-01-01T00:00:00Z'),
      windowEnd: new Date(Date.now() + 24 * 60 * 60 * 1000),
      effectiveAt: new Date(),
      validUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
      payloadSha256: 'sha256:rpetc-a3-fresh',
      cessions: [
        {
          issuerRut: '77.888.999-K',
          documentType: 'dte_33',
          folio: '000051',
          cessionaireRut: '96.777.888-9',
          cessionaireName: 'Factoring Andino S.A.',
          effectiveAt: new Date('2026-11-05T11:00:00Z'),
        },
      ],
    });
    expect(rpetc.unmatchedCount).toBe(1);

    // Pre-ingest folio 1 via single-item ingest + evaluate + approve_for_payment,
    // then attach a late cession directly to evidence (without re-evaluating yet).
    const preSingle = await ingestObligation(runtimePool, scopeA3, {
      issuerRut: '77.888.999-K',
      folio: '1',
      documentType: 'dte_33',
      amountClp: 1_010_000,
      issuedAt: new Date('2026-11-04T10:00:00Z'),
      effectiveAt: new Date('2026-11-04T10:00:00Z'),
      source: 'sii_rcv',
      rawHash: 'sha256:bulk-item-1-orig',
    });
    const preAss = await evaluateAndPersistCession(runtimePool, scopeA3, preSingle.obligationId);
    expect(preAss.assessment.result).toBe('clean');
    const preDec = await recordDecision(runtimePool, scopeA3, {
      obligationId: preSingle.obligationId,
      expectedAssessmentId: preAss.id,
      actorId: 'user-cfo-a3',
      action: 'approve_for_payment',
      idempotencyKey: `approve-a3-folio-1`,
      rationale: 'Clean before late cession',
    });
    await recordCessionEvidence(runtimePool, scopeA3, {
      obligationId: preSingle.obligationId,
      sourceSnapshotId: rpetc.snapshotId,
      cessionaireRut: '96.555.444-3',
      cessionaireName: 'Factoring Sur SpA',
      effectiveAt: new Date(preDec.recordedAt.getTime() - 30_000),
    });

    // Build 100-item batch:
    // - item 0: re-ingestion of folio '0001' (canonical '1') with CONFLICTING amountClp (1_999_999 vs 1_010_000) + active cession!
    // - items 1..98: new obligations (folios 2..99, with leading zeros; folio 50 hits the unmatched RPETC cession; folio 99 is dte_61)
    // - item 99: in-batch duplicate of folio '0002' with CONFLICTING amountClp (2_500_000 vs 1_020_000)
    const batchItems = [];
    batchItems.push({
      issuerRut: '77.888.999-K',
      folio: '0001',
      documentType: 'dte_33' as const,
      amountClp: 1_999_999,
      issuedAt: new Date('2026-11-04T10:00:00Z'),
      effectiveAt: new Date('2026-11-04T10:00:00Z'),
      siiReceivedAt: new Date('2026-11-04T11:00:00Z'),
      rawHash: 'sha256:bulk-item-1-conflict',
    });

    for (let i = 2; i <= 99; i += 1) {
      batchItems.push({
        issuerRut: '77.888.999-K',
        folio: String(i).padStart(6, '0'),
        documentType: (i === 99 ? 'dte_61' : i % 10 === 0 ? 'dte_34' : 'dte_33') as
          | 'dte_33'
          | 'dte_34'
          | 'dte_61',
        amountClp: 1_000_000 + i * 10_000,
        issuedAt: new Date('2026-11-05T10:00:00Z'),
        effectiveAt: new Date('2026-11-05T10:00:00Z'),
        siiReceivedAt: new Date('2026-11-05T11:00:00Z'),
        rawHash: `sha256:bulk-item-${i}`,
      });
    }

    // Item 99 (100th item): in-batch duplicate of folio 2 with conflicting amount
    batchItems.push({
      issuerRut: '77.888.999-K',
      folio: '2',
      documentType: 'dte_33' as const,
      amountClp: 2_500_000,
      issuedAt: new Date('2026-11-05T10:00:00Z'),
      effectiveAt: new Date('2026-11-05T10:00:00Z'),
      rawHash: 'sha256:bulk-item-2-inbatch-conflict',
    });

    expect(batchItems).toHaveLength(100);

    const batchRes = await ingestObligationsBatchAtomic(runtimePool, scopeA3, {
      source: 'sii_rcv',
      items: batchItems,
    });

    expect(batchRes.ingestedCount).toBe(100);
    expect(batchRes.createdCount).toBe(98); // folios 2..99 created; folio 1 pre-existed; 100th item is dup of folio 2
    expect(batchRes.duplicateCount).toBe(2); // item 0 (folio 1) + item 99 (folio 2)
    expect(batchRes.linkedUnmatchedCessionCount).toBe(1); // folio 50 linked from unmatched_cessions
    expect(batchRes.supersededDecisionCount).toBe(1); // preDec on folio 1 superseded
    expect(batchRes.results).toHaveLength(100);

    // Verify item 0 (folio 1): duplicate, active cession -> exception + superseded_by_recheck!
    const item1 = batchRes.results[0]!;
    expect(item1.obligationId).toBe(preSingle.obligationId);
    expect(item1.canonicalFolio).toBe('1');
    expect(item1.isDuplicate).toBe(true);
    expect(item1.assessmentResult).toBe('exception');
    expect(item1.reasonCode).toBe('LATE_CESSION_DETECTED');
    expect(item1.cleanValidUntil).toBeNull();
    expect(item1.supersededDecisionIds).toEqual([preDec.id]);

    // Verify bitemporal AS-OF state shows preDec superseded_by_recheck at evaluatedAt
    const asOfAfter = await queryObligationAsOf(
      runtimePool,
      scopeA3,
      preSingle.obligationId,
      batchRes.evaluatedAt,
    );
    expect(asOfAfter.latestAssessment?.result).toBe('exception');
    expect(asOfAfter.decisions[0]?.status).toBe('superseded_by_recheck');

    // Verify folio 51 (index 50): matched unmatched_cessions -> exception (NEVER false clean!)
    const item51 = batchRes.results[50]!;
    expect(item51.canonicalFolio).toBe('51');
    expect(item51.linkedUnmatchedCessionCount).toBe(1);
    expect(item51.assessmentResult).toBe('exception');
    expect(item51.cleanValidUntil).toBeNull();

    // Verify folio 99 (index 98): dte_61 -> not_applicable
    const item99 = batchRes.results[98]!;
    expect(item99.canonicalFolio).toBe('99');
    expect(item99.assessmentResult).toBe('not_applicable');

    // Verify ordinary clean obligation (folio 3, index 2)
    const item3 = batchRes.results[2]!;
    expect(item3.canonicalFolio).toBe('3');
    expect(item3.isDuplicate).toBe(false);
    expect(item3.assessmentResult).toBe('clean');
    expect(item3.reasonCode).toBe('NO_CESSION_WITH_COMPLETE_SNAPSHOT');
    expect(item3.cleanValidUntil).not.toBeNull();

    // Verify item 99 (100th item, in-batch duplicate of folio 2) shares folio 2's obligationId & assessmentId
    const item2First = batchRes.results[1]!;
    const item2Dup = batchRes.results[99]!;
    expect(item2First.isDuplicate).toBe(false);
    expect(item2Dup.isDuplicate).toBe(true);
    expect(item2Dup.obligationId).toBe(item2First.obligationId);
    expect(item2Dup.assessmentId).toBe(item2First.assessmentId);

    // Verify amount_clp persisted on obligation_ingestions for BOTH conflicting re-ingestions
    // while obligations.amount_clp remains immutable!
    const dbAmounts = await withTenantTx(runtimePool, scopeA3, async (client) => {
      const obl1Row = await client.query<{ amount_clp: string }>(
        `SELECT amount_clp FROM obligations WHERE id = $1`,
        [preSingle.obligationId],
      );
      const ing1Rows = await client.query<{ amount_clp: string; is_duplicate: boolean }>(
        `SELECT amount_clp, is_duplicate FROM obligation_ingestions
          WHERE obligation_id = $1 ORDER BY recorded_at ASC, is_duplicate ASC`,
        [preSingle.obligationId],
      );
      const ing2Rows = await client.query<{ amount_clp: string; is_duplicate: boolean }>(
        `SELECT amount_clp, is_duplicate FROM obligation_ingestions
          WHERE obligation_id = $1 ORDER BY is_duplicate ASC`,
        [item2First.obligationId],
      );
      const totalObls = await client.query<{ c: string }>(
        `SELECT count(*) AS c FROM obligations`,
      );
      const totalIngs = await client.query<{ c: string }>(
        `SELECT count(*) AS c FROM obligation_ingestions`,
      );
      const totalAssEv = await client.query<{ c: string }>(
        `SELECT count(*) AS c FROM assessment_evidence`,
      );
      return {
        obl1Amount: Number(obl1Row.rows[0]!.amount_clp),
        ing1: ing1Rows.rows.map((r) => ({
          amountClp: Number(r.amount_clp),
          isDuplicate: r.is_duplicate,
        })),
        ing2: ing2Rows.rows.map((r) => ({
          amountClp: Number(r.amount_clp),
          isDuplicate: r.is_duplicate,
        })),
        totalObls: Number(totalObls.rows[0]!.c),
        totalIngs: Number(totalIngs.rows[0]!.c),
        totalAssEv: Number(totalAssEv.rows[0]!.c),
      };
    });

    expect(dbAmounts.obl1Amount).toBe(1_010_000); // immutable original amount
    expect(dbAmounts.ing1).toEqual([
      { amountClp: 1_010_000, isDuplicate: false },
      { amountClp: 1_999_999, isDuplicate: true },
    ]);
    expect(dbAmounts.ing2).toEqual([
      { amountClp: 1_020_000, isDuplicate: false },
      { amountClp: 2_500_000, isDuplicate: true },
    ]);
    expect(dbAmounts.totalObls).toBe(99);
    expect(dbAmounts.totalIngs).toBe(101); // 1 preSingle + 100 batch
    expect(dbAmounts.totalAssEv).toBeGreaterThanOrEqual(99);

    // Control #3 (duplicate evaluation) sees DOCUMENTARY_AMOUNT_MISMATCH on both folio 1 & folio 2!
    await recordSourceSnapshot(runtimePool, scopeA3, {
      source: 'sii_rcv',
      status: 'complete',
      effectiveAt: new Date(),
      validUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
      payloadSha256: 'sha256:rcv-a3-complete',
    });
    const dupEval = await evaluateAndPersistDuplicates(runtimePool, scopeA3);
    const dupByObl = new Map(dupEval.assessments.map((a) => [a.obligationId, a.assessment]));
    expect(dupByObl.get(preSingle.obligationId)?.result).toBe('exception');
    expect(dupByObl.get(preSingle.obligationId)?.reasonCode).toBe('DOCUMENTARY_AMOUNT_MISMATCH');
    expect(dupByObl.get(item2First.obligationId)?.result).toBe('exception');
    expect(dupByObl.get(item2First.obligationId)?.reasonCode).toBe('DOCUMENTARY_AMOUNT_MISMATCH');

    // Parity check: re-evaluating clean folio 3 via single-item evaluateAndPersistCession matches bulk verdict
    const singleParity = await evaluateAndPersistCession(runtimePool, scopeA3, item3.obligationId);
    expect(singleParity.assessment.result).toBe(item3.assessmentResult);
    expect(singleParity.assessment.reasonCode).toBe(item3.reasonCode);
    expect(singleParity.assessment.cleanValidUntil?.toISOString()).toBe(
      item3.cleanValidUntil?.toISOString(),
    );
  });
});
