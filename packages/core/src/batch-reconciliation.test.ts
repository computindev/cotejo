import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  classifyBankMovementKind,
  computeEffectiveAllocationTotals,
  evaluateBatchReconciliationDossiers,
  matchStatementMovementsToBatchesAndObligations,
  selectEffectiveAllocations,
  type ExportedBatchForReconciliation,
  type PersistedAllocationRecord,
  type StatementMovementRecord,
  type StatementScopeSnapshot,
} from './batch-reconciliation.js';
import type { CreditNoteAdjustment } from './reconcile-payments.js';
import type { Obligation } from './types.js';

const T0 = new Date('2026-06-01T10:00:00Z');
const T1 = new Date('2026-06-02T12:00:00Z');
const T2 = new Date('2026-06-03T15:00:00Z');
const T3 = new Date('2026-06-04T18:00:00Z');
const VALID_FUTURE = new Date('2026-06-10T00:00:00Z');
const EXPIRED_PAST = new Date('2026-06-02T00:00:00Z');

function makeObligation(overrides: Partial<Obligation> & { id: string; folio: string }): Obligation {
  return {
    issuerRut: '76111222-8',
    documentType: 'dte_33',
    amountClp: 500_000,
    issuedAt: T0,
    effectiveAt: T0,
    recordedAt: T0,
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<StatementScopeSnapshot> = {}): StatementScopeSnapshot {
  return {
    id: 'snap-1',
    accountKey: 'cta-clp-01',
    currency: 'CLP',
    status: 'complete',
    windowStart: T0,
    windowEnd: T3,
    effectiveAt: T2,
    validUntil: VALID_FUTURE,
    recordedAt: T2,
    ...overrides,
  };
}

function makeMovement(
  overrides: Partial<StatementMovementRecord> & { id: string; amountClp: number },
): StatementMovementRecord {
  const direction = overrides.direction ?? 'outflow';
  const description = overrides.description ?? 'Transferencia proveedor';
  return {
    sourceSnapshotId: 'snap-1',
    accountKey: 'cta-clp-01',
    currency: 'CLP',
    fitId: overrides.id,
    dedupKey: `fitId:${overrides.id}`,
    direction,
    movementKind:
      overrides.movementKind ?? classifyBankMovementKind({ direction, description }),
    postedAt: T2,
    counterpartyRut: '76111222-8',
    counterpartyName: 'Proveedor Sintetico SpA',
    description,
    referenceFolio: null,
    recordedAt: T2,
    ...overrides,
  };
}

function toPersisted(
  proposals: ReturnType<typeof matchStatementMovementsToBatchesAndObligations>,
  recordedAt = T2,
): PersistedAllocationRecord[] {
  return proposals.map((p, idx) => ({
    id: `alloc-${idx + 1}`,
    movementId: p.movementId,
    obligationId: p.obligationId,
    batchId: p.batchId,
    allocationKind: p.allocationKind,
    matchRule: p.matchRule,
    allocatedAmountClp: p.allocatedAmountClp,
    candidateObligationIds: p.candidateObligationIds,
    ambiguityReason: p.ambiguityReason,
    resolutionType: null,
    causeCode: p.causeCode,
    rationale: null,
    actorId: 'system',
    supersedesAllocationId: null,
    recordedAt,
  }));
}

describe('batch-reconciliation domain engine (Issue #21)', () => {
  it('distinguishes missing_evidence vs unknown: missing movement in an incomplete/partial/expired/out-of-window statement NEVER proves rejection', () => {
    const obl = makeObligation({ id: 'obl-1', folio: '1001', amountClp: 500_000 });
    const batch: ExportedBatchForReconciliation = {
      batchId: 'batch-1',
      totalAmountClp: 500_000,
      recordedAt: T1,
      currency: 'CLP',
      items: [{ obligationId: 'obl-1', netAmountClp: 500_000 }],
    };

    // 1. Partial statement with no movement -> missing_evidence (NEVER confirmed_rejected!)
    const partialRes = evaluateBatchReconciliationDossiers({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [batch],
      snapshots: [makeSnapshot({ status: 'partial' })],
      movements: [],
      allocations: [],
      evaluatedAt: T2,
    });
    expect(partialRes.dossiers[0]!.status).toBe('missing_evidence');
    expect(partialRes.dossiers[0]!.reasonCode).toBe('BANK_STATEMENT_INCOMPLETE');
    expect(partialRes.dossiers[0]!.mayRepeatPayment).toBe(false);
    expect(partialRes.dossiers[0]!.paymentInstructionsEmitted).toBe(0);

    // 2. Expired statement -> missing_evidence
    const expiredRes = evaluateBatchReconciliationDossiers({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [batch],
      snapshots: [makeSnapshot({ status: 'complete', validUntil: EXPIRED_PAST })],
      movements: [],
      allocations: [],
      evaluatedAt: T2,
    });
    expect(expiredRes.dossiers[0]!.status).toBe('missing_evidence');
    expect(expiredRes.dossiers[0]!.reasonCode).toBe('BANK_STATEMENT_EXPIRED');
    expect(expiredRes.dossiers[0]!.mayRepeatPayment).toBe(false);

    // 3. Complete statement whose window ends BEFORE batch date -> missing_evidence
    const outOfWindowRes = evaluateBatchReconciliationDossiers({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [batch],
      snapshots: [makeSnapshot({ status: 'complete', windowStart: T0, windowEnd: T0 })],
      movements: [],
      allocations: [],
      evaluatedAt: T2,
    });
    expect(outOfWindowRes.dossiers[0]!.status).toBe('missing_evidence');
    expect(outOfWindowRes.dossiers[0]!.reasonCode).toBe('BANK_STATEMENT_DOES_NOT_COVER_BATCH_DATE');
    expect(outOfWindowRes.dossiers[0]!.mayRepeatPayment).toBe(false);

    // 4. Complete, fresh statement covering batch date with NO movement & NO rejection -> unknown (still blocks repeat!)
    const completeMissingRes = evaluateBatchReconciliationDossiers({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [batch],
      snapshots: [makeSnapshot({ status: 'complete', windowStart: T0, windowEnd: T3 })],
      movements: [],
      allocations: [],
      evaluatedAt: T2,
    });
    expect(completeMissingRes.dossiers[0]!.status).toBe('unknown');
    expect(completeMissingRes.dossiers[0]!.reasonCode).toBe('EXPORTED_BATCH_OUTCOME_UNCONFIRMED');
    expect(completeMissingRes.dossiers[0]!.mayRepeatPayment).toBe(false);
    expect(completeMissingRes.controlTotalsByAccount[0]!.differenceExportedVsNetObservedClp).toBe(
      500_000,
    );
    expect(completeMissingRes.controlTotalsByAccount[0]!.paymentInstructionsEmitted).toBe(0);
  });

  it('matches grouped batch payments, multiple partial installments (varios abonos), and net payable after credit notes', () => {
    const oblA = makeObligation({ id: 'obl-a', folio: '2001', issuerRut: '76111222-8', amountClp: 300_000 });
    const oblB = makeObligation({ id: 'obl-b', folio: '2002', issuerRut: '77111222-6', amountClp: 200_000 });
    const oblC = makeObligation({ id: 'obl-c', folio: '2003', issuerRut: '55555555-5', amountClp: 1_000_000 });
    const cnC: CreditNoteAdjustment = {
      id: 'cn-c',
      obligationId: 'obl-c',
      folio: '6101',
      issuerRut: '55555555-5',
      amountClp: 200_000, // net payable = 800_000
      issuedAt: T0,
      effectiveAt: T0,
      recordedAt: T0,
    };
    const groupedBatch: ExportedBatchForReconciliation = {
      batchId: 'batch-grouped',
      totalAmountClp: 500_000,
      recordedAt: T1,
      currency: 'CLP',
      items: [
        { obligationId: 'obl-a', netAmountClp: 300_000 },
        { obligationId: 'obl-b', netAmountClp: 200_000 },
      ],
    };

    const movGrouped = makeMovement({
      id: 'mov-grouped',
      amountClp: 500_000,
      counterpartyRut: null,
      description: 'Pago nomina agrupada lote semanal',
    });
    const movAbono1 = makeMovement({
      id: 'mov-abono-1',
      amountClp: 300_000,
      counterpartyRut: '55555555-5',
      referenceFolio: '2003',
      description: 'Abono 1 Factura 2003',
      postedAt: T2,
    });
    const movAbono2 = makeMovement({
      id: 'mov-abono-2',
      amountClp: 500_000,
      counterpartyRut: '55555555-5',
      referenceFolio: '2003',
      description: 'Abono 2 saldo Factura 2003',
      postedAt: T3,
    });

    const proposals1 = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB, oblC],
      creditNotes: [cnC],
      exportedBatches: [groupedBatch],
      existingAllocations: [],
      newMovements: [movGrouped, movAbono1],
    });
    const allocs1 = toPersisted(proposals1, T2);
    const midState = evaluateBatchReconciliationDossiers({
      obligations: [oblA, oblB, oblC],
      creditNotes: [cnC],
      exportedBatches: [groupedBatch],
      snapshots: [makeSnapshot()],
      movements: [movGrouped, movAbono1],
      allocations: allocs1,
      evaluatedAt: T2,
    });

    const byIdMid = new Map(midState.dossiers.map((d) => [d.obligationId, d]));
    expect(byIdMid.get('obl-a')!.status).toBe('paid');
    expect(byIdMid.get('obl-a')!.remainingBalanceClp).toBe(0);
    expect(byIdMid.get('obl-b')!.status).toBe('paid');
    expect(byIdMid.get('obl-b')!.remainingBalanceClp).toBe(0);
    expect(byIdMid.get('obl-c')!.status).toBe('partially_paid');
    expect(byIdMid.get('obl-c')!.netPayableClp).toBe(800_000);
    expect(byIdMid.get('obl-c')!.netPaidClp).toBe(300_000);
    expect(byIdMid.get('obl-c')!.remainingBalanceClp).toBe(500_000);
    expect(byIdMid.get('obl-c')!.mayRepeatPayment).toBe(false);

    // Second installment settles remaining 500_000 of obl-c -> paid via multiple installments
    const proposals2 = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB, oblC],
      creditNotes: [cnC],
      exportedBatches: [groupedBatch],
      existingAllocations: allocs1,
      newMovements: [movAbono2],
    });
    const allAllocs = [...allocs1, ...toPersisted(proposals2, T3).map((a) => ({ ...a, id: `p2-${a.id}` }))];
    const finalState = evaluateBatchReconciliationDossiers({
      obligations: [oblA, oblB, oblC],
      creditNotes: [cnC],
      exportedBatches: [groupedBatch],
      snapshots: [makeSnapshot()],
      movements: [movGrouped, movAbono1, movAbono2],
      allocations: allAllocs,
      evaluatedAt: T3,
    });

    const oblCFinal = finalState.dossiers.find((d) => d.obligationId === 'obl-c')!;
    expect(oblCFinal.status).toBe('paid');
    expect(oblCFinal.reasonCode).toBe('PAID_VIA_MULTIPLE_INSTALLMENTS');
    expect(oblCFinal.remainingBalanceClp).toBe(0);
    expect(oblCFinal.linkedPaymentMovementIds).toEqual(['mov-abono-1', 'mov-abono-2']);
  });

  it('tracks refunds/returns and explicit bank rejections without overwriting payment history, enabling mayRepeatPayment ONLY on confirmed_rejected', () => {
    const obl = makeObligation({ id: 'obl-ret', folio: '3001', amountClp: 450_000 });
    const batch: ExportedBatchForReconciliation = {
      batchId: 'batch-ret',
      totalAmountClp: 450_000,
      recordedAt: T1,
      currency: 'CLP',
      items: [{ obligationId: 'obl-ret', netAmountClp: 450_000 }],
    };

    const movPay = makeMovement({
      id: 'mov-pay',
      amountClp: 450_000,
      referenceFolio: '3001',
      description: 'TEF Factura 3001',
      postedAt: T2,
    });
    const movReturn = makeMovement({
      id: 'mov-return',
      direction: 'inflow',
      amountClp: 450_000,
      referenceFolio: '3001',
      description: 'Devolucion por rechazo cuenta destino cerrada Factura 3001',
      postedAt: T3,
    });
    expect(movReturn.movementKind).toBe('bank_rejection_notice');

    const proposals = matchStatementMovementsToBatchesAndObligations({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [batch],
      existingAllocations: [],
      newMovements: [movPay, movReturn],
    });
    const allocs = toPersisted(proposals, T3);

    const res = evaluateBatchReconciliationDossiers({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [batch],
      snapshots: [makeSnapshot()],
      movements: [movPay, movReturn],
      allocations: allocs,
      evaluatedAt: T3,
    });

    const dossier = res.dossiers[0]!;
    expect(dossier.status).toBe('confirmed_rejected');
    expect(dossier.mayRepeatPayment).toBe(true);
    expect(dossier.grossPaidClp).toBe(450_000);
    expect(dossier.refundedClp).toBe(450_000);
    expect(dossier.netPaidClp).toBe(0);
    expect(dossier.remainingBalanceClp).toBe(450_000);
    expect(dossier.linkedPaymentMovementIds).toEqual(['mov-pay']);
    expect(dossier.confirmedRejectionMovementIds).toEqual(['mov-return']);
    expect(dossier.allocationHistory).toHaveLength(2); // payment + rejection both preserved!
    expect(dossier.paymentInstructionsEmitted).toBe(0);

    const totals = res.controlTotalsByAccount[0]!;
    expect(totals.statementOutflowsTotalClp).toBe(450_000);
    expect(totals.statementRefundsInflowsTotalClp).toBe(450_000);
    expect(totals.netStatementOutflowsTotalClp).toBe(0);
    expect(totals.differenceExportedVsNetObservedClp).toBe(450_000);
    expect(totals.pendingBalanceClp).toBe(450_000);
  });

  it('routes ambiguous outflows (same amount + same supplier) to ambiguous_hold, blocks repetition, and resolves cleanly via human_resolution preserving history', () => {
    const obl1 = makeObligation({ id: 'obl-amb-1', folio: '4001', amountClp: 250_000 });
    const obl2 = makeObligation({ id: 'obl-amb-2', folio: '4002', amountClp: 250_000 });

    const movAmb = makeMovement({
      id: 'mov-amb',
      amountClp: 250_000,
      counterpartyRut: '76111222-8',
      description: 'Transferencia proveedor sin folio',
    });

    const proposals = matchStatementMovementsToBatchesAndObligations({
      obligations: [obl1, obl2],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: [],
      newMovements: [movAmb],
    });
    expect(proposals).toHaveLength(1);
    expect(proposals[0]!.allocationKind).toBe('ambiguous_hold');
    expect(proposals[0]!.ambiguityReason).toBe('MULTIPLE_OBLIGATIONS_MATCH_AMOUNT_AND_RUT');
    expect(proposals[0]!.candidateObligationIds).toEqual(['obl-amb-1', 'obl-amb-2']);

    const holdAlloc = toPersisted(proposals, T2);
    const beforeResolution = evaluateBatchReconciliationDossiers({
      obligations: [obl1, obl2],
      creditNotes: [],
      exportedBatches: [],
      snapshots: [makeSnapshot()],
      movements: [movAmb],
      allocations: holdAlloc,
      evaluatedAt: T2,
    });

    expect(beforeResolution.unresolvedAmbiguities).toHaveLength(1);
    for (const d of beforeResolution.dossiers) {
      expect(d.status).toBe('unknown');
      expect(d.mayRepeatPayment).toBe(false);
      expect(d.unresolvedAmbiguityIds).toEqual(['alloc-1']);
    }

    // Human resolves ambiguity assigning movement to obl-amb-1 with explicit cause & rationale
    const humanAlloc: PersistedAllocationRecord = {
      id: 'alloc-human-1',
      movementId: 'mov-amb',
      obligationId: 'obl-amb-1',
      batchId: null,
      allocationKind: 'human_resolution',
      matchRule: 'human_assigned',
      allocatedAmountClp: 250_000,
      candidateObligationIds: ['obl-amb-1'],
      ambiguityReason: null,
      resolutionType: 'assign_obligations',
      causeCode: 'SUPPLIER_CONFIRMATION_EMAIL',
      rationale: 'Comprobante bancario confirmado con proveedor corresponde a factura 4001',
      actorId: 'cfo@empresa.cl',
      supersedesAllocationId: 'alloc-1',
      recordedAt: T3,
    };

    const afterResolution = evaluateBatchReconciliationDossiers({
      obligations: [obl1, obl2],
      creditNotes: [],
      exportedBatches: [],
      snapshots: [makeSnapshot()],
      movements: [movAmb],
      allocations: [...holdAlloc, humanAlloc],
      evaluatedAt: T3,
    });

    expect(afterResolution.unresolvedAmbiguities).toHaveLength(0);
    const d1 = afterResolution.dossiers.find((d) => d.obligationId === 'obl-amb-1')!;
    const d2 = afterResolution.dossiers.find((d) => d.obligationId === 'obl-amb-2')!;
    expect(d1.status).toBe('paid');
    expect(d1.remainingBalanceClp).toBe(0);
    expect(d2.unresolvedAmbiguityIds).toEqual([]);
    expect(d2.remainingBalanceClp).toBe(250_000);
    expect(afterResolution.controlTotalsByAccount[0]!.allocatedPaymentsClp).toBe(250_000);
    expect(afterResolution.controlTotalsByAccount[0]!.unallocatedOutflowsClp).toBe(0);
    expect(afterResolution.controlTotalsByAccount[0]!.paymentInstructionsEmitted).toBe(0);
  });

  it('keeps multi-account and multi-currency control sums separated and never matches USD movements against CLP invoices', () => {
    const oblClp = makeObligation({ id: 'obl-clp', folio: '5001', amountClp: 1000 });
    const movUsd = makeMovement({
      id: 'mov-usd',
      sourceSnapshotId: 'snap-usd',
      accountKey: 'cta-usd-02',
      currency: 'USD',
      amountClp: 1000, // numeric amount matches 1000 CLP, MUST NOT auto-match!
      referenceFolio: '5001',
      counterpartyRut: '76111222-8',
      description: 'Wire USD Factura 5001',
    });

    const proposals = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblClp],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: [],
      newMovements: [movUsd],
    });
    expect(proposals).toHaveLength(0);

    const evaluated = evaluateBatchReconciliationDossiers({
      obligations: [oblClp],
      creditNotes: [],
      exportedBatches: [],
      snapshots: [
        makeSnapshot({ id: 'snap-clp', accountKey: 'cta-clp-01', currency: 'CLP', status: 'complete' }),
        makeSnapshot({ id: 'snap-usd', accountKey: 'cta-usd-02', currency: 'USD', status: 'partial' }),
      ],
      movements: [movUsd],
      allocations: [],
      evaluatedAt: T2,
    });

    // Partial USD snapshot MUST NOT taint CLP snapshot coverage
    expect(evaluated.controlTotalsByAccount).toHaveLength(2);
    const clpTotals = evaluated.controlTotalsByAccount.find((t) => t.currency === 'CLP')!;
    const usdTotals = evaluated.controlTotalsByAccount.find((t) => t.currency === 'USD')!;
    expect(clpTotals.accountKey).toBe('cta-clp-01');
    expect(clpTotals.statementStatus).toBe('complete');
    expect(clpTotals.pendingBalanceClp).toBe(1000);
    expect(clpTotals.statementOutflowsTotalClp).toBe(0);

    expect(usdTotals.accountKey).toBe('cta-usd-02');
    expect(usdTotals.statementStatus).toBe('partial');
    expect(usdTotals.statementOutflowsTotalClp).toBe(1000);
    expect(usdTotals.unallocatedOutflowsClp).toBe(1000);
    expect(usdTotals.pendingBalanceClp).toBe(0);
    expect(usdTotals.paymentInstructionsEmitted).toBe(0);
  });

  it('scopes rejection evidence to the latest exported attempt so a re-exported retry cannot repeat again without new bank outcome', () => {
    const obl = makeObligation({ id: 'obl-retry', folio: '6001', amountClp: 450_000 });
    const batch1: ExportedBatchForReconciliation = {
      batchId: 'batch-attempt-1',
      totalAmountClp: 450_000,
      recordedAt: T1,
      currency: 'CLP',
      items: [{ obligationId: 'obl-retry', netAmountClp: 450_000 }],
    };
    const batch2: ExportedBatchForReconciliation = {
      batchId: 'batch-attempt-2',
      totalAmountClp: 450_000,
      recordedAt: T3, // re-exported AFTER rejection of batch 1 at T2
      currency: 'CLP',
      items: [{ obligationId: 'obl-retry', netAmountClp: 450_000 }],
    };

    const movPay1 = makeMovement({
      id: 'mov-pay-1',
      amountClp: 450_000,
      referenceFolio: '6001',
      description: 'TEF Factura 6001',
      postedAt: T2,
      recordedAt: T2,
    });
    const movRej1 = makeMovement({
      id: 'mov-rej-1',
      direction: 'inflow',
      amountClp: 450_000,
      referenceFolio: '6001',
      description: 'Devolucion por rechazo Factura 6001',
      postedAt: T2,
      recordedAt: T2,
    });

    const props1 = matchStatementMovementsToBatchesAndObligations({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [batch1],
      existingAllocations: [],
      newMovements: [movPay1, movRej1],
    });
    const allocs1 = toPersisted(props1, T2);

    // Before retry batch 2: confirmed_rejected, mayRepeatPayment === true
    const beforeRetry = evaluateBatchReconciliationDossiers({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [batch1],
      snapshots: [makeSnapshot({ windowStart: T0, windowEnd: T2, recordedAt: T2 })],
      movements: [movPay1, movRej1],
      allocations: allocs1,
      evaluatedAt: T2,
    });
    expect(beforeRetry.dossiers[0]!.status).toBe('confirmed_rejected');
    expect(beforeRetry.dossiers[0]!.mayRepeatPayment).toBe(true);

    // After retry batch 2 exported at T3 (statement only covers through T2):
    // old rejection from T2 MUST NOT keep confirmed_rejected / mayRepeatPayment = true!
    const afterRetryBeforeNewStatement = evaluateBatchReconciliationDossiers({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [batch1, batch2],
      snapshots: [makeSnapshot({ windowStart: T0, windowEnd: T2, recordedAt: T2 })],
      movements: [movPay1, movRej1],
      allocations: allocs1,
      evaluatedAt: T3,
    });
    expect(afterRetryBeforeNewStatement.dossiers[0]!.status).toBe('missing_evidence');
    expect(afterRetryBeforeNewStatement.dossiers[0]!.reasonCode).toBe(
      'BANK_STATEMENT_DOES_NOT_COVER_BATCH_DATE',
    );
    expect(afterRetryBeforeNewStatement.dossiers[0]!.mayRepeatPayment).toBe(false);

    // Even with a fresh complete statement covering T3 with no new movement -> unknown (blocks repeat!)
    const afterRetryCompleteNoMovement = evaluateBatchReconciliationDossiers({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [batch1, batch2],
      snapshots: [makeSnapshot({ id: 'snap-2', windowStart: T0, windowEnd: T3, recordedAt: T3 })],
      movements: [movPay1, movRej1],
      allocations: allocs1,
      evaluatedAt: T3,
    });
    expect(afterRetryCompleteNoMovement.dossiers[0]!.status).toBe('unknown');
    expect(afterRetryCompleteNoMovement.dossiers[0]!.reasonCode).toBe(
      'EXPORTED_BATCH_OUTCOME_UNCONFIRMED',
    );
    expect(afterRetryCompleteNoMovement.dossiers[0]!.mayRepeatPayment).toBe(false);
  });

  it('honors counterparty RUT before grouped-batch total matching and requires batch evidence for unattributed outflows', () => {
    const oblA = makeObligation({ id: 'obl-a', folio: '7001', issuerRut: '76111222-8', amountClp: 40_000 });
    const oblB = makeObligation({ id: 'obl-b', folio: '7002', issuerRut: '77111222-6', amountClp: 60_000 });
    const oblC = makeObligation({ id: 'obl-c', folio: '7003', issuerRut: '55555555-5', amountClp: 100_000 });
    const batchAB: ExportedBatchForReconciliation = {
      batchId: 'batch-ab',
      totalAmountClp: 100_000,
      recordedAt: T1,
      currency: 'CLP',
      items: [
        { obligationId: 'obl-a', netAmountClp: 40_000 },
        { obligationId: 'obl-b', netAmountClp: 60_000 },
      ],
    };

    // Outflow explicitly names supplier C (55555555-5) for 100,000 CLP -> MUST match oblC, NEVER batchAB!
    const movC = makeMovement({
      id: 'mov-c',
      amountClp: 100_000,
      counterpartyRut: '55555555-5',
      description: 'Transferencia proveedor Gamma',
    });
    const propsC = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB, oblC],
      creditNotes: [],
      exportedBatches: [batchAB],
      existingAllocations: [],
      newMovements: [movC],
    });
    expect(propsC).toHaveLength(1);
    expect(propsC[0]!.allocationKind).toBe('payment_match');
    expect(propsC[0]!.obligationId).toBe('obl-c');
    expect(propsC[0]!.matchRule).toBe('unique_exact_net_amount_and_rut');

    // Plain unattributed outflow (no RUT, no grouped/nomina wording) matching batch total -> ambiguous_hold!
    const movPlain = makeMovement({
      id: 'mov-plain',
      amountClp: 100_000,
      counterpartyRut: null,
      description: 'Cargo transferencia electronica',
    });
    const propsPlain = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB, oblC],
      creditNotes: [],
      exportedBatches: [batchAB],
      existingAllocations: [],
      newMovements: [movPlain],
    });
    expect(propsPlain).toHaveLength(1);
    expect(propsPlain[0]!.allocationKind).toBe('ambiguous_hold');
    expect(propsPlain[0]!.ambiguityReason).toBe('UNATTRIBUTED_OUTFLOW_CANDIDATE_BATCH');
  });

  it('routes truncated supplier subset searches (>12 eligible open invoices) to ambiguous_hold instead of asserting uniqueness', () => {
    // 14 open invoices for the same supplier:
    // First 12 include 40,000 + 60,000 = 100,000; items 13 & 14 are 30,000 + 70,000 = 100,000!
    const amounts = [
      40_000, 60_000, 11_000, 12_000, 13_000, 14_000, 15_000, 16_000, 17_000, 18_000, 19_000,
      21_000, 30_000, 70_000,
    ];
    const obligations = amounts.map((amountClp, i) =>
      makeObligation({
        id: `obl-sup-${String(i + 1).padStart(2, '0')}`,
        folio: String(8001 + i),
        issuerRut: '76111222-8',
        amountClp,
      }),
    );

    const movGrouped = makeMovement({
      id: 'mov-sup-trunc',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Pago facturas varias proveedor',
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations,
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: [],
      newMovements: [movGrouped],
    });

    expect(props).toHaveLength(1);
    expect(props[0]!.allocationKind).toBe('ambiguous_hold');
    expect(props[0]!.ambiguityReason).toBe('MULTIPLE_SUPPLIER_SUBSETS_MATCH_GROUPED_AMOUNT');
    expect(props[0]!.causeCode).toBe('SUPPLIER_SUBSET_SEARCH_TRUNCATED_REQUIRES_HUMAN_REVIEW');
    expect(props[0]!.candidateObligationIds).toHaveLength(14);
  });

  it('rejects conflicting explicit folios instead of falling back to amount-only or supplier-subset matching', () => {
    const obl1 = makeObligation({ id: 'obl-f1', folio: '1', issuerRut: '76111222-8', amountClp: 100_000 });
    const obl2 = makeObligation({ id: 'obl-f2', folio: '2', issuerRut: '76111222-8', amountClp: 60_000 });
    const obl3 = makeObligation({ id: 'obl-f3', folio: '3', issuerRut: '76111222-8', amountClp: 40_000 });

    // Transfer explicitly names folio 999 for 100,000 CLP -> MUST NOT match obl1 (100k) nor {obl2, obl3} (60k+40k)!
    const movConflict = makeMovement({
      id: 'mov-folio-999',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '999',
      description: 'TEF Factura 999',
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [obl1, obl2, obl3],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: [],
      newMovements: [movConflict],
    });
    expect(props).toHaveLength(1);
    expect(props[0]!.allocationKind).toBe('ambiguous_hold');
    expect(props[0]!.ambiguityReason).toBe('EXPLICIT_FOLIO_NOT_FOUND');
    expect(props[0]!.obligationId).toBeNull();
  });

  it('never subtracts a no-debit rejection notice of an earlier attempt from a later successful retry payment', () => {
    const obl = makeObligation({ id: 'obl-nodebit-rej', folio: '9501', amountClp: 100_000 });
    const batch1: ExportedBatchForReconciliation = {
      batchId: 'batch-no-debit-1',
      totalAmountClp: 100_000,
      recordedAt: T0,
      currency: 'CLP',
      items: [{ obligationId: 'obl-nodebit-rej', netAmountClp: 100_000 }],
    };
    const batch2: ExportedBatchForReconciliation = {
      batchId: 'batch-retry-2',
      totalAmountClp: 100_000,
      recordedAt: T2,
      currency: 'CLP',
      items: [{ obligationId: 'obl-nodebit-rej', netAmountClp: 100_000 }],
    };

    // Bank rejects batch 1 at T1 with NO debit observed, then succeeds on retry batch 2 at T3
    const rejNoticeAlloc: PersistedAllocationRecord = {
      id: 'alloc-rej-no-debit',
      movementId: 'mov-rej-notice',
      obligationId: 'obl-nodebit-rej',
      batchId: 'batch-no-debit-1',
      allocationKind: 'confirmed_rejection',
      matchRule: 'unique_confirmed_rejection',
      allocatedAmountClp: 100_000,
      candidateObligationIds: ['obl-nodebit-rej'],
      ambiguityReason: null,
      resolutionType: null,
      causeCode: 'BANK_REJECTION_CONFIRMED',
      rationale: null,
      actorId: 'system',
      supersedesAllocationId: null,
      recordedAt: T1,
    };
    const retryPayAlloc: PersistedAllocationRecord = {
      id: 'alloc-retry-pay',
      movementId: 'mov-retry-pay',
      obligationId: 'obl-nodebit-rej',
      batchId: 'batch-retry-2',
      allocationKind: 'payment_match',
      matchRule: 'unique_folio_and_rut',
      allocatedAmountClp: 100_000,
      candidateObligationIds: ['obl-nodebit-rej'],
      ambiguityReason: null,
      resolutionType: null,
      causeCode: 'MATCHED_BY_UNIQUE_FOLIO_AND_RUT',
      rationale: null,
      actorId: 'system',
      supersedesAllocationId: null,
      recordedAt: T3,
    };

    const res = evaluateBatchReconciliationDossiers({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [batch1, batch2],
      snapshots: [makeSnapshot({ windowStart: T0, windowEnd: T3, recordedAt: T3 })],
      movements: [
        makeMovement({
          id: 'mov-rej-notice',
          direction: 'inflow',
          movementKind: 'bank_rejection_notice',
          amountClp: 100_000,
          postedAt: T1,
          recordedAt: T1,
        }),
        makeMovement({
          id: 'mov-retry-pay',
          direction: 'outflow',
          movementKind: 'payment_outflow',
          amountClp: 100_000,
          postedAt: T3,
          recordedAt: T3,
        }),
      ],
      allocations: [rejNoticeAlloc, retryPayAlloc],
      evaluatedAt: T3,
    });

    const d = res.dossiers[0]!;
    expect(d.status).toBe('paid');
    expect(d.grossPaidClp).toBe(100_000);
    expect(d.refundedClp).toBe(0);
    expect(d.netPaidClp).toBe(100_000);
    expect(d.remainingBalanceClp).toBe(0);
  });

  it('recognizes an auto-matched batch-linked return following a human-assigned unbatched payment', () => {
    const obl = makeObligation({ id: 'obl-hum-ret', folio: '9601', amountClp: 100_000 });
    const batch1: ExportedBatchForReconciliation = {
      batchId: 'batch-hum-1',
      totalAmountClp: 100_000,
      recordedAt: T0,
      currency: 'CLP',
      items: [{ obligationId: 'obl-hum-ret', netAmountClp: 100_000 }],
    };

    const humanPayAlloc: PersistedAllocationRecord = {
      id: 'alloc-hum-pay',
      movementId: 'mov-hum-pay',
      obligationId: 'obl-hum-ret',
      batchId: null, // simulates unbatched human assignment
      allocationKind: 'human_resolution',
      matchRule: 'human_assigned',
      allocatedAmountClp: 100_000,
      candidateObligationIds: ['obl-hum-ret'],
      ambiguityReason: null,
      resolutionType: 'assign_obligations',
      causeCode: 'SUPPLIER_CONFIRMATION',
      rationale: 'Asignado manualmente',
      actorId: 'cfo@empresa.cl',
      supersedesAllocationId: null,
      recordedAt: T1,
    };
    const autoReturnAlloc: PersistedAllocationRecord = {
      id: 'alloc-auto-ret',
      movementId: 'mov-auto-ret',
      obligationId: 'obl-hum-ret',
      batchId: 'batch-hum-1', // auto-matched with exported batchId
      allocationKind: 'refund_return',
      matchRule: 'unique_refund_return_match',
      allocatedAmountClp: 100_000,
      candidateObligationIds: ['obl-hum-ret'],
      ambiguityReason: null,
      resolutionType: null,
      causeCode: 'BANK_REFUND_RETURN_MATCHED',
      rationale: null,
      actorId: 'system',
      supersedesAllocationId: null,
      recordedAt: T2,
    };

    const res = evaluateBatchReconciliationDossiers({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [batch1],
      snapshots: [makeSnapshot({ windowStart: T0, windowEnd: T2, recordedAt: T2 })],
      movements: [
        makeMovement({ id: 'mov-hum-pay', amountClp: 100_000, postedAt: T1, recordedAt: T1 }),
        makeMovement({
          id: 'mov-auto-ret',
          direction: 'inflow',
          movementKind: 'refund_or_return_inflow',
          amountClp: 100_000,
          postedAt: T2,
          recordedAt: T2,
        }),
      ],
      allocations: [humanPayAlloc, autoReturnAlloc],
      evaluatedAt: T2,
    });

    const d = res.dossiers[0]!;
    expect(d.status).toBe('confirmed_rejected');
    expect(d.grossPaidClp).toBe(100_000);
    expect(d.refundedClp).toBe(100_000);
    expect(d.netPaidClp).toBe(0);
    expect(d.remainingBalanceClp).toBe(100_000);
    expect(d.mayRepeatPayment).toBe(true);
  });

  it('holds ambiguous_hold when a single invoice and a grouped supplier subset both match the outflow amount (A=100 vs B=40+C=60)', () => {
    const oblA = makeObligation({ id: 'obl-sg-a', folio: '9701', issuerRut: '76111222-8', amountClp: 100_000 });
    const oblB = makeObligation({ id: 'obl-sg-b', folio: '9702', issuerRut: '76111222-8', amountClp: 40_000 });
    const oblC = makeObligation({ id: 'obl-sg-c', folio: '9703', issuerRut: '76111222-8', amountClp: 60_000 });

    const mov = makeMovement({
      id: 'mov-sg-100',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Transferencia proveedor sin folio',
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB, oblC],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: [],
      newMovements: [mov],
    });
    expect(props).toHaveLength(1);
    expect(props[0]!.allocationKind).toBe('ambiguous_hold');
    expect(props[0]!.ambiguityReason).toBe('MULTIPLE_SUPPLIER_SUBSETS_MATCH_GROUPED_AMOUNT');
    expect(props[0]!.candidateObligationIds).toEqual(['obl-sg-a', 'obl-sg-b', 'obl-sg-c']);
  });

  it('offsets historical debits imported AFTER their return statement using movement postedAt chronology', () => {
    const obl = makeObligation({ id: 'obl-ooo', folio: '9801', amountClp: 100_000 });
    const batch: ExportedBatchForReconciliation = {
      batchId: 'batch-ooo',
      totalAmountClp: 100_000,
      recordedAt: T0,
      currency: 'CLP',
      items: [{ obligationId: 'obl-ooo', netAmountClp: 100_000 }],
    };

    // Return posted at T2 was imported FIRST (recordedAt = T2);
    // Original debit posted at T1 was imported SECOND (recordedAt = T3 > T2)!
    const returnMov = makeMovement({
      id: 'mov-ooo-ret',
      direction: 'inflow',
      movementKind: 'refund_or_return_inflow',
      amountClp: 100_000,
      postedAt: T2,
      recordedAt: T2,
    });
    const debitMov = makeMovement({
      id: 'mov-ooo-pay',
      direction: 'outflow',
      movementKind: 'payment_outflow',
      amountClp: 100_000,
      postedAt: T1,
      recordedAt: T3,
    });

    const allocs: PersistedAllocationRecord[] = [
      {
        id: 'alloc-ooo-ret',
        movementId: 'mov-ooo-ret',
        obligationId: 'obl-ooo',
        batchId: 'batch-ooo',
        allocationKind: 'refund_return',
        matchRule: 'unique_refund_return_match',
        allocatedAmountClp: 100_000,
        candidateObligationIds: ['obl-ooo'],
        ambiguityReason: null,
        resolutionType: null,
        causeCode: 'BANK_REFUND_RETURN_MATCHED',
        rationale: null,
        actorId: 'system',
        supersedesAllocationId: null,
        recordedAt: T2,
      },
      {
        id: 'alloc-ooo-pay',
        movementId: 'mov-ooo-pay',
        obligationId: 'obl-ooo',
        batchId: 'batch-ooo',
        allocationKind: 'payment_match',
        matchRule: 'unique_folio_and_rut',
        allocatedAmountClp: 100_000,
        candidateObligationIds: ['obl-ooo'],
        ambiguityReason: null,
        resolutionType: null,
        causeCode: 'MATCHED_BY_UNIQUE_FOLIO_AND_RUT',
        rationale: null,
        actorId: 'system',
        supersedesAllocationId: null,
        recordedAt: T3,
      },
    ];

    const res = evaluateBatchReconciliationDossiers({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [batch],
      snapshots: [makeSnapshot({ windowStart: T0, windowEnd: T3, recordedAt: T3 })],
      movements: [returnMov, debitMov],
      allocations: allocs,
      evaluatedAt: T3,
    });

    const d = res.dossiers[0]!;
    expect(d.status).toBe('confirmed_rejected');
    expect(d.grossPaidClp).toBe(100_000);
    expect(d.refundedClp).toBe(100_000);
    expect(d.netPaidClp).toBe(0);
    expect(d.remainingBalanceClp).toBe(100_000);
    expect(d.mayRepeatPayment).toBe(true);
  });

  it('reconciles a grouped batch return inflow ("Devolucion nomina") by splitting the reversal across every item of the batch', () => {
    const oblA = makeObligation({ id: 'obl-gr-a', folio: '9901', issuerRut: '76111222-8', amountClp: 40_000 });
    const oblB = makeObligation({ id: 'obl-gr-b', folio: '9902', issuerRut: '77111222-6', amountClp: 60_000 });
    const batch: ExportedBatchForReconciliation = {
      batchId: 'batch-gr-ret',
      totalAmountClp: 100_000,
      recordedAt: T0,
      currency: 'CLP',
      items: [
        { obligationId: 'obl-gr-a', netAmountClp: 40_000 },
        { obligationId: 'obl-gr-b', netAmountClp: 60_000 },
      ],
    };

    const movPay = makeMovement({
      id: 'mov-gr-pay',
      amountClp: 100_000,
      counterpartyRut: null,
      description: 'Pago nomina agrupada lote 99',
      postedAt: T1,
      recordedAt: T1,
    });
    const movRet = makeMovement({
      id: 'mov-gr-ret',
      direction: 'inflow',
      amountClp: 100_000,
      counterpartyRut: null,
      description: 'Devolucion nomina lote 99',
      postedAt: T2,
      recordedAt: T2,
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [batch],
      existingAllocations: [],
      newMovements: [movPay, movRet],
    });
    const allocs = toPersisted(props, T2);
    const res = evaluateBatchReconciliationDossiers({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [batch],
      snapshots: [makeSnapshot({ windowStart: T0, windowEnd: T2, recordedAt: T2 })],
      movements: [movPay, movRet],
      allocations: allocs,
      evaluatedAt: T2,
    });

    for (const d of res.dossiers) {
      expect(d.status).toBe('confirmed_rejected');
      expect(d.netPaidClp).toBe(0);
      expect(d.mayRepeatPayment).toBe(true);
    }
    expect(res.dossiers.find((d) => d.obligationId === 'obl-gr-a')!.remainingBalanceClp).toBe(40_000);
    expect(res.dossiers.find((d) => d.obligationId === 'obl-gr-b')!.remainingBalanceClp).toBe(60_000);
  });

  it('holds ambiguous_hold when a supplier batch {A=40, B=60} competes with open supplier subset {C=30, D=70} for a 100-CLP outflow without folio', () => {
    const oblA = makeObligation({ id: 'obl-bs-a', folio: '9911', issuerRut: '76111222-8', amountClp: 40_000 });
    const oblB = makeObligation({ id: 'obl-bs-b', folio: '9912', issuerRut: '76111222-8', amountClp: 60_000 });
    const oblC = makeObligation({ id: 'obl-bs-c', folio: '9913', issuerRut: '76111222-8', amountClp: 30_000 });
    const oblD = makeObligation({ id: 'obl-bs-d', folio: '9914', issuerRut: '76111222-8', amountClp: 70_000 });
    const batchAB: ExportedBatchForReconciliation = {
      batchId: 'batch-bs-ab',
      totalAmountClp: 100_000,
      recordedAt: T0,
      currency: 'CLP',
      items: [
        { obligationId: 'obl-bs-a', netAmountClp: 40_000 },
        { obligationId: 'obl-bs-b', netAmountClp: 60_000 },
      ],
    };

    const mov = makeMovement({
      id: 'mov-bs-100',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Transferencia proveedor sin folio',
      postedAt: T1,
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB, oblC, oblD],
      creditNotes: [],
      exportedBatches: [batchAB],
      existingAllocations: [],
      newMovements: [mov],
    });
    expect(props).toHaveLength(1);
    expect(props[0]!.allocationKind).toBe('ambiguous_hold');
    expect(props[0]!.ambiguityReason).toBe('MULTIPLE_SUPPLIER_SUBSETS_MATCH_GROUPED_AMOUNT');
    expect(props[0]!.candidateObligationIds).toEqual([
      'obl-bs-a',
      'obl-bs-b',
      'obl-bs-c',
      'obl-bs-d',
    ]);
  });

  it('holds ambiguous_hold when a rejection inflow without folio matches BOTH a single exported 100-CLP invoice AND an exported 40+60 batch', () => {
    const oblA = makeObligation({ id: 'obl-cr-a', folio: '9921', issuerRut: '76111222-8', amountClp: 40_000 });
    const oblB = makeObligation({ id: 'obl-cr-b', folio: '9922', issuerRut: '76111222-8', amountClp: 60_000 });
    const oblC = makeObligation({ id: 'obl-cr-c', folio: '9923', issuerRut: '76111222-8', amountClp: 100_000 });
    const batchAB: ExportedBatchForReconciliation = {
      batchId: 'batch-cr-ab',
      totalAmountClp: 100_000,
      recordedAt: T0,
      currency: 'CLP',
      items: [
        { obligationId: 'obl-cr-a', netAmountClp: 40_000 },
        { obligationId: 'obl-cr-b', netAmountClp: 60_000 },
      ],
    };
    const batchC: ExportedBatchForReconciliation = {
      batchId: 'batch-cr-c',
      totalAmountClp: 100_000,
      recordedAt: T0,
      currency: 'CLP',
      items: [{ obligationId: 'obl-cr-c', netAmountClp: 100_000 }],
    };

    const movRej = makeMovement({
      id: 'mov-cr-rej',
      direction: 'inflow',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Rechazo nomina bancaria',
      postedAt: T1,
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB, oblC],
      creditNotes: [],
      exportedBatches: [batchAB, batchC],
      existingAllocations: [],
      newMovements: [movRej],
    });
    expect(props).toHaveLength(1);
    expect(props[0]!.allocationKind).toBe('ambiguous_hold');
    expect(props[0]!.ambiguityReason).toBe('MULTIPLE_OUTFLOWS_MATCH_REFUND');
    expect(props[0]!.candidateObligationIds).toEqual(['obl-cr-a', 'obl-cr-b', 'obl-cr-c']);

    const evaluated = evaluateBatchReconciliationDossiers({
      obligations: [oblA, oblB, oblC],
      creditNotes: [],
      exportedBatches: [batchAB, batchC],
      snapshots: [makeSnapshot({ windowStart: T0, windowEnd: T2, recordedAt: T2 })],
      movements: [movRej],
      allocations: toPersisted(props, T1),
      evaluatedAt: T2,
    });
    for (const d of evaluated.dossiers) {
      expect(d.status).toBe('unknown');
      expect(d.mayRepeatPayment).toBe(false);
    }
  });

  it('holds partial return inflows without folio (e.g. 40-CLP return on paid 100-CLP invoice) as ambiguous_hold instead of dropping them', () => {
    const obl = makeObligation({ id: 'obl-pr', folio: '9931', issuerRut: '76111222-8', amountClp: 100_000 });
    const movPay = makeMovement({
      id: 'mov-pr-pay',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9931',
      description: 'TEF Factura 9931',
      postedAt: T1,
      recordedAt: T1,
    });
    const movPartialRet = makeMovement({
      id: 'mov-pr-ret',
      direction: 'inflow',
      amountClp: 40_000,
      counterpartyRut: '76111222-8',
      description: 'Devolucion parcial proveedor sin folio',
      postedAt: T2,
      recordedAt: T2,
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: [],
      newMovements: [movPay, movPartialRet],
    });
    expect(props).toHaveLength(2);
    expect(props[1]!.allocationKind).toBe('ambiguous_hold');
    expect(props[1]!.causeCode).toBe('PARTIAL_REFUND_WITHOUT_FOLIO_REQUIRES_HUMAN_REVIEW');
    expect(props[1]!.candidateObligationIds).toEqual(['obl-pr']);

    const evaluated = evaluateBatchReconciliationDossiers({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [],
      snapshots: [makeSnapshot({ windowStart: T0, windowEnd: T2, recordedAt: T2 })],
      movements: [movPay, movPartialRet],
      allocations: toPersisted(props, T2),
      evaluatedAt: T2,
    });
    expect(evaluated.unresolvedAmbiguities).toHaveLength(1);
    expect(evaluated.dossiers[0]!.status).toBe('unknown');
    expect(evaluated.dossiers[0]!.mayRepeatPayment).toBe(false);
  });

  it('holds a second distinct bank outflow matching an already-paid grouped batch for duplicate-payment review', () => {
    const oblA = makeObligation({ id: 'obl-dg-a', folio: '9941', issuerRut: '76111222-8', amountClp: 40_000 });
    const oblB = makeObligation({ id: 'obl-dg-b', folio: '9942', issuerRut: '77111222-6', amountClp: 60_000 });
    const batch: ExportedBatchForReconciliation = {
      batchId: 'batch-dg-1',
      totalAmountClp: 100_000,
      recordedAt: T0,
      currency: 'CLP',
      items: [
        { obligationId: 'obl-dg-a', netAmountClp: 40_000 },
        { obligationId: 'obl-dg-b', netAmountClp: 60_000 },
      ],
    };

    const mov1 = makeMovement({
      id: 'mov-dg-1',
      fitId: 'OP-DG-1',
      amountClp: 100_000,
      counterpartyRut: null,
      description: 'Pago nomina lote 1',
      postedAt: T1,
      recordedAt: T1,
    });
    const mov2 = makeMovement({
      id: 'mov-dg-2',
      fitId: 'OP-DG-2',
      amountClp: 100_000,
      counterpartyRut: null,
      description: 'Pago nomina lote 1 duplicado',
      postedAt: T2,
      recordedAt: T2,
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [batch],
      existingAllocations: [],
      newMovements: [mov1, mov2],
    });
    expect(props).toHaveLength(3); // 2 grouped_payment_split for mov1 + 1 ambiguous_hold for mov2
    const holdProp = props.find((p) => p.movementId === 'mov-dg-2')!;
    expect(holdProp.allocationKind).toBe('ambiguous_hold');
    expect(holdProp.causeCode).toBe('POSSIBLE_DUPLICATE_GROUPED_BATCH_PAYMENT_REQUIRES_HUMAN_REVIEW');
    expect(holdProp.candidateObligationIds).toEqual(['obl-dg-a', 'obl-dg-b']);

    const evaluated = evaluateBatchReconciliationDossiers({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [batch],
      snapshots: [makeSnapshot({ windowStart: T0, windowEnd: T2, recordedAt: T2 })],
      movements: [mov1, mov2],
      allocations: toPersisted(props, T2),
      evaluatedAt: T2,
    });
    expect(evaluated.unresolvedAmbiguities).toHaveLength(1);
    for (const d of evaluated.dossiers) {
      expect(d.status).toBe('unknown');
      expect(d.mayRepeatPayment).toBe(false);
    }
  });

  it('links a historical rejection imported AFTER a newer retry batch to the original earlier attempt (not the retry)', () => {
    const june2 = new Date('2026-06-02T12:00:00Z');
    const june3 = new Date('2026-06-03T12:00:00Z');
    const june8 = new Date('2026-06-08T12:00:00Z');
    const june9 = new Date('2026-06-09T12:00:00Z');

    const obl = makeObligation({ id: 'obl-hist-rej', folio: '9951', amountClp: 100_000 });
    const batch1: ExportedBatchForReconciliation = {
      batchId: 'batch-june-2',
      totalAmountClp: 100_000,
      recordedAt: june2,
      currency: 'CLP',
      items: [{ obligationId: 'obl-hist-rej', netAmountClp: 100_000 }],
    };
    const batch2: ExportedBatchForReconciliation = {
      batchId: 'batch-june-8',
      totalAmountClp: 100_000,
      recordedAt: june8,
      currency: 'CLP',
      items: [{ obligationId: 'obl-hist-rej', netAmountClp: 100_000 }],
    };

    // Historical rejection posted June 3 is imported on June 9 (after June 8 retry batch!)
    const histRejMov = makeMovement({
      id: 'mov-june3-rej',
      direction: 'inflow',
      amountClp: 100_000,
      referenceFolio: '9951',
      description: 'Rechazo bancario Factura 9951',
      postedAt: june3,
      recordedAt: june9,
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [batch1, batch2],
      existingAllocations: [],
      newMovements: [histRejMov],
    });
    expect(props).toHaveLength(1);
    expect(props[0]!.batchId).toBe('batch-june-2'); // MUST link to June 2 attempt, NEVER June 8!

    const evaluated = evaluateBatchReconciliationDossiers({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [batch1, batch2],
      snapshots: [
        makeSnapshot({
          windowStart: june2,
          windowEnd: june9,
          recordedAt: june9,
          validUntil: new Date('2026-06-15T00:00:00Z'),
        }),
      ],
      movements: [histRejMov],
      allocations: toPersisted(props, june9),
      evaluatedAt: june9,
    });
    expect(evaluated.dossiers[0]!.status).toBe('unknown');
    expect(evaluated.dossiers[0]!.mayRepeatPayment).toBe(false);
  });

  it('includes a partially paid target obligation remaining balance when checking competing supplier subsets (A=100 w/ 60 paid + B=60 vs 100-CLP outflow)', () => {
    const oblA = makeObligation({ id: 'obl-pp-a', folio: '9961', issuerRut: '76111222-8', amountClp: 100_000 });
    const oblB = makeObligation({ id: 'obl-pp-b', folio: '9962', issuerRut: '76111222-8', amountClp: 60_000 });

    const priorPartialAlloc: PersistedAllocationRecord = {
      id: 'alloc-pp-60',
      movementId: 'mov-pp-60',
      obligationId: 'obl-pp-a',
      batchId: null,
      allocationKind: 'payment_match',
      matchRule: 'unique_folio_and_rut',
      allocatedAmountClp: 60_000,
      candidateObligationIds: ['obl-pp-a'],
      ambiguityReason: null,
      resolutionType: null,
      causeCode: 'MATCHED_BY_UNIQUE_FOLIO_AND_RUT',
      rationale: null,
      actorId: 'system',
      supersedesAllocationId: null,
      recordedAt: T1,
    };

    // Outflow of 100,000 CLP without folio: could be duplicate full payment of A (100k)
    // OR settlement of A's remaining 40k + B's 60k -> MUST route to ambiguous_hold!
    const mov100 = makeMovement({
      id: 'mov-pp-100',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Transferencia proveedor sin folio',
      postedAt: T2,
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: [priorPartialAlloc],
      newMovements: [mov100],
    });
    expect(props).toHaveLength(1);
    expect(props[0]!.allocationKind).toBe('ambiguous_hold');
    expect(props[0]!.ambiguityReason).toBe('MULTIPLE_SUPPLIER_SUBSETS_MATCH_GROUPED_AMOUNT');
    expect(props[0]!.candidateObligationIds).toEqual(['obl-pp-a', 'obl-pp-b']);
  });

  it('requires latest attempt own payment and full refund before returning confirmed_rejected (partial return on retry without debit stays unknown)', () => {
    const obl = makeObligation({ id: 'obl-part-retry', folio: '9971', amountClp: 100_000 });
    const batchA: ExportedBatchForReconciliation = {
      batchId: 'batch-pr-a',
      totalAmountClp: 100_000,
      recordedAt: T0,
      currency: 'CLP',
      items: [{ obligationId: 'obl-part-retry', netAmountClp: 100_000 }],
    };
    const batchB: ExportedBatchForReconciliation = {
      batchId: 'batch-pr-b',
      totalAmountClp: 100_000,
      recordedAt: T2,
      currency: 'CLP',
      items: [{ obligationId: 'obl-part-retry', netAmountClp: 100_000 }],
    };

    const allocs: PersistedAllocationRecord[] = [
      {
        id: 'alloc-a-pay',
        movementId: 'mov-a-pay',
        obligationId: 'obl-part-retry',
        batchId: 'batch-pr-a',
        allocationKind: 'payment_match',
        matchRule: 'unique_folio_and_rut',
        allocatedAmountClp: 100_000,
        candidateObligationIds: ['obl-part-retry'],
        ambiguityReason: null,
        resolutionType: null,
        causeCode: 'MATCHED_BY_UNIQUE_FOLIO_AND_RUT',
        rationale: null,
        actorId: 'system',
        supersedesAllocationId: null,
        recordedAt: T1,
      },
      {
        id: 'alloc-a-ret',
        movementId: 'mov-a-ret',
        obligationId: 'obl-part-retry',
        batchId: 'batch-pr-a',
        allocationKind: 'refund_return',
        matchRule: 'unique_refund_return_match',
        allocatedAmountClp: 100_000,
        candidateObligationIds: ['obl-part-retry'],
        ambiguityReason: null,
        resolutionType: null,
        causeCode: 'BANK_REFUND_RETURN_MATCHED',
        rationale: null,
        actorId: 'system',
        supersedesAllocationId: null,
        recordedAt: T1,
      },
      // Partial 40k return on Batch B WITHOUT Batch B debit -> MUST NOT authorize retry!
      {
        id: 'alloc-b-part-ret',
        movementId: 'mov-b-part-ret',
        obligationId: 'obl-part-retry',
        batchId: 'batch-pr-b',
        allocationKind: 'refund_return',
        matchRule: 'unique_refund_return_match',
        allocatedAmountClp: 40_000,
        candidateObligationIds: ['obl-part-retry'],
        ambiguityReason: null,
        resolutionType: null,
        causeCode: 'BANK_REFUND_RETURN_MATCHED',
        rationale: null,
        actorId: 'system',
        supersedesAllocationId: null,
        recordedAt: T3,
      },
    ];

    const res = evaluateBatchReconciliationDossiers({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [batchA, batchB],
      snapshots: [makeSnapshot({ windowStart: T0, windowEnd: T3, recordedAt: T3 })],
      movements: [
        makeMovement({ id: 'mov-a-pay', amountClp: 100_000, postedAt: T1, recordedAt: T1 }),
        makeMovement({
          id: 'mov-a-ret',
          direction: 'inflow',
          movementKind: 'refund_or_return_inflow',
          amountClp: 100_000,
          postedAt: T1,
          recordedAt: T1,
        }),
        makeMovement({
          id: 'mov-b-part-ret',
          direction: 'inflow',
          movementKind: 'refund_or_return_inflow',
          amountClp: 40_000,
          postedAt: T3,
          recordedAt: T3,
        }),
      ],
      allocations: allocs,
      evaluatedAt: T3,
    });

    expect(res.dossiers[0]!.status).toBe('unknown');
    expect(res.dossiers[0]!.mayRepeatPayment).toBe(false);
  });

  it('uses attempt- and chronology-aware effective balances in the matcher so an old no-debit rejection does not hide a competing A+B grouped subset', () => {
    // Regression for Codex P1: Invoice A = 100 CLP had an old attempt rejected (100 CLP, no debit),
    // then a retry paid 50 CLP (so A's true remaining balance is 50 CLP). Invoice B = 50 CLP.
    // A new 100-CLP outflow without folio naming the supplier MUST be held as `ambiguous_hold`
    // because A (remaining 50) + B (remaining 50) = 100 competes with A's gross 100!
    const oblA = makeObligation({ id: 'obl-att-a', folio: '9941', issuerRut: '76111222-8', amountClp: 100_000 });
    const oblB = makeObligation({ id: 'obl-att-b', folio: '9942', issuerRut: '76111222-8', amountClp: 50_000 });
    const batch1: ExportedBatchForReconciliation = {
      batchId: 'batch-att-1',
      totalAmountClp: 100_000,
      recordedAt: T0,
      currency: 'CLP',
      items: [{ obligationId: 'obl-att-a', netAmountClp: 100_000 }],
    };
    const batch2: ExportedBatchForReconciliation = {
      batchId: 'batch-att-2',
      totalAmountClp: 100_000,
      recordedAt: T2,
      currency: 'CLP',
      items: [{ obligationId: 'obl-att-a', netAmountClp: 100_000 }],
    };

    const existingAllocs: PersistedAllocationRecord[] = [
      {
        id: 'alloc-att-rej',
        movementId: 'mov-att-rej',
        obligationId: 'obl-att-a',
        batchId: 'batch-att-1',
        allocationKind: 'confirmed_rejection',
        matchRule: 'unique_confirmed_rejection',
        allocatedAmountClp: 100_000,
        candidateObligationIds: ['obl-att-a'],
        ambiguityReason: null,
        resolutionType: null,
        causeCode: 'BANK_REJECTION_CONFIRMED',
        rationale: null,
        actorId: 'system',
        supersedesAllocationId: null,
        recordedAt: T3, // imported LATER than the retry payment!
      },
      {
        id: 'alloc-att-pay50',
        movementId: 'mov-att-pay50',
        obligationId: 'obl-att-a',
        batchId: 'batch-att-2',
        allocationKind: 'payment_match',
        matchRule: 'unique_folio_and_rut',
        allocatedAmountClp: 50_000,
        candidateObligationIds: ['obl-att-a'],
        ambiguityReason: null,
        resolutionType: null,
        causeCode: 'MATCHED_BY_UNIQUE_FOLIO_AND_RUT',
        rationale: null,
        actorId: 'system',
        supersedesAllocationId: null,
        recordedAt: T2,
      },
    ];
    const movNew100 = makeMovement({
      id: 'mov-att-new100',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Transferencia proveedor sin folio',
      postedAt: T3,
      recordedAt: T3,
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [batch1, batch2],
      existingAllocations: existingAllocs,
      newMovements: [movNew100],
      movementPostedAtById: new Map([
        ['mov-att-rej', T1],
        ['mov-att-pay50', T2],
      ]),
    });

    expect(props).toHaveLength(1);
    expect(props[0]!.allocationKind).toBe('ambiguous_hold');
    expect(props[0]!.ambiguityReason).toBe('MULTIPLE_SUPPLIER_SUBSETS_MATCH_GROUPED_AMOUNT');
    expect(props[0]!.candidateObligationIds).toEqual(['obl-att-a', 'obl-att-b']);
  });

  it('attributes reversals to the exact prior payment allocation in movement chronology even when installments were imported first', () => {
    const tOldPay = new Date('2026-06-01T10:00:00Z');
    const tOldRef = new Date('2026-06-02T10:00:00Z');
    const tInst1 = new Date('2026-06-05T10:00:00Z');
    const tInst2 = new Date('2026-06-06T10:00:00Z');
    const tImportedFirst = new Date('2026-06-07T10:00:00Z');
    const tImportedSecond = new Date('2026-06-10T10:00:00Z');

    const eff = computeEffectiveAllocationTotals([
      // Legitimate installments imported FIRST
      {
        id: 'alloc-inst-80',
        movementId: 'mov-inst-80',
        batchId: null,
        allocationKind: 'payment_match',
        resolutionType: null,
        allocatedAmountClp: 80_000,
        recordedAt: tImportedFirst,
        effectiveAt: tInst1,
      },
      {
        id: 'alloc-inst-20',
        movementId: 'mov-inst-20',
        batchId: null,
        allocationKind: 'payment_match',
        resolutionType: null,
        allocatedAmountClp: 20_000,
        recordedAt: tImportedFirst,
        effectiveAt: tInst2,
      },
      // Historical 40k debit + 40k refund imported LATER
      {
        id: 'alloc-old-40',
        movementId: 'mov-old-40',
        batchId: null,
        allocationKind: 'payment_match',
        resolutionType: null,
        allocatedAmountClp: 40_000,
        recordedAt: tImportedSecond,
        effectiveAt: tOldPay,
      },
      {
        id: 'alloc-old-ref-40',
        movementId: 'mov-old-ref-40',
        batchId: null,
        allocationKind: 'refund_return',
        resolutionType: null,
        allocatedAmountClp: 40_000,
        recordedAt: tImportedSecond,
        effectiveAt: tOldRef,
      },
    ]);

    expect(eff.grossPaidClp).toBe(140_000);
    expect(eff.refundedClp).toBe(40_000);
    expect(eff.netPaidClp).toBe(100_000);
    expect(eff.reversedAmountByAllocationId).toEqual({ 'alloc-old-40': 40_000 });
  });

  it('holds partial rejection notices (40 CLP on 100-CLP exported attempt) for review and never authorizes repeat payment', () => {
    const obl = makeObligation({ id: 'obl-part-rej', folio: '9951', issuerRut: '76111222-8', amountClp: 100_000 });
    const batch: ExportedBatchForReconciliation = {
      batchId: 'batch-part-rej',
      totalAmountClp: 100_000,
      recordedAt: T0,
      currency: 'CLP',
      items: [{ obligationId: 'obl-part-rej', netAmountClp: 100_000 }],
    };
    const partialRejMov = makeMovement({
      id: 'mov-part-rej-40',
      direction: 'inflow',
      movementKind: 'bank_rejection_notice',
      amountClp: 40_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9951',
      description: 'Rechazo parcial TEF Factura 9951',
      postedAt: T1,
      recordedAt: T1,
    });

    // 1. Matcher MUST hold partial rejection for human review instead of auto-confirming rejection
    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [batch],
      existingAllocations: [],
      newMovements: [partialRejMov],
    });
    expect(props).toHaveLength(1);
    expect(props[0]!.allocationKind).toBe('ambiguous_hold');
    expect(props[0]!.causeCode).toBe('PARTIAL_OR_INCONSISTENT_REJECTION_REQUIRES_HUMAN_REVIEW');

    // 2. Defense in depth: even if a 40-CLP confirmed_rejection is persisted directly,
    // dossier MUST stay `unknown` with `mayRepeatPayment: false` because 60 CLP is unconfirmed!
    const persistedPartialRej: PersistedAllocationRecord[] = [
      {
        id: 'alloc-part-rej',
        movementId: 'mov-part-rej-40',
        obligationId: 'obl-part-rej',
        batchId: 'batch-part-rej',
        allocationKind: 'confirmed_rejection',
        matchRule: 'human_assigned',
        allocatedAmountClp: 40_000,
        candidateObligationIds: ['obl-part-rej'],
        ambiguityReason: null,
        resolutionType: null,
        causeCode: 'PARTIAL_REJECTION',
        rationale: null,
        actorId: 'cfo',
        supersedesAllocationId: null,
        recordedAt: T1,
      },
    ];
    const res = evaluateBatchReconciliationDossiers({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [batch],
      snapshots: [makeSnapshot({ windowStart: T0, windowEnd: T2, recordedAt: T2 })],
      movements: [partialRejMov],
      allocations: persistedPartialRej,
      evaluatedAt: T2,
    });
    expect(res.dossiers[0]!.status).toBe('unknown');
    expect(res.dossiers[0]!.mayRepeatPayment).toBe(false);
  });

  it('reconciles a full return of a supplier-grouped payment (40 + 60 = 100 without a multi-item exported batch)', () => {
    const oblA = makeObligation({ id: 'obl-sg-a', folio: '9961', issuerRut: '76111222-8', amountClp: 40_000 });
    const oblB = makeObligation({ id: 'obl-sg-b', folio: '9962', issuerRut: '76111222-8', amountClp: 60_000 });
    const movPay = makeMovement({
      id: 'mov-sg-pay',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Transferencia consolidada proveedor',
      postedAt: T1,
      recordedAt: T1,
    });
    const movRet = makeMovement({
      id: 'mov-sg-ret',
      direction: 'inflow',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Devolucion transferencia proveedor',
      postedAt: T2,
      recordedAt: T2,
    });

    // Step 1: Match the grouped outflow first (unique_supplier_grouped_payment)
    const payProps = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: [],
      newMovements: [movPay],
    });
    expect(payProps).toHaveLength(2);
    expect(payProps.every((p) => p.matchRule === 'unique_supplier_grouped_payment')).toBe(true);

    const payAllocs = toPersisted(payProps, T1);

    // Step 2: Subsequent 100-CLP return naming that supplier MUST split across BOTH A (40k) and B (60k)!
    const retProps = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: payAllocs,
      newMovements: [movRet],
      movementPostedAtById: new Map([['mov-sg-pay', T1]]),
    });
    expect(retProps).toHaveLength(2);
    expect(retProps.every((p) => p.allocationKind === 'refund_return')).toBe(true);

    const allAllocs = [...payAllocs, ...toPersisted(retProps, T2)];
    const evaluated = evaluateBatchReconciliationDossiers({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [],
      snapshots: [makeSnapshot({ windowStart: T0, windowEnd: T2, recordedAt: T2 })],
      movements: [movPay, movRet],
      allocations: allAllocs,
      evaluatedAt: T2,
    });
    for (const d of evaluated.dossiers) {
      expect(d.status).toBe('confirmed_rejected');
      expect(d.netPaidClp).toBe(0);
    }
    expect(evaluated.dossiers.find((d) => d.obligationId === 'obl-sg-a')!.remainingBalanceClp).toBe(40_000);
    expect(evaluated.dossiers.find((d) => d.obligationId === 'obl-sg-b')!.remainingBalanceClp).toBe(60_000);
  });

  it('scopes exported batch totals per account in multi-account same-currency reconciliation without false differences', () => {
    const oblA = makeObligation({ id: 'obl-ma-a', folio: '9971', issuerRut: '76111222-8', amountClp: 100_000 });
    const oblB = makeObligation({ id: 'obl-ma-b', folio: '9972', issuerRut: '77111222-6', amountClp: 200_000 });
    const oblC = makeObligation({ id: 'obl-ma-c', folio: '9973', issuerRut: '78111222-4', amountClp: 50_000 });
    const batchA: ExportedBatchForReconciliation = {
      batchId: 'batch-ma-a',
      totalAmountClp: 100_000,
      recordedAt: T0,
      currency: 'CLP',
      items: [{ obligationId: 'obl-ma-a', netAmountClp: 100_000 }],
    };
    const batchB: ExportedBatchForReconciliation = {
      batchId: 'batch-ma-b',
      totalAmountClp: 200_000,
      recordedAt: T0,
      currency: 'CLP',
      items: [{ obligationId: 'obl-ma-b', netAmountClp: 200_000 }],
    };
    const batchCUnobserved: ExportedBatchForReconciliation = {
      batchId: 'batch-ma-c',
      totalAmountClp: 50_000,
      recordedAt: T0,
      currency: 'CLP',
      items: [{ obligationId: 'obl-ma-c', netAmountClp: 50_000 }],
    };

    const movA = makeMovement({
      id: 'mov-ma-a',
      accountKey: 'cta-clp-A',
      currency: 'CLP',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9971',
      description: 'TEF Factura 9971',
      postedAt: T1,
      recordedAt: T1,
    });
    const movB = makeMovement({
      id: 'mov-ma-b',
      accountKey: 'cta-clp-B',
      currency: 'CLP',
      amountClp: 200_000,
      counterpartyRut: '77111222-6',
      referenceFolio: '9972',
      description: 'TEF Factura 9972',
      postedAt: T1,
      recordedAt: T1,
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB, oblC],
      creditNotes: [],
      exportedBatches: [batchA, batchB, batchCUnobserved],
      existingAllocations: [],
      newMovements: [movA, movB],
    });
    const evaluated = evaluateBatchReconciliationDossiers({
      obligations: [oblA, oblB, oblC],
      creditNotes: [],
      exportedBatches: [batchA, batchB, batchCUnobserved],
      snapshots: [
        makeSnapshot({ id: 'snap-ma-a', accountKey: 'cta-clp-A', currency: 'CLP', windowStart: T0, windowEnd: T2, recordedAt: T2 }),
        makeSnapshot({ id: 'snap-ma-b', accountKey: 'cta-clp-B', currency: 'CLP', windowStart: T0, windowEnd: T2, recordedAt: T2 }),
      ],
      movements: [movA, movB],
      allocations: toPersisted(props, T1),
      evaluatedAt: T2,
    });

    expect(evaluated.controlTotalsByAccount).toHaveLength(2);
    const totA = evaluated.controlTotalsByAccount.find((c) => c.accountKey === 'cta-clp-A')!;
    const totB = evaluated.controlTotalsByAccount.find((c) => c.accountKey === 'cta-clp-B')!;
    expect(totA.exportedBatchesTotalClp).toBe(100_000);
    expect(totA.netStatementOutflowsTotalClp).toBe(100_000);
    expect(totA.differenceExportedVsNetObservedClp).toBe(0);
    expect(totA.unassignedExportedBatchesTotalClp).toBe(50_000);
    expect(totB.exportedBatchesTotalClp).toBe(200_000);
    expect(totB.netStatementOutflowsTotalClp).toBe(200_000);
    expect(totB.differenceExportedVsNetObservedClp).toBe(0);
    expect(totB.unassignedExportedBatchesTotalClp).toBe(50_000);
  });

  it('rejects amount-only matching (single and supplier-subset) when the bank movement falls outside the invoice date window', () => {
    // Regression for Codex P1: a June 2025 outflow (no folio) for the same supplier & amount
    // MUST NOT auto-match a June 2026 single invoice OR a June 2026 supplier subset!
    const tHistorical = new Date('2025-06-01T10:00:00Z');
    const tCurrentIssued = new Date('2026-06-01T10:00:00Z');

    const oblSingle = makeObligation({
      id: 'obl-dw-single',
      folio: '9981',
      issuerRut: '76111222-8',
      amountClp: 100_000,
      issuedAt: tCurrentIssued,
      effectiveAt: tCurrentIssued,
      recordedAt: tCurrentIssued,
    });
    const movYearOld = makeMovement({
      id: 'mov-dw-old',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Transferencia historica sin folio',
      postedAt: tHistorical,
      recordedAt: tCurrentIssued,
    });

    const singleProps = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblSingle],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: [],
      newMovements: [movYearOld],
    });
    expect(singleProps).toHaveLength(0);

    // Same for supplier-grouped subset matching (40k + 60k = 100k issued June 2026 vs June 2025 transfer)
    const oblSubA = makeObligation({
      id: 'obl-dw-sub-a',
      folio: '9982',
      issuerRut: '76111222-8',
      amountClp: 40_000,
      issuedAt: tCurrentIssued,
      effectiveAt: tCurrentIssued,
      recordedAt: tCurrentIssued,
    });
    const oblSubB = makeObligation({
      id: 'obl-dw-sub-b',
      folio: '9983',
      issuerRut: '76111222-8',
      amountClp: 60_000,
      issuedAt: tCurrentIssued,
      effectiveAt: tCurrentIssued,
      recordedAt: tCurrentIssued,
    });
    const subsetProps = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblSubA, oblSubB],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: [],
      newMovements: [movYearOld],
    });
    expect(subsetProps).toHaveLength(0);
  });

  it('anchors folio-less refund eligibility to payment chronology rather than 90-day invoice age', () => {
    // Regression for Codex P2: invoice issued Jan 1, paid Mar 20, returned Apr 10 (>90d after issuance)
    // MUST still reconcile the full return AND hold a partial return for review!
    const tIssuedJan1 = new Date('2026-01-01T10:00:00Z');
    const tPaidMar20 = new Date('2026-03-20T10:00:00Z');
    const tReturnedApr10 = new Date('2026-04-10T10:00:00Z'); // 99 days after Jan 1, 21 days after payment

    const obl = makeObligation({
      id: 'obl-late-ret',
      folio: '9991',
      issuerRut: '76111222-8',
      amountClp: 100_000,
      issuedAt: tIssuedJan1,
      effectiveAt: tIssuedJan1,
      recordedAt: tIssuedJan1,
    });
    const movPay = makeMovement({
      id: 'mov-late-pay',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9991',
      description: 'TEF Factura 9991',
      postedAt: tPaidMar20,
      recordedAt: tPaidMar20,
    });
    const movFullRet = makeMovement({
      id: 'mov-late-ret-full',
      direction: 'inflow',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Devolucion transferencia proveedor sin folio',
      postedAt: tReturnedApr10,
      recordedAt: tReturnedApr10,
    });

    const fullProps = matchStatementMovementsToBatchesAndObligations({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: [],
      newMovements: [movPay, movFullRet],
    });
    expect(fullProps).toHaveLength(2);
    expect(fullProps[1]!.allocationKind).toBe('refund_return');
    expect(fullProps[1]!.obligationId).toBe('obl-late-ret');

    // Partial late return (40k on 100k paid invoice, 99d after issuance) MUST be held as `ambiguous_hold`!
    const movPartialRet = makeMovement({
      id: 'mov-late-ret-part',
      direction: 'inflow',
      amountClp: 40_000,
      counterpartyRut: '76111222-8',
      description: 'Devolucion parcial proveedor sin folio',
      postedAt: tReturnedApr10,
      recordedAt: tReturnedApr10,
    });
    const partProps = matchStatementMovementsToBatchesAndObligations({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: [],
      newMovements: [movPay, movPartialRet],
    });
    expect(partProps).toHaveLength(2);
    expect(partProps[1]!.allocationKind).toBe('ambiguous_hold');
    expect(partProps[1]!.candidateObligationIds).toEqual(['obl-late-ret']);
  });

  it('holds a second distinct 100-CLP outflow matching an already-allocated supplier-grouped payment (40 + 60) as ambiguous_hold for duplicate review', () => {
    const oblA = makeObligation({ id: 'obl-dup-sg-a', folio: '9995', issuerRut: '76111222-8', amountClp: 40_000 });
    const oblB = makeObligation({ id: 'obl-dup-sg-b', folio: '9996', issuerRut: '76111222-8', amountClp: 60_000 });
    const mov1 = makeMovement({
      id: 'mov-dup-sg-1',
      fitId: 'OP-DUP-SG-1',
      dedupKey: 'fitId:OP-DUP-SG-1',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Transferencia consolidada proveedor uno',
      postedAt: T1,
      recordedAt: T1,
    });
    const mov2 = makeMovement({
      id: 'mov-dup-sg-2',
      fitId: 'OP-DUP-SG-2',
      dedupKey: 'fitId:OP-DUP-SG-2',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Transferencia consolidada proveedor dos',
      postedAt: T2,
      recordedAt: T2,
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: [],
      newMovements: [mov1, mov2],
    });

    // 1st movement allocates 40k to A and 60k to B; 2nd movement MUST produce an ambiguous_hold!
    const mov1Props = props.filter((p) => p.movementId === 'mov-dup-sg-1');
    const mov2Props = props.filter((p) => p.movementId === 'mov-dup-sg-2');
    expect(mov1Props).toHaveLength(2);
    expect(mov1Props.every((p) => p.matchRule === 'unique_supplier_grouped_payment')).toBe(true);
    expect(mov2Props).toHaveLength(1);
    expect(mov2Props[0]!.allocationKind).toBe('ambiguous_hold');
    expect(mov2Props[0]!.causeCode).toBe('POSSIBLE_DUPLICATE_SUPPLIER_GROUPED_PAYMENT_REQUIRES_HUMAN_REVIEW');
    expect(mov2Props[0]!.candidateObligationIds).toEqual(['obl-dup-sg-a', 'obl-dup-sg-b']);
  });

  it('retains already-paid invoices when a second debit cites the same folio without counterparty RUT', () => {
    const obl = makeObligation({ id: 'obl-folio-dup', folio: '9997', issuerRut: '76111222-8', amountClp: 100_000 });
    const mov1 = makeMovement({
      id: 'mov-folio-dup-1',
      fitId: 'OP-FD-1',
      dedupKey: 'fitId:OP-FD-1',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9997',
      description: 'TEF Factura 9997',
      postedAt: T1,
      recordedAt: T1,
    });
    const mov2NoRut = makeMovement({
      id: 'mov-folio-dup-2',
      fitId: 'OP-FD-2',
      dedupKey: 'fitId:OP-FD-2',
      amountClp: 100_000,
      counterpartyRut: null,
      referenceFolio: '9997',
      description: 'Cargo Factura 9997 sin RUT',
      postedAt: T2,
      recordedAt: T2,
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: [],
      newMovements: [mov1, mov2NoRut],
    });
    expect(props).toHaveLength(2);
    expect(props[0]!.allocationKind).toBe('payment_match');
    expect(props[1]!.allocationKind).toBe('ambiguous_hold');
    expect(props[1]!.candidateObligationIds).toEqual(['obl-folio-dup']);
  });

  it('restores alreadyReturned on persisted supplier-grouped payments so a subsequent retry in a separate import allocates cleanly', () => {
    const oblA = makeObligation({ id: 'obl-sg-retry-a', folio: '9998', issuerRut: '76111222-8', amountClp: 40_000 });
    const oblB = makeObligation({ id: 'obl-sg-retry-b', folio: '9999', issuerRut: '76111222-8', amountClp: 60_000 });
    const movPay1 = makeMovement({
      id: 'mov-sg-r-pay1',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Transferencia consolidada intento uno',
      postedAt: T1,
      recordedAt: T1,
    });
    const movRet1 = makeMovement({
      id: 'mov-sg-r-ret1',
      direction: 'inflow',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Devolucion transferencia proveedor',
      postedAt: T2,
      recordedAt: T2,
    });
    const movRetry = makeMovement({
      id: 'mov-sg-r-retry',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Transferencia consolidada reintento',
      postedAt: T3,
      recordedAt: T3,
    });

    // Import 1: payment + full return reconciled together
    const import1Props = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: [],
      newMovements: [movPay1, movRet1],
    });
    const persistedAllocs = toPersisted(import1Props, T2);

    // Import 2 (separate run!): retry 100k MUST allocate 40k to A + 60k to B (NOT ambiguous_hold!)
    const retryProps = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: persistedAllocs,
      newMovements: [movRetry],
      movementPostedAtById: new Map([
        ['mov-sg-r-pay1', T1],
        ['mov-sg-r-ret1', T2],
      ]),
    });
    expect(retryProps).toHaveLength(2);
    expect(retryProps.every((p) => p.allocationKind === 'grouped_payment_split')).toBe(true);
    expect(retryProps.every((p) => p.matchRule === 'unique_supplier_grouped_payment')).toBe(true);
  });

  it('holds a 100-CLP outflow without folio when A=40+B=60 were already paid as a supplier-grouped payment and C=100 is open', () => {
    // Regression for Codex P1: Rule 3 MUST check prior non-returned supplier-grouped payments
    // before accepting a single-invoice match to C!
    const oblA = makeObligation({ id: 'obl-pg-a', folio: '9801', issuerRut: '76111222-8', amountClp: 40_000 });
    const oblB = makeObligation({ id: 'obl-pg-b', folio: '9802', issuerRut: '76111222-8', amountClp: 60_000 });
    const oblC = makeObligation({ id: 'obl-pg-c', folio: '9803', issuerRut: '76111222-8', amountClp: 100_000 });

    const movPayAB = makeMovement({
      id: 'mov-pg-ab',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Transferencia consolidada inicial',
      postedAt: T1,
      recordedAt: T1,
    });
    const movSecond100 = makeMovement({
      id: 'mov-pg-second',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Transferencia proveedor sin referencia',
      postedAt: T2,
      recordedAt: T2,
    });

    // Step 1: A + B paid via supplier-grouped outflow (before C arrived)
    const payABProps = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: [],
      newMovements: [movPayAB],
    });
    expect(payABProps).toHaveLength(2);
    const persistedAB = toPersisted(payABProps, T1);

    // Step 2: C=100 arrives, followed by another 100-CLP outflow without folio -> MUST hold [A, B, C]!
    const secondProps = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB, oblC],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: persistedAB,
      newMovements: [movSecond100],
      movementPostedAtById: new Map([['mov-pg-ab', T1]]),
    });
    expect(secondProps).toHaveLength(1);
    expect(secondProps[0]!.allocationKind).toBe('ambiguous_hold');
    expect(secondProps[0]!.causeCode).toBe(
      'POSSIBLE_DUPLICATE_SUPPLIER_GROUPED_PAYMENT_REQUIRES_HUMAN_REVIEW',
    );
    expect(secondProps[0]!.candidateObligationIds).toEqual(['obl-pg-a', 'obl-pg-b', 'obl-pg-c']);
  });

  it('holds a Pago nomina outflow when a non-returned paid batch (40+60) competes with a newly exported batch (30+70) of the same total', () => {
    const oblA = makeObligation({ id: 'obl-pb-a', folio: '9811', issuerRut: '76111222-8', amountClp: 40_000 });
    const oblB = makeObligation({ id: 'obl-pb-b', folio: '9812', issuerRut: '77111222-6', amountClp: 60_000 });
    const oblC = makeObligation({ id: 'obl-pb-c', folio: '9813', issuerRut: '76111222-8', amountClp: 30_000 });
    const oblD = makeObligation({ id: 'obl-pb-d', folio: '9814', issuerRut: '77111222-6', amountClp: 70_000 });

    const batch1: ExportedBatchForReconciliation = {
      batchId: 'batch-pb-1',
      totalAmountClp: 100_000,
      recordedAt: T0,
      currency: 'CLP',
      items: [
        { obligationId: 'obl-pb-a', netAmountClp: 40_000 },
        { obligationId: 'obl-pb-b', netAmountClp: 60_000 },
      ],
    };
    const batch2: ExportedBatchForReconciliation = {
      batchId: 'batch-pb-2',
      totalAmountClp: 100_000,
      recordedAt: T2,
      currency: 'CLP',
      items: [
        { obligationId: 'obl-pb-c', netAmountClp: 30_000 },
        { obligationId: 'obl-pb-d', netAmountClp: 70_000 },
      ],
    };

    const movPay1 = makeMovement({
      id: 'mov-pb-1',
      amountClp: 100_000,
      counterpartyRut: null,
      description: 'Pago nomina lote uno',
      postedAt: T1,
      recordedAt: T1,
    });
    const movPay2 = makeMovement({
      id: 'mov-pb-2',
      amountClp: 100_000,
      counterpartyRut: null,
      description: 'Pago nomina lote dos',
      postedAt: T3,
      recordedAt: T3,
    });

    // Step 1: batch1 paid (non-returned)
    const props1 = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [batch1],
      existingAllocations: [],
      newMovements: [movPay1],
    });
    expect(props1).toHaveLength(2);
    const allocs1 = toPersisted(props1, T1);

    // Step 2: batch2 exported with same 100k total -> 2nd Pago nomina without RUT/folio MUST hold [A, B, C, D]!
    const props2 = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB, oblC, oblD],
      creditNotes: [],
      exportedBatches: [batch1, batch2],
      existingAllocations: allocs1,
      newMovements: [movPay2],
      movementPostedAtById: new Map([['mov-pb-1', T1]]),
    });
    expect(props2).toHaveLength(1);
    expect(props2[0]!.allocationKind).toBe('ambiguous_hold');
    expect(props2[0]!.ambiguityReason).toBe('MULTIPLE_BATCHES_MATCH_GROUPED_AMOUNT');
    expect(props2[0]!.causeCode).toBe('POSSIBLE_DUPLICATE_GROUPED_BATCH_PAYMENT_REQUIRES_HUMAN_REVIEW');
    expect(props2[0]!.candidateObligationIds).toEqual([
      'obl-pb-a',
      'obl-pb-b',
      'obl-pb-c',
      'obl-pb-d',
    ]);
  });

  it('does not attach a pre-export rejection (June 3) to a future payment attempt (June 8) and keeps mayRepeatPayment false', () => {
    const tJune3 = new Date('2026-06-03T10:00:00Z');
    const tJune8 = new Date('2026-06-08T10:00:00Z');
    const tJune9 = new Date('2026-06-09T10:00:00Z');

    const obl = makeObligation({
      id: 'obl-pre-exp',
      folio: '9821',
      issuerRut: '76111222-8',
      amountClp: 100_000,
      issuedAt: T0,
      effectiveAt: T0,
      recordedAt: T0,
    });
    const futureBatch: ExportedBatchForReconciliation = {
      batchId: 'batch-june8',
      totalAmountClp: 100_000,
      recordedAt: tJune8,
      currency: 'CLP',
      items: [{ obligationId: 'obl-pre-exp', netAmountClp: 100_000 }],
    };
    const preExportRejMov = makeMovement({
      id: 'mov-june3-rej',
      direction: 'inflow',
      movementKind: 'bank_rejection_notice',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9821',
      description: 'Rechazo historico Factura 9821',
      postedAt: tJune3,
      recordedAt: tJune9,
    });

    // 1. Matcher MUST hold pre-export rejection for review (NEVER attach to June 8 batch!)
    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [futureBatch],
      existingAllocations: [],
      newMovements: [preExportRejMov],
    });
    expect(props).toHaveLength(1);
    expect(props[0]!.allocationKind).toBe('ambiguous_hold');
    expect(props[0]!.causeCode).toBe('PRE_EXPORT_REJECTION_REQUIRES_HUMAN_REVIEW');
    expect(props[0]!.candidateObligationIds).toEqual(['obl-pre-exp']);

    // 2. Even if human-confirmed as `confirm_rejection` (with batchId = null), dossier MUST
    // keep June 8 batch as `unknown` with `mayRepeatPayment: false`!
    const humanConfirmPreExport: PersistedAllocationRecord[] = [
      {
        id: 'alloc-pre-exp-hr',
        movementId: 'mov-june3-rej',
        obligationId: 'obl-pre-exp',
        batchId: null,
        allocationKind: 'human_resolution',
        matchRule: 'human_assigned',
        allocatedAmountClp: 100_000,
        candidateObligationIds: ['obl-pre-exp'],
        ambiguityReason: null,
        resolutionType: 'confirm_rejection',
        causeCode: 'PRE_EXPORT_REJECTION_RECORDED',
        rationale: 'Rechazo previo a la nomina del 8 de junio',
        actorId: 'cfo',
        supersedesAllocationId: null,
        recordedAt: tJune9,
      },
    ];
    const evaluated = evaluateBatchReconciliationDossiers({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [futureBatch],
      snapshots: [
        makeSnapshot({
          windowStart: T0,
          windowEnd: tJune9,
          validUntil: new Date('2026-06-15T00:00:00Z'),
          recordedAt: tJune9,
        }),
      ],
      movements: [preExportRejMov],
      allocations: humanConfirmPreExport,
      evaluatedAt: tJune9,
    });
    expect(evaluated.dossiers[0]!.status).toBe('unknown');
    expect(evaluated.dossiers[0]!.mayRepeatPayment).toBe(false);
  });

  it('includes unexported open invoice C=100 in the ambiguity hold when a paid A=40/B=60 batch competes with C for a 100-CLP outflow', () => {
    const oblA = makeObligation({ id: 'obl-dupc-a', folio: '9831', issuerRut: '76111222-8', amountClp: 40_000 });
    const oblB = makeObligation({ id: 'obl-dupc-b', folio: '9832', issuerRut: '76111222-8', amountClp: 60_000 });
    const oblC = makeObligation({ id: 'obl-dupc-c', folio: '9833', issuerRut: '76111222-8', amountClp: 100_000 });
    const batchAB: ExportedBatchForReconciliation = {
      batchId: 'batch-dupc-ab',
      totalAmountClp: 100_000,
      recordedAt: T0,
      currency: 'CLP',
      items: [
        { obligationId: 'obl-dupc-a', netAmountClp: 40_000 },
        { obligationId: 'obl-dupc-b', netAmountClp: 60_000 },
      ],
    };

    const movPayAB = makeMovement({
      id: 'mov-dupc-1',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Pago nomina proveedor',
      postedAt: T1,
      recordedAt: T1,
    });
    const movSecond100 = makeMovement({
      id: 'mov-dupc-2',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Transferencia proveedor sin referencia',
      postedAt: T2,
      recordedAt: T2,
    });

    // Step 1: batchAB paid
    const props1 = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [batchAB],
      existingAllocations: [],
      newMovements: [movPayAB],
    });
    expect(props1).toHaveLength(2);
    const allocs1 = toPersisted(props1, T1);

    // Step 2: unexported C=100 exists -> 2nd 100-CLP outflow MUST hold [A, B, C] (NOT just [A, B])!
    const props2 = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB, oblC],
      creditNotes: [],
      exportedBatches: [batchAB],
      existingAllocations: allocs1,
      newMovements: [movSecond100],
      movementPostedAtById: new Map([['mov-dupc-1', T1]]),
    });
    expect(props2).toHaveLength(1);
    expect(props2[0]!.allocationKind).toBe('ambiguous_hold');
    expect(props2[0]!.candidateObligationIds).toEqual(['obl-dupc-a', 'obl-dupc-b', 'obl-dupc-c']);
  });

  it('retains every eligible candidate (A, B, C, and D) when subset search terminates early after finding 2 subsets', () => {
    // Regression for Codex P1: 4 same-supplier invoices of 50 CLP each + 100-CLP outflow without folio
    // MUST include ALL FOUR obligations in `candidateObligationIds` (never dropping D due to early stop!).
    const oblA = makeObligation({ id: 'obl-es-a', folio: '9841', issuerRut: '76111222-8', amountClp: 50_000 });
    const oblB = makeObligation({ id: 'obl-es-b', folio: '9842', issuerRut: '76111222-8', amountClp: 50_000 });
    const oblC = makeObligation({ id: 'obl-es-c', folio: '9843', issuerRut: '76111222-8', amountClp: 50_000 });
    const oblD = makeObligation({ id: 'obl-es-d', folio: '9844', issuerRut: '76111222-8', amountClp: 50_000 });
    const mov = makeMovement({
      id: 'mov-es-100',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Transferencia proveedor sin referencia',
      postedAt: T1,
      recordedAt: T1,
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB, oblC, oblD],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: [],
      newMovements: [mov],
    });
    expect(props).toHaveLength(1);
    expect(props[0]!.allocationKind).toBe('ambiguous_hold');
    expect(props[0]!.candidateObligationIds).toEqual([
      'obl-es-a',
      'obl-es-b',
      'obl-es-c',
      'obl-es-d',
    ]);
  });

  it('includes competing supplier subsets (C=40 + D=60) when multiple single invoices (A=100, B=100) also match a 100-CLP outflow', () => {
    const oblA = makeObligation({ id: 'obl-me-a', folio: '9851', issuerRut: '76111222-8', amountClp: 100_000 });
    const oblB = makeObligation({ id: 'obl-me-b', folio: '9852', issuerRut: '76111222-8', amountClp: 100_000 });
    const oblC = makeObligation({ id: 'obl-me-c', folio: '9853', issuerRut: '76111222-8', amountClp: 40_000 });
    const oblD = makeObligation({ id: 'obl-me-d', folio: '9854', issuerRut: '76111222-8', amountClp: 60_000 });
    const mov = makeMovement({
      id: 'mov-me-100',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Transferencia proveedor sin referencia',
      postedAt: T1,
      recordedAt: T1,
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB, oblC, oblD],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: [],
      newMovements: [mov],
    });
    expect(props).toHaveLength(1);
    expect(props[0]!.allocationKind).toBe('ambiguous_hold');
    expect(props[0]!.candidateObligationIds).toEqual([
      'obl-me-a',
      'obl-me-b',
      'obl-me-c',
      'obl-me-d',
    ]);
  });

  it('marks groupedPaymentMovements returned on a same-run batch refund so a subsequent retry allocates cleanly', () => {
    const oblA = makeObligation({ id: 'obl-br-a', folio: '9861', issuerRut: '76111222-8', amountClp: 40_000 });
    const oblB = makeObligation({ id: 'obl-br-b', folio: '9862', issuerRut: '76111222-8', amountClp: 60_000 });
    const batch1: ExportedBatchForReconciliation = {
      batchId: 'batch-br-1',
      totalAmountClp: 100_000,
      recordedAt: T0,
      currency: 'CLP',
      items: [
        { obligationId: 'obl-br-a', netAmountClp: 40_000 },
        { obligationId: 'obl-br-b', netAmountClp: 60_000 },
      ],
    };

    const movPay = makeMovement({
      id: 'mov-br-pay',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Pago nomina proveedor uno',
      postedAt: T1,
      recordedAt: T1,
    });
    const movRet = makeMovement({
      id: 'mov-br-ret',
      direction: 'inflow',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Devolucion nomina proveedor',
      postedAt: T2,
      recordedAt: T2,
    });
    const movRetry = makeMovement({
      id: 'mov-br-retry',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Transferencia reintento proveedor',
      postedAt: T3,
      recordedAt: T3,
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [batch1],
      existingAllocations: [],
      newMovements: [movPay, movRet, movRetry],
    });

    const retryProps = props.filter((p) => p.movementId === 'mov-br-retry');
    expect(retryProps).toHaveLength(2);
    expect(retryProps.every((p) => p.allocationKind === 'grouped_payment_split')).toBe(true);
  });

  it('refreshes grouped-payment returned state when reversed via separate per-invoice folio refunds in the same run', () => {
    const oblA = makeObligation({ id: 'obl-pir-a', folio: '9871', issuerRut: '76111222-8', amountClp: 40_000 });
    const oblB = makeObligation({ id: 'obl-pir-b', folio: '9872', issuerRut: '76111222-8', amountClp: 60_000 });
    const batch1: ExportedBatchForReconciliation = {
      batchId: 'batch-pir-1',
      totalAmountClp: 100_000,
      recordedAt: T0,
      currency: 'CLP',
      items: [
        { obligationId: 'obl-pir-a', netAmountClp: 40_000 },
        { obligationId: 'obl-pir-b', netAmountClp: 60_000 },
      ],
    };

    const movPay = makeMovement({
      id: 'mov-pir-pay',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Pago nomina proveedor',
      postedAt: T1,
      recordedAt: T1,
    });
    const movRetA = makeMovement({
      id: 'mov-pir-ret-a',
      direction: 'inflow',
      amountClp: 40_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9871',
      description: 'Devolucion Factura 9871',
      postedAt: T2,
      recordedAt: T2,
    });
    const movRetB = makeMovement({
      id: 'mov-pir-ret-b',
      direction: 'inflow',
      amountClp: 60_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9872',
      description: 'Devolucion Factura 9872',
      postedAt: T2,
      recordedAt: T2,
    });
    const movRetry = makeMovement({
      id: 'mov-pir-retry',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Transferencia reintento proveedor',
      postedAt: T3,
      recordedAt: T3,
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [batch1],
      existingAllocations: [],
      newMovements: [movPay, movRetA, movRetB, movRetry],
    });

    const retryProps = props.filter((p) => p.movementId === 'mov-pir-retry');
    expect(retryProps).toHaveLength(2);
    expect(retryProps.every((p) => p.allocationKind === 'grouped_payment_split')).toBe(true);
  });

  it('holds a consolidated 100-CLP return without folio when same-supplier 40-CLP and 60-CLP invoices were paid via separate outflows', () => {
    const oblA = makeObligation({ id: 'obl-crsep-a', folio: '9881', issuerRut: '76111222-8', amountClp: 40_000 });
    const oblB = makeObligation({ id: 'obl-crsep-b', folio: '9882', issuerRut: '76111222-8', amountClp: 60_000 });
    const movPayA = makeMovement({
      id: 'mov-crsep-a',
      amountClp: 40_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9881',
      description: 'TEF Factura 9881',
      postedAt: T1,
      recordedAt: T1,
    });
    const movPayB = makeMovement({
      id: 'mov-crsep-b',
      amountClp: 60_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9882',
      description: 'TEF Factura 9882',
      postedAt: T1,
      recordedAt: T1,
    });
    const movConsolidatedRet = makeMovement({
      id: 'mov-crsep-ret100',
      direction: 'inflow',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Devolucion consolidada proveedor sin referencia',
      postedAt: T2,
      recordedAt: T2,
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: [],
      newMovements: [movPayA, movPayB, movConsolidatedRet],
    });

    const retProps = props.filter((p) => p.movementId === 'mov-crsep-ret100');
    expect(retProps).toHaveLength(1);
    expect(retProps[0]!.allocationKind).toBe('ambiguous_hold');
    expect(retProps[0]!.candidateObligationIds).toEqual(['obl-crsep-a', 'obl-crsep-b']);
  });

  it('holds a 100-CLP return without folio when same-supplier separate payments A=100 compete with consolidated B=40 + C=60', () => {
    const oblA = makeObligation({ id: 'obl-crs-a', folio: '9891', issuerRut: '76111222-8', amountClp: 100_000 });
    const oblB = makeObligation({ id: 'obl-crs-b', folio: '9892', issuerRut: '76111222-8', amountClp: 40_000 });
    const oblC = makeObligation({ id: 'obl-crs-c', folio: '9893', issuerRut: '76111222-8', amountClp: 60_000 });

    const movPayA = makeMovement({
      id: 'mov-crs-a',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9891',
      description: 'TEF Factura 9891',
      postedAt: T1,
      recordedAt: T1,
    });
    const movPayB = makeMovement({
      id: 'mov-crs-b',
      amountClp: 40_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9892',
      description: 'TEF Factura 9892',
      postedAt: T1,
      recordedAt: T1,
    });
    const movPayC = makeMovement({
      id: 'mov-crs-c',
      amountClp: 60_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9893',
      description: 'TEF Factura 9893',
      postedAt: T1,
      recordedAt: T1,
    });
    const movRet100 = makeMovement({
      id: 'mov-crs-ret100',
      direction: 'inflow',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Devolucion proveedor sin referencia',
      postedAt: T2,
      recordedAt: T2,
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB, oblC],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: [],
      newMovements: [movPayA, movPayB, movPayC, movRet100],
    });

    const retProps = props.filter((p) => p.movementId === 'mov-crs-ret100');
    expect(retProps).toHaveLength(1);
    expect(retProps[0]!.allocationKind).toBe('ambiguous_hold');
    expect(retProps[0]!.candidateObligationIds).toEqual(['obl-crs-a', 'obl-crs-b', 'obl-crs-c']);

    const evaluated = evaluateBatchReconciliationDossiers({
      obligations: [oblA, oblB, oblC],
      creditNotes: [],
      exportedBatches: [],
      snapshots: [makeSnapshot({ windowStart: T0, windowEnd: T2, recordedAt: T2 })],
      movements: [movPayA, movPayB, movPayC, movRet100],
      allocations: toPersisted(props, T2),
      evaluatedAt: T2,
    });
    expect(evaluated.unresolvedAmbiguities).toHaveLength(1);
    for (const d of evaluated.dossiers) {
      expect(d.status).toBe('unknown');
      expect(d.mayRepeatPayment).toBe(false);
    }
  });

  it('holds a 100-CLP return without folio when exported batch {A=40, B=60} competes with separate payments {C=30, D=70}', () => {
    const oblA = makeObligation({ id: 'obl-crb-a', folio: '9894', issuerRut: '76111222-8', amountClp: 40_000 });
    const oblB = makeObligation({ id: 'obl-crb-b', folio: '9895', issuerRut: '76111222-8', amountClp: 60_000 });
    const oblC = makeObligation({ id: 'obl-crb-c', folio: '9896', issuerRut: '76111222-8', amountClp: 30_000 });
    const oblD = makeObligation({ id: 'obl-crb-d', folio: '9897', issuerRut: '76111222-8', amountClp: 70_000 });
    const batchAB: ExportedBatchForReconciliation = {
      batchId: 'batch-crb-ab',
      totalAmountClp: 100_000,
      recordedAt: T0,
      currency: 'CLP',
      items: [
        { obligationId: 'obl-crb-a', netAmountClp: 40_000 },
        { obligationId: 'obl-crb-b', netAmountClp: 60_000 },
      ],
    };

    const movPayAB = makeMovement({
      id: 'mov-crb-ab',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Pago nomina proveedor',
      postedAt: T1,
      recordedAt: T1,
    });
    const movPayC = makeMovement({
      id: 'mov-crb-c',
      amountClp: 30_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9896',
      description: 'TEF Factura 9896',
      postedAt: T1,
      recordedAt: T1,
    });
    const movPayD = makeMovement({
      id: 'mov-crb-d',
      amountClp: 70_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9897',
      description: 'TEF Factura 9897',
      postedAt: T1,
      recordedAt: T1,
    });
    const movRet100 = makeMovement({
      id: 'mov-crb-ret100',
      direction: 'inflow',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Devolucion proveedor sin referencia',
      postedAt: T2,
      recordedAt: T2,
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB, oblC, oblD],
      creditNotes: [],
      exportedBatches: [batchAB],
      existingAllocations: [],
      newMovements: [movPayAB, movPayC, movPayD, movRet100],
    });

    const retProps = props.filter((p) => p.movementId === 'mov-crb-ret100');
    expect(retProps).toHaveLength(1);
    expect(retProps[0]!.allocationKind).toBe('ambiguous_hold');
    expect(retProps[0]!.candidateObligationIds).toEqual([
      'obl-crb-a',
      'obl-crb-b',
      'obl-crb-c',
      'obl-crb-d',
    ]);
  });

  it('holds a 40-CLP return without folio when single payment A=40 competes with an unreversed 40-CLP installment of B=100 (paid 40+60)', () => {
    const oblA = makeObligation({ id: 'obl-cri-a', folio: '9898', issuerRut: '76111222-8', amountClp: 40_000 });
    const oblB = makeObligation({ id: 'obl-cri-b', folio: '9899', issuerRut: '76111222-8', amountClp: 100_000 });

    const movPayA = makeMovement({
      id: 'mov-cri-a',
      amountClp: 40_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9898',
      description: 'TEF Factura 9898',
      postedAt: T1,
      recordedAt: T1,
    });
    const movPayB1 = makeMovement({
      id: 'mov-cri-b1',
      amountClp: 40_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9899',
      description: 'Abono Factura 9899',
      postedAt: T1,
      recordedAt: T1,
    });
    const movPayB2 = makeMovement({
      id: 'mov-cri-b2',
      amountClp: 60_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9899',
      description: 'Saldo Factura 9899',
      postedAt: T1,
      recordedAt: T1,
    });
    const movRet40 = makeMovement({
      id: 'mov-cri-ret40',
      direction: 'inflow',
      amountClp: 40_000,
      counterpartyRut: '76111222-8',
      description: 'Devolucion proveedor sin referencia',
      postedAt: T2,
      recordedAt: T2,
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: [],
      newMovements: [movPayA, movPayB1, movPayB2, movRet40],
    });

    const retProps = props.filter((p) => p.movementId === 'mov-cri-ret40');
    expect(retProps).toHaveLength(1);
    expect(retProps[0]!.allocationKind).toBe('ambiguous_hold');
    expect(retProps[0]!.candidateObligationIds).toEqual(['obl-cri-a', 'obl-cri-b']);
  });

  it('holds a folio-less 40-CLP outflow when A=100 was paid via 40+60 installments and open B=40 exists (possible duplicate installment)', () => {
    const oblA = makeObligation({ id: 'obl-pi-a', folio: '9901', issuerRut: '76111222-8', amountClp: 100_000 });
    const oblB = makeObligation({ id: 'obl-pi-b', folio: '9902', issuerRut: '76111222-8', amountClp: 40_000 });

    const movA1 = makeMovement({
      id: 'mov-pi-a1',
      amountClp: 40_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9901',
      description: 'Abono Factura 9901',
      postedAt: T1,
      recordedAt: T1,
    });
    const movA2 = makeMovement({
      id: 'mov-pi-a2',
      amountClp: 60_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9901',
      description: 'Saldo Factura 9901',
      postedAt: T1,
      recordedAt: T1,
    });
    const movDupOrB = makeMovement({
      id: 'mov-pi-40',
      amountClp: 40_000,
      counterpartyRut: '76111222-8',
      description: 'Transferencia proveedor sin referencia',
      postedAt: T2,
      recordedAt: T2,
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: [],
      newMovements: [movA1, movA2, movDupOrB],
    });

    const thirdProps = props.filter((p) => p.movementId === 'mov-pi-40');
    expect(thirdProps).toHaveLength(1);
    expect(thirdProps[0]!.allocationKind).toBe('ambiguous_hold');
    expect(thirdProps[0]!.candidateObligationIds).toEqual(['obl-pi-a', 'obl-pi-b']);

    const evaluated = evaluateBatchReconciliationDossiers({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [],
      snapshots: [makeSnapshot({ windowStart: T0, windowEnd: T2, recordedAt: T2 })],
      movements: [movA1, movA2, movDupOrB],
      allocations: toPersisted(props, T2),
      evaluatedAt: T2,
    });
    expect(evaluated.unresolvedAmbiguities).toHaveLength(1);
    for (const d of evaluated.dossiers) {
      expect(d.status).toBe('unknown');
      expect(d.mayRepeatPayment).toBe(false);
    }
  });

  it('holds a folio-less 40-CLP outflow when A=100 has an unreversed 40-CLP installment and open subset {B=15, C=25} sums to 40', () => {
    const oblA = makeObligation({ id: 'obl-pis-a', folio: '9903', issuerRut: '76111222-8', amountClp: 100_000 });
    const oblB = makeObligation({ id: 'obl-pis-b', folio: '9904', issuerRut: '76111222-8', amountClp: 15_000 });
    const oblC = makeObligation({ id: 'obl-pis-c', folio: '9905', issuerRut: '76111222-8', amountClp: 25_000 });

    const movA1 = makeMovement({
      id: 'mov-pis-a1',
      amountClp: 40_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9903',
      description: 'Abono Factura 9903',
      postedAt: T1,
      recordedAt: T1,
    });
    const movA2 = makeMovement({
      id: 'mov-pis-a2',
      amountClp: 60_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9903',
      description: 'Saldo Factura 9903',
      postedAt: T1,
      recordedAt: T1,
    });
    const mov40 = makeMovement({
      id: 'mov-pis-40',
      amountClp: 40_000,
      counterpartyRut: '76111222-8',
      description: 'Transferencia proveedor sin referencia',
      postedAt: T2,
      recordedAt: T2,
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB, oblC],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: [],
      newMovements: [movA1, movA2, mov40],
    });

    const thirdProps = props.filter((p) => p.movementId === 'mov-pis-40');
    expect(thirdProps).toHaveLength(1);
    expect(thirdProps[0]!.allocationKind).toBe('ambiguous_hold');
    expect(thirdProps[0]!.candidateObligationIds).toEqual(['obl-pis-a', 'obl-pis-b', 'obl-pis-c']);
  });

  it('allocates B=40 cleanly when A=100 prior 40-CLP installment was already returned', () => {
    const oblA = makeObligation({ id: 'obl-pir2-a', folio: '9906', issuerRut: '76111222-8', amountClp: 100_000 });
    const oblB = makeObligation({ id: 'obl-pir2-b', folio: '9907', issuerRut: '76111222-8', amountClp: 40_000 });

    const movA1 = makeMovement({
      id: 'mov-pir2-a1',
      amountClp: 40_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9906',
      description: 'Abono Factura 9906',
      postedAt: T1,
      recordedAt: T1,
    });
    const movA1Ret = makeMovement({
      id: 'mov-pir2-a1-ret',
      direction: 'inflow',
      amountClp: 40_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9906',
      description: 'Devolucion Factura 9906',
      postedAt: T2,
      recordedAt: T2,
    });
    const movB40 = makeMovement({
      id: 'mov-pir2-b40',
      amountClp: 40_000,
      counterpartyRut: '76111222-8',
      description: 'Transferencia proveedor sin referencia',
      postedAt: T3,
      recordedAt: T3,
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: [],
      newMovements: [movA1, movA1Ret, movB40],
    });

    const bProps = props.filter((p) => p.movementId === 'mov-pir2-b40');
    expect(bProps).toHaveLength(1);
    expect(bProps[0]!.allocationKind).toBe('payment_match');
    expect(bProps[0]!.obligationId).toBe('obl-pir2-b');
  });

  it('holds a folio-less supplier outflow exceeding the remaining balance of the supplier sole open invoice (60 paid + 70 outflow on 100 invoice)', () => {
    const obl = makeObligation({ id: 'obl-exc-1', folio: '9911', issuerRut: '76111222-8', amountClp: 100_000 });
    const mov60 = makeMovement({
      id: 'mov-exc-60',
      amountClp: 60_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9911',
      description: 'Abono Factura 9911',
      postedAt: T1,
      recordedAt: T1,
    });
    const mov70 = makeMovement({
      id: 'mov-exc-70',
      amountClp: 70_000,
      counterpartyRut: '76111222-8',
      description: 'Transferencia proveedor sin referencia',
      postedAt: T2,
      recordedAt: T2,
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: [],
      newMovements: [mov60, mov70],
    });

    const secondProps = props.filter((p) => p.movementId === 'mov-exc-70');
    expect(secondProps).toHaveLength(1);
    expect(secondProps[0]!.allocationKind).toBe('ambiguous_hold');
    expect(secondProps[0]!.candidateObligationIds).toEqual(['obl-exc-1']);
    expect(secondProps[0]!.causeCode).toBe('EXCESS_OUTFLOW_WITHOUT_FOLIO_REQUIRES_HUMAN_REVIEW');
  });

  it('does NOT hold Supplier A exported 100-CLP invoice for a 100-CLP outflow explicitly naming unrelated Supplier B', () => {
    const oblA = makeObligation({ id: 'obl-unrel-a', folio: '9912', issuerRut: '76111222-8', amountClp: 100_000 });
    const batchA: ExportedBatchForReconciliation = {
      batchId: 'batch-unrel-a',
      totalAmountClp: 100_000,
      recordedAt: T0,
      currency: 'CLP',
      items: [{ obligationId: 'obl-unrel-a', netAmountClp: 100_000 }],
    };
    const movOtherSupplier = makeMovement({
      id: 'mov-unrel-b',
      amountClp: 100_000,
      counterpartyRut: '77111222-6',
      description: 'Transferencia a otro proveedor sin referencia',
      postedAt: T1,
      recordedAt: T1,
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA],
      creditNotes: [],
      exportedBatches: [batchA],
      existingAllocations: [],
      newMovements: [movOtherSupplier],
    });

    expect(props).toHaveLength(0);
  });

  it('includes open partial-payment target B=100 in prior-installment duplicate hold when A=100 was settled by 40+60 and a folio-less 40 outflow arrives', () => {
    const oblA = makeObligation({ id: 'obl-pip-a', folio: '9913', issuerRut: '76111222-8', amountClp: 100_000 });
    const oblB = makeObligation({ id: 'obl-pip-b', folio: '9914', issuerRut: '76111222-8', amountClp: 100_000 });

    const movA1 = makeMovement({
      id: 'mov-pip-a1',
      amountClp: 40_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9913',
      description: 'Abono Factura 9913',
      postedAt: T1,
      recordedAt: T1,
    });
    const movA2 = makeMovement({
      id: 'mov-pip-a2',
      amountClp: 60_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9913',
      description: 'Saldo Factura 9913',
      postedAt: T1,
      recordedAt: T1,
    });
    const mov40 = makeMovement({
      id: 'mov-pip-40',
      amountClp: 40_000,
      counterpartyRut: '76111222-8',
      description: 'Transferencia proveedor sin referencia',
      postedAt: T2,
      recordedAt: T2,
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: [],
      newMovements: [movA1, movA2, mov40],
    });

    const thirdProps = props.filter((p) => p.movementId === 'mov-pip-40');
    expect(thirdProps).toHaveLength(1);
    expect(thirdProps[0]!.allocationKind).toBe('ambiguous_hold');
    expect(thirdProps[0]!.candidateObligationIds).toEqual(['obl-pip-a', 'obl-pip-b']);

    const evaluated = evaluateBatchReconciliationDossiers({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [],
      snapshots: [makeSnapshot({ windowStart: T0, windowEnd: T2, recordedAt: T2 })],
      movements: [movA1, movA2, mov40],
      allocations: toPersisted(props, T2),
      evaluatedAt: T2,
    });
    expect(evaluated.unresolvedAmbiguities).toHaveLength(1);
    for (const d of evaluated.dossiers) {
      expect(d.status).toBe('unknown');
      expect(d.mayRepeatPayment).toBe(false);
    }
  });

  it('includes open partial-payment target C=200 in duplicate grouped-batch hold when same-supplier batch {A=40, B=60} was paid and a folio-less 100 outflow arrives', () => {
    const oblA = makeObligation({ id: 'obl-dupbo-a', folio: '9915', issuerRut: '76111222-8', amountClp: 40_000 });
    const oblB = makeObligation({ id: 'obl-dupbo-b', folio: '9916', issuerRut: '76111222-8', amountClp: 60_000 });
    const oblC = makeObligation({ id: 'obl-dupbo-c', folio: '9917', issuerRut: '76111222-8', amountClp: 200_000 });
    const batchAB: ExportedBatchForReconciliation = {
      batchId: 'batch-dupbo-ab',
      totalAmountClp: 100_000,
      recordedAt: T0,
      currency: 'CLP',
      items: [
        { obligationId: 'obl-dupbo-a', netAmountClp: 40_000 },
        { obligationId: 'obl-dupbo-b', netAmountClp: 60_000 },
      ],
    };
    const movPay1 = makeMovement({
      id: 'mov-dupbo-1',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Pago nomina proveedor',
      postedAt: T1,
      recordedAt: T1,
    });
    const movPay2 = makeMovement({
      id: 'mov-dupbo-2',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Transferencia proveedor sin referencia',
      postedAt: T2,
      recordedAt: T2,
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB, oblC],
      creditNotes: [],
      exportedBatches: [batchAB],
      existingAllocations: [],
      newMovements: [movPay1, movPay2],
    });

    const secondProps = props.filter((p) => p.movementId === 'mov-dupbo-2');
    expect(secondProps).toHaveLength(1);
    expect(secondProps[0]!.allocationKind).toBe('ambiguous_hold');
    expect(secondProps[0]!.candidateObligationIds).toEqual([
      'obl-dupbo-a',
      'obl-dupbo-b',
      'obl-dupbo-c',
    ]);
  });

  it('re-allocates a fully returned 40+60 batch on a RUT-less/folio-less Pago nomina retry and holds any subsequent duplicate', () => {
    const oblA = makeObligation({ id: 'obl-rbr-a', folio: '9918', issuerRut: '76111222-8', amountClp: 40_000 });
    const oblB = makeObligation({ id: 'obl-rbr-b', folio: '9919', issuerRut: '77111222-6', amountClp: 60_000 });
    const batchAB: ExportedBatchForReconciliation = {
      batchId: 'batch-rbr-ab',
      totalAmountClp: 100_000,
      recordedAt: T0,
      currency: 'CLP',
      items: [
        { obligationId: 'obl-rbr-a', netAmountClp: 40_000 },
        { obligationId: 'obl-rbr-b', netAmountClp: 60_000 },
      ],
    };

    const movPay1 = makeMovement({
      id: 'mov-rbr-pay1',
      amountClp: 100_000,
      counterpartyRut: null,
      description: 'Pago nomina lote uno',
      postedAt: T1,
      recordedAt: T1,
    });
    const movRet1 = makeMovement({
      id: 'mov-rbr-ret1',
      direction: 'inflow',
      amountClp: 100_000,
      counterpartyRut: null,
      description: 'Devolucion nomina lote uno',
      postedAt: T2,
      recordedAt: T2,
    });
    const movRetry = makeMovement({
      id: 'mov-rbr-retry',
      amountClp: 100_000,
      counterpartyRut: null,
      description: 'Pago nomina reintento sin rut',
      postedAt: T3,
      recordedAt: T3,
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [batchAB],
      existingAllocations: [],
      newMovements: [movPay1, movRet1, movRetry],
    });

    const retryProps = props.filter((p) => p.movementId === 'mov-rbr-retry');
    expect(retryProps).toHaveLength(2);
    expect(retryProps.every((p) => p.allocationKind === 'grouped_payment_split')).toBe(true);

    const evaluated = evaluateBatchReconciliationDossiers({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [batchAB],
      snapshots: [makeSnapshot({ windowStart: T0, windowEnd: T3, recordedAt: T3 })],
      movements: [movPay1, movRet1, movRetry],
      allocations: toPersisted(props, T3),
      evaluatedAt: T3,
    });
    for (const d of evaluated.dossiers) {
      expect(d.status).toBe('paid');
      expect(d.mayRepeatPayment).toBe(false);
    }

    // A subsequent 3rd 100-CLP outflow after the retry MUST be held as a duplicate grouped payment
    const movDupAfterRetry = makeMovement({
      id: 'mov-rbr-dup3',
      amountClp: 100_000,
      counterpartyRut: null,
      description: 'Pago nomina duplicado posterior',
      postedAt: T3,
      recordedAt: T3,
    });
    const propsWithDup = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [batchAB],
      existingAllocations: toPersisted(props, T3),
      newMovements: [movDupAfterRetry],
      movementPostedAtById: new Map([
        ['mov-rbr-pay1', T1],
        ['mov-rbr-ret1', T2],
        ['mov-rbr-retry', T3],
      ]),
    });
    expect(propsWithDup).toHaveLength(1);
    expect(propsWithDup[0]!.allocationKind).toBe('ambiguous_hold');
    expect(propsWithDup[0]!.causeCode).toBe(
      'POSSIBLE_DUPLICATE_GROUPED_BATCH_PAYMENT_REQUIRES_HUMAN_REVIEW',
    );
    expect(propsWithDup[0]!.candidateObligationIds).toEqual(['obl-rbr-a', 'obl-rbr-b']);
  });

  it('holds ambiguous_hold when a returned 40+60 batch competes with a fresh 30+70 batch on a RUT-less 100-CLP Pago nomina', () => {
    const oblA = makeObligation({ id: 'obl-rbc-a', folio: '9920', issuerRut: '76111222-8', amountClp: 40_000 });
    const oblB = makeObligation({ id: 'obl-rbc-b', folio: '9921', issuerRut: '77111222-6', amountClp: 60_000 });
    const oblC = makeObligation({ id: 'obl-rbc-c', folio: '9922', issuerRut: '76111222-8', amountClp: 30_000 });
    const oblD = makeObligation({ id: 'obl-rbc-d', folio: '9923', issuerRut: '77111222-6', amountClp: 70_000 });
    const batch1: ExportedBatchForReconciliation = {
      batchId: 'batch-rbc-1',
      totalAmountClp: 100_000,
      recordedAt: T0,
      currency: 'CLP',
      items: [
        { obligationId: 'obl-rbc-a', netAmountClp: 40_000 },
        { obligationId: 'obl-rbc-b', netAmountClp: 60_000 },
      ],
    };
    const batch2: ExportedBatchForReconciliation = {
      batchId: 'batch-rbc-2',
      totalAmountClp: 100_000,
      recordedAt: T2,
      currency: 'CLP',
      items: [
        { obligationId: 'obl-rbc-c', netAmountClp: 30_000 },
        { obligationId: 'obl-rbc-d', netAmountClp: 70_000 },
      ],
    };

    const movPay1 = makeMovement({
      id: 'mov-rbc-pay1',
      amountClp: 100_000,
      counterpartyRut: null,
      description: 'Pago nomina lote uno',
      postedAt: T1,
      recordedAt: T1,
    });
    const movRet1 = makeMovement({
      id: 'mov-rbc-ret1',
      direction: 'inflow',
      amountClp: 100_000,
      counterpartyRut: null,
      description: 'Devolucion nomina lote uno',
      postedAt: T2,
      recordedAt: T2,
    });
    const movAmb = makeMovement({
      id: 'mov-rbc-amb',
      amountClp: 100_000,
      counterpartyRut: null,
      description: 'Pago nomina ambiguo',
      postedAt: T3,
      recordedAt: T3,
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB, oblC, oblD],
      creditNotes: [],
      exportedBatches: [batch1, batch2],
      existingAllocations: [],
      newMovements: [movPay1, movRet1, movAmb],
    });

    const ambProps = props.filter((p) => p.movementId === 'mov-rbc-amb');
    expect(ambProps).toHaveLength(1);
    expect(ambProps[0]!.allocationKind).toBe('ambiguous_hold');
    expect(ambProps[0]!.candidateObligationIds).toEqual([
      'obl-rbc-a',
      'obl-rbc-b',
      'obl-rbc-c',
      'obl-rbc-d',
    ]);
  });

  it('includes unexported open partial-payment target C=100 in exact-match duplicate hold when A=100 (40+60) and open B=40 compete on a folio-less 40 outflow', () => {
    const oblA = makeObligation({ id: 'obl-emdh-a', folio: '9924', issuerRut: '76111222-8', amountClp: 100_000 });
    const oblB = makeObligation({ id: 'obl-emdh-b', folio: '9925', issuerRut: '76111222-8', amountClp: 40_000 });
    const oblC = makeObligation({ id: 'obl-emdh-c', folio: '9926', issuerRut: '76111222-8', amountClp: 100_000 });

    const movA1 = makeMovement({
      id: 'mov-emdh-a1',
      amountClp: 40_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9924',
      description: 'Abono Factura 9924',
      postedAt: T1,
      recordedAt: T1,
    });
    const movA2 = makeMovement({
      id: 'mov-emdh-a2',
      amountClp: 60_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9924',
      description: 'Saldo Factura 9924',
      postedAt: T1,
      recordedAt: T1,
    });
    const mov40 = makeMovement({
      id: 'mov-emdh-40',
      amountClp: 40_000,
      counterpartyRut: '76111222-8',
      description: 'Transferencia proveedor sin referencia',
      postedAt: T2,
      recordedAt: T2,
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB, oblC],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: [],
      newMovements: [movA1, movA2, mov40],
    });

    const holdProps = props.filter((p) => p.movementId === 'mov-emdh-40');
    expect(holdProps).toHaveLength(1);
    expect(holdProps[0]!.allocationKind).toBe('ambiguous_hold');
    expect(holdProps[0]!.candidateObligationIds).toEqual(['obl-emdh-a', 'obl-emdh-b', 'obl-emdh-c']);
  });

  it('holds a second distinct unattributed 100-CLP debit (no RUT, no folio) against a settled exported single-item 100-CLP invoice', () => {
    const obl = makeObligation({ id: 'obl-sdup-1', folio: '9927', issuerRut: '76111222-8', amountClp: 100_000 });
    const batch: ExportedBatchForReconciliation = {
      batchId: 'batch-sdup-1',
      totalAmountClp: 100_000,
      recordedAt: T0,
      currency: 'CLP',
      items: [{ obligationId: 'obl-sdup-1', netAmountClp: 100_000 }],
    };
    const movPay1 = makeMovement({
      id: 'mov-sdup-1',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9927',
      description: 'TEF Factura 9927',
      postedAt: T1,
      recordedAt: T1,
    });
    const movUnattribDup = makeMovement({
      id: 'mov-sdup-2',
      amountClp: 100_000,
      counterpartyRut: null,
      referenceFolio: null,
      description: 'Cargo bancario sin datos',
      postedAt: T2,
      recordedAt: T2,
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [batch],
      existingAllocations: [],
      newMovements: [movPay1, movUnattribDup],
    });

    const secondProps = props.filter((p) => p.movementId === 'mov-sdup-2');
    expect(secondProps).toHaveLength(1);
    expect(secondProps[0]!.allocationKind).toBe('ambiguous_hold');
    expect(secondProps[0]!.causeCode).toBe('UNATTRIBUTED_OUTFLOW_MATCHES_EXPORTED_AMOUNT');
    expect(secondProps[0]!.candidateObligationIds).toEqual(['obl-sdup-1']);
  });

  it('holds both settled A=100 and open B=200 when a folio-less 100-CLP supplier outflow could duplicate A or partially pay B', () => {
    const oblA = makeObligation({ id: 'obl-so-a', folio: '9928', issuerRut: '76111222-8', amountClp: 100_000 });
    const oblB = makeObligation({ id: 'obl-so-b', folio: '9929', issuerRut: '76111222-8', amountClp: 200_000 });
    const movA = makeMovement({
      id: 'mov-so-a',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9928',
      description: 'TEF Factura 9928',
      postedAt: T1,
      recordedAt: T1,
    });
    const mov100 = makeMovement({
      id: 'mov-so-100',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Transferencia proveedor sin referencia',
      postedAt: T2,
      recordedAt: T2,
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: [],
      newMovements: [movA, mov100],
    });

    const secondProps = props.filter((p) => p.movementId === 'mov-so-100');
    expect(secondProps).toHaveLength(1);
    expect(secondProps[0]!.allocationKind).toBe('ambiguous_hold');
    expect(secondProps[0]!.candidateObligationIds).toEqual(['obl-so-a', 'obl-so-b']);
  });

  it('holds a RUT-less 100-CLP Pago nomina when open batch {A=40, B=60} competes with exported single invoice C=100', () => {
    const oblA = makeObligation({ id: 'obl-r2c-a', folio: '9930', issuerRut: '76111222-8', amountClp: 40_000 });
    const oblB = makeObligation({ id: 'obl-r2c-b', folio: '9931', issuerRut: '77111222-6', amountClp: 60_000 });
    const oblC = makeObligation({ id: 'obl-r2c-c', folio: '9932', issuerRut: '78111222-4', amountClp: 100_000 });
    const batchAB: ExportedBatchForReconciliation = {
      batchId: 'batch-r2c-ab',
      totalAmountClp: 100_000,
      recordedAt: T0,
      currency: 'CLP',
      items: [
        { obligationId: 'obl-r2c-a', netAmountClp: 40_000 },
        { obligationId: 'obl-r2c-b', netAmountClp: 60_000 },
      ],
    };
    const batchC: ExportedBatchForReconciliation = {
      batchId: 'batch-r2c-c',
      totalAmountClp: 100_000,
      recordedAt: T0,
      currency: 'CLP',
      items: [{ obligationId: 'obl-r2c-c', netAmountClp: 100_000 }],
    };
    const movNomina = makeMovement({
      id: 'mov-r2c-nom',
      amountClp: 100_000,
      counterpartyRut: null,
      description: 'Pago nomina lote sin rut',
      postedAt: T1,
      recordedAt: T1,
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB, oblC],
      creditNotes: [],
      exportedBatches: [batchAB, batchC],
      existingAllocations: [],
      newMovements: [movNomina],
    });

    expect(props).toHaveLength(1);
    expect(props[0]!.allocationKind).toBe('ambiguous_hold');
    expect(props[0]!.candidateObligationIds).toEqual(['obl-r2c-a', 'obl-r2c-b', 'obl-r2c-c']);
  });

  it('refreshes an unresolved ambiguous_hold monotonically via supersedesAllocationId when a new eligible invoice C arrives (and stays idempotent otherwise)', () => {
    const oblA = makeObligation({ id: 'obl-rh-a', folio: '9933', issuerRut: '76111222-8', amountClp: 100_000, issuedAt: T0 });
    const oblB = makeObligation({ id: 'obl-rh-b', folio: '9934', issuerRut: '76111222-8', amountClp: 100_000, issuedAt: T0 });
    const oblC = makeObligation({ id: 'obl-rh-c', folio: '9935', issuerRut: '76111222-8', amountClp: 100_000, issuedAt: T0 });

    const mov100 = makeMovement({
      id: 'mov-rh-100',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Transferencia proveedor sin folio',
      postedAt: T1,
      recordedAt: T1,
    });

    // 1. Initial run with A and B -> ambiguous_hold [A, B]
    const props1 = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: [],
      newMovements: [mov100],
    });
    expect(props1).toHaveLength(1);
    expect(props1[0]!.allocationKind).toBe('ambiguous_hold');
    expect(props1[0]!.candidateObligationIds).toEqual(['obl-rh-a', 'obl-rh-b']);

    const persisted1 = toPersisted(props1, T1);

    // 2. Idempotent re-run with no new invoices -> ZERO new proposals
    const propsIdem = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: persisted1,
      newMovements: [mov100],
    });
    expect(propsIdem).toHaveLength(0);

    // 3. New eligible invoice C=100 (issued before mov100) arrives -> emits superseding hold [A, B, C]
    const props2 = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB, oblC],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: persisted1,
      newMovements: [mov100],
    });
    expect(props2).toHaveLength(1);
    expect(props2[0]!.allocationKind).toBe('ambiguous_hold');
    expect(props2[0]!.candidateObligationIds).toEqual(['obl-rh-a', 'obl-rh-b', 'obl-rh-c']);
    expect(props2[0]!.supersedesAllocationId).toBe(persisted1[0]!.id);

    const persistedAll: PersistedAllocationRecord[] = [
      ...persisted1,
      {
        ...toPersisted(props2, T2)[0]!,
        id: 'alloc-hold-2',
        supersedesAllocationId: props2[0]!.supersedesAllocationId ?? null,
      },
    ];

    // 4. Subsequent re-run after hold-2 supersedes hold-1 -> ZERO new proposals
    const propsIdem2 = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB, oblC],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: persistedAll,
      newMovements: [mov100],
    });
    expect(propsIdem2).toHaveLength(0);

    // 5. Dossiers show A, B, and C all blocked (`unknown`, `mayRepeatPayment: false`) with 1 active hold
    const evaluated = evaluateBatchReconciliationDossiers({
      obligations: [oblA, oblB, oblC],
      creditNotes: [],
      exportedBatches: [],
      snapshots: [makeSnapshot({ windowStart: T0, windowEnd: T2, recordedAt: T2 })],
      movements: [mov100],
      allocations: persistedAll,
      evaluatedAt: T2,
    });
    expect(evaluated.unresolvedAmbiguities).toHaveLength(1);
    expect(evaluated.unresolvedAmbiguities[0]!.id).toBe('alloc-hold-2');
    for (const d of evaluated.dossiers) {
      expect(d.status).toBe('unknown');
      expect(d.mayRepeatPayment).toBe(false);
    }
  });

  it('never silently auto-resolves an already-held movement even if one competing invoice gets paid separately', () => {
    const oblA = makeObligation({ id: 'obl-nra-a', folio: '9936', issuerRut: '76111222-8', amountClp: 100_000, issuedAt: T0 });
    const oblB = makeObligation({ id: 'obl-nra-b', folio: '9937', issuerRut: '76111222-8', amountClp: 100_000, issuedAt: T0 });

    const movHeld = makeMovement({
      id: 'mov-nra-held',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Transferencia proveedor sin folio',
      postedAt: T1,
      recordedAt: T1,
    });
    const movPayA = makeMovement({
      id: 'mov-nra-paya',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9936',
      description: 'TEF Factura 9936',
      postedAt: T2,
      recordedAt: T2,
    });

    const initialHold = toPersisted(
      matchStatementMovementsToBatchesAndObligations({
        obligations: [oblA, oblB],
        creditNotes: [],
        exportedBatches: [],
        existingAllocations: [],
        newMovements: [movHeld],
      }),
      T1,
    );

    const nextProps = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: initialHold,
      newMovements: [movHeld, movPayA],
    });

    // Only movPayA matches A; movHeld MUST NOT silently turn into payment_match for B!
    expect(nextProps).toHaveLength(1);
    expect(nextProps[0]!.movementId).toBe('mov-nra-paya');
    expect(nextProps[0]!.obligationId).toBe('obl-nra-a');
  });

  it('holds both A=40 and B=100 when a folio-less 40-CLP supplier return could fully refund A or partially refund B', () => {
    const oblA = makeObligation({ id: 'obl-cpr-a', folio: '9938', issuerRut: '76111222-8', amountClp: 40_000 });
    const oblB = makeObligation({ id: 'obl-cpr-b', folio: '9939', issuerRut: '76111222-8', amountClp: 100_000 });

    const movPayA = makeMovement({
      id: 'mov-cpr-a',
      amountClp: 40_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9938',
      description: 'TEF Factura 9938',
      postedAt: T1,
      recordedAt: T1,
    });
    const movPayB = makeMovement({
      id: 'mov-cpr-b',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9939',
      description: 'TEF Factura 9939',
      postedAt: T1,
      recordedAt: T1,
    });
    const movRet40 = makeMovement({
      id: 'mov-cpr-ret40',
      direction: 'inflow',
      amountClp: 40_000,
      counterpartyRut: '76111222-8',
      description: 'Devolucion proveedor sin referencia',
      postedAt: T2,
      recordedAt: T2,
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: [],
      newMovements: [movPayA, movPayB, movRet40],
    });

    const retProps = props.filter((p) => p.movementId === 'mov-cpr-ret40');
    expect(retProps).toHaveLength(1);
    expect(retProps[0]!.allocationKind).toBe('ambiguous_hold');
    expect(retProps[0]!.candidateObligationIds).toEqual(['obl-cpr-a', 'obl-cpr-b']);

    const evaluated = evaluateBatchReconciliationDossiers({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [],
      snapshots: [makeSnapshot({ windowStart: T0, windowEnd: T2, recordedAt: T2 })],
      movements: [movPayA, movPayB, movRet40],
      allocations: toPersisted(props, T2),
      evaluatedAt: T2,
    });
    expect(evaluated.unresolvedAmbiguities).toHaveLength(1);
    for (const d of evaluated.dossiers) {
      expect(d.status).toBe('unknown');
      expect(d.mayRepeatPayment).toBe(false);
    }
  });

  it('holds both paid batch {A=40, B=60} and paid C=200 when a folio-less 100-CLP supplier return could reverse the batch or partially refund C', () => {
    const oblA = makeObligation({ id: 'obl-cpb-a', folio: '9940', issuerRut: '76111222-8', amountClp: 40_000 });
    const oblB = makeObligation({ id: 'obl-cpb-b', folio: '9941', issuerRut: '76111222-8', amountClp: 60_000 });
    const oblC = makeObligation({ id: 'obl-cpb-c', folio: '9942', issuerRut: '76111222-8', amountClp: 200_000 });
    const batchAB: ExportedBatchForReconciliation = {
      batchId: 'batch-cpb-ab',
      totalAmountClp: 100_000,
      recordedAt: T0,
      currency: 'CLP',
      items: [
        { obligationId: 'obl-cpb-a', netAmountClp: 40_000 },
        { obligationId: 'obl-cpb-b', netAmountClp: 60_000 },
      ],
    };

    const movPayAB = makeMovement({
      id: 'mov-cpb-ab',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Pago nomina proveedor',
      postedAt: T1,
      recordedAt: T1,
    });
    const movPayC = makeMovement({
      id: 'mov-cpb-c',
      amountClp: 200_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9942',
      description: 'TEF Factura 9942',
      postedAt: T1,
      recordedAt: T1,
    });
    const movRet100 = makeMovement({
      id: 'mov-cpb-ret100',
      direction: 'inflow',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Devolucion proveedor sin referencia',
      postedAt: T2,
      recordedAt: T2,
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB, oblC],
      creditNotes: [],
      exportedBatches: [batchAB],
      existingAllocations: [],
      newMovements: [movPayAB, movPayC, movRet100],
    });

    const retProps = props.filter((p) => p.movementId === 'mov-cpb-ret100');
    expect(retProps).toHaveLength(1);
    expect(retProps[0]!.allocationKind).toBe('ambiguous_hold');
    expect(retProps[0]!.candidateObligationIds).toEqual(['obl-cpb-a', 'obl-cpb-b', 'obl-cpb-c']);
  });

  it('holds a standalone RUT-less/folio-less 40-CLP partial return against a paid 100-CLP invoice in the fallback branch', () => {
    const obl = makeObligation({ id: 'obl-spr-1', folio: '9943', issuerRut: '76111222-8', amountClp: 100_000 });
    const movPay = makeMovement({
      id: 'mov-spr-pay',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9943',
      description: 'TEF Factura 9943',
      postedAt: T1,
      recordedAt: T1,
    });
    const movRetNoRut = makeMovement({
      id: 'mov-spr-ret40',
      direction: 'inflow',
      amountClp: 40_000,
      counterpartyRut: null,
      referenceFolio: null,
      description: 'Devolucion transferencia',
      postedAt: T2,
      recordedAt: T2,
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: [],
      newMovements: [movPay, movRetNoRut],
    });

    const retProps = props.filter((p) => p.movementId === 'mov-spr-ret40');
    expect(retProps).toHaveLength(1);
    expect(retProps[0]!.allocationKind).toBe('ambiguous_hold');
    expect(retProps[0]!.causeCode).toBe('PARTIAL_REFUND_WITHOUT_FOLIO_REQUIRES_HUMAN_REVIEW');
    expect(retProps[0]!.candidateObligationIds).toEqual(['obl-spr-1']);

    const evaluated = evaluateBatchReconciliationDossiers({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [],
      snapshots: [makeSnapshot({ windowStart: T0, windowEnd: T2, recordedAt: T2 })],
      movements: [movPay, movRetNoRut],
      allocations: toPersisted(props, T2),
      evaluatedAt: T2,
    });
    expect(evaluated.dossiers[0]!.status).toBe('unknown');
    expect(evaluated.dossiers[0]!.mayRepeatPayment).toBe(false);
  });

  it('reports missing_evidence / BANK_STATEMENT_DOES_NOT_COVER_BATCH_DATE when the only complete statement starts AFTER the batch export date', () => {
    const june2 = new Date('2026-06-02T12:00:00Z');
    const june3 = new Date('2026-06-03T00:00:00Z');
    const june5 = new Date('2026-06-05T23:59:59Z');
    const june10 = new Date('2026-06-10T00:00:00Z');

    const obl = makeObligation({
      id: 'obl-wstart-1',
      folio: '9944',
      issuerRut: '76111222-8',
      amountClp: 100_000,
      issuedAt: june2,
    });
    const batch: ExportedBatchForReconciliation = {
      batchId: 'batch-wstart-1',
      totalAmountClp: 100_000,
      recordedAt: june2,
      currency: 'CLP',
      items: [{ obligationId: 'obl-wstart-1', netAmountClp: 100_000 }],
    };

    const evaluated = evaluateBatchReconciliationDossiers({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [batch],
      snapshots: [
        makeSnapshot({
          id: 'snap-june3-5',
          windowStart: june3,
          windowEnd: june5,
          recordedAt: june5,
          validUntil: june10,
        }),
      ],
      movements: [],
      allocations: [],
      evaluatedAt: june5,
    });

    expect(evaluated.dossiers[0]!.status).toBe('missing_evidence');
    expect(evaluated.dossiers[0]!.reasonCode).toBe('BANK_STATEMENT_DOES_NOT_COVER_BATCH_DATE');
    expect(evaluated.dossiers[0]!.mayRepeatPayment).toBe(false);
  });

  it('holds a pre-export grouped batch rejection (posted 36h before batch export) for review instead of authorizing repeat payment', () => {
    const june7 = new Date('2026-06-07T00:00:00Z');
    const june8 = new Date('2026-06-08T12:00:00Z');
    const june9 = new Date('2026-06-09T12:00:00Z');

    const oblA = makeObligation({ id: 'obl-pgrej-a', folio: '9945', issuerRut: '76111222-8', amountClp: 40_000, issuedAt: june7 });
    const oblB = makeObligation({ id: 'obl-pgrej-b', folio: '9946', issuerRut: '76111222-8', amountClp: 60_000, issuedAt: june7 });
    const batchAB: ExportedBatchForReconciliation = {
      batchId: 'batch-pgrej-ab',
      totalAmountClp: 100_000,
      recordedAt: june8,
      currency: 'CLP',
      items: [
        { obligationId: 'obl-pgrej-a', netAmountClp: 40_000 },
        { obligationId: 'obl-pgrej-b', netAmountClp: 60_000 },
      ],
    };
    const movPreRej = makeMovement({
      id: 'mov-pgrej-100',
      direction: 'inflow',
      movementKind: 'bank_rejection_notice',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Rechazo nomina bancaria',
      postedAt: june7,
      recordedAt: june9,
    });

    const props = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [batchAB],
      existingAllocations: [],
      newMovements: [movPreRej],
    });
    expect(props).toHaveLength(1);
    expect(props[0]!.allocationKind).toBe('ambiguous_hold');
    expect(props[0]!.causeCode).toBe('PRE_EXPORT_REJECTION_REQUIRES_HUMAN_REVIEW');
    expect(props[0]!.candidateObligationIds).toEqual(['obl-pgrej-a', 'obl-pgrej-b']);

    const evaluated = evaluateBatchReconciliationDossiers({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [batchAB],
      snapshots: [
        makeSnapshot({
          windowStart: june7,
          windowEnd: june9,
          recordedAt: june9,
          validUntil: new Date('2026-06-15T00:00:00Z'),
        }),
      ],
      movements: [movPreRej],
      allocations: toPersisted(props, june9),
      evaluatedAt: june9,
    });
    for (const d of evaluated.dossiers) {
      expect(d.status).toBe('unknown');
      expect(d.mayRepeatPayment).toBe(false);
    }
  });

  it('keeps Pass-2 idempotent (no hold expansion) when a later same-day rejection reopens a paid sibling invoice (PR #63 Finding 1)', () => {
    const oblA = makeObligation({ id: 'obl-f1-a', folio: '9951', issuerRut: '76111222-8', amountClp: 100_000, issuedAt: T0 });
    const oblB = makeObligation({ id: 'obl-f1-b', folio: '9952', issuerRut: '76111222-8', amountClp: 100_000, issuedAt: T0 });

    const movPayA = makeMovement({
      id: 'mov-f1-pay-a',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9951',
      description: 'TEF Factura 9951',
      postedAt: T1,
      recordedAt: T2,
    });
    const movPartial = makeMovement({
      id: 'mov-f1-partial',
      amountClp: 40_000,
      counterpartyRut: '76111222-8',
      referenceFolio: null,
      description: 'Transferencia proveedor sin folio',
      postedAt: T1,
      recordedAt: T2,
    });
    const movRejA = makeMovement({
      id: 'mov-f1-rej-a',
      direction: 'inflow',
      movementKind: 'bank_rejection_notice',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9951',
      description: 'Rechazo TEF Factura 9951',
      postedAt: T1,
      recordedAt: T2,
    });

    const movements = [movPayA, movPartial, movRejA];
    const props1 = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: [],
      newMovements: movements,
    });

    const partialHold = props1.filter((p) => p.movementId === 'mov-f1-partial');
    expect(partialHold).toHaveLength(1);
    expect(partialHold[0]!.allocationKind).toBe('ambiguous_hold');
    expect(partialHold[0]!.candidateObligationIds).toEqual(['obl-f1-b']);

    const allocs1 = toPersisted(props1, T2);
    const props2 = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: allocs1,
      newMovements: movements,
    });
    expect(props2).toHaveLength(0);
  });

  it('never matches an unbatched folio-less rejection posted 1-2 days before an explicit-folio payment on Pass 2 or later import (PR #63 Finding 2)', () => {
    const day1 = new Date('2026-06-02T10:00:00Z');
    const day3 = new Date('2026-06-04T10:00:00Z');
    const obl = makeObligation({ id: 'obl-f2', folio: '9953', issuerRut: '76111222-8', amountClp: 100_000, issuedAt: T0 });

    const movRejEarly = makeMovement({
      id: 'mov-f2-rej',
      direction: 'inflow',
      movementKind: 'bank_rejection_notice',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      referenceFolio: null,
      description: 'Rechazo TEF proveedor sin folio',
      postedAt: day1,
      recordedAt: T3,
    });
    const movPayLater = makeMovement({
      id: 'mov-f2-pay',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9953',
      description: 'TEF Factura 9953',
      postedAt: day3,
      recordedAt: T3,
    });

    // Pass 1: rejection is strictly before payment -> skipped; payment matches
    const props1 = matchStatementMovementsToBatchesAndObligations({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: [],
      newMovements: [movRejEarly, movPayLater],
    });
    expect(props1).toHaveLength(1);
    expect(props1[0]!.movementId).toBe('mov-f2-pay');
    expect(props1[0]!.allocationKind).toBe('payment_match');

    // Pass 2: re-import identical statement -> 0 new proposals (never emits confirmed_rejection)
    const allocs1 = toPersisted(props1, T3);
    const props2 = matchStatementMovementsToBatchesAndObligations({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: allocs1,
      newMovements: [movRejEarly, movPayLater],
    });
    expect(props2).toHaveLength(0);

    // Separate later import of ONLY the earlier rejection with payment already persisted -> STILL 0 proposals!
    const propsSeparate = matchStatementMovementsToBatchesAndObligations({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: allocs1,
      newMovements: [movRejEarly],
      movementPostedAtById: new Map([['mov-f2-pay', day3]]),
    });
    expect(propsSeparate).toHaveLength(0);
  });

  it('keeps Pass-2 idempotent (no fresh ambiguous_hold) when a later rejection reopens a paid sole invoice after an earlier folio-less partial outflow (PR #63 Finding 3)', () => {
    const oblA = makeObligation({ id: 'obl-f3-a', folio: '9954', issuerRut: '76111222-8', amountClp: 100_000, issuedAt: T0 });

    const movPayA = makeMovement({
      id: 'mov-f3-pay-a',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9954',
      description: 'TEF Factura 9954',
      postedAt: T1,
      recordedAt: T3,
    });
    const movPartial = makeMovement({
      id: 'mov-f3-partial',
      amountClp: 40_000,
      counterpartyRut: '76111222-8',
      referenceFolio: null,
      description: 'Transferencia proveedor sin folio',
      postedAt: T1,
      recordedAt: T3,
    });
    const movRejLater = makeMovement({
      id: 'mov-f3-rej-a',
      direction: 'inflow',
      movementKind: 'bank_rejection_notice',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9954',
      description: 'Rechazo TEF Factura 9954',
      postedAt: T2,
      recordedAt: T3,
    });

    const movements = [movPayA, movPartial, movRejLater];
    const props1 = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: [],
      newMovements: movements,
    });
    expect(props1.filter((p) => p.movementId === 'mov-f3-partial')).toHaveLength(0);
    expect(props1.map((p) => p.movementId)).toEqual(['mov-f3-pay-a', 'mov-f3-rej-a']);

    const allocs1 = toPersisted(props1, T3);
    const props2 = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: allocs1,
      newMovements: movements,
    });
    expect(props2).toHaveLength(0);
  });

  it('preserves proposed no-debit grouped batch return markers across allocation rebuilds so a second rejection notice is held for review (PR #70 Codex P1)', () => {
    const oblA = makeObligation({ id: 'obl-c70-a', folio: '9961', issuerRut: '76111222-8', amountClp: 40_000, issuedAt: T0 });
    const oblB = makeObligation({ id: 'obl-c70-b', folio: '9962', issuerRut: '76111222-8', amountClp: 60_000, issuedAt: T0 });
    const oblOther = makeObligation({ id: 'obl-c70-other', folio: '9963', issuerRut: '77111222-6', amountClp: 50_000, issuedAt: T0 });
    const batchAB: ExportedBatchForReconciliation = {
      batchId: 'batch-c70-ab',
      totalAmountClp: 100_000,
      recordedAt: T0,
      currency: 'CLP',
      items: [
        { obligationId: 'obl-c70-a', netAmountClp: 40_000 },
        { obligationId: 'obl-c70-b', netAmountClp: 60_000 },
      ],
    };

    const movOther = makeMovement({
      id: 'mov-c70-other',
      amountClp: 50_000,
      counterpartyRut: '77111222-6',
      referenceFolio: '9963',
      description: 'TEF Factura 9963',
      postedAt: T1,
      recordedAt: T1,
    });
    const movRej1 = makeMovement({
      id: 'mov-c70-rej-1',
      direction: 'inflow',
      movementKind: 'bank_rejection_notice',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Rechazo nomina bancaria 1',
      postedAt: T1,
      recordedAt: T3,
    });
    const movRej2 = makeMovement({
      id: 'mov-c70-rej-2',
      direction: 'inflow',
      movementKind: 'bank_rejection_notice',
      amountClp: 100_000,
      counterpartyRut: '76111222-8',
      description: 'Rechazo nomina bancaria 2',
      postedAt: T2,
      recordedAt: T3,
    });

    const otherAlloc = toPersisted(
      matchStatementMovementsToBatchesAndObligations({
        obligations: [oblA, oblB, oblOther],
        creditNotes: [],
        exportedBatches: [batchAB],
        existingAllocations: [],
        newMovements: [movOther],
      }),
      T1,
    );

    // Pass 1 with an unrelated re-imported payment present (triggers allocation rebuilds):
    // movRej1 confirms against batchAB, and movRej2 MUST be held (NOT auto-confirmed!).
    const props1 = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB, oblOther],
      creditNotes: [],
      exportedBatches: [batchAB],
      existingAllocations: otherAlloc,
      newMovements: [movOther, movRej1, movRej2],
    });
    const rej1Props = props1.filter((p) => p.movementId === 'mov-c70-rej-1');
    const rej2Props = props1.filter((p) => p.movementId === 'mov-c70-rej-2');
    expect(rej1Props).toHaveLength(2);
    expect(rej1Props.every((p) => p.allocationKind === 'confirmed_rejection')).toBe(true);
    expect(rej2Props).toHaveLength(1);
    expect(rej2Props[0]!.allocationKind).toBe('ambiguous_hold');
    expect(rej2Props[0]!.candidateObligationIds).toEqual(['obl-c70-a', 'obl-c70-b']);

    // Pass 2 re-import stays at strict fixed point (0 new proposals).
    const allAllocs = [...otherAlloc, ...toPersisted(props1, T3).map((a, i) => ({ ...a, id: `c70-${i}` }))];
    const props2 = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB, oblOther],
      creditNotes: [],
      exportedBatches: [batchAB],
      existingAllocations: allAllocs,
      newMovements: [movOther, movRej1, movRej2],
    });
    expect(props2).toHaveLength(0);
  });

  it('Codex P2 regression (#70): applies timeline visibility consistently across snapshots so re-importing never exposes a future retry while hiding an earlier rejection', () => {
    const tPay = new Date('2026-06-02T10:00:00Z');
    const tNotice = new Date('2026-06-03T10:00:00Z');
    const tRej = new Date('2026-06-03T15:00:00Z');
    const tRetry = new Date('2026-06-04T10:00:00Z');
    const tImportA = new Date('2026-06-05T10:00:00Z');
    const tImportB = new Date('2026-06-06T10:00:00Z');

    const obl = makeObligation({
      id: 'obl-c70-p2',
      folio: '7002',
      issuerRut: '76111222-8',
      amountClp: 60,
      issuedAt: T0,
      effectiveAt: T0,
      recordedAt: T0,
    });

    // Snapshot A: 60-CLP payment, then an oversized 100-CLP rejection notice ordered before a valid 60-CLP rejection
    const movPay = makeMovement({
      id: 'mov-c70-p2-pay',
      sourceSnapshotId: 'snap-A',
      fitId: 'fit-p2-1',
      direction: 'outflow',
      movementKind: 'payment_outflow',
      amountClp: 60,
      counterpartyRut: '76111222-8',
      referenceFolio: '7002',
      description: 'TEF Factura 7002',
      postedAt: tPay,
      recordedAt: tImportA,
    });
    const movOversizedNotice = makeMovement({
      id: 'mov-c70-p2-oversized',
      sourceSnapshotId: 'snap-A',
      fitId: 'fit-p2-2',
      direction: 'inflow',
      movementKind: 'bank_rejection_notice',
      amountClp: 100,
      counterpartyRut: '76111222-8',
      referenceFolio: null,
      description: 'Rechazo transferencia bancaria sin folio',
      postedAt: tNotice,
      recordedAt: tImportA,
    });
    const movValidRej = makeMovement({
      id: 'mov-c70-p2-rej',
      sourceSnapshotId: 'snap-A',
      fitId: 'fit-p2-3',
      direction: 'inflow',
      movementKind: 'bank_rejection_notice',
      amountClp: 60,
      counterpartyRut: '76111222-8',
      referenceFolio: '7002',
      description: 'Rechazo Factura 7002',
      postedAt: tRej,
      recordedAt: tImportA,
    });
    // Snapshot B: later 60-CLP retry payment
    const movRetry = makeMovement({
      id: 'mov-c70-p2-retry',
      sourceSnapshotId: 'snap-B',
      fitId: 'fit-p2-4',
      direction: 'outflow',
      movementKind: 'payment_outflow',
      amountClp: 60,
      counterpartyRut: '76111222-8',
      referenceFolio: '7002',
      description: 'Reintento TEF Factura 7002',
      postedAt: tRetry,
      recordedAt: tImportB,
    });

    const allMovements = [movPay, movOversizedNotice, movValidRej, movRetry];

    // (a) Single-pass multi-snapshot import followed by Pass-2 re-import
    const singlePass1 = matchStatementMovementsToBatchesAndObligations({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: [],
      newMovements: allMovements,
    });
    expect(singlePass1.map((p) => [p.movementId, p.allocationKind])).toEqual([
      ['mov-c70-p2-pay', 'payment_match'],
      ['mov-c70-p2-rej', 'confirmed_rejection'],
      ['mov-c70-p2-retry', 'payment_match'],
    ]);

    const singleAllocs1 = toPersisted(singlePass1, tImportB);
    const singlePass2 = matchStatementMovementsToBatchesAndObligations({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: singleAllocs1,
      newMovements: allMovements,
    });
    // Without consistent cross-snapshot visibility, movOversizedNotice hides movValidRej (-60)
    // while exposing movRetry (+60), producing phantom netPaidClp=120 and a spurious ambiguous_hold.
    expect(singlePass2).toHaveLength(0);

    // (b) Incremental multi-snapshot import (Snapshot A at tImportA, then Snapshot B at tImportB, then re-import)
    const incPassA = matchStatementMovementsToBatchesAndObligations({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: [],
      newMovements: [movPay, movOversizedNotice, movValidRej],
    });
    const allocsA = toPersisted(incPassA, tImportA).map((a, i) => ({ ...a, id: `inc-a-${i}` }));
    const incPassB = matchStatementMovementsToBatchesAndObligations({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: allocsA,
      newMovements: allMovements,
    });
    expect(incPassB.map((p) => [p.movementId, p.allocationKind])).toEqual([
      ['mov-c70-p2-retry', 'payment_match'],
    ]);
    const allocsAB = [
      ...allocsA,
      ...toPersisted(incPassB, tImportB).map((a, i) => ({ ...a, id: `inc-b-${i}` })),
    ];
    const incReimport = matchStatementMovementsToBatchesAndObligations({
      obligations: [obl],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: allocsAB,
      newMovements: allMovements,
    });
    expect(incReimport).toHaveLength(0);
  });

  it('preserves visibility of pre-existing settled obligations when a later snapshot imports a backdated late-RCV movement', () => {
    const tSettled = new Date('2026-06-05T10:00:00Z');
    const tImport1 = new Date('2026-06-05T12:00:00Z');
    const tBackdated = new Date('2026-06-03T10:00:00Z');
    const tImport2 = new Date('2026-06-06T12:00:00Z');

    const oblSettled = makeObligation({
      id: 'obl-c70-settled',
      folio: '9003',
      issuerRut: '76111222-8',
      amountClp: 800_000,
      issuedAt: T0,
      effectiveAt: T0,
      recordedAt: T0,
    });
    const movSettle = makeMovement({
      id: 'mov-c70-settle-9003',
      sourceSnapshotId: 'snap-1',
      direction: 'outflow',
      movementKind: 'payment_outflow',
      amountClp: 800_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9003',
      description: 'TEF Factura 9003',
      postedAt: tSettled,
      recordedAt: tImport1,
    });
    const allocs1 = toPersisted(
      matchStatementMovementsToBatchesAndObligations({
        obligations: [oblSettled],
        creditNotes: [],
        exportedBatches: [],
        existingAllocations: [],
        newMovements: [movSettle],
      }),
      tImport1,
    );

    // Later snapshot imports a backdated movement for folio 9099 before invoice 9099 arrives in RCV
    const movEarly9099 = makeMovement({
      id: 'mov-c70-early-9099',
      sourceSnapshotId: 'snap-2',
      direction: 'outflow',
      movementKind: 'payment_outflow',
      amountClp: 175_000,
      counterpartyRut: '76111222-8',
      referenceFolio: '9099',
      description: 'TEF Factura 9099',
      postedAt: tBackdated,
      recordedAt: tImport2,
    });

    const propsBeforeRcv = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblSettled],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: allocs1,
      newMovements: [movSettle, movEarly9099],
    });
    expect(propsBeforeRcv).toHaveLength(0);

    // Once invoice 9099 arrives in RCV, movEarly9099 matches uniquely
    const oblLate9099 = makeObligation({
      id: 'obl-c70-late-9099',
      folio: '9099',
      issuerRut: '76111222-8',
      amountClp: 175_000,
      issuedAt: tBackdated,
      effectiveAt: tBackdated,
      recordedAt: tImport2,
    });
    const propsAfterRcv = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblSettled, oblLate9099],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: allocs1,
      newMovements: [movSettle, movEarly9099],
    });
    expect(propsAfterRcv).toHaveLength(1);
    expect(propsAfterRcv[0]).toMatchObject({
      movementId: 'mov-c70-early-9099',
      obligationId: 'obl-c70-late-9099',
      allocationKind: 'payment_match',
    });
  });
});

