import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  DEFAULT_BANK_SNAPSHOT_MAX_AGE_MS,
  evaluateReconciliationControl,
  findBankPaymentHolds,
  matchBankTransactionsToObligations,
  type BankTransactionInput,
  type CreditNoteAdjustment,
} from './reconcile-payments.js';
import type {
  CessionEvidence,
  Obligation,
  PriorDecision,
  SourceSnapshot,
} from './types.js';

const T0 = new Date('2026-11-01T10:00:00Z');
const T1 = new Date('2026-11-05T12:00:00Z');
const T1_VALID_UNTIL = new Date('2026-11-06T12:00:00Z');
const T2 = new Date('2026-11-06T16:00:00Z');

const baseObligation: Obligation = {
  id: 'obl-1042',
  issuerRut: '76.086.428-5',
  folio: '1042',
  documentType: 'dte_33',
  amountClp: 4_500_000,
  issuedAt: T0,
  effectiveAt: T0,
  recordedAt: T0,
};

const completeBankSnapshot: SourceSnapshot = {
  id: 'bank-snap-1',
  source: 'bank_feed',
  status: 'complete',
  effectiveAt: T1,
  recordedAt: T1,
  validUntil: T1_VALID_UNTIL,
};

function makeOutflow(
  overrides: Partial<BankTransactionInput> & { id: string; amountClp: number },
): BankTransactionInput {
  return {
    sourceSnapshotId: 'bank-snap-1',
    direction: 'outflow',
    postedAt: new Date('2026-11-04T15:00:00Z'),
    recordedAt: T1,
    counterpartyRut: '76086428-5',
    counterpartyName: 'Servicios Logistica Sur SpA',
    description: 'TEF Pago Factura 1042',
    referenceFolio: '1042',
    matchedObligationId: baseObligation.id,
    reversed: false,
    ...overrides,
  };
}

function makeCreditNote(
  overrides: Partial<CreditNoteAdjustment> & { id: string; amountClp: number },
): CreditNoteAdjustment {
  return {
    obligationId: baseObligation.id,
    folio: '88',
    issuerRut: '76.086.428-5',
    issuedAt: new Date('2026-11-02T10:00:00Z'),
    effectiveAt: new Date('2026-11-02T10:00:00Z'),
    recordedAt: new Date('2026-11-02T12:00:00Z'),
    sourceSnapshotId: 'rcv-snap-1',
    ...overrides,
  };
}

