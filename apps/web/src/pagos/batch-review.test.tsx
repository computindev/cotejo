import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  BatchRevisionIdSchema,
  EXPORT_RECEIPT_DISCLAIMER_ES,
  ReplacementBatchProposalSchema,
  exportPaymentBatch,
  setActiveEntityGuardScope,
  type BatchRevisionId,
} from '../api';
import {
  BatchPreviewSchema,
  BatchProposalBlockedError,
  approveBatchProposal,
  fetchBatchProposal,
  fetchBatchProposals,
  previewBatch,
  type BatchProposalRecord,
  type SemaforoItem,
} from '../cockpit-api';
import { BatchReviewView } from './BatchReview';
import {
  buildBatchChangeSummary,
  buildBatchReviewQueryKey,
  buildCompanySwitchInvalidation,
  canSubmitProposalApproval,
  classifyBatchInvalidation,
  createApprovedReplacementSnapshot,
  createSingleFlightGuard,
  ensureIdempotencyKeyForRevision,
  findMatchingPendingProposal,
  findStalePendingProposalForObligations,
  nextBatchReviewMountId,
  proposalRecordToReplacementProposal,
  resolveRequiredPendingProposal,
  rotateIdempotencyKey,
  snapshotFromPreview,
  type BatchReviewPhase,
} from './batch-review-model';

const REV_31 = `batch_${'1'.repeat(64)}` as BatchRevisionId;
const REV_30 = `batch_${'2'.repeat(64)}` as BatchRevisionId;
const REV_29 = `batch_${'3'.repeat(64)}` as BatchRevisionId;
const PROPOSAL_ID_1 = '11111111-1111-4111-8111-111111111111';
const PROPOSAL_ID_2 = '22222222-2222-4222-8222-222222222222';
const CUTOFF_C1 = '2026-12-28T14:00:00.000Z';
const CUTOFF_C3 = '2026-12-28T15:30:00.000Z';
const CUTOFF_C4 = '2026-12-28T16:15:00.000Z';

function makeUuid(index: number): string {
  const hex = index.toString(16).padStart(12, '0');
  return `00000000-0000-4000-8000-${hex}`;
}

function makeInvoice(input: {
  index: number;
  folio: string;
  amountClp: number;
  issuerName?: string;
  exportable?: boolean;
  state?: SemaforoItem['readiness']['state'];
  light?: SemaforoItem['readiness']['light'];
}): SemaforoItem {
  const exportable = input.exportable ?? true;
  return {
    obligationId: makeUuid(input.index),
    issuerRut: '76410001-6',
    issuerName: input.issuerName ?? 'Andino Logistica SpA',
    folio: input.folio,
    documentType: 'dte_33',
    issuedAt: '2026-12-24T12:00:00.000Z',
    cessionAssessmentId: makeUuid(10_000 + input.index),
    cessionReasonCode: exportable ? 'NO_CESSION_COMPLETE_SNAPSHOT' : 'LATE_CESSION_DETECTED',
    cessionSources: [],
    readiness: {
      light: input.light ?? (exportable ? 'verde' : 'rojo'),
      state: input.state ?? (exportable ? 'lista' : 'cedida'),
      exportable,
      grossAmountClp: input.amountClp,
      creditNoteDeductionClp: 0,
      netPayableClp: input.amountClp,
      outstandingClp: input.amountClp,
      blockers: exportable ? [] : ['CESSION_DETECTED'],
      checks: {
        cession: exportable ? 'ok' : 'conflict',
        creditNotes: 'ok',
        bank: 'ok',
        duplicate: 'ok',
        approval: exportable ? 'ok' : 'review',
      },
      validUntil: exportable ? '2026-12-29T14:00:00.000Z' : null,
    },
  };
}

/** Synthetic 31-invoice payroll totaling $18.400.000 (30 items = $17.150.000 + Folio 8041 = $1.250.000). */
function makeSynthetic31Invoices(): SemaforoItem[] {
  const first29 = Array.from({ length: 29 }, (_, idx) =>
    makeInvoice({
      index: idx + 1,
      folio: String(8001 + idx),
      amountClp: 575_000,
      issuerName: `Proveedor Sintetico ${idx + 1} SpA`,
    }),
  );
  // 29 * 575_000 = 16_675_000; item 30 = 475_000 -> subtotal 30 = 17_150_000.
  const item30 = makeInvoice({
    index: 30,
    folio: '8030',
    amountClp: 475_000,
    issuerName: 'Maestranza del Sur Sintetica Ltda',
  });
  const folio8041 = makeInvoice({
    index: 31,
    folio: '8041',
    amountClp: 1_250_000,
    issuerName: 'Andino Logistica SpA',
  });
  return [...first29, item30, folio8041];
}

function makeProposalRecord(overrides: Partial<BatchProposalRecord> = {}): BatchProposalRecord {
  const items31 = makeSynthetic31Invoices();
  const ids31 = items31.map((i) => i.obligationId);
  const id8041 = items31[30]!.obligationId;
  const ids30 = ids31.slice(0, 30);
  return {
    id: PROPOSAL_ID_1,
    previousBatchRevisionId: REV_31,
    proposedBatchRevisionId: REV_30,
    bankFormat: 'cl_standard_csv_v1',
    requestedObligationIds: ids31,
    proposedObligationIds: ids30,
    excludedObligationIds: [id8041],
    proposedRowCount: 30,
    proposedTotalAmountClp: 17_150_000,
    blockingCauses: [
      {
        obligationId: id8041,
        folio: '8041',
        reason: 'ASSESSMENT_NOT_CLEAN:exception:LATE_CESSION_DETECTED',
      },
    ],
    status: 'proposed',
    createdByActorId: 'cfo@synthetic.invalid',
    recordedAt: CUTOFF_C3,
    events: [
      {
        id: makeUuid(9001),
        eventSeq: 1,
        eventType: 'proposed',
        actorId: 'cfo@synthetic.invalid',
        actorRole: 'cfo',
        rationale: 'Propuesta de reemplazo por cesion tardia folio 8041',
        recordedAt: CUTOFF_C3,
      },
    ],
    ...overrides,
  };
}

const noop = () => {};

afterEach(() => {
  setActiveEntityGuardScope(null);
  vi.restoreAllMocks();
});

