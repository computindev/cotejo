import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  assertRuntimeRole,
  createPool,
  evaluateAndPersistCession,
  evaluateAndPersistDuplicates,
  getObligationDuplicateStatus,
  ingestObligation,
  linkCreditNoteToObligation,
  listDuplicateStatus,
  listObligationsQueue,
  listReconciliationStatus,
  recordSourceSnapshot,
  withTenantTx,
} from '../src/index.js';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';

describe('PostgreSQL 17 Control #3 Duplicate Detection & FORCE RLS Integration', () => {
  let adminPool: pg.Pool;
  let runtimePool: pg.Pool;

  const tenantA = crypto.randomUUID();
  const entityA1 = crypto.randomUUID();
  const entityA2 = crypto.randomUUID();
  const tenantB = crypto.randomUUID();
  const entityB1 = crypto.randomUUID();

  beforeAll(async () => {
    adminPool = createPool(ADMIN_URL);
    runtimePool = createPool(RUNTIME_URL);

    await assertRuntimeRole(runtimePool, 'app_runtime');

    await adminPool.query(
      `INSERT INTO tenants (id, name) VALUES ($1, 'Dup Alfa'), ($2, 'Dup Beta')`,
      [tenantA, tenantB],
    );
    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES
         ($1, $2, 'Dup Alfa SpA', 'CL'),
         ($1, $3, 'Dup Alfa Sur Ltda', 'CL'),
         ($4, $5, 'Dup Beta S.A.', 'CL')`,
      [tenantA, entityA1, entityA2, tenantB, entityB1],
    );
  });

  afterAll(async () => {
    await runtimePool.end();
    await adminPool.end();
  });

  it('enforces No False Clean without complete sii_rcv, detects idempotent re-ingestion, flags economic duplicates, exempts full credit-note annulments, isolates tenants via FORCE RLS, and blocks UPDATE/DELETE under app_runtime', async () => {
    const scopeA1 = { tenantId: tenantA, legalEntityId: entityA1 };
    const scopeA2 = { tenantId: tenantA, legalEntityId: entityA2 };
    const scopeB1 = { tenantId: tenantB, legalEntityId: entityB1 };

    // 1. Seed obligations in Entity A1 under app_runtime
    // 1a. Invoice that will be re-ingested idempotently
    const oblIdemp1 = await ingestObligation(runtimePool, scopeA1, {
      issuerRut: '76086428-5',
      folio: '2001',
      documentType: 'dte_33',
      amountClp: 4_200_000,
      issuedAt: new Date('2026-11-01T12:00:00Z'),
      effectiveAt: new Date('2026-11-01T12:00:00Z'),
      source: 'sii_rcv_csv',
      rawHash: `dup-2001-a-${tenantA}`,
    });
    const oblIdemp2 = await ingestObligation(runtimePool, scopeA1, {
      issuerRut: '76086428-5',
      folio: '2001',
      documentType: 'dte_33',
      amountClp: 4_200_000,
      issuedAt: new Date('2026-11-01T12:00:00Z'),
      effectiveAt: new Date('2026-11-01T12:00:00Z'),
      source: 'sii_rcv_csv_reimport',
      rawHash: `dup-2001-b-${tenantA}`,
    });
    expect(oblIdemp2.isDuplicate).toBe(true);
    expect(oblIdemp2.obligationId).toBe(oblIdemp1.obligationId);

    // 1b. Economic duplicate pair: different folios (2010 & 2015), same issuer & amount, 2 days apart
    const oblEcoA = await ingestObligation(runtimePool, scopeA1, {
      issuerRut: '77234567-6',
      folio: '2010',
      documentType: 'dte_33',
      amountClp: 1_500_000,
      issuedAt: new Date('2026-11-10T10:00:00Z'),
      effectiveAt: new Date('2026-11-10T10:00:00Z'),
      source: 'sii_rcv_csv',
      rawHash: `dup-2010-${tenantA}`,
    });
    const oblEcoB = await ingestObligation(runtimePool, scopeA1, {
      issuerRut: '77234567-6',
      folio: '2015',
      documentType: 'dte_33',
      amountClp: 1_500_000,
      issuedAt: new Date('2026-11-12T10:00:00Z'),
      effectiveAt: new Date('2026-11-12T10:00:00Z'),
      source: 'sii_rcv_csv',
      rawHash: `dup-2015-${tenantA}`,
    });

    // 1c. Re-invoiced pair after full dte_61 credit note annulment
    const oblAnnulledOld = await ingestObligation(runtimePool, scopeA1, {
      issuerRut: '76555444-3',
      folio: '3001',
      documentType: 'dte_33',
      amountClp: 2_800_000,
      issuedAt: new Date('2026-11-01T10:00:00Z'),
      effectiveAt: new Date('2026-11-01T10:00:00Z'),
      source: 'sii_rcv_csv',
      rawHash: `dup-3001-${tenantA}`,
    });
    const cnFullAnnul = await ingestObligation(runtimePool, scopeA1, {
      issuerRut: '76555444-3',
      folio: '6301',
      documentType: 'dte_61',
      amountClp: 2_800_000,
      issuedAt: new Date('2026-11-02T10:00:00Z'),
      effectiveAt: new Date('2026-11-02T10:00:00Z'),
      source: 'sii_rcv_csv',
      rawHash: `dup-6301-${tenantA}`,
    });
    const oblReissuedNew = await ingestObligation(runtimePool, scopeA1, {
      issuerRut: '76555444-3',
      folio: '3002',
      documentType: 'dte_33',
      amountClp: 2_800_000,
      issuedAt: new Date('2026-11-03T10:00:00Z'),
      effectiveAt: new Date('2026-11-03T10:00:00Z'),
      source: 'sii_rcv_csv',
      rawHash: `dup-3002-${tenantA}`,
    });

    await linkCreditNoteToObligation(runtimePool, scopeA1, {
      creditNoteObligationId: cnFullAnnul.obligationId,
      targetObligationId: oblAnnulledOld.obligationId,
    });

    // 2. Evaluate BEFORE any sii_rcv snapshot exists -> missing_evidence (NEVER false clean!)
    const missingScan = await evaluateAndPersistDuplicates(runtimePool, scopeA1);
    expect(missingScan.latestRcvSnapshot).toBeNull();
    expect(missingScan.scannedCount).toBe(6);
    expect(missingScan.cleanCount).toBe(0);

    const missingById = new Map(
      missingScan.assessments.map((a) => [a.obligationId, a.assessment]),
    );
    expect(missingById.get(oblIdemp1.obligationId)?.result).toBe('missing_evidence');
    expect(missingById.get(oblIdemp1.obligationId)?.reasonCode).toBe('RCV_SNAPSHOT_MISSING');
    expect(missingById.get(oblIdemp1.obligationId)?.cleanValidUntil).toBeNull();

    expect(missingById.get(oblReissuedNew.obligationId)?.result).toBe('missing_evidence');
    expect(missingById.get(oblReissuedNew.obligationId)?.reasonCode).toBe(
      'RCV_SNAPSHOT_MISSING',
    );
    expect(missingById.get(oblReissuedNew.obligationId)?.cleanValidUntil).toBeNull();

    // Economic duplicate pair is ALREADY flagged as exception even without complete RCV snapshot
    expect(missingById.get(oblEcoA.obligationId)?.result).toBe('exception');
    expect(missingById.get(oblEcoA.obligationId)?.reasonCode).toBe(
      'ECONOMIC_DUPLICATE_CANDIDATE',
    );
    expect(missingById.get(oblEcoB.obligationId)?.result).toBe('exception');
    expect(missingById.get(oblEcoB.obligationId)?.reasonCode).toBe(
      'ECONOMIC_DUPLICATE_CANDIDATE',
    );
    expect(missingById.get(cnFullAnnul.obligationId)?.result).toBe('not_applicable');

    // 3. Partial sii_rcv snapshot MUST still NEVER produce clean
    const now = new Date();
    await recordSourceSnapshot(runtimePool, scopeA1, {
      source: 'sii_rcv',
      status: 'partial',
      effectiveAt: now,
      validUntil: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      payloadSha256: `rcv-partial-${tenantA}`,
    });

    const partialScan = await evaluateAndPersistDuplicates(runtimePool, scopeA1);
    expect(partialScan.cleanCount).toBe(0);
    const partialIdemp = partialScan.assessments.find(
      (a) => a.obligationId === oblIdemp1.obligationId,
    )!;
    expect(partialIdemp.assessment.result).toBe('missing_evidence');
    expect(partialIdemp.assessment.reasonCode).toBe('RCV_SNAPSHOT_INCOMPLETE');
    expect(partialIdemp.assessment.cleanValidUntil).toBeNull();

    // 4. Complete fresh sii_rcv snapshot -> idempotent re-ingestion & CN-annulled reissue become clean
    const completeSnap = await recordSourceSnapshot(runtimePool, scopeA1, {
      source: 'sii_rcv',
      status: 'complete',
      effectiveAt: new Date(),
      validUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
      payloadSha256: `rcv-complete-${tenantA}`,
    });

    const fullScan = await evaluateAndPersistDuplicates(runtimePool, scopeA1);
    expect(fullScan.latestRcvSnapshot?.id).toBe(completeSnap.id);
    expect(fullScan.latestRcvSnapshot?.status).toBe('complete');
    expect(fullScan.scannedCount).toBe(6);
    expect(fullScan.exceptionCount).toBe(2);
    expect(fullScan.cleanCount).toBe(3);
    expect(fullScan.missingEvidenceCount).toBe(0);
    expect(fullScan.notApplicableCount).toBe(1);

    const byId = new Map(fullScan.assessments.map((a) => [a.obligationId, a.assessment]));

    // 4a. Idempotent re-ingestion -> clean (IDEMPOTENT_REINGESTION_CLEAN)
    expect(byId.get(oblIdemp1.obligationId)).toMatchObject({
      result: 'clean',
      reasonCode: 'IDEMPOTENT_REINGESTION_CLEAN',
    });
    expect(byId.get(oblIdemp1.obligationId)?.cleanValidUntil).not.toBeNull();

    // 4b. Economic duplicate pair -> exception (ECONOMIC_DUPLICATE_CANDIDATE)
    expect(byId.get(oblEcoA.obligationId)).toMatchObject({
      result: 'exception',
      reasonCode: 'ECONOMIC_DUPLICATE_CANDIDATE',
      matchedPeerObligationIds: [oblEcoB.obligationId],
      dayDelta: 2,
    });
    expect(byId.get(oblEcoA.obligationId)?.cleanValidUntil).toBeNull();

    expect(byId.get(oblEcoB.obligationId)).toMatchObject({
      result: 'exception',
      reasonCode: 'ECONOMIC_DUPLICATE_CANDIDATE',
      matchedPeerObligationIds: [oblEcoA.obligationId],
      dayDelta: 2,
    });
    expect(byId.get(oblEcoB.obligationId)?.cleanValidUntil).toBeNull();

    // 4c. Re-invoiced after full dte_61 credit note annulment -> clean
    expect(byId.get(oblReissuedNew.obligationId)).toMatchObject({
      result: 'clean',
      reasonCode: 'REINVOICED_AFTER_CREDIT_NOTE_ANNULMENT',
      matchedPeerObligationIds: [],
      annulledPeerObligationIds: [oblAnnulledOld.obligationId],
    });
    expect(byId.get(oblReissuedNew.obligationId)?.cleanValidUntil).not.toBeNull();

    expect(byId.get(oblAnnulledOld.obligationId)).toMatchObject({
      result: 'clean',
      reasonCode: 'REINVOICED_AFTER_CREDIT_NOTE_ANNULMENT',
      matchedPeerObligationIds: [],
      annulledPeerObligationIds: [oblReissuedNew.obligationId],
    });

    // 4d. Standalone dte_61 credit note -> not_applicable
    expect(byId.get(cnFullAnnul.obligationId)).toMatchObject({
      result: 'not_applicable',
      reasonCode: 'NON_INVOICE_DOCUMENT_TYPE',
      cleanValidUntil: null,
    });

    // 5. Verify assessment_evidence links source_snapshot_id for sii_rcv
    const idempAssessmentId = fullScan.assessments.find(
      (a) => a.obligationId === oblIdemp1.obligationId,
    )!.id;
    const evRows = await withTenantTx(runtimePool, scopeA1, (client) =>
      client.query<{ source_snapshot_id: string | null }>(
        `SELECT source_snapshot_id FROM assessment_evidence WHERE assessment_id = $1`,
        [idempAssessmentId],
      ),
    );
    expect(evRows.rows.map((r) => r.source_snapshot_id)).toContain(completeSnap.id);

    // 6. Read models: listDuplicateStatus & getObligationDuplicateStatus
    const allStatus = await listDuplicateStatus(runtimePool, scopeA1);
    expect(allStatus.windowDays).toBe(7);
    expect(allStatus.latestRcvSnapshot?.id).toBe(completeSnap.id);
    expect(allStatus.items).toHaveLength(6);
    // Exception-first ordering
    expect(allStatus.items[0]?.latestAssessment?.result).toBe('exception');
    expect(allStatus.items[1]?.latestAssessment?.result).toBe('exception');

    const exceptionsOnly = await listDuplicateStatus(runtimePool, scopeA1, {
      results: ['exception'],
    });
    expect(exceptionsOnly.items.map((i) => i.folio).sort()).toEqual(['2010', '2015']);

    const singleEco = await getObligationDuplicateStatus(
      runtimePool,
      scopeA1,
      oblEcoB.obligationId,
    );
    expect(singleEco).not.toBeNull();
    expect(singleEco?.latestRcvSnapshot?.id).toBe(completeSnap.id);
    expect(singleEco?.item).toMatchObject({
      obligationId: oblEcoB.obligationId,
      folio: '2015',
      ingestionCount: 1,
      matchedPeerObligationIds: [oblEcoA.obligationId],
      minDayDelta: 2,
      annulledPeerObligationIds: [],
    });
    expect(singleEco?.item.latestAssessment).toMatchObject({
      result: 'exception',
      reasonCode: 'ECONOMIC_DUPLICATE_CANDIDATE',
    });

    const singleIdemp = await getObligationDuplicateStatus(
      runtimePool,
      scopeA1,
      oblIdemp1.obligationId,
    );
    expect(singleIdemp?.item.ingestionCount).toBe(2);
    expect(singleIdemp?.item.latestAssessment?.reasonCode).toBe(
      'IDEMPOTENT_REINGESTION_CLEAN',
    );

    const singleReissued = await getObligationDuplicateStatus(
      runtimePool,
      scopeA1,
      oblReissuedNew.obligationId,
    );
    expect(singleReissued?.item.annulledPeerObligationIds).toEqual([
      oblAnnulledOld.obligationId,
    ]);
    expect(singleReissued?.item.matchedPeerObligationIds).toEqual([]);

    // 7. Verify Control #3 NEVER pollutes Control #1 or Control #2 queries
    await evaluateAndPersistCession(runtimePool, scopeA1, oblIdemp1.obligationId);
    const c1Queue = await listObligationsQueue(runtimePool, scopeA1);
    const c1Idemp = c1Queue.find((q) => q.obligationId === oblIdemp1.obligationId)!;
    expect(c1Idemp.latestAssessment?.result).toBe('missing_evidence');
    expect(c1Idemp.latestAssessment?.reasonCode).toBe('RPETC_SNAPSHOT_MISSING');

    const c2Status = await listReconciliationStatus(runtimePool, scopeA1);
    const c2Eco = c2Status.items.find((i) => i.obligationId === oblEcoA.obligationId)!;
    expect(c2Eco.latestAssessment).toBeNull();

    // 8. Append-only immutability: app_runtime CANNOT UPDATE or DELETE assessments or assessment_evidence
    await expect(
      withTenantTx(runtimePool, scopeA1, (client) =>
        client.query(
          `UPDATE assessments SET result = 'clean' WHERE control_key = 'cl.duplicate_obligation'`,
        ),
      ),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      withTenantTx(runtimePool, scopeA1, (client) =>
        client.query(
          `DELETE FROM assessments WHERE control_key = 'cl.duplicate_obligation'`,
        ),
      ),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      withTenantTx(runtimePool, scopeA1, (client) =>
        client.query(`DELETE FROM assessment_evidence WHERE assessment_id = $1`, [
          idempAssessmentId,
        ]),
      ),
    ).rejects.toThrow(/permission denied/i);

    // 9. Cross-tenant & multi-RUT FORCE RLS isolation: Entity A2 & Tenant B see 0 rows
    const statusA2 = await listDuplicateStatus(runtimePool, scopeA2);
    expect(statusA2.latestRcvSnapshot).toBeNull();
    expect(statusA2.items).toEqual([]);
    expect(
      await getObligationDuplicateStatus(runtimePool, scopeA2, oblEcoA.obligationId),
    ).toBeNull();

    const statusB1 = await listDuplicateStatus(runtimePool, scopeB1);
    expect(statusB1.latestRcvSnapshot).toBeNull();
    expect(statusB1.items).toEqual([]);
    expect(
      await getObligationDuplicateStatus(runtimePool, scopeB1, oblEcoA.obligationId),
    ).toBeNull();

    const scanB1 = await evaluateAndPersistDuplicates(runtimePool, scopeB1);
    expect(scanB1.scannedCount).toBe(0);
    expect(scanB1.latestRcvSnapshot).toBeNull();
  }, 20_000);

  it('M8 Hardening: persists obligation_ingestions.amount_clp so DOCUMENTARY_AMOUNT_MISMATCH fires in PG17 and aligns listDuplicateStatus filtering with live windowDays', async () => {
    const scopeA2 = { tenantId: tenantA, legalEntityId: entityA2 };

    // 1. Ingest invoice folio 7701 at 1.000.000 CLP, then re-ingest SAME documentary key at 1.250.000 CLP
    const first = await ingestObligation(runtimePool, scopeA2, {
      issuerRut: '76086428-5',
      folio: '7701',
      documentType: 'dte_33',
      amountClp: 1_000_000,
      issuedAt: new Date('2026-11-01T12:00:00Z'),
      effectiveAt: new Date('2026-11-01T12:00:00Z'),
      source: 'sii_rcv_csv',
      rawHash: `m8-doc-mismatch-a-${tenantA}`,
    });
    const conflicting = await ingestObligation(runtimePool, scopeA2, {
      issuerRut: '76086428-5',
      folio: '007701', // also exercises canonical folio matching!
      documentType: 'dte_33',
      amountClp: 1_250_000,
      issuedAt: new Date('2026-11-01T12:00:00Z'),
      effectiveAt: new Date('2026-11-01T12:00:00Z'),
      source: 'email_pdf',
      rawHash: `m8-doc-mismatch-b-${tenantA}`,
    });
    expect(conflicting.obligationId).toBe(first.obligationId);
    expect(conflicting.isDuplicate).toBe(true);

    // 2. Pair 5 days apart (exception at windowDays=7, clean at windowDays=2)
    await ingestObligation(runtimePool, scopeA2, {
      issuerRut: '77234567-6',
      folio: '7801',
      documentType: 'dte_33',
      amountClp: 900_000,
      issuedAt: new Date('2026-11-01T12:00:00Z'),
      effectiveAt: new Date('2026-11-01T12:00:00Z'),
      source: 'sii_rcv_csv',
      rawHash: `m8-win-7801-${tenantA}`,
    });
    await ingestObligation(runtimePool, scopeA2, {
      issuerRut: '77234567-6',
      folio: '7802',
      documentType: 'dte_33',
      amountClp: 900_000,
      issuedAt: new Date('2026-11-06T12:00:00Z'),
      effectiveAt: new Date('2026-11-06T12:00:00Z'),
      source: 'sii_rcv_csv',
      rawHash: `m8-win-7802-${tenantA}`,
    });

    await recordSourceSnapshot(runtimePool, scopeA2, {
      source: 'sii_rcv',
      status: 'complete',
      effectiveAt: new Date(),
      validUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
      payloadSha256: `m8-dup-rcv-${tenantA}`,
    });

    const scan = await evaluateAndPersistDuplicates(runtimePool, scopeA2, {
      windowDays: 7,
    });
    const mismatchAss = scan.assessments.find(
      (a) => a.obligationId === first.obligationId,
    )!;
    expect(mismatchAss.assessment.result).toBe('exception');
    expect(mismatchAss.assessment.reasonCode).toBe('DOCUMENTARY_AMOUNT_MISMATCH');

    // Live windowDays filtering: with windowDays=2, 7801 & 7802 (5 days apart) are NOT exceptions!
    const excWindow2 = await listDuplicateStatus(runtimePool, scopeA2, {
      windowDays: 2,
      results: ['exception'],
    });
    expect(excWindow2.items.map((i) => i.folio)).toEqual(['7701']);

    // With windowDays=7, all three (7701, 7801, 7802) are exceptions!
    const excWindow7 = await listDuplicateStatus(runtimePool, scopeA2, {
      windowDays: 7,
      results: ['exception'],
    });
    expect(excWindow7.items.map((i) => i.folio).sort()).toEqual(['7701', '7801', '7802']);
  }, 20_000);
});