describe('Feature 6: Control #2 — Bank Reconciliation, Duplicate Payments & Partial Credit Notes (BDD)', () => {
  it('only a sole exact allocation with one folio and supplier avoids review', () => {
    const other = { ...baseObligation, id: 'other', folio: '1043', amountClp: 500_000 };
    const exact = makeOutflow({ id: 'first', amountClp: 4_500_000 });
    const check = (...bankTransactions: BankTransactionInput[]) => findBankPaymentHolds({
      obligations: [baseObligation, other], asOfRecordedAt: T1, bankTransactions, companyRut: '76111222-8',
    });
    expect(check(exact).paymentReviews).toHaveLength(0);
    expect(check({ ...exact, description: 'Pago factura 1042 RUT 76086428-5' }).paymentReviews).toHaveLength(0);
    expect(check({ ...exact, ruts: [{ rut: '76111222-8', source: 'Rut origen' }, { rut: '76086428-5', source: 'texto' }] }).paymentReviews).toHaveLength(0);
    for (const tx of [{ ...exact, description: 'Pago factura 1042 y 1043' }, { ...exact, referenceFolio: '1042 y 9999' },
      { ...exact, amountClp: 4_499_999 }, { ...exact, counterpartyRut: '76111222-8' },
      { ...exact, description: 'Factura 1042 76.543.210-3' }]) {
      expect(check(tx).paymentReviews).toHaveLength(1);
      expect(check(tx).held.has('other')).toBe(true);
    }
    expect(check(exact, { ...exact, id: 'second' }).paymentReviews).toHaveLength(2);
  });

  it('never promotes an old unproven bank number or a sender into an invoice reference or payee', () => {
    const foreign = { ...baseObligation, id: 'foreign', issuerRut: '76543210-3', folio: '103' };
    const tx = makeOutflow({ id: 'legacy', amountClp: 500000, description: 'TEF', folios: ['1042'] });
    const input = { obligations: [baseObligation, foreign], asOfRecordedAt: T1, bankTransactions: [tx] };
    expect(findBankPaymentHolds(input).held.has('foreign')).toBe(true);
    expect(findBankPaymentHolds({ ...input, bankTransactions: [{ ...tx, amountClp: baseObligation.amountClp }] }).automaticPayments).toHaveLength(0);
    const generic = { ...tx, matchedObligationId: null, invoiceFolios: [] };
    expect(matchBankTransactionsToObligations({ ...input, bankTransactions: [generic] }).matches).toHaveLength(0);
  });

  it('the matcher withdraws a prior automatic link when a second DTE has the same folio', () => {
    const second = { ...baseObligation, id: 'exempt', documentType: 'dte_34' as const };
    const tx = makeOutflow({ id: 'prior', amountClp: baseObligation.amountClp });
    const batch = matchBankTransactionsToObligations({ obligations: [baseObligation, second], asOfRecordedAt: T1, bankTransactions: [tx] });
    expect(batch.matches).toEqual([]);
    expect(batch.ambiguous).toMatchObject([{ candidateObligationIds: ['exempt', 'obl-1042'] }]);
  });

  it('emits an ambiguity entry when a single exact-amount candidate is blocked by a folio collision (different amounts)', () => {
    const exempt = {
      ...baseObligation,
      id: 'exempt-diff-amount',
      documentType: 'dte_34' as const,
      amountClp: 2_000_000,
    };
    const tx = makeOutflow({
      id: 'tx-amount-only',
      amountClp: baseObligation.amountClp,
      matchedObligationId: null,
      referenceFolio: null,
      description: 'TEF pago proveedor sin folio',
    });
    const batch = matchBankTransactionsToObligations({
      obligations: [baseObligation, exempt],
      asOfRecordedAt: T1,
      bankTransactions: [tx],
    });
    expect(batch.matches).toEqual([]);
    expect(batch.unmatchedTransactionIds).toEqual([]);
    expect(batch.ambiguous).toEqual([
      {
        transactionId: 'tx-amount-only',
        candidateObligationIds: ['exempt-diff-amount', baseObligation.id],
        reason: 'MULTIPLE_OBLIGATIONS_MATCH_FOLIO_AND_RUT',
      },
    ]);
  });

  it('matches a bank row with supplier counterpartyRut and company sender RUT in description when companyRut is provided', () => {
    const companyRut = '76.111.222-8';
    const tx = makeOutflow({
      id: 'tx-with-sender-rut',
      amountClp: baseObligation.amountClp,
      counterpartyRut: '76086428-5',
      description: `TEF origen ${companyRut} Pago Factura 1042`,
      referenceFolio: null,
      matchedObligationId: null,
    });
    const withCompany = matchBankTransactionsToObligations({
      companyRut,
      obligations: [baseObligation],
      asOfRecordedAt: T1,
      bankTransactions: [tx],
    });
    expect(withCompany.matches).toMatchObject([
      { transactionId: 'tx-with-sender-rut', obligationId: baseObligation.id, matchStrategy: 'folio_and_rut' },
    ]);
  });

  it('emits conservative ambiguity candidates when a bank row carries supplier counterpartyRut plus another non-company RUT in description', () => {
    const companyRut = '76.111.222-8';
    const otherNonCompanyRut = '77.999.888-6';
    const txWithFolio = makeOutflow({
      id: 'tx-multi-rut-folio',
      amountClp: baseObligation.amountClp,
      counterpartyRut: '76086428-5',
      description: `TEF ref ${otherNonCompanyRut} Pago Factura 1042`,
      referenceFolio: null,
      matchedObligationId: null,
    });
    const txAmountOnly = makeOutflow({
      id: 'tx-multi-rut-amount',
      amountClp: baseObligation.amountClp,
      counterpartyRut: '76086428-5',
      description: `TEF ref ${otherNonCompanyRut} abono`,
      referenceFolio: null,
      matchedObligationId: null,
    });

    const batch = matchBankTransactionsToObligations({
      companyRut,
      obligations: [baseObligation],
      asOfRecordedAt: T1,
      bankTransactions: [txWithFolio, txAmountOnly],
    });
    expect(batch.matches).toEqual([]);
    expect(batch.unmatchedTransactionIds).toEqual([]);
    expect(batch.ambiguous).toEqual([
      {
        transactionId: 'tx-multi-rut-amount',
        candidateObligationIds: [baseObligation.id],
        reason: 'MULTIPLE_OBLIGATIONS_MATCH_AMOUNT_AND_RUT',
      },
      {
        transactionId: 'tx-multi-rut-folio',
        candidateObligationIds: [baseObligation.id],
        reason: 'MULTIPLE_OBLIGATIONS_MATCH_FOLIO_AND_RUT',
      },
    ]);
  });

  it('preserves a confirmedAllocation in findBankPaymentHolds even when another DTE shares the same supplier/folio without a review entry', () => {
    const second = { ...baseObligation, id: 'exempt', documentType: 'dte_34' as const };
    const confirmedTx = makeOutflow({
      id: 'confirmed-prior',
      amountClp: baseObligation.amountClp,
      confirmedAllocation: true,
    });
    const result = findBankPaymentHolds({
      obligations: [baseObligation, second],
      asOfRecordedAt: T1,
      bankTransactions: [confirmedTx],
    });
    expect(result.paid.get(baseObligation.id)).toBe(baseObligation.amountClp);
    expect(result.transactions).toMatchObject([
      { id: 'confirmed-prior', matchedObligationId: baseObligation.id, confirmedAllocation: true },
    ]);
    expect(result.held.has(baseObligation.id)).toBe(false);
    expect(result.held.has('exempt')).toBe(false);

    // By contrast, an unconfirmed provisional link on a colliding folio is still cleared and holds both.
    const provisionalTx = makeOutflow({
      id: 'provisional-prior',
      amountClp: baseObligation.amountClp,
    });
    const provisional = findBankPaymentHolds({
      obligations: [baseObligation, second],
      asOfRecordedAt: T1,
      bankTransactions: [provisionalTx],
    });
    expect(provisional.paid.get(baseObligation.id)).toBeUndefined();
    expect(provisional.transactions).toMatchObject([
      { id: 'provisional-prior', matchedObligationId: null },
    ]);
    expect([...provisional.held.keys()].sort()).toEqual(['exempt', baseObligation.id]);
  });

  it('keeps an unexplained partial-allocation remainder holding pre-existing invoices unless explicitly disposed', () => {
    const invA = { ...baseObligation, id: 'inv-a', folio: '101', amountClp: 50 };
    const invB = { ...baseObligation, id: 'inv-b', folio: '102', amountClp: 50 };
    const tx = makeOutflow({
      id: 'tx-100',
      amountClp: 100,
      matchedObligationId: null,
      referenceFolio: null,
      description: 'TEF',
    });

    // Allocating $50 of $100 to invA without remainderReason leaves $50 unexplained -> must still hold invB.
    const unexplained = findBankPaymentHolds({
      obligations: [invA, invB],
      asOfRecordedAt: T1,
      bankTransactions: [tx],
      reviews: new Map([
        ['tx-100', { supplierRut: null, recordedAt: T1, allocations: [{ obligationId: 'inv-a', amountClp: 50 }] }],
      ]),
    });
    expect(unexplained.paid.get('inv-a')).toBe(50);
    expect(unexplained.held.get('inv-b')).toMatchObject([{ id: 'tx-100', amountClp: 50 }]);

    // Once the review explicitly explains the remainder via remainderReason, pre-existing invB is released.
    const disposed = findBankPaymentHolds({
      obligations: [invA, invB],
      asOfRecordedAt: T1,
      bankTransactions: [tx],
      reviews: new Map([
        [
          'tx-100',
          {
            supplierRut: null,
            recordedAt: T1,
            allocations: [{ obligationId: 'inv-a', amountClp: 50 }],
            remainderReason: 'bank_fee',
          },
        ],
      ]),
    });
    expect(disposed.held.has('inv-b')).toBe(false);
  });

  it('holds only open balances, including a partial provisional allocation itself', () => {
    const other = { ...baseObligation, id: 'other', folio: '1043', amountClp: 500_000 };
    const tx = makeOutflow({ id: 'payment', amountClp: 4_000_000 });
    const input = {
      obligations: [baseObligation, other], asOfRecordedAt: T1,
      bankTransactions: [{ ...tx, matchStrategy: 'explicit_link' as const }],
    };
    expect([...findBankPaymentHolds(input).held.keys()]).toEqual([baseObligation.id, 'other']);
    const { held: holds } = findBankPaymentHolds({ ...input, creditNotes: [makeCreditNote({ id: 'cn', amountClp: 600_000 })] });
    expect([...holds.keys()]).toEqual(['other']);
    expect(holds.get('other')).toMatchObject([{ id: 'payment', amountClp: 4_000_000 }]);
    const unassigned = { ...tx, counterpartyRut: null, matchedObligationId: null, amountClp: 500_000 };
    const { held: partial } = findBankPaymentHolds({ ...input, bankTransactions: [...input.bankTransactions,
      { ...unassigned, id: 'unlinked', description: '', referenceFolio: null },
      { ...unassigned, id: 'reversed', reversed: true }, { ...unassigned, id: 'future', recordedAt: T2 },
      { ...unassigned, id: 'deposit', direction: 'inflow' }],
    });
    for (const id of ['other', baseObligation.id]) expect(partial.get(id)).toMatchObject([{ id: 'payment' }, { id: 'unlinked' }]);
  });

  it('dismisses only the named movement on one invoice, without changing allocations or suppressing later transfers', () => {
    const other = { ...baseObligation, id: 'other', folio: '1043' };
    const payment = makeOutflow({ id: 'first', amountClp: 4_500_000, matchedObligationId: null });
    const input = {
      obligations: [baseObligation, other], asOfRecordedAt: T1,
      bankTransactions: [payment, { ...payment, id: 'later', recordedAt: T2 }],
      dismissedMovements: new Map([[other.id, new Set([payment.id])]]),
    };
    const { held: initial } = findBankPaymentHolds(input);
    expect(initial.has(other.id)).toBe(false);
    expect(initial.get(baseObligation.id)).toMatchObject([{ id: 'first' }]);
    const { held: later } = findBankPaymentHolds({ ...input, asOfRecordedAt: T2 });
    expect(later.get(other.id)).toMatchObject([{ id: 'later' }]);
    expect(later.get(baseObligation.id)).toMatchObject([{ id: 'first' }, { id: 'later' }]);
  });

  it('Scenario 6.1: Missing, partial, failed, or expired bank_feed snapshot NEVER returns clean', () => {
    const exactTx = makeOutflow({ id: 'tx-exact', amountClp: 4_500_000 });

    const missing = evaluateReconciliationControl({
      obligation: baseObligation,
      asOfRecordedAt: T1,
      snapshots: [],
      bankTransactions: [exactTx],
    });
    expect(missing.result).toBe('missing_evidence');
    expect(missing.reasonCode).toBe('BANK_SNAPSHOT_MISSING');
    expect(missing.cleanValidUntil).toBeNull();

    const partial = evaluateReconciliationControl({
      obligation: baseObligation,
      asOfRecordedAt: T1,
      snapshots: [{ ...completeBankSnapshot, id: 'bank-partial', status: 'partial' }],
      bankTransactions: [exactTx],
    });
    expect(partial.result).toBe('missing_evidence');
    expect(partial.reasonCode).toBe('BANK_SNAPSHOT_INCOMPLETE');
    expect(partial.cleanValidUntil).toBeNull();

    const failed = evaluateReconciliationControl({
      obligation: baseObligation,
      asOfRecordedAt: T1,
      snapshots: [{ ...completeBankSnapshot, id: 'bank-failed', status: 'failed' }],
      bankTransactions: [exactTx],
    });
    expect(failed.result).toBe('missing_evidence');
    expect(failed.reasonCode).toBe('BANK_SNAPSHOT_INCOMPLETE');
    expect(failed.cleanValidUntil).toBeNull();

    const expired = evaluateReconciliationControl({
      obligation: baseObligation,
      asOfRecordedAt: T2,
      snapshots: [completeBankSnapshot],
      bankTransactions: [exactTx],
    });
    expect(expired.result).toBe('missing_evidence');
    expect(expired.reasonCode).toBe('BANK_SNAPSHOT_EXPIRED');
    expect(expired.cleanValidUntil).toBeNull();
  });

  it('Scenario 6.2: Exact payment with complete fresh bank_feed snapshot produces clean + cleanValidUntil', () => {
    const exactTx = makeOutflow({ id: 'tx-exact', amountClp: 4_500_000 });

    const res = evaluateReconciliationControl({
      obligation: baseObligation,
      asOfRecordedAt: T1,
      snapshots: [completeBankSnapshot],
      bankTransactions: [exactTx],
    });

    expect(res.controlKey).toBe('cl.bank.reconciliation');
    expect(res.result).toBe('clean');
    expect(res.reasonCode).toBe('RECONCILED_EXACT');
    expect(res.cleanValidUntil).toEqual(T1_VALID_UNTIL);
    expect(res.grossAmountClp).toBe(4_500_000);
    expect(res.creditNotesTotalClp).toBe(0);
    expect(res.netPayableClp).toBe(4_500_000);
    expect(res.totalPaidClp).toBe(4_500_000);
    expect(res.remainingBalanceClp).toBe(0);
    expect(res.matchedTransactionIds).toEqual(['tx-exact']);
    expect(res.duplicateTransactionIds).toEqual([]);
  });

  it('Scenario 6.3a: Duplicate payment (>= 2 non-reversed outflows on same obligation) raises DUPLICATE_PAYMENT_DETECTED', () => {
    const tx1 = makeOutflow({
      id: 'tx-dup-1',
      amountClp: 4_500_000,
      postedAt: new Date('2026-11-04T10:00:00Z'),
    });
    const tx2 = makeOutflow({
      id: 'tx-dup-2',
      amountClp: 4_500_000,
      postedAt: new Date('2026-11-05T10:00:00Z'),
    });
    const priorApproval: PriorDecision = {
      id: 'dec-prior-1',
      assessmentId: 'ass-old',
      assessmentResult: 'clean',
      action: 'approve_for_payment',
      status: 'active',
      recordedAt: new Date('2026-11-03T12:00:00Z'),
    };

    const res = evaluateReconciliationControl({
      obligation: baseObligation,
      asOfRecordedAt: T1,
      snapshots: [completeBankSnapshot],
      bankTransactions: [tx1, tx2],
      priorDecisions: [priorApproval],
    });

    expect(res.result).toBe('exception');
    expect(res.reasonCode).toBe('DUPLICATE_PAYMENT_DETECTED');
    expect(res.cleanValidUntil).toBeNull();
    expect(res.totalPaidClp).toBe(9_000_000);
    expect(res.remainingBalanceClp).toBe(-4_500_000);
    expect(res.duplicateTransactionIds).toEqual(['tx-dup-1', 'tx-dup-2']);
    expect(res.invalidatesPriorDecisionIds).toEqual(['dec-prior-1']);
  });

  it('Scenario 6.3b: Two distinct bank txns with identical (counterpartyRut, amountClp) within 7-day window trigger DUPLICATE_PAYMENT_DETECTED even if second is unlinked', () => {
    const txLinked = makeOutflow({
      id: 'tx-linked',
      amountClp: 4_500_000,
      counterpartyRut: '76.086.428-5',
      postedAt: new Date('2026-11-02T10:00:00Z'),
      matchedObligationId: baseObligation.id,
    });
    const txUnlinkedDup = makeOutflow({
      id: 'tx-unlinked-dup',
      amountClp: 4_500_000,
      counterpartyRut: '76086428-5', // different formatting, same normalized RUT
      postedAt: new Date('2026-11-05T10:00:00Z'), // 3 days later (<= 7 days)
      matchedObligationId: null,
    });

    const res = evaluateReconciliationControl({
      obligation: baseObligation,
      asOfRecordedAt: T1,
      snapshots: [completeBankSnapshot],
      bankTransactions: [txLinked, txUnlinkedDup],
    });

    expect(res.result).toBe('exception');
    expect(res.reasonCode).toBe('DUPLICATE_PAYMENT_DETECTED');
    expect(res.duplicateTransactionIds).toEqual(['tx-linked', 'tx-unlinked-dup']);
    expect(res.cleanValidUntil).toBeNull();

    // Outside the configured 2-day window -> NOT flagged as duplicate
    const outsideWindow = evaluateReconciliationControl({
      obligation: baseObligation,
      asOfRecordedAt: T1,
      snapshots: [completeBankSnapshot],
      bankTransactions: [txLinked, txUnlinkedDup],
      duplicateWindowDays: 2,
    });
    expect(outsideWindow.result).toBe('clean');
  });

  it('Scenario 6.3b-companyRut: detects DUPLICATE_PAYMENT_DETECTED across an allocated partial transfer and an equal unallocated transfer when company sender RUT appears in description', () => {
    const companyRut = '76.111.222-8';
    const inv100: Obligation = { ...baseObligation, id: 'obl-100', amountClp: 100 };
    const txAllocated = makeOutflow({
      id: 'tx-alloc-50',
      amountClp: 50,
      counterpartyRut: '76086428-5',
      description: `TEF origen ${companyRut} Pago Factura 1042`,
      postedAt: new Date('2026-11-02T10:00:00Z'),
      matchedObligationId: inv100.id,
    });
    const txUnallocated = makeOutflow({
      id: 'tx-unalloc-50',
      amountClp: 50,
      counterpartyRut: '76086428-5',
      description: `TEF origen ${companyRut} abono`,
      postedAt: new Date('2026-11-04T10:00:00Z'),
      matchedObligationId: null,
    });

    const res = evaluateReconciliationControl({
      companyRut,
      obligation: inv100,
      asOfRecordedAt: T1,
      snapshots: [completeBankSnapshot],
      bankTransactions: [txAllocated, txUnallocated],
    });
    expect(res.result).toBe('exception');
    expect(res.reasonCode).toBe('DUPLICATE_PAYMENT_DETECTED');
    expect(res.duplicateTransactionIds).toEqual(['tx-alloc-50', 'tx-unalloc-50']);
    expect(res.cleanValidUntil).toBeNull();
  });

  it('Scenario 6.3c: Reversed bank outflow is excluded and does NOT trigger false duplicate', () => {
    const txValid = makeOutflow({ id: 'tx-ok', amountClp: 4_500_000, reversed: false });
    const txReversed = makeOutflow({ id: 'tx-rev', amountClp: 4_500_000, reversed: true });

    const res = evaluateReconciliationControl({
      obligation: baseObligation,
      asOfRecordedAt: T1,
      snapshots: [completeBankSnapshot],
      bankTransactions: [txValid, txReversed],
    });

    expect(res.result).toBe('clean');
    expect(res.reasonCode).toBe('RECONCILED_EXACT');
    expect(res.matchedTransactionIds).toEqual(['tx-ok']);
  });

  it('Scenario 6.4: Partial credit notes reduce netPayable deterministically; paying gross raises OVERPAYMENT_IGNORING_CREDIT_NOTE', () => {
    const cn1 = makeCreditNote({ id: 'cn-1', folio: '88', amountClp: 500_000 });
    const cn2 = makeCreditNote({ id: 'cn-2', folio: '89', amountClp: 250_000 });
    // netPayable = 4,500,000 - 750,000 = 3,750,000

    const netPayment = makeOutflow({ id: 'tx-net', amountClp: 3_750_000 });
    const cleanRes = evaluateReconciliationControl({
      obligation: baseObligation,
      asOfRecordedAt: T1,
      snapshots: [completeBankSnapshot],
      bankTransactions: [netPayment],
      creditNotes: [cn1, cn2],
    });

    expect(cleanRes.result).toBe('clean');
    expect(cleanRes.reasonCode).toBe('RECONCILED_WITH_PARTIAL_CREDIT_NOTE');
    expect(cleanRes.grossAmountClp).toBe(4_500_000);
    expect(cleanRes.creditNotesTotalClp).toBe(750_000);
    expect(cleanRes.netPayableClp).toBe(3_750_000);
    expect(cleanRes.totalPaidClp).toBe(3_750_000);
    expect(cleanRes.remainingBalanceClp).toBe(0);
    expect(cleanRes.appliedCreditNoteIds).toEqual(['cn-1', 'cn-2']);
    expect(cleanRes.cleanValidUntil).toEqual(T1_VALID_UNTIL);

    // Paying gross (4,500,000) instead of net (3,750,000)
    const grossPayment = makeOutflow({ id: 'tx-gross', amountClp: 4_500_000 });
    const overpaidRes = evaluateReconciliationControl({
      obligation: baseObligation,
      asOfRecordedAt: T1,
      snapshots: [completeBankSnapshot],
      bankTransactions: [grossPayment],
      creditNotes: [cn1, cn2],
    });

    expect(overpaidRes.result).toBe('exception');
    expect(overpaidRes.reasonCode).toBe('OVERPAYMENT_IGNORING_CREDIT_NOTE');
    expect(overpaidRes.remainingBalanceClp).toBe(-750_000);
    expect(overpaidRes.cleanValidUntil).toBeNull();
  });

  it('Scenario 6.5: Post-cession credit note (Ley 19.983) raises CREDIT_NOTE_INOPONIBLE_POST_CESSION instead of silently netting', () => {
    const cession: CessionEvidence = {
      id: 'ces-1',
      obligationId: baseObligation.id,
      sourceSnapshotId: 'rpetc-snap-1',
      cessionaireRut: '96.888.777-K',
      cessionaireName: 'Factoring Andes SpA',
      effectiveAt: new Date('2026-11-02T09:00:00Z'),
      recordedAt: new Date('2026-11-02T10:00:00Z'),
    };
    const postCessionCn = makeCreditNote({
      id: 'cn-post',
      folio: '99',
      amountClp: 500_000,
      issuedAt: new Date('2026-11-03T09:00:00Z'),
      effectiveAt: new Date('2026-11-03T09:00:00Z'),
      recordedAt: new Date('2026-11-03T10:00:00Z'),
    });
    const netPayment = makeOutflow({ id: 'tx-net', amountClp: 4_000_000 });

    const res = evaluateReconciliationControl({
      obligation: baseObligation,
      asOfRecordedAt: T1,
      snapshots: [completeBankSnapshot],
      bankTransactions: [netPayment],
      creditNotes: [postCessionCn],
      cessions: [cession],
    });

    expect(res.result).toBe('exception');
    expect(res.reasonCode).toBe('CREDIT_NOTE_INOPONIBLE_POST_CESSION');
    expect(res.cleanValidUntil).toBeNull();
    expect(res.evidenceIds).toEqual(['ces-1', 'cn-post']);
  });

  it('Scenario 6.6: Underpayment, unpaid in complete statement, excessive NC, overpayment without NC, and standalone DTE 61', () => {
    // Underpayment
    const underpaid = evaluateReconciliationControl({
      obligation: baseObligation,
      asOfRecordedAt: T1,
      snapshots: [completeBankSnapshot],
      bankTransactions: [makeOutflow({ id: 'tx-part', amountClp: 2_000_000 })],
    });
    expect(underpaid.result).toBe('exception');
    expect(underpaid.reasonCode).toBe('UNDERPAYMENT_OR_PARTIAL_PAYMENT');
    expect(underpaid.remainingBalanceClp).toBe(2_500_000);
    expect(underpaid.cleanValidUntil).toBeNull();

    // Unpaid in complete statement
    const unpaid = evaluateReconciliationControl({
      obligation: baseObligation,
      asOfRecordedAt: T1,
      snapshots: [completeBankSnapshot],
      bankTransactions: [],
    });
    expect(unpaid.result).toBe('exception');
    expect(unpaid.reasonCode).toBe('PAYMENT_NOT_FOUND_IN_STATEMENT');
    expect(unpaid.remainingBalanceClp).toBe(4_500_000);
    expect(unpaid.cleanValidUntil).toBeNull();

    // Overpayment without credit note
    const overpaid = evaluateReconciliationControl({
      obligation: baseObligation,
      asOfRecordedAt: T1,
      snapshots: [completeBankSnapshot],
      bankTransactions: [makeOutflow({ id: 'tx-over', amountClp: 4_800_000 })],
    });
    expect(overpaid.result).toBe('exception');
    expect(overpaid.reasonCode).toBe('OVERPAYMENT_DETECTED');
    expect(overpaid.remainingBalanceClp).toBe(-300_000);

    // Credit note exceeds obligation
    const excessiveCn = evaluateReconciliationControl({
      obligation: baseObligation,
      asOfRecordedAt: T1,
      snapshots: [completeBankSnapshot],
      bankTransactions: [],
      creditNotes: [makeCreditNote({ id: 'cn-huge', amountClp: 5_000_000 })],
    });
    expect(excessiveCn.result).toBe('exception');
    expect(excessiveCn.reasonCode).toBe('CREDIT_NOTE_EXCEEDS_OBLIGATION');
    expect(excessiveCn.netPayableClp).toBe(0);

    // Standalone DTE 61 -> not_applicable
    const standaloneCn = evaluateReconciliationControl({
      obligation: { ...baseObligation, id: 'obl-nc', documentType: 'dte_61' },
      asOfRecordedAt: T1,
      snapshots: [],
      bankTransactions: [],
    });
    expect(standaloneCn.result).toBe('not_applicable');
    expect(standaloneCn.reasonCode).toBe('NON_PAYABLE_DOCUMENT_TYPE');
    expect(standaloneCn.cleanValidUntil).toBeNull();
  });

  it('Scenario 6.7: Deterministic batch matcher links by (1) folio+RUT and (2) exact net amount+RUT, flagging ambiguities instead of guessing', () => {
    const oblA: Obligation = {
      ...baseObligation,
      id: 'obl-a',
      issuerRut: '76.086.428-5',
      folio: '1042',
      amountClp: 1_000_000,
    };
    const oblB: Obligation = {
      ...baseObligation,
      id: 'obl-b',
      issuerRut: '76.111.222-3',
      folio: '2001',
      amountClp: 2_000_000,
    };
    const oblAmbig1: Obligation = {
      ...baseObligation,
      id: 'obl-amb-1',
      issuerRut: '77.555.666-K',
      folio: '3001',
      amountClp: 500_000,
    };
    const oblAmbig2: Obligation = {
      ...baseObligation,
      id: 'obl-amb-2',
      issuerRut: '77.555.666-K',
      folio: '3002',
      amountClp: 500_000,
    };

    const cnForB: CreditNoteAdjustment = {
      id: 'cn-b',
      obligationId: 'obl-b',
      folio: '12',
      issuerRut: '76.111.222-3',
      amountClp: 300_000, // netPayable for oblB = 1,700,000
      issuedAt: new Date('2026-11-02T10:00:00Z'),
      effectiveAt: new Date('2026-11-02T10:00:00Z'),
      recordedAt: new Date('2026-11-02T10:00:00Z'),
    };

    const txByFolio: BankTransactionInput = {
      id: 'tx-folio',
      direction: 'outflow',
      amountClp: 1_000_000,
      postedAt: new Date('2026-11-04T12:00:00Z'),
      recordedAt: T1,
      counterpartyRut: '76086428-5',
      description: 'TEF Pago Factura 1042',
      referenceFolio: null,
      matchedObligationId: null,
    };
    const txByNetAmount: BankTransactionInput = {
      id: 'tx-net-amt',
      direction: 'outflow',
      amountClp: 1_700_000,
      postedAt: new Date('2026-11-04T12:00:00Z'),
      recordedAt: T1,
      counterpartyRut: '76.111.222-3',
      description: 'Transferencia proveedor sin numero folio',
      referenceFolio: null,
      matchedObligationId: null,
    };
    const txAmbiguous: BankTransactionInput = {
      id: 'tx-ambig',
      direction: 'outflow',
      amountClp: 500_000,
      postedAt: new Date('2026-11-04T12:00:00Z'),
      recordedAt: T1,
      counterpartyRut: '77555666-K',
      description: 'Pago proveedor sin referencia',
      referenceFolio: null,
      matchedObligationId: null,
    };
    const txUnmatched: BankTransactionInput = {
      id: 'tx-unmatched',
      direction: 'outflow',
      amountClp: 999_999,
      postedAt: new Date('2026-11-04T12:00:00Z'),
      recordedAt: T1,
      counterpartyRut: '99.111.222-3',
      description: 'Pago desconocido',
      referenceFolio: null,
      matchedObligationId: null,
    };

    const batch = matchBankTransactionsToObligations({
      obligations: [oblA, oblB, oblAmbig1, oblAmbig2],
      bankTransactions: [txByFolio, txByNetAmount, txAmbiguous, txUnmatched],
      creditNotes: [cnForB],
      asOfRecordedAt: T1,
    });

    expect(batch.matches).toEqual([
      {
        transactionId: 'tx-folio',
        obligationId: 'obl-a',
        matchStrategy: 'folio_and_rut',
        matchedAmountClp: 1_000_000,
        obligationNetPayableClp: 1_000_000,
      },
      {
        transactionId: 'tx-net-amt',
        obligationId: 'obl-b',
        matchStrategy: 'exact_net_amount_and_rut',
        matchedAmountClp: 1_700_000,
        obligationNetPayableClp: 1_700_000,
      },
    ]);

    expect(batch.ambiguous).toEqual([
      {
        transactionId: 'tx-ambig',
        candidateObligationIds: ['obl-amb-1', 'obl-amb-2'],
        reason: 'MULTIPLE_OBLIGATIONS_MATCH_AMOUNT_AND_RUT',
      },
    ]);

    expect(batch.unmatchedTransactionIds).toEqual(['tx-unmatched']);
  });
});