describe('Strict Zod contracts & fail-closed validation (#74)', () => {
  it('preserves batchRevisionId, evaluatedAt, and proposedRevision in previewBatch and rejects incomplete payloads', async () => {
    const items31 = makeSynthetic31Invoices();
    const ids31 = items31.map((i) => i.obligationId);

    const validPayload = {
      evaluatedAt: CUTOFF_C1,
      batchRevisionId: REV_31,
      exportable: true,
      readyCount: 31,
      readyTotalClp: 18_400_000,
      items: items31,
      blockedItems: [],
      proposedRevision: null,
    };

    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify(validPayload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const preview = await previewBatch(ids31);
    expect(preview.batchRevisionId).toBe(REV_31);
    expect(preview.evaluatedAt).toBe(CUTOFF_C1);
    expect(preview.readyCount).toBe(31);
    expect(preview.readyTotalClp).toBe(18_400_000);

    // Missing batchRevisionId -> fail closed
    expect(
      BatchPreviewSchema.safeParse({ ...validPayload, batchRevisionId: undefined }).success,
    ).toBe(false);
    // Malformed batchRevisionId -> fail closed
    expect(
      BatchPreviewSchema.safeParse({ ...validPayload, batchRevisionId: 'rev-short' }).success,
    ).toBe(false);
    // Missing evaluatedAt (cutoff timestamp) -> fail closed
    expect(
      BatchPreviewSchema.safeParse({ ...validPayload, evaluatedAt: undefined }).success,
    ).toBe(false);
    // Contradictory exportable: true with blockedItems -> fail closed
    expect(
      BatchPreviewSchema.safeParse({
        ...validPayload,
        exportable: true,
        blockedItems: [{ obligationId: ids31[30]!, folio: '8041', reason: 'LATE_CESSION' }],
      }).success,
    ).toBe(false);
    // Contradictory exportable: false with empty blockedItems -> fail closed
    expect(
      BatchPreviewSchema.safeParse({
        ...validPayload,
        exportable: false,
        blockedItems: [],
      }).success,
    ).toBe(false);
  });

  it('rejects malformed ReplacementBatchProposal payloads (same revision, mismatched count, or requiresNewApproval=false)', () => {
    const items31 = makeSynthetic31Invoices();
    const ids31 = items31.map((i) => i.obligationId);
    const ids30 = ids31.slice(0, 30);
    const base = {
      proposalId: PROPOSAL_ID_1,
      previousBatchRevisionId: REV_31,
      proposedBatchRevisionId: REV_30,
      requestedObligationIds: ids31,
      proposedObligationIds: ids30,
      excludedObligationIds: [ids31[30]!],
      rowCount: 30,
      totalAmountClp: 17_150_000,
      requiresNewApproval: true,
      status: 'pending_human_review',
      reasonSummaryEs: 'Propuesta valida',
    };

    expect(ReplacementBatchProposalSchema.safeParse(base).success).toBe(true);
    expect(
      ReplacementBatchProposalSchema.safeParse({ ...base, requiresNewApproval: false }).success,
    ).toBe(false);
    expect(ReplacementBatchProposalSchema.safeParse({ ...base, rowCount: 29 }).success).toBe(false);
    expect(
      ReplacementBatchProposalSchema.safeParse({
        ...base,
        proposedBatchRevisionId: REV_31,
      }).success,
    ).toBe(false);
  });

  it('sends expectedBatchRevisionId + idempotencyKey on exportPaymentBatch and fails closed on incomplete/malformed 409 or 200 responses', async () => {
    const items31 = makeSynthetic31Invoices();
    const ids31 = items31.map((i) => i.obligationId);
    const ids30 = ids31.slice(0, 30);

    // 1. Malformed 409 PAYMENT_BATCH_BLOCKED (incomplete proposedRevision) fails closed
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: 'PAYMENT_BATCH_BLOCKED',
            batchRevisionId: REV_31,
            blockedItems: [{ obligationId: ids31[30]!, folio: '8041', reason: 'LATE_CESSION' }],
            proposedRevision: { rowCount: 30 }, // missing revision IDs & obligationIds
          }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        ),
      ),
    );
    await expect(
      exportPaymentBatch(ids31, {
        expectedBatchRevisionId: REV_31,
        idempotencyKey: 'web-key-1',
      }),
    ).rejects.toMatchObject({ code: 'MALFORMED_BATCH_RESPONSE' });

    // 2. Malformed 200 OK missing x-cotejo-batch-revision-id when expectedBatchRevisionId was pinned
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response('RUT;Folio\n76410001-6;8001\n', {
          status: 200,
          headers: {
            'content-type': 'text/csv; charset=utf-8',
            'x-cotejo-exported-count': '30',
            'x-cotejo-total-clp': '17150000',
          },
        }),
      ),
    );
    await expect(
      exportPaymentBatch(ids30, {
        expectedBatchRevisionId: REV_30,
        idempotencyKey: 'web-key-2',
      }),
    ).rejects.toMatchObject({ code: 'MALFORMED_BATCH_RESPONSE' });

    // 3. Mismatched revision header on 200 OK fails closed
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response('RUT;Folio\n76410001-6;8001\n', {
          status: 200,
          headers: {
            'content-type': 'text/csv; charset=utf-8',
            'x-cotejo-exported-count': '30',
            'x-cotejo-total-clp': '17150000',
            'x-cotejo-batch-revision-id': REV_29,
          },
        }),
      ),
    );
    await expect(
      exportPaymentBatch(ids30, {
        expectedBatchRevisionId: REV_30,
        idempotencyKey: 'web-key-2',
      }),
    ).rejects.toMatchObject({ code: 'BATCH_REVISION_MISMATCH' });

    // 4. Forged bank confirmation header fails closed (receipt can NEVER claim bank payment confirmed)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response('RUT;Folio\n76410001-6;8001\n', {
          status: 200,
          headers: {
            'content-type': 'text/csv; charset=utf-8',
            'x-cotejo-exported-count': '30',
            'x-cotejo-total-clp': '17150000',
            'x-cotejo-batch-revision-id': REV_30,
            'x-cotejo-bank-confirmation': 'confirmed_by_bank',
          },
        }),
      ),
    );
    await expect(
      exportPaymentBatch(ids30, {
        expectedBatchRevisionId: REV_30,
        idempotencyKey: 'web-key-2',
      }),
    ).rejects.toMatchObject({ code: 'MALFORMED_BATCH_RESPONSE' });

    // 5. Valid pinned 200 OK preserves exact revision, receipt metadata, and non-payment disclaimer
    const okFetch = vi.fn().mockResolvedValueOnce(
      new Response('RUT;Folio\n76410001-6;8001\n', {
        status: 200,
        headers: {
          'content-type': 'text/csv; charset=utf-8',
          'content-disposition': 'attachment; filename="cotejo-nomina-batch30.csv"',
          'x-cotejo-exported-count': '30',
          'x-cotejo-total-clp': '17150000',
          'x-cotejo-batch-id': 'batch30',
          'x-cotejo-batch-sha256': 'a'.repeat(64),
          'x-cotejo-batch-replayed': 'false',
          'x-cotejo-batch-revision-id': REV_30,
          'x-cotejo-receipt-kind': 'export_file_generated',
          'x-cotejo-bank-confirmation': 'not_confirmed_by_bank',
        },
      }),
    );
    vi.stubGlobal('fetch', okFetch);

    const outcome = await exportPaymentBatch(ids30, {
      expectedBatchRevisionId: REV_30,
      idempotencyKey: 'web-key-stable-30',
    });
    expect(outcome.ok).toBe(true);
    if (outcome.ok) {
      expect(outcome.exportedCount).toBe(30);
      expect(outcome.totalAmountClp).toBe(17_150_000);
      expect(outcome.batchRevisionId).toBe(REV_30);
      expect(outcome.filename).toBe('cotejo-nomina-batch30.csv');
      expect(outcome.receiptKind).toBe('export_file_generated');
      expect(outcome.bankConfirmation).toBe('not_confirmed_by_bank');
      expect(outcome.disclaimerEs).toContain('No acredita un pago ejecutado');
    }
    const sentBody = JSON.parse(String(okFetch.mock.calls[0]?.[1]?.body));
    expect(sentBody).toEqual({
      obligationIds: ids30,
      idempotencyKey: 'web-key-stable-30',
      expectedBatchRevisionId: REV_30,
    });
  });

  it('sends exact expectedBatchRevisionId on approveBatchProposal and throws BatchProposalBlockedError on live 409 block', async () => {
    const approvedRecord = makeProposalRecord({ status: 'approved', recordedAt: CUTOFF_C4 });
    const approveFetch = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify(approvedRecord), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', approveFetch);

    const approved = await approveBatchProposal({
      proposalId: PROPOSAL_ID_1,
      expectedBatchRevisionId: REV_30,
      rationale: 'Aprobamos 30 facturas por $17.150.000 excluyendo folio 8041 cedido',
    });
    expect(approved.status).toBe('approved');
    expect(approved.proposedBatchRevisionId).toBe(REV_30);
    expect(approveFetch).toHaveBeenCalledWith(
      `/api/payment-batches/proposals/${PROPOSAL_ID_1}/approve`,
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          expectedBatchRevisionId: REV_30,
          rationale: 'Aprobamos 30 facturas por $17.150.000 excluyendo folio 8041 cedido',
        }),
      }),
    );

    // If evidence changes mid-approval -> 409 PAYMENT_BATCH_BLOCKED -> typed BatchProposalBlockedError
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: 'PAYMENT_BATCH_BLOCKED',
            batchRevisionId: REV_29,
            blockedItems: [
              {
                obligationId: makeUuid(2),
                folio: '8002',
                reason: 'ASSESSMENT_NOT_CLEAN:exception:LATE_CESSION_DETECTED',
              },
            ],
          }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        ),
      ),
    );
    await expect(
      approveBatchProposal({
        proposalId: PROPOSAL_ID_1,
        expectedBatchRevisionId: REV_30,
        rationale: 'Confirmacion de reemplazo',
      }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(BatchProposalBlockedError);
      const blockedErr = err as BatchProposalBlockedError;
      expect(blockedErr.blockedItems[0]?.folio).toBe('8002');
      const notice = classifyBatchInvalidation(blockedErr);
      expect(notice?.kind).toBe('evidence_blocked');
      expect(notice?.mustRefetchReview).toBe(true);
      expect(notice?.blockedItems?.[0]?.folio).toBe('8002');
      return true;
    });
  });

  it('parses fetchBatchProposals and matches only open proposed proposals', async () => {
    const superseded = makeProposalRecord({
      id: makeUuid(501),
      status: 'superseded',
      proposedBatchRevisionId: REV_30,
    });
    const open = makeProposalRecord({
      id: PROPOSAL_ID_1,
      status: 'proposed',
      proposedBatchRevisionId: REV_30,
    });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response(JSON.stringify({ count: 2, proposals: [superseded, open] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );

    const list = await fetchBatchProposals();
    expect(list.count).toBe(2);
    const matched = findMatchingPendingProposal(list.proposals, { batchRevisionId: REV_30 });
    expect(matched?.id).toBe(PROPOSAL_ID_1);
    expect(matched?.status).toBe('proposed');
  });
});

