import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  assertRuntimeRole,
  createPool,
  evaluateAndPersistCession,
  evaluateAndPersistClaimWindows,
  getObligationClaimWindowStatus,
  ingestObligation,
  linkCreditNoteToObligation,
  listClaimWindowStatus,
  listDuplicateStatus,
  listObligationsQueue,
  listReconciliationStatus,
  recordCessionEvidence,
  recordSourceSnapshot,
  withTenantTx,
} from '../src/index.js';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

describe('PostgreSQL 17 Control #4 Ley 19.983 8-Day SII Claim Window & FORCE RLS Integration', () => {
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
      `INSERT INTO tenants (id, name) VALUES ($1, 'ClaimWin Alfa'), ($2, 'ClaimWin Beta')`,
      [tenantA, tenantB],
    );
    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES
         ($1, $2, 'ClaimWin Alfa SpA', 'CL'),
         ($1, $3, 'ClaimWin Alfa Sur Ltda', 'CL'),
         ($4, $5, 'ClaimWin Beta S.A.', 'CL')`,
      [tenantA, entityA1, entityA2, tenantB, entityB1],
    );
  });

  afterAll(async () => {
    await runtimePool.end();
    await adminPool.end();
  });

  it('enforces Ley 19.983 Art. 3 & 9 verdicts (not_applicable, missing_evidence, CREDIT_NOTE_INOPONIBLE_LEY_19983, CLAIM_WINDOW_EXPIRING_URGENT, clean with cleanValidUntil), FORCE RLS isolation, zero cross-control pollution, and append-only immutability', async () => {
    const scopeA1 = { tenantId: tenantA, legalEntityId: entityA1 };
    const scopeA2 = { tenantId: tenantA, legalEntityId: entityA2 };
    const scopeB1 = { tenantId: tenantB, legalEntityId: entityB1 };

    const nowMs = Date.now();
    const twoDaysAgo = new Date(nowMs - 2 * MS_PER_DAY); // ~6 days remaining -> fresh within window
    const sevenDaysAgo = new Date(nowMs - 7 * MS_PER_DAY); // ~1 day remaining -> urgent (<= 2d)
    const fifteenDaysAgo = new Date(nowMs - 15 * MS_PER_DAY); // > 8 days -> irrevocably accepted

    // 1. Seed obligations in Entity A1 under app_runtime (with explicit SII receipt timestamps)
    // 1a. Fresh DTE 33 (~6 days remaining)
    const oblFresh = await ingestObligation(runtimePool, scopeA1, {
      issuerRut: '76086428-5',
      folio: '5001',
      documentType: 'dte_33',
      amountClp: 4_500_000,
      issuedAt: twoDaysAgo,
      effectiveAt: twoDaysAgo,
      siiReceivedAt: twoDaysAgo,
      source: 'sii_rcv_csv',
      rawHash: `cw-5001-${tenantA}`,
    });

    // 1b. Urgent DTE 33 (~1 day remaining, <= 2 days)
    const oblUrgent = await ingestObligation(runtimePool, scopeA1, {
      issuerRut: '77234567-6',
      folio: '5002',
      documentType: 'dte_33',
      amountClp: 3_100_000,
      issuedAt: sevenDaysAgo,
      effectiveAt: sevenDaysAgo,
      siiReceivedAt: sevenDaysAgo,
      source: 'sii_rcv_csv',
      rawHash: `cw-5002-${tenantA}`,
    });

    // 1c. Irrevocably accepted + ceded DTE 33 + linked DTE 61 -> CREDIT_NOTE_INOPONIBLE_LEY_19983
    const oblCededWithCn = await ingestObligation(runtimePool, scopeA1, {
      issuerRut: '76555444-3',
      folio: '5003',
      documentType: 'dte_33',
      amountClp: 12_000_000,
      issuedAt: fifteenDaysAgo,
      effectiveAt: fifteenDaysAgo,
      siiReceivedAt: fifteenDaysAgo,
      source: 'sii_rcv_csv',
      rawHash: `cw-5003-${tenantA}`,
    });

    const oblCreditNote = await ingestObligation(runtimePool, scopeA1, {
      issuerRut: '76555444-3',
      folio: '6503',
      documentType: 'dte_61',
      amountClp: 2_000_000,
      issuedAt: new Date(nowMs - 12 * MS_PER_DAY),
      effectiveAt: new Date(nowMs - 12 * MS_PER_DAY),
      siiReceivedAt: new Date(nowMs - 12 * MS_PER_DAY),
      source: 'sii_rcv_csv',
      rawHash: `cw-6503-${tenantA}`,
    });

    // 1d. Irrevocably accepted DTE 33 without conflict
    const oblAcceptedClean = await ingestObligation(runtimePool, scopeA1, {
      issuerRut: '77890123-4',
      folio: '5004',
      documentType: 'dte_33',
      amountClp: 7_250_000,
      issuedAt: fifteenDaysAgo,
      effectiveAt: fifteenDaysAgo,
      siiReceivedAt: fifteenDaysAgo,
      source: 'sii_rcv_csv',
      rawHash: `cw-5004-${tenantA}`,
    });

    // 1e. Exempt invoice DTE 34 -> not_applicable
    const oblExempt = await ingestObligation(runtimePool, scopeA1, {
      issuerRut: '76086428-5',
      folio: '3401',
      documentType: 'dte_34',
      amountClp: 980_000,
      issuedAt: twoDaysAgo,
      effectiveAt: twoDaysAgo,
      siiReceivedAt: twoDaysAgo,
      source: 'sii_rcv_csv',
      rawHash: `cw-3401-${tenantA}`,
    });

    // Record RPETC cession evidence on Folio 5003 and link Credit Note 6503 -> 5003
    const rpetcSnap = await recordSourceSnapshot(runtimePool, scopeA1, {
      source: 'sii_rpetc',
      status: 'complete',
      windowStart: new Date('2026-01-01T00:00:00Z'),
      windowEnd: new Date(Date.now() + 24 * 60 * 60 * 1000),
      effectiveAt: new Date(nowMs),
      validUntil: new Date(nowMs + 24 * 60 * 60 * 1000),
      payloadSha256: `rpetc-complete-${tenantA}`,
    });

    const cessionEv = await recordCessionEvidence(runtimePool, scopeA1, {
      obligationId: oblCededWithCn.obligationId,
      sourceSnapshotId: rpetcSnap.id,
      cessionaireRut: '96888777-K',
      cessionaireName: 'Factoring Austral S.A.',
      effectiveAt: new Date(nowMs - 13 * MS_PER_DAY),
    });

    await linkCreditNoteToObligation(runtimePool, scopeA1, {
      creditNoteObligationId: oblCreditNote.obligationId,
      targetObligationId: oblCededWithCn.obligationId,
    });

    // 2. Evaluate BEFORE any sii_rcv snapshot exists -> missing_evidence (NEVER false clean!)
    const missingScan = await evaluateAndPersistClaimWindows(runtimePool, scopeA1);
    expect(missingScan.latestRcvSnapshot).toBeNull();
    expect(missingScan.scannedCount).toBe(6);
    expect(missingScan.cleanCount).toBe(0);
    expect(missingScan.notApplicableCount).toBe(2);
    expect(missingScan.exceptionCount).toBe(2);
    expect(missingScan.missingEvidenceCount).toBe(2);

    const missingById = new Map(
      missingScan.assessments.map((a) => [a.obligationId, a.assessment]),
    );
    expect(missingById.get(oblCreditNote.obligationId)).toMatchObject({
      result: 'not_applicable',
      reasonCode: 'NON_APPLICABLE_DOCUMENT_TYPE',
      cleanValidUntil: null,
    });
    expect(missingById.get(oblExempt.obligationId)).toMatchObject({
      result: 'not_applicable',
      reasonCode: 'NON_APPLICABLE_DOCUMENT_TYPE',
      cleanValidUntil: null,
    });
    expect(missingById.get(oblFresh.obligationId)).toMatchObject({
      result: 'missing_evidence',
      reasonCode: 'RCV_SNAPSHOT_MISSING',
      cleanValidUntil: null,
    });
    expect(missingById.get(oblAcceptedClean.obligationId)).toMatchObject({
      result: 'missing_evidence',
      reasonCode: 'RCV_SNAPSHOT_MISSING',
      cleanValidUntil: null,
    });
    // Exceptions are raised even without RCV snapshot so risks are never masked
    expect(missingById.get(oblCededWithCn.obligationId)).toMatchObject({
      result: 'exception',
      reasonCode: 'CREDIT_NOTE_INOPONIBLE_LEY_19983',
      cleanValidUntil: null,
    });
    expect(missingById.get(oblUrgent.obligationId)).toMatchObject({
      result: 'exception',
      reasonCode: 'CLAIM_WINDOW_EXPIRING_URGENT',
      cleanValidUntil: null,
    });

    // 3. Partial sii_rcv snapshot MUST still NEVER produce clean
    await recordSourceSnapshot(runtimePool, scopeA1, {
      source: 'sii_rcv',
      status: 'partial',
      effectiveAt: new Date(),
      validUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
      payloadSha256: `rcv-partial-${tenantA}`,
    });
    const partialScan = await evaluateAndPersistClaimWindows(runtimePool, scopeA1);
    expect(partialScan.cleanCount).toBe(0);
    expect(
      partialScan.assessments.find((a) => a.obligationId === oblFresh.obligationId)
        ?.assessment,
    ).toMatchObject({
      result: 'missing_evidence',
      reasonCode: 'RCV_SNAPSHOT_INCOMPLETE',
      cleanValidUntil: null,
    });

    // 4. Complete fresh sii_rcv snapshot -> fresh & irrevocably accepted no-conflict become clean
    const completeRcvSnap = await recordSourceSnapshot(runtimePool, scopeA1, {
      source: 'sii_rcv',
      status: 'complete',
      effectiveAt: new Date(),
      validUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
      payloadSha256: `rcv-complete-${tenantA}`,
    });

    const fullScan = await evaluateAndPersistClaimWindows(runtimePool, scopeA1);
    expect(fullScan.latestRcvSnapshot?.id).toBe(completeRcvSnap.id);
    expect(fullScan.latestRcvSnapshot?.status).toBe('complete');
    expect(fullScan.scannedCount).toBe(6);
    expect(fullScan.exceptionCount).toBe(2);
    expect(fullScan.cleanCount).toBe(2);
    expect(fullScan.missingEvidenceCount).toBe(0);
    expect(fullScan.notApplicableCount).toBe(2);

    const byId = new Map(fullScan.assessments.map((a) => [a.obligationId, a.assessment]));

    // 4a. Fresh DTE 33 -> clean (WITHIN_8_DAY_CLAIM_WINDOW) with cleanValidUntil != null
    const freshAss = byId.get(oblFresh.obligationId)!;
    expect(freshAss.result).toBe('clean');
    expect(freshAss.reasonCode).toBe('WITHIN_8_DAY_CLAIM_WINDOW');
    expect(freshAss.cleanValidUntil).not.toBeNull();
    expect(freshAss.irrevocablyAccepted).toBe(false);
    expect(freshAss.daysRemaining).toBeGreaterThan(2);

    // 4b. Urgent DTE 33 -> exception (CLAIM_WINDOW_EXPIRING_URGENT)
    const urgentAss = byId.get(oblUrgent.obligationId)!;
    expect(urgentAss.result).toBe('exception');
    expect(urgentAss.reasonCode).toBe('CLAIM_WINDOW_EXPIRING_URGENT');
    expect(urgentAss.cleanValidUntil).toBeNull();
    expect(urgentAss.daysRemaining).toBeLessThanOrEqual(2);
    expect(urgentAss.daysRemaining).toBeGreaterThanOrEqual(0);

    // 4c. Ceded + irrevocably accepted + linked DTE 61 -> exception (CREDIT_NOTE_INOPONIBLE_LEY_19983)
    const inoponibleAss = byId.get(oblCededWithCn.obligationId)!;
    expect(inoponibleAss.result).toBe('exception');
    expect(inoponibleAss.reasonCode).toBe('CREDIT_NOTE_INOPONIBLE_LEY_19983');
    expect(inoponibleAss.cleanValidUntil).toBeNull();
    expect(inoponibleAss.irrevocablyAccepted).toBe(true);
    expect(inoponibleAss.isCeded).toBe(true);
    expect(inoponibleAss.linkedCreditNoteIds).toEqual([oblCreditNote.obligationId]);

    // 4d. Irrevocably accepted no conflict -> clean (IRREVOCABLY_ACCEPTED_NO_CONFLICT)
    const acceptedAss = byId.get(oblAcceptedClean.obligationId)!;
    expect(acceptedAss.result).toBe('clean');
    expect(acceptedAss.reasonCode).toBe('IRREVOCABLY_ACCEPTED_NO_CONFLICT');
    expect(acceptedAss.cleanValidUntil).not.toBeNull();
    expect(acceptedAss.irrevocablyAccepted).toBe(true);

    // 4e. dte_61 & dte_34 -> not_applicable
    expect(byId.get(oblCreditNote.obligationId)?.result).toBe('not_applicable');
    expect(byId.get(oblExempt.obligationId)?.result).toBe('not_applicable');

    // 5. Verify assessment_evidence links source_snapshot_id & cession evidence_id
    const inoponibleAssessmentId = fullScan.assessments.find(
      (a) => a.obligationId === oblCededWithCn.obligationId,
    )!.id;
    const evRows = await withTenantTx(runtimePool, scopeA1, (client) =>
      client.query<{ source_snapshot_id: string | null; evidence_id: string | null }>(
        `SELECT source_snapshot_id, evidence_id FROM assessment_evidence WHERE assessment_id = $1`,
        [inoponibleAssessmentId],
      ),
    );
    expect(evRows.rows.map((r) => r.source_snapshot_id).filter(Boolean)).toEqual(
      expect.arrayContaining([completeRcvSnap.id, rpetcSnap.id]),
    );
    expect(evRows.rows.map((r) => r.evidence_id).filter(Boolean)).toContain(cessionEv.id);

    // 6. Read models: listClaimWindowStatus & getObligationClaimWindowStatus
    const allStatus = await listClaimWindowStatus(runtimePool, scopeA1);
    expect(allStatus.latestRcvSnapshot?.id).toBe(completeRcvSnap.id);
    expect(allStatus.items).toHaveLength(6);
    // Exception-first ordering
    expect(allStatus.items[0]?.latestAssessment?.result).toBe('exception');
    expect(allStatus.items[1]?.latestAssessment?.result).toBe('exception');

    const excOnly = await listClaimWindowStatus(runtimePool, scopeA1, {
      results: ['exception'],
    });
    expect(excOnly.items.map((i) => i.folio).sort()).toEqual(['5002', '5003']);

    const singleInoponible = await getObligationClaimWindowStatus(
      runtimePool,
      scopeA1,
      oblCededWithCn.obligationId,
    );
    expect(singleInoponible).not.toBeNull();
    expect(singleInoponible?.latestRcvSnapshot?.id).toBe(completeRcvSnap.id);
    expect(singleInoponible?.item).toMatchObject({
      obligationId: oblCededWithCn.obligationId,
      folio: '5003',
      documentType: 'dte_33',
      irrevocablyAccepted: true,
      isCeded: true,
      linkedCreditNoteCount: 1,
      latestAssessment: {
        result: 'exception',
        reasonCode: 'CREDIT_NOTE_INOPONIBLE_LEY_19983',
        cleanValidUntil: null,
      },
    });
    expect(singleInoponible?.item.siiReceivedAt).toBeInstanceOf(Date);
    expect(singleInoponible?.item.claimDeadlineAt).toBeInstanceOf(Date);

    // 7. Verify ZERO cross-control pollution with Controls #1, #2, #3
    await evaluateAndPersistCession(runtimePool, scopeA1, oblFresh.obligationId);
    const c1Queue = await listObligationsQueue(runtimePool, scopeA1);
    const c1Fresh = c1Queue.find((q) => q.obligationId === oblFresh.obligationId)!;
    expect(c1Fresh.latestAssessment?.result).toBe('clean');
    expect(c1Fresh.latestAssessment?.reasonCode).toBe('NO_CESSION_WITH_COMPLETE_SNAPSHOT');

    const c2Status = await listReconciliationStatus(runtimePool, scopeA1);
    const c2Fresh = c2Status.items.find((i) => i.obligationId === oblFresh.obligationId)!;
    expect(c2Fresh.latestAssessment).toBeNull();

    const c3Status = await listDuplicateStatus(runtimePool, scopeA1);
    const c3Fresh = c3Status.items.find((i) => i.obligationId === oblFresh.obligationId)!;
    expect(c3Fresh.latestAssessment).toBeNull();

    // 8. Append-only immutability: app_runtime CANNOT UPDATE or DELETE assessments or assessment_evidence
    await expect(
      withTenantTx(runtimePool, scopeA1, (client) =>
        client.query(
          `UPDATE assessments SET result = 'clean' WHERE control_key = 'cl.sii_8day_claim_window'`,
        ),
      ),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      withTenantTx(runtimePool, scopeA1, (client) =>
        client.query(
          `DELETE FROM assessments WHERE control_key = 'cl.sii_8day_claim_window'`,
        ),
      ),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      withTenantTx(runtimePool, scopeA1, (client) =>
        client.query(`DELETE FROM assessment_evidence WHERE assessment_id = $1`, [
          inoponibleAssessmentId,
        ]),
      ),
    ).rejects.toThrow(/permission denied/i);

    // 9. Cross-tenant & multi-RUT FORCE RLS isolation: Entity A2 & Tenant B see 0 rows
    const statusA2 = await listClaimWindowStatus(runtimePool, scopeA2);
    expect(statusA2.latestRcvSnapshot).toBeNull();
    expect(statusA2.items).toEqual([]);
    expect(
      await getObligationClaimWindowStatus(
        runtimePool,
        scopeA2,
        oblCededWithCn.obligationId,
      ),
    ).toBeNull();

    const statusB1 = await listClaimWindowStatus(runtimePool, scopeB1);
    expect(statusB1.latestRcvSnapshot).toBeNull();
    expect(statusB1.items).toEqual([]);
    expect(
      await getObligationClaimWindowStatus(
        runtimePool,
        scopeB1,
        oblCededWithCn.obligationId,
      ),
    ).toBeNull();

    const scanB1 = await evaluateAndPersistClaimWindows(runtimePool, scopeB1);
    expect(scanB1.scannedCount).toBe(0);
    expect(scanB1.latestRcvSnapshot).toBeNull();
  }, 20_000);

  it('honestly returns missing_evidence (SII_RECEIPT_TIMESTAMP_MISSING) when siiReceivedAt is omitted — NEVER fabricates from issuedAt', async () => {
    const scopeA2 = { tenantId: tenantA, legalEntityId: entityA2 };
    const nowMs = Date.now();
    const fifteenDaysAgo = new Date(nowMs - 15 * MS_PER_DAY);

    const oblNoReceipt = await ingestObligation(runtimePool, scopeA2, {
      issuerRut: '76086428-5',
      folio: '9901',
      documentType: 'dte_33',
      amountClp: 8_000_000,
      issuedAt: fifteenDaysAgo,
      effectiveAt: fifteenDaysAgo,
      source: 'sii_rcv_csv',
      rawHash: `cw-no-receipt-${tenantA}`,
    });

    await recordSourceSnapshot(runtimePool, scopeA2, {
      source: 'sii_rcv',
      status: 'complete',
      effectiveAt: new Date(nowMs),
      validUntil: new Date(nowMs + 24 * 60 * 60 * 1000),
      payloadSha256: `rcv-complete-a2-${tenantA}`,
    });

    const scan = await evaluateAndPersistClaimWindows(runtimePool, scopeA2);
    expect(scan.cleanCount).toBe(0);
    expect(scan.missingEvidenceCount).toBe(1);

    const ass = scan.assessments.find((a) => a.obligationId === oblNoReceipt.obligationId)!;
    expect(ass.assessment).toMatchObject({
      result: 'missing_evidence',
      reasonCode: 'SII_RECEIPT_TIMESTAMP_MISSING',
      cleanValidUntil: null,
      siiReceivedAt: null,
      claimDeadlineAt: null,
    });

    const detail = await getObligationClaimWindowStatus(
      runtimePool,
      scopeA2,
      oblNoReceipt.obligationId,
    );
    expect(detail?.item.siiReceivedAt).toBeNull();
    expect(detail?.item.latestAssessment).toMatchObject({
      result: 'missing_evidence',
      reasonCode: 'SII_RECEIPT_TIMESTAMP_MISSING',
      cleanValidUntil: null,
    });
  }, 20_000);

  it('M8 Hardening: listClaimWindowStatus filters by live recalculated verdict so invoices entering urgent window appear in results=exception immediately', async () => {
    const scopeB1 = { tenantId: tenantB, legalEntityId: entityB1 };
    const nowMs = Date.now();
    const fourDaysAgo = new Date(nowMs - 4 * MS_PER_DAY); // ~4 days remaining

    const oblLive = await ingestObligation(runtimePool, scopeB1, {
      issuerRut: '76086428-5',
      folio: '9950',
      documentType: 'dte_33',
      amountClp: 3_000_000,
      issuedAt: fourDaysAgo,
      effectiveAt: fourDaysAgo,
      siiReceivedAt: fourDaysAgo,
      source: 'sii_rcv_csv',
      rawHash: `cw-live-9950-${tenantB}`,
    });

    await recordSourceSnapshot(runtimePool, scopeB1, {
      source: 'sii_rcv',
      status: 'complete',
      effectiveAt: new Date(nowMs),
      validUntil: new Date(nowMs + 24 * 60 * 60 * 1000),
      payloadSha256: `cw-live-snap-${tenantB}`,
    });

    // Persisted at default urgentThresholdDays=2 -> stored assessment is 'clean'
    const scan = await evaluateAndPersistClaimWindows(runtimePool, scopeB1, {
      urgentThresholdDays: 2,
    });
    expect(scan.assessments[0]?.assessment.result).toBe('clean');

    // Querying with urgentThresholdDays=5 (4 days remaining <= 5 -> live verdict is 'exception'!)
    // MUST immediately return the obligation under results=['exception']!
    const liveExceptions = await listClaimWindowStatus(runtimePool, scopeB1, {
      urgentThresholdDays: 5,
      results: ['exception'],
    });
    expect(liveExceptions.items.map((i) => i.obligationId)).toEqual([
      oblLive.obligationId,
    ]);
  }, 20_000);
});