describe('a payment that names several RUTs', () => {
  const own = '76111222-8';
  const obligations = [
    { ...baseObligation, id: 'a', folio: '101', amountClp: 800_000 },
    { ...baseObligation, id: 'b', folio: '202', amountClp: 500_000 },
  ];
  const payment = (extra: Partial<BankTransactionInput>) => makeOutflow({
    id: 'tx', amountClp: 1_300_000, matchedObligationId: null, referenceFolio: null, counterpartyRut: null,
    description: `TEF origen ${own} destino 76086428-5`, ...extra,
  });
  const ruts = [{ rut: own, source: 'texto' }, { rut: '76086428-5', source: 'texto' }];

  it('is matched to nobody and holds every invoice it could have paid', () => {
    const input = { obligations, bankTransactions: [payment({ ruts })], asOfRecordedAt: T2 };
    expect(matchBankTransactionsToObligations(input).matches).toEqual([]);
    expect([...findBankPaymentHolds(input).held.keys()]).toEqual(['a', 'b']);
  });

  it('never takes the first RUT of the text, even when folio and amount fit', () => {
    const bankTransactions = [payment({ ruts: [...ruts].reverse(), amountClp: 500_000, referenceFolio: '202',
      description: `Factura 202 ${own} 76086428-5` })];
    expect(matchBankTransactionsToObligations({ obligations, bankTransactions, asOfRecordedAt: T2 }).matches).toEqual([]);
    expect(findBankPaymentHolds({ obligations, bankTransactions, asOfRecordedAt: T2 }).held.has('b')).toBe(true);
  });
});