describe('Batch revision state transitions, idempotency, double-click, company switch & second modification (#74)', () => {
  it('keeps idempotencyKey stable across retries of the same revision and rotates on genuinely new revisions', () => {
    let counter = 0;
    const nextKey = () => `web-key-${++counter}`;

    const s0 = rotateIdempotencyKey(null, nextKey);
    const sRev31 = ensureIdempotencyKeyForRevision(s0, REV_31, nextKey);
    const sRev31Retry1 = ensureIdempotencyKeyForRevision(sRev31, REV_31, nextKey);
    const sRev31Retry2 = ensureIdempotencyKeyForRevision(sRev31Retry1, REV_31, nextKey);

    expect(sRev31Retry1.key).toBe(sRev31.key);
    expect(sRev31Retry2.key).toBe(sRev31.key);

    // Move to replacement revision REV_30 -> MUST rotate key
    const sRev30 = ensureIdempotencyKeyForRevision(sRev31Retry2, REV_30, nextKey);
    expect(sRev30.key).not.toBe(sRev31.key);

    // Retry export on REV_30 -> MUST keep the exact same REV_30 key
    const sRev30Retry = ensureIdempotencyKeyForRevision(sRev30, REV_30, nextKey);
    expect(sRev30Retry.key).toBe(sRev30.key);

    // Second modification REV_29 -> MUST rotate key again
    const sRev29 = ensureIdempotencyKeyForRevision(sRev30Retry, REV_29, nextKey);
    expect(sRev29.key).not.toBe(sRev30.key);
  });

  it('prevents double clicks with createSingleFlightGuard and unlocks cleanly after completion', async () => {
    const guard = createSingleFlightGuard();
    let calls = 0;
    let release!: () => void;
    const deferred = new Promise<string>((resolve) => {
      release = () => resolve('done');
    });

    const first = guard.run(async () => {
      calls += 1;
      return deferred;
    });
    const second = guard.run(async () => {
      calls += 1;
      return 'should-not-run';
    });

    expect(guard.isBusy()).toBe(true);
    expect(await second).toEqual({ skipped: true });
    expect(calls).toBe(1);

    release();
    expect(await first).toEqual({ skipped: false, value: 'done' });
    expect(guard.isBusy()).toBe(false);

    // Next distinct click runs cleanly
    const third = await guard.run(async () => {
      calls += 1;
      return 'next';
    });
    expect(third).toEqual({ skipped: false, value: 'next' });
    expect(calls).toBe(2);
  });

  it('builds exact before/after summary (31/$18.400.000 -> 30/$17.150.000) for Folio 8041 ceded ($1.250.000) and never silently shrinks when server proposes null', () => {
    const items31 = makeSynthetic31Invoices();
    const preview31 = BatchPreviewSchema.parse({
      evaluatedAt: CUTOFF_C1,
      batchRevisionId: REV_31,
      exportable: true,
      readyCount: 31,
      readyTotalClp: 18_400_000,
      items: items31,
      blockedItems: [],
      proposedRevision: null,
    });
    const snapshot31 = snapshotFromPreview(preview31);
    const proposalRecord = makeProposalRecord();
    const proposal = proposalRecordToReplacementProposal(proposalRecord);

    const change = buildBatchChangeSummary({
      beforeSnapshot: snapshot31,
      blockedItems: proposalRecord.blockingCauses,
      proposedRevision: proposal,
      cutoffAt: CUTOFF_C3,
    });

    expect(change.beforeCount).toBe(31);
    expect(change.beforeTotalClp).toBe(18_400_000);
    expect(change.beforeRevisionId).toBe(REV_31);
    expect(change.afterCount).toBe(30);
    expect(change.afterTotalClp).toBe(17_150_000);
    expect(change.afterRevisionId).toBe(REV_30);
    expect(change.countDelta).toBe(1);
    expect(change.amountDeltaClp).toBe(1_250_000);
    expect(change.cutoffAt).toBe(CUTOFF_C3);
    expect(change.blockedDetails).toHaveLength(1);
    expect(change.blockedDetails[0]?.folio).toBe('8041');
    expect(change.blockedDetails[0]?.amountClp).toBe(1_250_000);
    expect(change.blockedDetails[0]?.causeEs).toContain('Cesión tardía');
    expect(change.proposedItems).toHaveLength(30);
    expect(change.nextStepEs).toContain('30 facturas');
    expect(change.nextStepEs).toContain('$17.150.000');

    // When server returns NO replacement proposal (all blocked), NEVER silently shrink client-side!
    const allBlocked = buildBatchChangeSummary({
      beforeSnapshot: snapshot31,
      blockedItems: [
        { obligationId: items31[0]!.obligationId, folio: '8001', reason: 'BANK_STATEMENT_PARTIAL' },
      ],
      proposedRevision: null,
      cutoffAt: CUTOFF_C3,
    });
    expect(allBlocked.afterCount).toBe(0);
    expect(allBlocked.afterTotalClp).toBe(0);
    expect(allBlocked.afterRevisionId).toBeNull();
    expect(allBlocked.proposedItems).toHaveLength(0);
    expect(allBlocked.nextStepEs).toContain('No existe una versión alternativa');
  });

  it('requires another explicit decision when a second modification occurs after approving the first replacement (31 -> 30 -> 29)', () => {
    const items31 = makeSynthetic31Invoices();
    const snapshot31 = snapshotFromPreview(
      BatchPreviewSchema.parse({
        evaluatedAt: CUTOFF_C1,
        batchRevisionId: REV_31,
        exportable: true,
        readyCount: 31,
        readyTotalClp: 18_400_000,
        items: items31,
        blockedItems: [],
        proposedRevision: null,
      }),
    );

    // First modification: 31 ($18.400.000) -> 30 ($17.150.000), Folio 8041 ceded ($1.250.000)
    const proposal1Record = makeProposalRecord();
    const change1 = buildBatchChangeSummary({
      beforeSnapshot: snapshot31,
      blockedItems: proposal1Record.blockingCauses,
      proposedRevision: proposalRecordToReplacementProposal(proposal1Record),
      cutoffAt: CUTOFF_C3,
    });

    // Human confirms proposal 1 -> approved snapshot for REV_30
    const approved1 = makeProposalRecord({ status: 'approved', recordedAt: CUTOFF_C4 });
    const snapshot30 = createApprovedReplacementSnapshot(approved1, change1);
    expect(snapshot30.batchRevisionId).toBe(REV_30);
    expect(snapshot30.rowCount).toBe(30);
    expect(snapshot30.totalAmountClp).toBe(17_150_000);

    // Second modification before download: Folio 8002 ($575.000) is ceded -> server proposes 29 ($16.575.000)
    const id8002 = items31[1]!.obligationId;
    const ids30 = snapshot30.obligationIds as string[];
    const ids29 = ids30.filter((id) => id !== id8002);
    const proposal2 = ReplacementBatchProposalSchema.parse({
      proposalId: PROPOSAL_ID_2,
      previousBatchRevisionId: REV_30,
      proposedBatchRevisionId: REV_29,
      requestedObligationIds: ids30,
      proposedObligationIds: ids29,
      excludedObligationIds: [id8002],
      rowCount: 29,
      totalAmountClp: 16_575_000,
      requiresNewApproval: true,
      status: 'pending_human_review',
      reasonSummaryEs: 'Segunda modificacion: folio 8002 cedido',
    });

    const change2 = buildBatchChangeSummary({
      beforeSnapshot: snapshot30,
      blockedItems: [
        {
          obligationId: id8002,
          folio: '8002',
          reason: 'ASSESSMENT_NOT_CLEAN:exception:LATE_CESSION_DETECTED',
        },
      ],
      proposedRevision: proposal2,
      cutoffAt: CUTOFF_C4,
    });

    expect(change2.beforeCount).toBe(30);
    expect(change2.beforeTotalClp).toBe(17_150_000);
    expect(change2.afterCount).toBe(29);
    expect(change2.afterTotalClp).toBe(16_575_000);
    expect(change2.amountDeltaClp).toBe(575_000);
    expect(change2.afterRevisionId).toBe(REV_29);
    expect(change2.blockedDetails[0]?.folio).toBe('8002');

    // Explicit approval gate starts locked again until human checks + enters rationale
    expect(
      canSubmitProposalApproval({
        confirmChecked: false,
        rationale: '',
        isPending: false,
        hasProposal: true,
      }),
    ).toBe(false);
    expect(
      canSubmitProposalApproval({
        confirmChecked: true,
        rationale: 'ok', // < 3 chars
        isPending: false,
        hasProposal: true,
      }),
    ).toBe(false);
    expect(
      canSubmitProposalApproval({
        confirmChecked: true,
        rationale: 'Excluimos folio 8002 cedido y aprobamos 29 facturas',
        isPending: false,
        hasProposal: true,
      }),
    ).toBe(true);
  });

  it('classifies company switch, permission revocation, stale revision, and session expiry invalidations in Spanish', () => {
    const entitySwitch = classifyBatchInvalidation(
      new ApiError({ status: 409, code: 'ACTIVE_ENTITY_MISMATCH', message: 'mismatch' }),
    );
    expect(entitySwitch?.kind).toBe('entity_changed');
    expect(entitySwitch?.mustRefreshSession).toBe(true);
    expect(entitySwitch?.mustRefetchReview).toBe(true);
    expect(entitySwitch?.detailEs).toContain('RUT');

    const inSessionSwitch = buildCompanySwitchInvalidation();
    expect(inSessionSwitch.kind).toBe('entity_changed');
    expect(inSessionSwitch.mustRefetchReview).toBe(true);

    const permRevoked = classifyBatchInvalidation(
      new ApiError({ status: 403, code: 'FORBIDDEN_ROLE', message: 'forbidden' }),
    );
    expect(permRevoked?.kind).toBe('permissions_changed');
    expect(permRevoked?.mustRefreshSession).toBe(true);

    const staleRev = classifyBatchInvalidation(
      new ApiError({ status: 409, code: 'STALE_BATCH_REVISION', message: 'stale' }),
    );
    expect(staleRev?.kind).toBe('revision_changed');
    expect(staleRev?.mustRefetchReview).toBe(true);
    expect(staleRev?.detailEs).toContain('aprobar nuevamente de forma explícita');

    const sessionExpired = classifyBatchInvalidation(
      new ApiError({ status: 401, code: 'UNAUTHENTICATED', message: 'expired' }),
    );
    expect(sessionExpired?.kind).toBe('session_expired');
    expect(sessionExpired?.mustRefreshSession).toBe(true);

    const malformed = classifyBatchInvalidation(
      new ApiError({ status: 409, code: 'MALFORMED_BATCH_RESPONSE', message: 'bad' }),
    );
    expect(malformed?.kind).toBe('malformed_response');
  });

  it('rejects silently shrunk 200 OK CSV responses and validates 409 STALE_BATCH_REVISION / BATCH_REVISION_REQUIRES_NEW_APPROVAL + retry idempotency', async () => {
    const items31 = makeSynthetic31Invoices();
    const ids31 = items31.map((i) => i.obligationId);
    const ids30 = ids31.slice(0, 30);

    // 1. Server tries to silently return 30 rows when user pinned 31 -> FAIL CLOSED!
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response('RUT;Folio\n76410001-6;8001\n', {
          status: 200,
          headers: {
            'content-type': 'text/csv; charset=utf-8',
            'x-cotejo-exported-count': '30',
            'x-cotejo-total-clp': '17150000',
            'x-cotejo-batch-revision-id': REV_31,
            'x-cotejo-receipt-kind': 'export_file_generated',
            'x-cotejo-bank-confirmation': 'not_confirmed_by_bank',
          },
        }),
      ),
    );
    await expect(
      exportPaymentBatch(ids31, {
        expectedBatchRevisionId: REV_31,
        idempotencyKey: 'web-key-31',
      }),
    ).rejects.toMatchObject({ code: 'MALFORMED_BATCH_RESPONSE' });

    // 2. 409 BATCH_REVISION_REQUIRES_NEW_APPROVAL parsed strictly
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: 'BATCH_REVISION_REQUIRES_NEW_APPROVAL',
            proposalId: PROPOSAL_ID_1,
            proposedBatchRevisionId: REV_30,
            rowCount: 30,
            totalAmountClp: 17_150_000,
            message: 'Requires human approval',
          }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        ),
      ),
    );
    const reqApproval = await exportPaymentBatch(ids30, {
      expectedBatchRevisionId: REV_30,
      idempotencyKey: 'web-key-30',
    });
    expect(reqApproval).toMatchObject({
      ok: false,
      error: 'BATCH_REVISION_REQUIRES_NEW_APPROVAL',
      proposalId: PROPOSAL_ID_1,
      proposedBatchRevisionId: REV_30,
      rowCount: 30,
      totalAmountClp: 17_150_000,
    });

    // 3. 409 STALE_BATCH_REVISION parsed strictly, malformed variant rejected fail-closed
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              error: 'STALE_BATCH_REVISION',
              expectedBatchRevisionId: REV_31,
              liveBatchRevisionId: REV_30,
            }),
            { status: 409, headers: { 'content-type': 'application/json' } },
          ),
        )
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              error: 'STALE_BATCH_REVISION',
              expectedBatchRevisionId: 'bad-rev',
            }),
            { status: 409, headers: { 'content-type': 'application/json' } },
          ),
        ),
    );
    const staleOutcome = await exportPaymentBatch(ids31, {
      expectedBatchRevisionId: REV_31,
      idempotencyKey: 'web-key-31',
    });
    expect(staleOutcome).toEqual({
      ok: false,
      error: 'STALE_BATCH_REVISION',
      expectedBatchRevisionId: REV_31,
      liveBatchRevisionId: REV_30,
    });
    await expect(
      exportPaymentBatch(ids31, {
        expectedBatchRevisionId: REV_31,
        idempotencyKey: 'web-key-31',
      }),
    ).rejects.toMatchObject({ code: 'MALFORMED_BATCH_RESPONSE' });

    // 4. Retry idempotency: transient 503 followed by retry sends identical idempotencyKey + expectedBatchRevisionId
    let keyState = rotateIdempotencyKey(REV_30, () => 'web-retry-key-30');
    keyState = ensureIdempotencyKeyForRevision(keyState, REV_30, () => 'should-not-rotate');
    const retryFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'SERVICE_UNAVAILABLE' }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response('RUT;Folio\n76410001-6;8001\n', {
          status: 200,
          headers: {
            'content-type': 'text/csv; charset=utf-8',
            'x-cotejo-exported-count': '30',
            'x-cotejo-total-clp': '17150000',
            'x-cotejo-batch-id': 'batch30',
            'x-cotejo-batch-replayed': 'true',
            'x-cotejo-batch-revision-id': REV_30,
            'x-cotejo-receipt-kind': 'export_file_generated',
            'x-cotejo-bank-confirmation': 'not_confirmed_by_bank',
          },
        }),
      );
    vi.stubGlobal('fetch', retryFetch);

    await expect(
      exportPaymentBatch(ids30, {
        expectedBatchRevisionId: REV_30,
        idempotencyKey: keyState.key,
      }),
    ).rejects.toBeInstanceOf(ApiError);

    // Retry on the SAME revision keeps the EXACT same key
    keyState = ensureIdempotencyKeyForRevision(keyState, REV_30, () => 'should-not-rotate-2');
    const retryOk = await exportPaymentBatch(ids30, {
      expectedBatchRevisionId: REV_30,
      idempotencyKey: keyState.key,
    });
    expect(retryOk.ok).toBe(true);
    if (retryOk.ok) {
      expect(retryOk.replayed).toBe(true);
      expect(retryOk.batchRevisionId).toBe(REV_30);
    }
    const call1Body = JSON.parse(String(retryFetch.mock.calls[0]?.[1]?.body));
    const call2Body = JSON.parse(String(retryFetch.mock.calls[1]?.[1]?.body));
    expect(call1Body.idempotencyKey).toBe('web-retry-key-30');
    expect(call2Body.idempotencyKey).toBe('web-retry-key-30');
    expect(call1Body.expectedBatchRevisionId).toBe(REV_30);
    expect(call2Body.expectedBatchRevisionId).toBe(REV_30);
  });
});