describe('Property-based invariants for batch-reconciliation (fast-check)', () => {
  const SYNTHETIC_RUTS = [
    '76111222-8',
    '76222333-4',
    '76333444-K',
    '76444555-6',
    '76555666-2',
  ] as const;

  const permute = <T>(items: readonly T[], keys: readonly number[]): T[] =>
    items
      .map((item, idx) => ({ item, key: keys[idx] ?? idx, idx }))
      .sort((a, b) => a.key - b.key || a.idx - b.idx)
      .map((entry) => entry.item);

  it('re-importing identical bank statements is idempotent (identical statuses, balances, 0 new payment instructions)', () => {
    const scenarioArb = fc
      .integer({ min: 1, max: 5 })
      .chain((oblCount) =>
        fc.record({
          oblSpecs: fc.array(
            fc.record({
              rutIdx: fc.integer({ min: 0, max: SYNTHETIC_RUTS.length - 1 }),
              amountClp: fc.integer({ min: 10_000, max: 5_000_000 }),
              hasCreditNote: fc.boolean(),
              creditNotePct: fc.integer({ min: 1, max: 30 }),
              exportedInBatch: fc.boolean(),
            }),
            { minLength: oblCount, maxLength: oblCount },
          ),
          movSpecs: fc.array(
            fc.record({
              targetIdx: fc.integer({ min: 0, max: oblCount - 1 }),
              includeFolio: fc.boolean(),
              kind: fc.constantFrom(
                'payment_exact',
                'payment_partial',
                'refund_return',
                'rejection',
              ) as fc.Arbitrary<'payment_exact' | 'payment_partial' | 'refund_return' | 'rejection'>,
              dayOffset: fc.integer({ min: 1, max: 10 }),
              amountDelta: fc.integer({ min: 0, max: 50_000 }),
              snapshotIdx: fc.integer({ min: 1, max: 3 }),
            }),
            { minLength: 0, maxLength: 8 },
          ),
        }),
      );

    fc.assert(
      fc.property(scenarioArb, ({ oblSpecs, movSpecs }) => {
        const baseMs = Date.parse('2026-06-01T10:00:00Z');
        const dayMs = 24 * 60 * 60 * 1000;

        const obligations: Obligation[] = oblSpecs.map((s, idx) =>
          makeObligation({
            id: `pbt-idem-obl-${idx}`,
            folio: String(2000 + idx),
            issuerRut: SYNTHETIC_RUTS[s.rutIdx]!,
            amountClp: s.amountClp,
            issuedAt: new Date(baseMs),
            effectiveAt: new Date(baseMs),
            recordedAt: new Date(baseMs),
          }),
        );

        const creditNotes: CreditNoteAdjustment[] = oblSpecs
          .map((s, idx) => {
            if (!s.hasCreditNote) return null;
            const cnAmt = Math.min(s.amountClp - 1_000, Math.floor((s.amountClp * s.creditNotePct) / 100));
            if (cnAmt <= 0) return null;
            const obl = obligations[idx]!;
            const cn: CreditNoteAdjustment = {
              id: `pbt-idem-cn-${idx}`,
              obligationId: obl.id,
              issuerRut: obl.issuerRut,
              folio: `NC-${idx}`,
              amountClp: cnAmt,
              issuedAt: new Date(baseMs),
              effectiveAt: new Date(baseMs),
              recordedAt: new Date(baseMs),
            };
            return cn;
          })
          .filter((x): x is CreditNoteAdjustment => x !== null);

        const cnByObl = new Map<string, number>();
        for (const cn of creditNotes) {
          cnByObl.set(cn.obligationId, (cnByObl.get(cn.obligationId) ?? 0) + cn.amountClp);
        }

        const exportedBatches: ExportedBatchForReconciliation[] = [];
        oblSpecs.forEach((s, idx) => {
          if (!s.exportedInBatch) return;
          const oblId = `pbt-idem-obl-${idx}`;
          const net = Math.max(0, s.amountClp - (cnByObl.get(oblId) ?? 0));
          exportedBatches.push({
            batchId: `pbt-idem-batch-${idx}`,
            totalAmountClp: net,
            recordedAt: new Date(baseMs + dayMs),
            currency: 'CLP',
            items: [{ obligationId: oblId, netAmountClp: net }],
          });
        });

        const movements: StatementMovementRecord[] = movSpecs.map((m, idx) => {
          const target = obligations[m.targetIdx]!;
          const net = Math.max(1_000, target.amountClp - (cnByObl.get(target.id) ?? 0));
          const isInflow = m.kind === 'refund_return' || m.kind === 'rejection';
          // Allow arbitrary chronological ordering (including same-day outflows+inflows and
          // inflows posted 1-2d before payments) to enforce strict Pass-1 -> Pass-2 fixed point.
          const effectiveDayOffset = m.dayOffset;
          const amountClp =
            m.kind === 'payment_partial'
              ? Math.max(1, Math.min(net - 1, Math.floor(net / 2) + (m.amountDelta % 1000)))
              : net;
          const description =
            m.kind === 'rejection'
              ? `Rechazo TEF proveedor${m.includeFolio ? ` folio ${target.folio}` : ''}`
              : m.kind === 'refund_return'
                ? `Devolucion proveedor${m.includeFolio ? ` folio ${target.folio}` : ''}`
                : `Transferencia proveedor${m.includeFolio ? ` folio ${target.folio}` : ''}`;
          return makeMovement({
            id: `pbt-idem-mov-${idx}`,
            sourceSnapshotId: `snap-${m.snapshotIdx}`,
            fitId: `fit-pbt-${idx}`,
            dedupKey: `fitId:fit-pbt-${idx}`,
            direction: isInflow ? 'inflow' : 'outflow',
            movementKind:
              m.kind === 'rejection'
                ? 'bank_rejection_notice'
                : m.kind === 'refund_return'
                  ? 'refund_or_return_inflow'
                  : 'payment_outflow',
            amountClp,
            counterpartyRut: target.issuerRut,
            referenceFolio: m.includeFolio ? target.folio : null,
            description,
            postedAt: new Date(baseMs + effectiveDayOffset * dayMs),
            recordedAt: new Date(baseMs + 20 * dayMs),
          });
        });

        const evalAt = new Date(baseMs + 20 * dayMs);
        const snap = makeSnapshot({
          windowStart: new Date(baseMs),
          windowEnd: evalAt,
          recordedAt: evalAt,
          validUntil: new Date(baseMs + 35 * dayMs),
        });

        // Pass 1: initial import
        const proposals1 = matchStatementMovementsToBatchesAndObligations({
          obligations,
          creditNotes,
          exportedBatches,
          existingAllocations: [],
          newMovements: movements,
        });
        const allocs1 = toPersisted(proposals1, evalAt);
        const eval1 = evaluateBatchReconciliationDossiers({
          obligations,
          creditNotes,
          exportedBatches,
          snapshots: [snap],
          movements,
          allocations: allocs1,
          evaluatedAt: evalAt,
        });

        // Pass 2: re-import identical statements with pass 1 allocations persisted
        const proposals2 = matchStatementMovementsToBatchesAndObligations({
          obligations,
          creditNotes,
          exportedBatches,
          existingAllocations: allocs1,
          newMovements: movements,
        });
        const allocs2 = [
          ...allocs1,
          ...toPersisted(proposals2, new Date(evalAt.getTime() + 60_000)).map((a, idx) => ({
            ...a,
            id: `alloc-reimport-${idx + 1}`,
            supersedesAllocationId: proposals2[idx]!.supersedesAllocationId ?? null,
          })),
        ];
        const eval2 = evaluateBatchReconciliationDossiers({
          obligations,
          creditNotes,
          exportedBatches,
          snapshots: [snap],
          movements,
          allocations: allocs2,
          evaluatedAt: evalAt,
        });

        // Strict Pass-1 -> Pass-2 fixed-point invariant: re-importing identical statements
        // emits ZERO new proposals (no financial allocations, no hold expansion, no fresh holds)
        // and leaves every dossier and control total 100% identical.
        expect(proposals2).toHaveLength(0);
        const dossierSummary = (d: (typeof eval1.dossiers)[number]) => ({
          id: d.obligationId,
          status: d.status,
          reasonCode: d.reasonCode,
          grossPaidClp: d.grossPaidClp,
          refundedClp: d.refundedClp,
          netPaidClp: d.netPaidClp,
          remainingBalanceClp: d.remainingBalanceClp,
          mayRepeatPayment: d.mayRepeatPayment,
          unresolvedAmbiguityIds: d.unresolvedAmbiguityIds,
          paymentInstructionsEmitted: d.paymentInstructionsEmitted,
        });
        expect(eval2.dossiers.map(dossierSummary)).toEqual(eval1.dossiers.map(dossierSummary));
        expect(eval2.controlTotalsByAccount).toEqual(eval1.controlTotalsByAccount);
        for (const ct of eval2.controlTotalsByAccount) {
          expect(ct.paymentInstructionsEmitted).toBe(0);
        }
      }),
      { numRuns: 300 },
    );
  });

  it('pre-export rejection guard never attaches a rejection predating all exports to any future batch/attempt', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1_000, max: 50_000_000 }),
        fc.integer({ min: 0, max: SYNTHETIC_RUTS.length - 1 }),
        fc.integer({ min: 25, max: 240 }),
        fc.array(fc.integer({ min: 0, max: 168 }), { minLength: 1, maxLength: 4 }),
        fc.boolean(),
        (amountClp, rutIdx, leadHours, extraBatchDelayHours, includeFolio) => {
          const hourMs = 60 * 60 * 1000;
          const baseMs = Date.parse('2026-06-01T00:00:00Z');
          const issuedAt = new Date(baseMs);
          const rejectionPostedAt = new Date(baseMs + 2 * hourMs);
          // Earliest export is strictly >24h after rejectionPostedAt
          const earliestExportMs = rejectionPostedAt.getTime() + leadHours * hourMs;
          const rut = SYNTHETIC_RUTS[rutIdx]!;

          const obl = makeObligation({
            id: 'obl-pbt-prerej',
            folio: '9001',
            issuerRut: rut,
            amountClp,
            issuedAt,
            effectiveAt: issuedAt,
            recordedAt: issuedAt,
          });

          const exportedBatches: ExportedBatchForReconciliation[] = extraBatchDelayHours.map(
            (delayH, idx) => ({
              batchId: `batch-pbt-future-${idx}`,
              totalAmountClp: amountClp,
              recordedAt: new Date(earliestExportMs + delayH * hourMs),
              currency: 'CLP',
              items: [{ obligationId: obl.id, netAmountClp: amountClp }],
            }),
          );
          const minBatchMs = Math.min(...exportedBatches.map((b) => b.recordedAt.getTime()));
          const withinTwoDayReturnWindow = rejectionPostedAt.getTime() >= minBatchMs - 48 * hourMs;

          const movRej = makeMovement({
            id: 'mov-pbt-prerej',
            direction: 'inflow',
            movementKind: 'bank_rejection_notice',
            amountClp,
            counterpartyRut: rut,
            referenceFolio: includeFolio ? obl.folio : null,
            description: includeFolio
              ? `Rechazo TEF folio ${obl.folio}`
              : 'Rechazo TEF transferencia bancaria',
            postedAt: rejectionPostedAt,
            recordedAt: new Date(earliestExportMs + 240 * hourMs),
          });

          const proposals = matchStatementMovementsToBatchesAndObligations({
            obligations: [obl],
            creditNotes: [],
            exportedBatches,
            existingAllocations: [],
            newMovements: [movRej],
          });

          // Never attach a pre-export rejection to a future batch or emit confirmed_rejection
          for (const prop of proposals) {
            expect(prop.allocationKind).toBe('ambiguous_hold');
            expect(prop.matchRule).toBe('ambiguous_hold');
            expect(prop.batchId).toBeNull();
            expect(prop.obligationId).toBeNull();
            expect(prop.causeCode).toBe('PRE_EXPORT_REJECTION_REQUIRES_HUMAN_REVIEW');
            expect(prop.candidateObligationIds).toEqual([obl.id]);
          }
          if (includeFolio || withinTwoDayReturnWindow) {
            expect(proposals).toHaveLength(1);
          } else {
            expect(proposals.length).toBeLessThanOrEqual(1);
          }

          const evalAt = new Date(earliestExportMs + 240 * hourMs);
          const evaluated = evaluateBatchReconciliationDossiers({
            obligations: [obl],
            creditNotes: [],
            exportedBatches,
            snapshots: [
              makeSnapshot({
                windowStart: issuedAt,
                windowEnd: evalAt,
                recordedAt: evalAt,
                validUntil: new Date(evalAt.getTime() + 72 * hourMs),
              }),
            ],
            movements: [movRej],
            allocations: toPersisted(proposals, evalAt),
            evaluatedAt: evalAt,
          });
          expect(evaluated.dossiers[0]!.status).not.toBe('confirmed_rejected');
          expect(evaluated.dossiers[0]!.mayRepeatPayment).toBe(false);
          expect(evaluated.dossiers[0]!.paymentInstructionsEmitted).toBe(0);
        },
      ),
      { numRuns: 150 },
    );
  });

  it('competing candidates for the same supplier amount always hold (ambiguous_hold) regardless of input array ordering', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1_000, max: 50_000_000 }),
        fc.integer({ min: 0, max: SYNTHETIC_RUTS.length - 1 }),
        fc.integer({ min: 2, max: 6 }),
        fc.array(fc.integer({ min: 0, max: 1_000_000 }), { minLength: 6, maxLength: 6 }),
        fc.array(fc.integer({ min: 0, max: 1_000_000 }), { minLength: 6, maxLength: 6 }),
        (amountClp, rutIdx, count, orderKeysA, orderKeysB) => {
          const rut = SYNTHETIC_RUTS[rutIdx]!;
          const baseMs = Date.parse('2026-06-01T10:00:00Z');
          const dayMs = 24 * 60 * 60 * 1000;

          const obligations: Obligation[] = Array.from({ length: count }, (_, idx) =>
            makeObligation({
              id: `obl-pbt-comp-${idx}`,
              folio: String(5000 + idx),
              issuerRut: rut,
              amountClp,
              issuedAt: new Date(baseMs + idx * dayMs),
              effectiveAt: new Date(baseMs + idx * dayMs),
              recordedAt: new Date(baseMs + idx * dayMs),
            }),
          );

          const mov = makeMovement({
            id: 'mov-pbt-comp',
            direction: 'outflow',
            movementKind: 'payment_outflow',
            amountClp,
            counterpartyRut: rut,
            referenceFolio: null,
            description: 'Transferencia proveedor sin folio',
            postedAt: new Date(baseMs + 10 * dayMs),
            recordedAt: new Date(baseMs + 11 * dayMs),
          });

          const propsA = matchStatementMovementsToBatchesAndObligations({
            obligations: permute(obligations, orderKeysA),
            creditNotes: [],
            exportedBatches: [],
            existingAllocations: [],
            newMovements: [mov],
          });
          const propsB = matchStatementMovementsToBatchesAndObligations({
            obligations: permute(obligations, orderKeysB),
            creditNotes: [],
            exportedBatches: [],
            existingAllocations: [],
            newMovements: [mov],
          });

          const expectedIds = obligations.map((o) => o.id).sort();
          for (const props of [propsA, propsB]) {
            expect(props).toHaveLength(1);
            expect(props[0]!.allocationKind).toBe('ambiguous_hold');
            expect(props[0]!.matchRule).toBe('ambiguous_hold');
            expect(props[0]!.ambiguityReason).toBe('MULTIPLE_OBLIGATIONS_MATCH_AMOUNT_AND_RUT');
            expect(props[0]!.obligationId).toBeNull();
            expect(props[0]!.batchId).toBeNull();
            expect([...props[0]!.candidateObligationIds].sort()).toEqual(expectedIds);
          }

          const evalAt = new Date(baseMs + 11 * dayMs);
          const evaluated = evaluateBatchReconciliationDossiers({
            obligations,
            creditNotes: [],
            exportedBatches: [],
            snapshots: [
              makeSnapshot({
                windowStart: new Date(baseMs),
                windowEnd: evalAt,
                recordedAt: evalAt,
                validUntil: new Date(baseMs + 20 * dayMs),
              }),
            ],
            movements: [mov],
            allocations: toPersisted(propsA, evalAt),
            evaluatedAt: evalAt,
          });
          for (const d of evaluated.dossiers) {
            expect(d.status).toBe('unknown');
            expect(d.mayRepeatPayment).toBe(false);
            expect(d.paymentInstructionsEmitted).toBe(0);
          }
        },
      ),
      { numRuns: 150 },
    );
  });

  it('applies bank-payment review replacement semantics (A->B move, expense, grouped splits) across dossiers, control totals, and subsequent statement matching', () => {
    const oblA = makeObligation({ id: 'obl-a', folio: '101', amountClp: 100_000 });
    const oblB = makeObligation({ id: 'obl-b', folio: '102', amountClp: 100_000 });
    const oblG1 = makeObligation({ id: 'obl-g1', folio: '201', amountClp: 60_000 });
    const oblG2 = makeObligation({ id: 'obl-g2', folio: '202', amountClp: 40_000 });

    const snap: StatementScopeSnapshot = {
      id: 'snap-1',
      accountKey: 'acct-1',
      currency: 'CLP',
      status: 'complete',
      windowStart: T0,
      windowEnd: T3,
      effectiveAt: T2,
      validUntil: VALID_FUTURE,
      recordedAt: T2,
    };

    const movSingle: StatementMovementRecord = {
      id: 'mov-single',
      sourceSnapshotId: 'snap-1',
      accountKey: 'acct-1',
      currency: 'CLP',
      fitId: 'FIT-SINGLE',
      dedupKey: 'fitId:FIT-SINGLE',
      direction: 'outflow',
      movementKind: 'payment_outflow',
      amountClp: 100_000,
      postedAt: T1,
      counterpartyRut: '76111222-8',
      counterpartyName: 'Proveedor Test',
      description: 'TEF 101',
      referenceFolio: '101',
      recordedAt: T1,
    };

    const movGrouped: StatementMovementRecord = {
      id: 'mov-grouped',
      sourceSnapshotId: 'snap-1',
      accountKey: 'acct-1',
      currency: 'CLP',
      fitId: 'FIT-GROUPED',
      dedupKey: 'fitId:FIT-GROUPED',
      direction: 'outflow',
      movementKind: 'grouped_payment_outflow',
      amountClp: 100_000,
      postedAt: T1,
      counterpartyRut: '76111222-8',
      counterpartyName: 'Proveedor Test',
      description: 'TEF agrupada 201+202',
      referenceFolio: null,
      recordedAt: T1,
    };

    // Initial auto allocations: movSingle -> oblA; movGrouped -> oblG1 (60k) + oblG2 (40k)
    const initialAllocs: PersistedAllocationRecord[] = [
      {
        id: 'alloc-a',
        movementId: movSingle.id,
        obligationId: oblA.id,
        batchId: null,
        allocationKind: 'payment_match',
        matchRule: 'unique_folio_and_rut',
        allocatedAmountClp: 100_000,
        candidateObligationIds: [oblA.id],
        ambiguityReason: null,
        resolutionType: null,
        causeCode: 'AUTO_MATCH',
        rationale: null,
        actorId: 'system',
        supersedesAllocationId: null,
        reviewSeq: null,
        recordedAt: T1,
      },
      {
        id: 'alloc-g1',
        movementId: movGrouped.id,
        obligationId: oblG1.id,
        batchId: null,
        allocationKind: 'grouped_payment_split',
        matchRule: 'unique_supplier_grouped_payment',
        allocatedAmountClp: 60_000,
        candidateObligationIds: [oblG1.id],
        ambiguityReason: null,
        resolutionType: null,
        causeCode: 'AUTO_GROUPED',
        rationale: null,
        actorId: 'system',
        supersedesAllocationId: null,
        reviewSeq: null,
        recordedAt: T1,
      },
      {
        id: 'alloc-g2',
        movementId: movGrouped.id,
        obligationId: oblG2.id,
        batchId: null,
        allocationKind: 'grouped_payment_split',
        matchRule: 'unique_supplier_grouped_payment',
        allocatedAmountClp: 40_000,
        candidateObligationIds: [oblG2.id],
        ambiguityReason: null,
        resolutionType: null,
        causeCode: 'AUTO_GROUPED',
        rationale: null,
        actorId: 'system',
        supersedesAllocationId: null,
        reviewSeq: null,
        recordedAt: T1,
      },
    ];

    // Human reviews:
    // 1) Move movSingle from oblA -> oblB (reviewSeq = 1)
    // 2) Mark movGrouped (both splits G1 & G2) as mark_non_payable_expense (reviewSeq = 1;
    //    supersedesAllocationId only links to one of the splits, matching reviewBankPayments)
    const afterReviews: PersistedAllocationRecord[] = [
      ...initialAllocs,
      {
        id: 'alloc-move-b',
        movementId: movSingle.id,
        obligationId: oblB.id,
        batchId: null,
        allocationKind: 'human_resolution',
        matchRule: 'human_bank_payment_review',
        allocatedAmountClp: 100_000,
        candidateObligationIds: [],
        ambiguityReason: null,
        resolutionType: 'assign_obligations',
        causeCode: 'BANK_REVIEW_ASSIGNED',
        rationale: 'Corregido a factura 102',
        actorId: 'cfo@test',
        supersedesAllocationId: 'alloc-a',
        reviewSeq: 1,
        recordedAt: T2,
      },
      {
        id: 'alloc-grouped-expense',
        movementId: movGrouped.id,
        obligationId: null,
        batchId: null,
        allocationKind: 'human_resolution',
        matchRule: 'human_bank_payment_review',
        allocatedAmountClp: 0,
        candidateObligationIds: [],
        ambiguityReason: null,
        resolutionType: 'mark_non_payable_expense',
        causeCode: 'BANK_REVIEW_NON_INVOICE_EXPENSE',
        rationale: 'Gasto no facturable',
        actorId: 'cfo@test',
        supersedesAllocationId: 'alloc-g2',
        reviewSeq: 1,
        recordedAt: T2,
      },
    ];

    const effective = selectEffectiveAllocations(afterReviews);
    expect(effective.map((a) => a.id).sort()).toEqual(['alloc-grouped-expense', 'alloc-move-b']);

    const evaluated = evaluateBatchReconciliationDossiers({
      obligations: [oblA, oblB, oblG1, oblG2],
      creditNotes: [],
      exportedBatches: [],
      snapshots: [snap],
      movements: [movSingle, movGrouped],
      allocations: afterReviews,
      evaluatedAt: T2,
    });
    const byId = new Map(evaluated.dossiers.map((d) => [d.obligationId, d]));
    expect(byId.get(oblA.id)!.netPaidClp).toBe(0);
    expect(byId.get(oblA.id)!.remainingBalanceClp).toBe(100_000);
    expect(byId.get(oblA.id)!.status).not.toBe('paid');
    expect(byId.get(oblB.id)!.netPaidClp).toBe(100_000);
    expect(byId.get(oblB.id)!.status).toBe('paid');
    expect(byId.get(oblG1.id)!.netPaidClp).toBe(0);
    expect(byId.get(oblG1.id)!.status).not.toBe('paid');
    expect(byId.get(oblG2.id)!.netPaidClp).toBe(0);
    expect(byId.get(oblG2.id)!.status).not.toBe('paid');
    expect(evaluated.controlTotalsByAccount[0]!.allocatedPaymentsClp).toBe(100_000);
    expect(evaluated.controlTotalsByAccount[0]!.unallocatedOutflowsClp).toBe(0);

    // Subsequent statement arrives paying oblA -> matcher MUST recognize oblA is unpaid and match it
    // while NOT re-matching movSingle or movGrouped!
    const movRepayA: StatementMovementRecord = {
      id: 'mov-repay-a',
      sourceSnapshotId: 'snap-1',
      accountKey: 'acct-1',
      currency: 'CLP',
      fitId: 'FIT-REPAY-A',
      dedupKey: 'fitId:FIT-REPAY-A',
      direction: 'outflow',
      movementKind: 'payment_outflow',
      amountClp: 100_000,
      postedAt: T3,
      counterpartyRut: '76111222-8',
      counterpartyName: 'Proveedor Test',
      description: 'TEF 101 nuevo pago',
      referenceFolio: '101',
      recordedAt: T3,
    };
    const nextProposals = matchStatementMovementsToBatchesAndObligations({
      obligations: [oblA, oblB, oblG1, oblG2],
      creditNotes: [],
      exportedBatches: [],
      existingAllocations: afterReviews,
      newMovements: [movSingle, movGrouped, movRepayA],
    });
    expect(nextProposals).toHaveLength(1);
    expect(nextProposals[0]!.movementId).toBe(movRepayA.id);
    expect(nextProposals[0]!.obligationId).toBe(oblA.id);
    expect(nextProposals[0]!.allocatedAmountClp).toBe(100_000);
  });
});