describe('Property-based Formal Invariants for Control #2 (fast-check)', () => {
  const statusArb = fc.constantFrom('complete', 'partial', 'failed') as fc.Arbitrary<
    SourceSnapshot['status']
  >;

  it('Property 1 (NoFalseClean): NEVER clean when bank_feed snapshot is null, partial, failed, or expired', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1_700_000_000_000, max: 1_800_000_000_000 }),
        fc.integer({ min: 1000, max: 50_000_000 }),
        fc.array(
          fc.record({
            id: fc.uuid(),
            source: fc.constantFrom('bank_feed', 'sii_rpetc', 'sii_rcv') as fc.Arbitrary<
              SourceSnapshot['source']
            >,
            status: statusArb,
            recordedOffsetMs: fc.integer({ min: -120_000_000, max: 120_000_000 }),
            validDurationMs: fc.integer({ min: -20_000_000, max: 120_000_000 }),
          }),
          { maxLength: 6 },
        ),
        (evalMs, grossAmount, rawSnaps) => {
          const asOf = new Date(evalMs);
          const obl: Obligation = {
            ...baseObligation,
            amountClp: grossAmount,
            issuedAt: new Date(evalMs - 86_400_000),
            effectiveAt: new Date(evalMs - 86_400_000),
            recordedAt: new Date(evalMs - 86_400_000),
          };
          const snapshots: SourceSnapshot[] = rawSnaps.map((s) => {
            const rec = new Date(evalMs + s.recordedOffsetMs);
            return {
              id: s.id,
              source: s.source,
              status: s.status,
              effectiveAt: rec,
              recordedAt: rec,
              validUntil: new Date(rec.getTime() + s.validDurationMs),
            };
          });
          const tx = makeOutflow({
            id: 'tx-exact',
            amountClp: grossAmount,
            postedAt: new Date(evalMs - 3_600_000),
            recordedAt: asOf,
            matchedObligationId: obl.id,
          });

          const res = evaluateReconciliationControl({
            obligation: obl,
            asOfRecordedAt: asOf,
            snapshots,
            bankTransactions: [tx],
          });

          const visibleBankSnaps = snapshots
            .filter((s) => s.source === 'bank_feed' && s.recordedAt.getTime() <= evalMs)
            .sort((a, b) => {
              const recDiff = b.recordedAt.getTime() - a.recordedAt.getTime();
              if (recDiff !== 0) return recDiff;
              const validDiff = b.validUntil.getTime() - a.validUntil.getTime();
              if (validDiff !== 0) return validDiff;
              return a.id.localeCompare(b.id);
            });

          const latest = visibleBankSnaps[0];
          const isFreshComplete =
            latest !== undefined &&
            latest.status === 'complete' &&
            latest.validUntil.getTime() >= evalMs &&
            evalMs - latest.recordedAt.getTime() >= 0 &&
            evalMs - latest.recordedAt.getTime() <= DEFAULT_BANK_SNAPSHOT_MAX_AGE_MS;

          if (!isFreshComplete) {
            expect(res.result).not.toBe('clean');
            expect(res.cleanValidUntil).toBeNull();
          } else {
            expect(res.result).toBe('clean');
            expect(res.cleanValidUntil).not.toBeNull();
            expect(res.cleanValidUntil!.getTime()).toBeGreaterThanOrEqual(evalMs);
            expect(res.cleanValidUntil!.getTime()).toBeLessThanOrEqual(
              latest.validUntil.getTime(),
            );
            expect(res.cleanValidUntil!.getTime()).toBeLessThanOrEqual(
              evalMs + DEFAULT_BANK_SNAPSHOT_MAX_AGE_MS,
            );
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it('Property 2 (NoUnflaggedDuplicatePayment): ANY 2+ non-reversed outflows settling an obligation ALWAYS yields exception', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1000, max: 50_000_000 }),
        fc.array(fc.integer({ min: 1, max: 50_000_000 }), { minLength: 2, maxLength: 5 }),
        (grossAmount, paymentAmounts) => {
          const obl: Obligation = { ...baseObligation, amountClp: grossAmount };
          const txs: BankTransactionInput[] = paymentAmounts.map((amt, i) =>
            makeOutflow({
              id: `tx-dup-${i}`,
              amountClp: amt,
              postedAt: new Date(T0.getTime() + (i + 1) * 3_600_000),
              recordedAt: T1,
              matchedObligationId: obl.id,
              reversed: false,
            }),
          );

          const res = evaluateReconciliationControl({
            obligation: obl,
            asOfRecordedAt: T1,
            snapshots: [completeBankSnapshot],
            bankTransactions: txs,
          });

          expect(res.result).toBe('exception');
          expect(res.reasonCode).toBe('DUPLICATE_PAYMENT_DETECTED');
          expect(res.cleanValidUntil).toBeNull();
          expect(res.duplicateTransactionIds.length).toBeGreaterThanOrEqual(2);
        },
      ),
      { numRuns: 300 },
    );
  });

  it('Property 3 (PartialCreditNoteNetPayable): Partial credit notes deterministically reduce netPayable and catch gross overpayment', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 10_000, max: 50_000_000 }),
        fc.array(fc.integer({ min: 1, max: 5_000_000 }), { minLength: 1, maxLength: 4 }),
        (grossAmount, cnAmounts) => {
          const totalCn = cnAmounts.reduce((a, b) => a + b, 0);
          fc.pre(totalCn > 0 && totalCn <= grossAmount);

          const obl: Obligation = { ...baseObligation, amountClp: grossAmount };
          const creditNotes: CreditNoteAdjustment[] = cnAmounts.map((amt, i) =>
            makeCreditNote({
              id: `cn-${i}`,
              folio: String(100 + i),
              amountClp: amt,
            }),
          );
          const expectedNet = grossAmount - totalCn;

          // Paying exact net payable -> clean
          const netRes = evaluateReconciliationControl({
            obligation: obl,
            asOfRecordedAt: T1,
            snapshots: [completeBankSnapshot],
            bankTransactions:
              expectedNet > 0 ? [makeOutflow({ id: 'tx-net', amountClp: expectedNet })] : [],
            creditNotes,
          });
          expect(netRes.netPayableClp).toBe(expectedNet);
          expect(netRes.creditNotesTotalClp).toBe(totalCn);
          expect(netRes.result).toBe('clean');
          expect(netRes.reasonCode).toBe('RECONCILED_WITH_PARTIAL_CREDIT_NOTE');
          expect(netRes.cleanValidUntil).not.toBeNull();

          // Paying gross instead of net -> exception OVERPAYMENT_IGNORING_CREDIT_NOTE
          const grossRes = evaluateReconciliationControl({
            obligation: obl,
            asOfRecordedAt: T1,
            snapshots: [completeBankSnapshot],
            bankTransactions: [makeOutflow({ id: 'tx-gross', amountClp: grossAmount })],
            creditNotes,
          });
          expect(grossRes.result).toBe('exception');
          expect(grossRes.reasonCode).toBe('OVERPAYMENT_IGNORING_CREDIT_NOTE');
          expect(grossRes.cleanValidUntil).toBeNull();
          expect(grossRes.remainingBalanceClp).toBe(-totalCn);
        },
      ),
      { numRuns: 300 },
    );
  });

  it('Property 4 (Purity & Order-Independence): Evaluation is 100% invariant to input array permutations', () => {
    function permute<T>(arr: readonly T[], seed: number): T[] {
      const copy = [...arr];
      let s = seed >>> 0;
      for (let i = copy.length - 1; i > 0; i -= 1) {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        const j = s % (i + 1);
        const tmp = copy[i]!;
        copy[i] = copy[j]!;
        copy[j] = tmp;
      }
      return copy;
    }

    fc.assert(
      fc.property(
        fc.integer({ min: 100_000, max: 10_000_000 }),
        fc.array(
          fc.record({
            id: fc.uuid(),
            status: statusArb,
            recordedDeltaMs: fc.integer({ min: -50_000_000, max: 10_000_000 }),
            validDurationMs: fc.integer({ min: 0, max: 100_000_000 }),
          }),
          { maxLength: 5 },
        ),
        fc.array(
          fc.record({
            id: fc.uuid(),
            amountClp: fc.integer({ min: 1, max: 10_000_000 }),
            postedDeltaMs: fc.integer({ min: -200_000_000, max: 0 }),
            linked: fc.boolean(),
            reversed: fc.boolean(),
          }),
          { maxLength: 5 },
        ),
        fc.array(
          fc.record({
            id: fc.uuid(),
            amountClp: fc.integer({ min: 1, max: 3_000_000 }),
          }),
          { maxLength: 4 },
        ),
        fc.integer({ min: 1, max: 1_000_000 }),
        (grossAmount, rawSnaps, rawTxs, rawCns, seed) => {
          const obl: Obligation = { ...baseObligation, amountClp: grossAmount };
          const snapshots: SourceSnapshot[] = rawSnaps.map((s) => {
            const rec = new Date(T1.getTime() + s.recordedDeltaMs);
            return {
              id: s.id,
              source: 'bank_feed',
              status: s.status,
              effectiveAt: rec,
              recordedAt: rec,
              validUntil: new Date(rec.getTime() + s.validDurationMs),
            };
          });
          const bankTransactions: BankTransactionInput[] = rawTxs.map((t) =>
            makeOutflow({
              id: t.id,
              amountClp: t.amountClp,
              postedAt: new Date(T1.getTime() + t.postedDeltaMs),
              recordedAt: T1,
              matchedObligationId: t.linked ? obl.id : null,
              reversed: t.reversed,
            }),
          );
          const creditNotes: CreditNoteAdjustment[] = rawCns.map((cn, idx) =>
            makeCreditNote({
              id: cn.id,
              folio: String(500 + idx),
              amountClp: cn.amountClp,
            }),
          );

          const resA = evaluateReconciliationControl({
            obligation: obl,
            asOfRecordedAt: T1,
            snapshots,
            bankTransactions,
            creditNotes,
          });
          const resB = evaluateReconciliationControl({
            obligation: obl,
            asOfRecordedAt: T1,
            snapshots: permute(snapshots, seed),
            bankTransactions: permute(bankTransactions, seed + 17),
            creditNotes: permute(creditNotes, seed + 31),
          });

          expect(resB).toEqual(resA);
        },
      ),
      { numRuns: 250 },
    );
  });
});