describe('BatchReviewView rendered states, accessibility & Playwright E2E selectors (#74)', () => {
  it('renders blocked late-cession diff (31/$18.400.000 -> 30/$17.150.000, Folio 8041, $1.250.000, cutoff, next step) with ZERO download button and gated approval', () => {
    const items31 = makeSynthetic31Invoices();
    const snapshot31 = snapshotFromPreview(
      BatchPreviewSchema.parse({
        evaluatedAt: CUTOFF_C1,
        batchRevisionId: REV_31,
        exportable: true,
        readyCount: 31,
        readyTotalClp: 18_400_000,
        items: items31,
        blockedItems: [],
        proposedRevision: null,
      }),
    );
    const proposalRecord = makeProposalRecord();
    const change = buildBatchChangeSummary({
      beforeSnapshot: snapshot31,
      blockedItems: proposalRecord.blockingCauses,
      proposedRevision: proposalRecordToReplacementProposal(proposalRecord),
      cutoffAt: CUTOFF_C3,
    });

    const blockedPhase: BatchReviewPhase = {
      kind: 'blocked',
      snapshot: snapshot31,
      change,
      proposalId: PROPOSAL_ID_1,
      confirmChecked: false,
      rationale: '',
    };

    const html = renderToStaticMarkup(
      <BatchReviewView
        isLoading={false}
        loadError={null}
        remaining={0}
        phase={blockedPhase}
        invalidationNotice={null}
        transientError={null}
        isExportPending={false}
        isApprovePending={false}
        onClose={noop}
        onHistory={noop}
        onRefresh={noop}
        onExport={noop}
        onConfirmCheckedChange={noop}
        onRationaleChange={noop}
        onApproveProposal={noop}
        onDiscardProposal={noop}
      />,
    );

    // Download button MUST NOT exist while blocked / unapproved
    expect(html).not.toContain('data-testid="batch-export-button"');
    // Required visible elements & testids
    expect(html).toContain('data-testid="batch-blocked-panel"');
    expect(html).toContain('role="alert"');
    expect(html).toContain('31 facturas');
    expect(html).toContain('$18.400.000');
    expect(html).toContain('30 facturas');
    expect(html).toContain('$17.150.000');
    expect(html).toContain('$1.250.000');
    expect(html).toContain('data-testid="batch-blocked-item-8041"');
    expect(html).toContain('Factura 8041');
    expect(html).toContain('Cesión tardía');
    expect(html).toContain('data-testid="batch-blocked-cutoff-time"');
    expect(html).toContain(`dateTime="${CUTOFF_C3}"`);
    expect(html).toContain('data-testid="batch-next-step"');
    expect(html).toContain('data-testid="batch-proposal-confirm-panel"');
    expect(html).toContain(`data-revision-id="${REV_30}"`);
    expect(html).toContain('data-testid="batch-proposal-rationale"');
    expect(html).toContain('data-testid="batch-proposal-confirm-checkbox"');
    expect(html).toContain('data-testid="batch-proposal-approve-button"');
    expect(html).toMatch(/disabled=""[^>]*data-testid="batch-proposal-approve-button"/);
  });

  it('renders approved replacement state and exported receipt with explicit non-payment disclaimer', () => {
    const items31 = makeSynthetic31Invoices();
    const snapshot31 = snapshotFromPreview(
      BatchPreviewSchema.parse({
        evaluatedAt: CUTOFF_C1,
        batchRevisionId: REV_31,
        exportable: true,
        readyCount: 31,
        readyTotalClp: 18_400_000,
        items: items31,
        blockedItems: [],
        proposedRevision: null,
      }),
    );
    const proposalRecord = makeProposalRecord();
    const change = buildBatchChangeSummary({
      beforeSnapshot: snapshot31,
      blockedItems: proposalRecord.blockingCauses,
      proposedRevision: proposalRecordToReplacementProposal(proposalRecord),
      cutoffAt: CUTOFF_C3,
    });
    const approvedRecord = makeProposalRecord({ status: 'approved', recordedAt: CUTOFF_C4 });
    const snapshot30 = createApprovedReplacementSnapshot(approvedRecord, change);

    const approvedHtml = renderToStaticMarkup(
      <BatchReviewView
        isLoading={false}
        loadError={null}
        remaining={0}
        phase={{
          kind: 'proposal_approved',
          snapshot: snapshot30,
          previousChange: change,
          approvedProposal: approvedRecord,
        }}
        invalidationNotice={null}
        transientError={null}
        isExportPending={false}
        isApprovePending={false}
        onClose={noop}
        onHistory={noop}
        onRefresh={noop}
        onExport={noop}
        onConfirmCheckedChange={noop}
        onRationaleChange={noop}
        onApproveProposal={noop}
        onDiscardProposal={noop}
      />,
    );

    expect(approvedHtml).toContain('data-testid="batch-proposal-approved-banner"');
    expect(approvedHtml).toContain(`data-revision-id="${REV_30}"`);
    expect(approvedHtml).toContain('Descargar nómina corregida');
    expect(approvedHtml).toContain('data-testid="batch-export-button"');

    const exportedHtml = renderToStaticMarkup(
      <BatchReviewView
        isLoading={false}
        loadError={null}
        remaining={0}
        phase={{
          kind: 'exported',
          exportedRevisionId: REV_30,
          receipt: {
            ok: true,
            csv: 'RUT;Folio\n76410001-6;8001\n',
            filename: 'cotejo-nomina-batch30.csv',
            exportedCount: 30,
            totalAmountClp: 17_150_000,
            batchId: 'batch30',
            batchRevisionId: REV_30,
            csvSha256: 'a'.repeat(64),
            replayed: true,
            receiptId: makeUuid(77),
            receiptSha256: 'b'.repeat(64),
            receiptKind: 'export_file_generated',
            bankConfirmation: 'not_confirmed_by_bank',
            disclaimerEs: EXPORT_RECEIPT_DISCLAIMER_ES,
          },
        }}
        invalidationNotice={null}
        transientError={null}
        isExportPending={false}
        isApprovePending={false}
        onClose={noop}
        onHistory={noop}
        onRefresh={noop}
        onExport={noop}
        onConfirmCheckedChange={noop}
        onRationaleChange={noop}
        onApproveProposal={noop}
        onDiscardProposal={noop}
      />,
    );

    expect(exportedHtml).toContain('data-testid="batch-export-receipt"');
    expect(exportedHtml).toContain('30 facturas');
    expect(exportedHtml).toContain('$17.150.000');
    expect(exportedHtml).toContain('data-testid="batch-receipt-replayed"');
    expect(exportedHtml).toContain(`data-revision-id="${REV_30}"`);
    expect(exportedHtml).toContain('data-testid="batch-receipt-disclaimer"');
    expect(exportedHtml).toContain('No acredita un pago ejecutado');
    expect(BatchRevisionIdSchema.safeParse(REV_30).success).toBe(true);
  });

  it('renders invalidation alert when entity/revision/permissions change while confirming', () => {
    const html = renderToStaticMarkup(
      <BatchReviewView
        isLoading={false}
        loadError={null}
        remaining={0}
        phase={null}
        invalidationNotice={buildCompanySwitchInvalidation()}
        transientError={null}
        isExportPending={false}
        isApprovePending={false}
        onClose={noop}
        onHistory={noop}
        onRefresh={noop}
        onExport={noop}
        onConfirmCheckedChange={noop}
        onRationaleChange={noop}
        onApproveProposal={noop}
        onDiscardProposal={noop}
      />,
    );

    expect(html).toContain('data-testid="batch-invalidation-alert"');
    expect(html).toContain('Cambiaste de empresa');
    expect(html).toContain('RUT');
  });

  it('renders ready state with revision/cutoff, retry state on transient error, and all-blocked state without proposal panel', () => {
    const items31 = makeSynthetic31Invoices();
    const snapshot31 = snapshotFromPreview(
      BatchPreviewSchema.parse({
        evaluatedAt: CUTOFF_C1,
        batchRevisionId: REV_31,
        exportable: true,
        readyCount: 31,
        readyTotalClp: 18_400_000,
        items: items31,
        blockedItems: [],
        proposedRevision: null,
      }),
    );

    // 1. Ready state with transient error -> keeps download enabled as "Reintentar descarga"
    const retryHtml = renderToStaticMarkup(
      <BatchReviewView
        isLoading={false}
        loadError={null}
        remaining={0}
        phase={{ kind: 'ready', snapshot: snapshot31 }}
        invalidationNotice={null}
        transientError={new ApiError({ status: 503, code: 'HTTP_503', message: 'timeout' })}
        isExportPending={false}
        isApprovePending={false}
        onClose={noop}
        onHistory={noop}
        onRefresh={noop}
        onExport={noop}
        onConfirmCheckedChange={noop}
        onRationaleChange={noop}
        onApproveProposal={noop}
        onDiscardProposal={noop}
      />,
    );
    expect(retryHtml).toContain(`data-revision-id="${REV_31}"`);
    expect(retryHtml).toContain('data-testid="batch-cutoff-time"');
    expect(retryHtml).toContain('31 facturas');
    expect(retryHtml).toContain('$18.400.000');
    expect(retryHtml).toContain('data-testid="batch-transient-error"');
    expect(retryHtml).toContain('Reintentar descarga');

    // 2. All-blocked state (proposedRevision === null): ZERO download, ZERO confirmation panel
    const allBlockedChange = buildBatchChangeSummary({
      beforeSnapshot: snapshot31,
      blockedItems: [
        { obligationId: items31[0]!.obligationId, folio: '8001', reason: 'BANK_STATEMENT_PARTIAL' },
      ],
      proposedRevision: null,
      cutoffAt: CUTOFF_C3,
    });
    const allBlockedHtml = renderToStaticMarkup(
      <BatchReviewView
        isLoading={false}
        loadError={null}
        remaining={0}
        phase={{
          kind: 'blocked',
          snapshot: snapshot31,
          change: allBlockedChange,
          proposalId: null,
          confirmChecked: false,
          rationale: '',
        }}
        invalidationNotice={null}
        transientError={null}
        isExportPending={false}
        isApprovePending={false}
        onClose={noop}
        onHistory={noop}
        onRefresh={noop}
        onExport={noop}
        onConfirmCheckedChange={noop}
        onRationaleChange={noop}
        onApproveProposal={noop}
        onDiscardProposal={noop}
      />,
    );
    expect(allBlockedHtml).not.toContain('data-testid="batch-export-button"');
    expect(allBlockedHtml).not.toContain('data-testid="batch-proposal-confirm-panel"');
    expect(allBlockedHtml).toContain('No existe una versión alternativa pagable');
    expect(allBlockedHtml).toContain('No se descargó nada.');
  });

  it('PR #90 regressions: displays "No se descargó nada", shows transientError during blocked approval, avoids stale-proposal loops, and uses fresh mount query keys on reopen', () => {
    const items31 = makeSynthetic31Invoices();
    const ids30 = items31.slice(0, 30).map((i) => i.obligationId);
    const snapshot31 = snapshotFromPreview(
      BatchPreviewSchema.parse({
        evaluatedAt: CUTOFF_C1,
        batchRevisionId: REV_31,
        exportable: true,
        readyCount: 31,
        readyTotalClp: 18_400_000,
        items: items31,
        blockedItems: [],
        proposedRevision: null,
      }),
    );

    // 1. Stale proposal loop prevention: exact batchRevisionId mismatch must NOT match old proposal by set-only
    const staleProposal = makeProposalRecord({
      id: PROPOSAL_ID_1,
      status: 'proposed',
      proposedBatchRevisionId: REV_30,
    });
    const refreshedLiveRev30 = `batch_${'9'.repeat(64)}` as BatchRevisionId;
    expect(
      findMatchingPendingProposal([staleProposal], {
        batchRevisionId: refreshedLiveRev30,
        obligationIds: ids30,
      }),
    ).toBeNull();
    expect(
      findStalePendingProposalForObligations([staleProposal], {
        liveBatchRevisionId: refreshedLiveRev30,
        obligationIds: ids30,
      })?.id,
    ).toBe(PROPOSAL_ID_1);
    // Exact live revision DOES match
    expect(
      findMatchingPendingProposal([staleProposal], {
        batchRevisionId: REV_30,
        obligationIds: ids30,
      })?.id,
    ).toBe(PROPOSAL_ID_1);

    // 2. Reopening BatchReview produces a distinct mount ID & React Query key (no stale cache reuse)
    const firstMountKey = buildBatchReviewQueryKey('tenant:entity', nextBatchReviewMountId(), 0);
    const secondMountKey = buildBatchReviewQueryKey('tenant:entity', nextBatchReviewMountId(), 0);
    expect(firstMountKey).not.toEqual(secondMountKey);

    // 3. Blocked approval phase visibly renders transientError (e.g. HTTP 503) AND "No se descargó nada."
    const change = buildBatchChangeSummary({
      beforeSnapshot: snapshot31,
      blockedItems: staleProposal.blockingCauses,
      proposedRevision: proposalRecordToReplacementProposal(staleProposal),
      cutoffAt: CUTOFF_C3,
    });
    const blockedWithApprovalErrorHtml = renderToStaticMarkup(
      <BatchReviewView
        isLoading={false}
        loadError={null}
        remaining={0}
        phase={{
          kind: 'blocked',
          snapshot: snapshot31,
          change,
          proposalId: PROPOSAL_ID_1,
          confirmChecked: true,
          rationale: 'Aprobacion de 30 facturas',
        }}
        invalidationNotice={null}
        transientError={new ApiError({ status: 503, code: 'HTTP_503', message: 'timeout' })}
        isExportPending={false}
        isApprovePending={false}
        onClose={noop}
        onHistory={noop}
        onRefresh={noop}
        onExport={noop}
        onConfirmCheckedChange={noop}
        onRationaleChange={noop}
        onApproveProposal={noop}
        onDiscardProposal={noop}
      />,
    );
    expect(blockedWithApprovalErrorHtml).toContain('No se descargó nada.');
    expect(blockedWithApprovalErrorHtml).toContain('data-testid="batch-transient-error"');
    expect(blockedWithApprovalErrorHtml).toContain('Algo salió mal');

    // 4. Stale superseded proposal hint renders in ready state without trapping the user
    const readyStaleHintHtml = renderToStaticMarkup(
      <BatchReviewView
        isLoading={false}
        loadError={null}
        remaining={0}
        phase={{ kind: 'ready', snapshot: snapshot31, staleSupersededHint: true }}
        invalidationNotice={null}
        transientError={null}
        isExportPending={false}
        isApprovePending={false}
        onClose={noop}
        onHistory={noop}
        onRefresh={noop}
        onExport={noop}
        onConfirmCheckedChange={noop}
        onRationaleChange={noop}
        onApproveProposal={noop}
        onDiscardProposal={noop}
      />,
    );
    expect(readyStaleHintHtml).toContain('data-testid="batch-stale-proposal-hint"');
    expect(readyStaleHintHtml).toContain('data-testid="batch-export-button"');
  });

  it('retrieves a required pending proposal beyond the latest 50 records by ID and rejects stale/superseded responses (PR #90 P2)', async () => {
    const olderPending = makeProposalRecord({
      id: PROPOSAL_ID_1,
      status: 'proposed',
      proposedBatchRevisionId: REV_30,
    });
    const newer50History = Array.from({ length: 50 }, (_, idx) =>
      makeProposalRecord({
        id: makeUuid(7000 + idx),
        status: idx % 2 === 0 ? 'approved' : 'superseded',
        proposedBatchRevisionId: REV_29,
      }),
    );

    // Even when the latest 50 proposals omit `olderPending`, direct lookup by ID resolves it!
    expect(
      findMatchingPendingProposal(newer50History, {
        proposalId: PROPOSAL_ID_1,
        batchRevisionId: REV_30,
      }),
    ).toBeNull();

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(olderPending), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ...olderPending, status: 'superseded' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ...olderPending, proposedBatchRevisionId: REV_29 }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const resolved = await resolveRequiredPendingProposal({
      proposalId: PROPOSAL_ID_1,
      expectedBatchRevisionId: REV_30,
      fetchById: fetchBatchProposal,
    });
    expect(resolved?.id).toBe(PROPOSAL_ID_1);
    expect(resolved?.proposedBatchRevisionId).toBe(REV_30);
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      `/api/payment-batches/proposals/${PROPOSAL_ID_1}`,
      expect.objectContaining({ credentials: 'include' }),
    );

    // Superseded or revision-mismatched proposals are rejected fail-closed (return null)
    expect(
      await resolveRequiredPendingProposal({
        proposalId: PROPOSAL_ID_1,
        expectedBatchRevisionId: REV_30,
        fetchById: fetchBatchProposal,
      }),
    ).toBeNull();
    expect(
      await resolveRequiredPendingProposal({
        proposalId: PROPOSAL_ID_1,
        expectedBatchRevisionId: REV_30,
        fetchById: fetchBatchProposal,
      }),
    ).toBeNull();
  });
});
