import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { evaluateReconciliationControl, findBankPaymentHolds, type BankTransactionInput, type BankTransactionMatchStrategy } from './reconcile-payments.js';
import type { Obligation } from './types.js';
import { purchasesCoverageGap, resolvePurchasesCoverage } from './purchases-coverage.js';
import type { RecordedRcvReading } from './purchases-hold.js';
import {
  READINESS_EXPIRES_SOON_MS,
  READINESS_STATE_LIGHT,
  checksAt,
  diffReadiness,
  evaluatePaymentReadiness,
  paymentEvidenceValidUntil,
  summarizeReadiness,
  toReadinessSummaryItem,
  type PaymentReadinessFacts,
  type ReadinessControlFact,
  type ReadinessDecisionFact,
} from './payment-readiness.js';

const NOW = new Date('2026-12-27T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const POSSIBLE_PAYMENT = { id: 'movement-1', amountClp: 500_000, description: 'TEF', postedAt: NOW };

function ctrl(
  result: ReadinessControlFact['result'],
  reasonCode: string,
  cleanValidUntil: Date | null = null,
): ReadinessControlFact {
  return {
    assessmentId: `ass-${reasonCode}`,
    result,
    reasonCode,
    cleanValidUntil,
    recordedAt: new Date(NOW.getTime() - HOUR),
  };
}

function decision(
  action: ReadinessDecisionFact['action'],
  status: ReadinessDecisionFact['status'] = 'active',
  recordedAt = new Date(NOW.getTime() - 30 * 60 * 1000),
): ReadinessDecisionFact {
  return { id: `dec-${action}`, action, status, recordedAt };
}

function facts(overrides: Partial<PaymentReadinessFacts> = {}): PaymentReadinessFacts {
  return {
    obligationId: 'obl-1',
    documentType: 'dte_33',
    grossAmountClp: 1_000_000,
    creditNoteDeductionClp: 0,
    cession: ctrl('clean', 'NO_CESSION_WITH_COMPLETE_SNAPSHOT', new Date(NOW.getTime() + 20 * HOUR)),
    reconciliation: null,
    duplicate: null,
    claimWindow: null,
    confirmedCessionEvidenceCount: 0,
    hasUnassessedCessionEvidence: false,
    matchedBankOutflowClp: 0,
    ambiguousBankPayments: [],
    hasUnlinkedCreditNote: false,
    purchasesHold: null,
    bankCoverage: { covered: true, validUntil: new Date(NOW.getTime() + 22 * HOUR), through: '2026-12-27' },
    purchasesCoverage: { covered: true, validUntil: new Date(NOW.getTime() + 21 * HOUR) },
    latestDecision: null,
    latestBatchRecordedAt: null,
    ...overrides,
  };
}

describe('payment kind × invoice situation → light', () => {
  const supplier = '76086428-5';
  const other = '76543210-3';
  const day = (date: string) => new Date(`2026-${date}T12:00:00Z`);
  const invoice = (folio: string, amountClp: number, issued = '05-01', issuerRut = supplier): Obligation => ({
    id: folio, folio, issuerRut, amountClp, documentType: 'dte_33', issuedAt: day(issued),
    effectiveAt: day(issued), recordedAt: day(issued),
  });
  const a = invoice('101', 1_000_000);
  const b = invoice('102', 500_000, '06-01');
  const c = invoice('103', 1_500_000);
  const foreign = invoice('104', 300_000, '06-01', other);
  const payment = (amountClp: number, counterpartyRut: string | null = supplier, description = 'TEF',
    matchedObligationId?: string, matchStrategy?: BankTransactionMatchStrategy) => ({
    id: 'tx', amountClp, counterpartyRut, description, direction: 'outflow' as const,
    postedAt: day('06-04'), recordedAt: day('06-05'), matchedObligationId, ...(matchStrategy ? { matchStrategy } : {}),
  });
  const joint = payment(1_500_000, supplier, 'TEF', c.id, 'exact_net_amount_and_rut');
  const monthly = payment(500_000);
  const twin = { ...monthly, id: 'twin', postedAt: day('06-06') };
  const note = { ...invoice('601', 200_000), documentType: 'dte_61' as const };
  const late = { ...invoice('202', 700_000), recordedAt: day('07-01') };
  const uncertain = payment(500_000, supplier, 'Pago factura 202', b.id, 'exact_net_amount_and_rut');
  const many = Array.from({ length: 28 }, (_, i) => invoice(String(300 + i), 2 ** (i % 19) * 2));
  const cases: [string, Obligation[], (BankTransactionInput & { matchStrategy?: BankTransactionMatchStrategy })[], string[]][] = [
    ['no RUT, joint payment even across suppliers', [a, b, foreign], [payment(1_500_000, null, 'TRASPASO A: PROVEEDOR ANDES LTDA')], ['amarillo', 'amarillo', 'amarillo']],
    ['no RUT, net of unlinked note', [a, note], [payment(800_000, null)], ['amarillo', 'gris']],
    ['unlinked credit note alone', [a, note, foreign], [], ['amarillo', 'gris', 'verde']],
    ['invalid RUT, unequal amount', [a], [payment(400, '76086428-0')], ['amarillo']],
    ['placeholder RUT in bank text is not a supplier', [a], [payment(400, null, 'TEF 00.000.000-0')], ['amarillo']],
    ['bank fee without RUT', [a, foreign], [payment(100, null, 'Comisión')], ['amarillo', 'amarillo']],
    ['known supplier without an explanation holds everyone', [a, b, foreign], [payment(234)], ['amarillo', 'amarillo', 'amarillo']],
    ['amount above the named supplier invoice holds other suppliers', [a, foreign], [payment(350_000, other, 'Factura 104', foreign.id)], ['amarillo', 'gris']],
    ['documented limit: amount fits the named invoice before this provisional payment', [a, foreign], [payment(250_000, other, 'Factura 104', foreign.id)], ['verde', 'amarillo']],
    ['amount fits the combined named invoices', [a, b, foreign], [payment(1_200_000, supplier, 'Factura 101 y 102', a.id)], ['gris', 'amarillo', 'verde']],
    ['amount above combined named invoices', [a, b, foreign], [payment(1_600_000, supplier, 'Factura 101 y 102', a.id)], ['gris', 'amarillo', 'amarillo']],
    ['named unknown folio cannot explain a transfer', [a, b, foreign], [payment(200_000, supplier, 'Factura 101 y 999')], ['amarillo', 'amarillo', 'amarillo']],
    ['only sender RUT is not the supplier even on an exact amount', [a, foreign], [{ ...payment(300_000, null), ruts: [{ rut: other, source: 'Rut Origen' }] }], ['amarillo', 'amarillo']],
    ['supplier invoice beyond cutoff cannot explain the transfer', [a, invoice('104', 300_000, '06-12', other)], [payment(300_000, other)], ['amarillo', 'verde']],
    ['unknown valid RUT holds all suppliers', [a, b, c], [payment(500_000, other, 'Factura 00101')], ['amarillo', 'amarillo', 'amarillo']],
    ['wrong known supplier, named and amount matches across suppliers', [a, b, foreign], [payment(500_000, other, 'Factura 00101')], ['amarillo', 'amarillo', 'amarillo']],
    ['joint payment with only the wrong known supplier RUT and no folio', [a, b, foreign], [payment(1_500_000, other)], ['amarillo', 'amarillo', 'amarillo']],
    ['documented limit: joint payment coincides with wrong known supplier net', [a, b, foreign], [payment(300_000, other)], ['verde', 'verde', 'amarillo']],
    ['unknown valid RUT, amount and folio', [a], [payment(1_000_000, other, 'Factura 101')], ['amarillo']],
    ['exact allocation conceals A+B', [a, b, c, foreign], [joint], ['amarillo', 'amarillo', 'gris', 'verde']],
    ['exact allocation conceals three invoices', [a, invoice('104', 200_000), invoice('105', 300_000), c], [joint], ['amarillo', 'amarillo', 'amarillo', 'gris']],
    ['many smaller balances all stay held', [invoice('103', 1_500_001), ...many], [{ ...joint, amountClp: 1_500_001 }], ['gris', ...many.map(() => 'amarillo')]],
    ['amount only, no combination', [a, c], [joint], ['amarillo', 'gris']],
    ['later folio 202, amount differs', [b, late], [uncertain], ['gris', 'amarillo']],
    ['exact allocation with another equal balance', [b, invoice('105', 500_000)], [uncertain], ['gris', 'amarillo']],
    ['folio and RUT', [a, b], [payment(500_000, supplier, 'Factura 102', b.id, 'folio_and_rut')], ['verde', 'gris']],
    ['explicit link without an answer is provisional', [a, b], [payment(500_000, null, 'TEF', b.id, 'explicit_link')], ['amarillo', 'gris']],
    ['over net', [a, b], [payment(600_000, supplier, 'TEF', b.id, 'folio_and_rut')], ['amarillo', 'gris']],
    ['May/June pending, December outside window', [invoice('201', 500_000), b, invoice('203', 500_000, '12-01')], [monthly, twin], ['amarillo', 'amarillo', 'verde']],
    ['confirmed + duplicate candidate', [b], [{ ...monthly, matchedObligationId: b.id }, twin], ['rojo']],
    ['two confirmed payments', [b], [{ ...monthly, matchedObligationId: b.id }, { ...twin, matchedObligationId: b.id }], ['rojo']],
    ['no RUT, day seven vs eight', [invoice('201', 500_000, '06-11'), invoice('202', 500_000, '06-12')], [payment(500_000, null)], ['amarillo', 'verde']],
    ['unknown RUT, too early', [invoice('202', 500_000, '06-12')], [payment(500_000, other, 'Factura 202')], ['verde']],
    ['exact allocation names a too-new invoice', [b, invoice('202', 700_000, '06-12')], [uncertain], ['gris', 'verde']],
  ];
  it.each(cases)('%s', (_, obligations, bankTransactions, lights) => {
    const input = { obligations, bankTransactions, asOfRecordedAt: NOW };
    const holds = findBankPaymentHolds(input);
    expect(obligations.map((obligation) => {
      const check = evaluateReconciliationControl({ ...input, obligation, snapshots: [] });
      const matched = bankTransactions.filter((tx) => tx.matchedObligationId === obligation.id);
      return evaluatePaymentReadiness(facts({
        obligationId: obligation.id, documentType: obligation.documentType, grossAmountClp: obligation.amountClp,
        cession: obligation.documentType === 'dte_61' ? ctrl('not_applicable', 'CREDIT_NOTE') : facts().cession,
        reconciliation: ctrl(check.result, check.reasonCode),
        matchedBankOutflowClp: matched.reduce((sum, tx) => sum + tx.amountClp, 0),
        ambiguousBankPayments: holds.held.get(obligation.id) ?? [],
        hasUnlinkedCreditNote: holds.unlinkedCreditNotes.has(obligation.id), purchasesHold: null,
      }), NOW).light;
    })).toEqual(lights);
  });
});

describe('evaluatePaymentReadiness — 13-rule precedence', () => {
  it('rule 1: C1 not_applicable -> gris/no_aplica (beats everything)', () => {
    const r = evaluatePaymentReadiness(
      facts({
        documentType: 'dte_61',
        cession: ctrl('not_applicable', 'DOCUMENT_TYPE_NOT_CEDIBLE'),
        confirmedCessionEvidenceCount: 3,
        latestDecision: decision('approve_for_payment'),
      }),
      NOW,
    );
    expect(r).toMatchObject({ light: 'gris', state: 'no_aplica', rule: 1, exportable: false });
    expect(r.netPayableClp).toBe(0);
  });

  it('rule 2: cession exception, unassessed cession evidence, or confirmed evidence -> rojo/cedida', () => {
    const viaException = evaluatePaymentReadiness(
      facts({ cession: ctrl('exception', 'CESSION_DETECTED') }),
      NOW,
    );
    expect(viaException).toMatchObject({ light: 'rojo', state: 'cedida', exportable: false });
    expect(viaException.recommendedAction).toBe('redirect_to_cessionaire');

    const viaUnassessed = evaluatePaymentReadiness(
      facts({ hasUnassessedCessionEvidence: true, latestDecision: decision('approve_for_payment') }),
      NOW,
    );
    expect(viaUnassessed.state).toBe('cedida');
    expect(viaUnassessed.blockers).toContain('CESSION_EVIDENCE_UNASSESSED');
    expect(viaUnassessed.exportable).toBe(false);

    const viaEvidence = evaluatePaymentReadiness(
      facts({ confirmedCessionEvidenceCount: 1, matchedBankOutflowClp: 1_000_000 }),
      NOW,
    );
    expect(viaEvidence.state).toBe('cedida');
  });

  it('rule 3: C3 exception, active mark_duplicate, or C2 duplicate/overpayment-ignoring-CN -> rojo/duplicada', () => {
    expect(
      evaluatePaymentReadiness(facts({ duplicate: ctrl('exception', 'ECONOMIC_DUPLICATE_CANDIDATE') }), NOW)
        .state,
    ).toBe('duplicada');
    expect(
      evaluatePaymentReadiness(facts({ latestDecision: decision('mark_duplicate') }), NOW).state,
    ).toBe('duplicada');
    // A superseded mark_duplicate no longer blocks.
    expect(
      evaluatePaymentReadiness(
        facts({ latestDecision: decision('mark_duplicate', 'superseded_by_recheck') }),
        NOW,
      ).state,
    ).toBe('por_aprobar');
    const dupPay = evaluatePaymentReadiness(
      facts({
        reconciliation: ctrl('exception', 'DUPLICATE_PAYMENT_DETECTED'),
        matchedBankOutflowClp: 2_000_000,
      }),
      NOW,
    );
    expect(dupPay).toMatchObject({ light: 'rojo', state: 'duplicada' });
    expect(dupPay.blockers).toContain('DUPLICATE_PAYMENT_DETECTED');
    expect(
      evaluatePaymentReadiness(
        facts({ reconciliation: ctrl('exception', 'OVERPAYMENT_IGNORING_CREDIT_NOTE') }),
        NOW,
      ).state,
    ).toBe('duplicada');
  });

  it('rule 4: C4 CREDIT_NOTE_INOPONIBLE_LEY_19983 -> rojo/nota_credito', () => {
    const r = evaluatePaymentReadiness(
      facts({ claimWindow: ctrl('exception', 'CREDIT_NOTE_INOPONIBLE_LEY_19983') }),
      NOW,
    );
    expect(r).toMatchObject({ light: 'rojo', state: 'nota_credito', exportable: false });
  });

  it('rule 5: matched outflows >= net payable -> gris/pagada, derived from bank_tx, NOT the C2 verdict', () => {
    // C2 says partial snapshot (missing_evidence) but bank_tx evidence proves full payment.
    const r = evaluatePaymentReadiness(
      facts({
        creditNoteDeductionClp: 200_000,
        matchedBankOutflowClp: 800_000,
        reconciliation: ctrl('missing_evidence', 'BANK_SNAPSHOT_INCOMPLETE'),
        latestDecision: decision('approve_for_payment'),
      }),
      NOW,
    );
    expect(r).toMatchObject({
      light: 'gris',
      state: 'pagada',
      exportable: false,
      netPayableClp: 800_000,
      outstandingClp: 0,
      paidClp: 800_000,
    });
    // Conversely, a stale C2 RECONCILED_EXACT with zero bank_tx evidence never yields pagada.
    const notPaid = evaluatePaymentReadiness(
      facts({ reconciliation: ctrl('clean', 'RECONCILED_EXACT', new Date(NOW.getTime() + HOUR)) }),
      NOW,
    );
    expect(notPaid.state).not.toBe('pagada');
  });

  it('rule 6: 0 < matched < net -> amarillo/pago_parcial with outstanding balance', () => {
    const r = evaluatePaymentReadiness(
      facts({ matchedBankOutflowClp: 400_000, latestDecision: decision('approve_for_payment') }),
      NOW,
    );
    expect(r).toMatchObject({
      light: 'amarillo',
      state: 'pago_parcial',
      exportable: false,
      outstandingClp: 600_000,
    });
  });

  it('rule 7: net payable <= 0 -> gris/sin_saldo', () => {
    const r = evaluatePaymentReadiness(
      facts({ creditNoteDeductionClp: 1_500_000, latestDecision: decision('approve_for_payment') }),
      NOW,
    );
    expect(r).toMatchObject({ light: 'gris', state: 'sin_saldo', netPayableClp: 0, exportable: false });
  });

  it('rule 8: already in a payment batch without a newer active approval -> gris/en_nomina', () => {
    const batchAt = new Date(NOW.getTime() - 10 * 60 * 1000);
    const r = evaluatePaymentReadiness(
      facts({
        latestBatchRecordedAt: batchAt,
        latestDecision: decision('approve_for_payment', 'active', new Date(batchAt.getTime() - 1000)),
      }),
      NOW,
    );
    expect(r).toMatchObject({ light: 'gris', state: 'en_nomina', exportable: false });

    const reapproved = evaluatePaymentReadiness(
      facts({
        latestBatchRecordedAt: batchAt,
        latestDecision: decision('approve_for_payment', 'active', new Date(batchAt.getTime() + 1000)),
      }),
      NOW,
    );
    expect(reapproved).toMatchObject({ light: 'verde', state: 'lista', exportable: true });
    expect(reapproved.caveats).toContain('REAPPROVED_AFTER_BATCH');

    // Post-export lifecycle vetoes override re-approval after export
    const unreconciled = evaluatePaymentReadiness(
      facts({
        latestBatchRecordedAt: batchAt,
        latestDecision: decision('approve_for_payment', 'active', new Date(batchAt.getTime() + 1000)),
        postExportReconciliationRequired: true,
      }),
      NOW,
    );
    expect(unreconciled).toMatchObject({
      light: 'amarillo',
      state: 'retenida',
      exportable: false,
      blockers: ['POST_EXPORT_RECONCILIATION_REQUIRED'],
    });

    const bankSettled = evaluatePaymentReadiness(
      facts({
        latestBatchRecordedAt: batchAt,
        latestDecision: decision('approve_for_payment', 'active', new Date(batchAt.getTime() + 1000)),
        settledAtBankConfirmed: true,
      }),
      NOW,
    );
    expect(bankSettled).toMatchObject({
      light: 'gris',
      state: 'pagada',
      exportable: false,
      blockers: ['ALREADY_SETTLED_AT_BANK_CONFIRMED'],
    });
  });

  it('holds a possible bank payment even after approval or export, without claiming it was paid', () => {
    const possible = { ambiguousBankPayments: [POSSIBLE_PAYMENT], latestDecision: decision('approve_for_payment') };
    for (const latestBatchRecordedAt of [null, NOW]) {
      expect(evaluatePaymentReadiness(facts({ ...possible, latestBatchRecordedAt }), NOW)).toMatchObject({
        light: 'amarillo', state: 'retenida', blockers: ['AMBIGUOUS_BANK_PAYMENT'],
        paidClp: 0, exportable: false, recommendedAction: 'review_hold', ambiguousBankPayments: [POSSIBLE_PAYMENT],
      });
    }
    expect(evaluatePaymentReadiness(facts({ ...possible, confirmedCessionEvidenceCount: 1 }), NOW).state).toBe('cedida');
  });

  it('rule 9: active hold/redirect/escalate or blocking claim-window exception -> amarillo/retenida', () => {
    for (const action of ['hold_payment', 'redirect_to_cessionaire', 'escalate'] as const) {
      expect(evaluatePaymentReadiness(facts({ latestDecision: decision(action) }), NOW)).toMatchObject({
        light: 'amarillo',
        state: 'retenida',
        exportable: false,
      });
    }
    const urgent = evaluatePaymentReadiness(
      facts({
        claimWindow: ctrl('exception', 'CLAIM_WINDOW_EXPIRING_URGENT'),
        latestDecision: decision('approve_for_payment'),
      }),
      NOW,
    );
    expect(urgent.state).toBe('retenida');
    expect(urgent.blockers).toEqual(['CLAIM_WINDOW_BLOCKING']);
  });

  it('rule 9 backwards-compat: legacy callers omitting bankCoverage/purchasesCoverage preserve origin/main vetoes', () => {
    const legacyBase: PaymentReadinessFacts = {
      obligationId: 'obl-legacy',
      documentType: 'dte_33',
      grossAmountClp: 1_000_000,
      creditNoteDeductionClp: 0,
      cession: ctrl('clean', 'NO_CESSION_WITH_COMPLETE_SNAPSHOT', new Date(NOW.getTime() + 20 * HOUR)),
      reconciliation: null,
      duplicate: null,
      claimWindow: null,
      confirmedCessionEvidenceCount: 0,
      hasUnassessedCessionEvidence: false,
      matchedBankOutflowClp: 0,
      latestDecision: decision('approve_for_payment'),
      latestBatchRecordedAt: null,
    };
    const green = evaluatePaymentReadiness(legacyBase, NOW);
    expect(green).toMatchObject({ light: 'verde', state: 'lista', exportable: true });
    expect(green.checks).toEqual({ cession: 'ok', creditNotes: 'ok', bank: 'ok', duplicate: 'missing', approval: 'ok' });
    expect(paymentEvidenceValidUntil(legacyBase, NOW)).toEqual(new Date(NOW.getTime() + 20 * HOUR));

    const partialBank = evaluatePaymentReadiness({ ...legacyBase, bankSnapshotPartial: true }, NOW);
    expect(partialBank).toMatchObject({ state: 'retenida', exportable: false, blockers: ['BANK_STATEMENT_PARTIAL'] });
    expect(partialBank.checks.bank).toBe('missing');

    const partialRcv = evaluatePaymentReadiness({ ...legacyBase, rcvSnapshotPartial: true }, NOW);
    expect(partialRcv).toMatchObject({ state: 'retenida', exportable: false, blockers: ['RCV_SNAPSHOT_PARTIAL'] });
    expect(partialRcv.checks.creditNotes).toBe('missing');
  });

  it('rule 10: C1 missing / not clean / expired -> amarillo/sin_verificar (No False Clean)', () => {
    expect(evaluatePaymentReadiness(facts({ cession: null }), NOW)).toMatchObject({
      state: 'sin_verificar',
      blockers: ['RPETC_MISSING'],
    });
    expect(
      evaluatePaymentReadiness(facts({ cession: ctrl('missing_evidence', 'RPETC_SNAPSHOT_INCOMPLETE') }), NOW)
        .blockers,
    ).toEqual(['RPETC_NOT_CLEAN']);
    const expired = evaluatePaymentReadiness(
      facts({
        cession: ctrl('clean', 'NO_CESSION_WITH_COMPLETE_SNAPSHOT', NOW),
        latestDecision: decision('approve_for_payment'),
      }),
      NOW,
    );
    expect(expired).toMatchObject({ state: 'sin_verificar', exportable: false, validUntil: null });
    expect(expired.blockers).toEqual(['RPETC_EXPIRED']);
    const noTtl = evaluatePaymentReadiness(
      facts({ cession: ctrl('clean', 'NO_CESSION_WITH_COMPLETE_SNAPSHOT', null) }),
      NOW,
    );
    expect(noTtl.state).toBe('sin_verificar');
  });

  it('rule 10: no current bank statement -> amarillo, even when approved, and it names the gap', () => {
    const gap = {
      covered: false as const, gap: 'BANK_PERIOD_NOT_COVERED' as const,
      missingFrom: '2026-12-01', missingTo: '2026-12-27', messageEs: 'faltan días',
    };
    const approved = { latestDecision: decision('approve_for_payment') };
    for (const extra of [{}, approved]) {
      expect(evaluatePaymentReadiness(facts({ ...extra, bankCoverage: gap }), NOW)).toMatchObject({
        light: 'amarillo', state: 'sin_verificar', exportable: false, validUntil: null,
        blockers: ['BANK_PERIOD_NOT_COVERED'], bankCoverage: gap, recommendedAction: 'upload_bank_statement',
      });
    }
    expect(evaluatePaymentReadiness(facts({ cession: null, bankCoverage: gap }), NOW).blockers).toEqual([
      'RPETC_MISSING', 'BANK_PERIOD_NOT_COVERED',
    ]);
    // Approved while covered; the statement expires later.
    const lapsed = evaluatePaymentReadiness(facts(approved), new Date(NOW.getTime() + 22 * HOUR));
    expect(lapsed).toMatchObject({ state: 'sin_verificar', exportable: false });
    const soon = { covered: true as const, validUntil: new Date(NOW.getTime() + HOUR), through: '2026-12-27' };
    expect(evaluatePaymentReadiness(facts({ ...approved, bankCoverage: { ...soon, validUntil: NOW } }), NOW)).toMatchObject({
      state: 'sin_verificar', blockers: ['BANK_STATEMENT_EXPIRED'], bankCoverage: { covered: false },
    });
    // The earlier deadline is the one shown.
    expect(evaluatePaymentReadiness(facts({ bankCoverage: soon }), NOW)).toMatchObject({
      state: 'vence_pronto', validUntil: soon.validUntil, blockers: ['BANK_STATEMENT_EXPIRES_SOON', 'APPROVAL_MISSING'],
    });
    expect(evaluatePaymentReadiness(facts({ ...approved, bankCoverage: soon }), NOW)).toMatchObject({
      state: 'lista', validUntil: soon.validUntil,
    });
  });

  it('rule 10: a missing month of purchases -> amarillo, even when approved, with its deadline', () => {
    const purchasesCoverage = purchasesCoverageGap(['202612'], []);
    const approved = { latestDecision: decision('approve_for_payment') };
    for (const extra of [{}, approved]) {
      expect(evaluatePaymentReadiness(facts({ ...extra, purchasesCoverage }), NOW)).toMatchObject({
        light: 'amarillo', state: 'sin_verificar', exportable: false, validUntil: null,
        blockers: ['PURCHASES_MONTH_MISSING'], purchasesCoverage, recommendedAction: 'complete_purchases',
      });
    }
    const until = (validUntil: Date) => evaluatePaymentReadiness(facts({ ...approved, purchasesCoverage: { covered: true, validUntil } }), NOW);
    expect(until(NOW)).toMatchObject({ state: 'sin_verificar', purchasesCoverage: { covered: false } });
    const soon = new Date(NOW.getTime() + HOUR);
    expect(until(soon)).toMatchObject({ state: 'lista', validUntil: soon });
    expect(evaluatePaymentReadiness(facts({ purchasesCoverage: { covered: true, validUntil: soon } }), NOW)).toMatchObject({
      state: 'vence_pronto', validUntil: soon, blockers: ['PURCHASES_EXPIRE_SOON', 'APPROVAL_MISSING'],
    });
    const state = (extra: Partial<PaymentReadinessFacts>) => evaluatePaymentReadiness(facts({ purchasesCoverage, ...extra }), NOW).state;
    expect(state({ matchedBankOutflowClp: 1_000_000 })).toBe('pagada');
    expect(state({ matchedBankOutflowClp: 400_000 })).toBe('pago_parcial');
    expect(state({ confirmedCessionEvidenceCount: 1 })).toBe('cedida');
    expect(state({ duplicate: ctrl('exception', 'ECONOMIC_DUPLICATE_CANDIDATE') })).toBe('duplicada');
    expect(state({ purchasesHold: 'falta una nota' })).toBe('retenida');
  });

  it('paid, partial, ceded and duplicate results keep their priority over a missing statement', () => {
    const bankCoverage = {
      covered: false as const, gap: 'BANK_STATEMENT_MISSING' as const, missingFrom: null, missingTo: null, messageEs: 'falta',
    };
    const state = (extra: Partial<PaymentReadinessFacts>) =>
      evaluatePaymentReadiness(facts({ bankCoverage, ...extra }), NOW).state;
    expect(state({ matchedBankOutflowClp: 1_000_000 })).toBe('pagada');
    expect(state({ matchedBankOutflowClp: 400_000 })).toBe('pago_parcial');
    expect(state({ confirmedCessionEvidenceCount: 1 })).toBe('cedida');
    expect(state({ duplicate: ctrl('exception', 'ECONOMIC_DUPLICATE_CANDIDATE') })).toBe('duplicada');
  });

  it('rule 11: clean with < 2h left and no approval -> amarillo/vence_pronto', () => {
    const r = evaluatePaymentReadiness(
      facts({ cession: ctrl('clean', 'NO_CESSION_WITH_COMPLETE_SNAPSHOT', new Date(NOW.getTime() + HOUR)) }),
      NOW,
    );
    expect(r).toMatchObject({ light: 'amarillo', state: 'vence_pronto', exportable: false });
    expect(r.validUntil?.getTime()).toBe(NOW.getTime() + HOUR);
  });

  it('rule 12: clean, unexpired, no approval -> verde/por_aprobar (not exportable)', () => {
    const r = evaluatePaymentReadiness(facts(), NOW);
    expect(r).toMatchObject({
      light: 'verde',
      state: 'por_aprobar',
      exportable: false,
      recommendedAction: 'approve_for_payment',
    });
    const superseded = evaluatePaymentReadiness(
      facts({ latestDecision: decision('approve_for_payment', 'superseded_by_recheck') }),
      NOW,
    );
    expect(superseded.state).toBe('por_aprobar');
    expect(superseded.caveats).toContain('APPROVAL_SUPERSEDED');
  });

  it('rule 13: clean, unexpired, active approval -> verde/lista (exportable); <2h keeps lista + EXPIRES_SOON', () => {
    const r = evaluatePaymentReadiness(facts({ latestDecision: decision('approve_for_payment') }), NOW);
    expect(r).toMatchObject({ light: 'verde', state: 'lista', exportable: true, blockers: [] });
    const soon = evaluatePaymentReadiness(
      facts({
        cession: ctrl(
          'clean',
          'NO_CESSION_WITH_COMPLETE_SNAPSHOT',
          new Date(NOW.getTime() + READINESS_EXPIRES_SOON_MS - 1),
        ),
        latestDecision: decision('approve_for_payment'),
      }),
      NOW,
    );
    expect(soon).toMatchObject({ state: 'lista', exportable: true });
    expect(soon.caveats).toContain('EXPIRES_SOON');
  });
});

// ---------------------------------------------------------------------------
// Property tests
// ---------------------------------------------------------------------------

const controlResultArb = fc.constantFrom('clean', 'exception', 'missing_evidence', 'not_applicable') as fc.Arbitrary<
  ReadinessControlFact['result']
>;

const offsetArb = fc.integer({ min: -48 * HOUR, max: 48 * HOUR });

const controlArb = (codes: string[]): fc.Arbitrary<ReadinessControlFact | null> =>
  fc.option(
    fc.record({
      assessmentId: fc.constant('ass'),
      result: controlResultArb,
      reasonCode: fc.constantFrom(...codes),
      cleanValidUntil: fc.option(offsetArb.map((o) => new Date(NOW.getTime() + o)), { nil: null }),
      recordedAt: offsetArb.map((o) => new Date(NOW.getTime() - Math.abs(o))),
    }),
    { nil: null },
  );

const decisionArb: fc.Arbitrary<ReadinessDecisionFact | null> = fc.option(
  fc.record({
    id: fc.constant('dec'),
    action: fc.constantFrom(
      'approve_for_payment',
      'hold_payment',
      'redirect_to_cessionaire',
      'mark_duplicate',
      'escalate',
    ) as fc.Arbitrary<ReadinessDecisionFact['action']>,
    status: fc.constantFrom('active', 'superseded_by_recheck', 'revoked') as fc.Arbitrary<
      ReadinessDecisionFact['status']
    >,
    recordedAt: offsetArb.map((o) => new Date(NOW.getTime() - Math.abs(o))),
  }),
  { nil: null },
);

const factsArb: fc.Arbitrary<PaymentReadinessFacts> = fc.record({
  obligationId: fc.uuid(),
  documentType: fc.constantFrom('dte_33', 'dte_34', 'dte_61', 'dte_56', 'dte_39', 'other') as fc.Arbitrary<
    PaymentReadinessFacts['documentType']
  >,
  grossAmountClp: fc.integer({ min: 0, max: 50_000_000 }),
  creditNoteDeductionClp: fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 50_000_000 })),
  cession: controlArb(['NO_CESSION_WITH_COMPLETE_SNAPSHOT', 'CESSION_DETECTED', 'RPETC_SNAPSHOT_STALE']),
  reconciliation: controlArb([
    'RECONCILED_EXACT',
    'DUPLICATE_PAYMENT_DETECTED',
    'OVERPAYMENT_IGNORING_CREDIT_NOTE',
    'UNDERPAYMENT_OR_PARTIAL_PAYMENT',
    'BANK_SNAPSHOT_INCOMPLETE',
  ]),
  duplicate: controlArb(['NO_DUPLICATE_DETECTED', 'ECONOMIC_DUPLICATE_CANDIDATE']),
  claimWindow: controlArb([
    'WITHIN_8_DAY_CLAIM_WINDOW',
    'CREDIT_NOTE_INOPONIBLE_LEY_19983',
    'CLAIM_WINDOW_EXPIRING_URGENT',
  ]),
  confirmedCessionEvidenceCount: fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 3 })),
  hasUnassessedCessionEvidence: fc.boolean(),
  matchedBankOutflowClp: fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 60_000_000 })),
  ambiguousBankPayments: fc.constantFrom([], [POSSIBLE_PAYMENT]),
  hasUnlinkedCreditNote: fc.boolean(),
  purchasesHold: fc.constantFrom(null, 'falta una nota'),
  bankCoverage: fc.oneof(
    offsetArb.map((o) => ({ covered: true as const, validUntil: new Date(NOW.getTime() + o), through: '2026-12-27' })),
    fc.constant({
      covered: false as const, gap: 'BANK_STATEMENT_MISSING' as const, missingFrom: null, missingTo: null, messageEs: 'falta',
    }),
  ),
  purchasesCoverage: fc.oneof(
    offsetArb.map((o) => ({ covered: true as const, validUntil: new Date(NOW.getTime() + o) })),
    fc.constant(purchasesCoverageGap(['202612'], [])),
  ),
  latestDecision: decisionArb,
  latestBatchRecordedAt: fc.option(offsetArb.map((o) => new Date(NOW.getTime() - Math.abs(o))), {
    nil: null,
  }),
});

describe('evaluatePaymentReadiness — properties', () => {
  it('exportable === (light === verde && state === lista) ALWAYS, and light matches the state', () => {
    fc.assert(
      fc.property(factsArb, (f) => {
        const r = evaluatePaymentReadiness(f, NOW);
        expect(r.exportable).toBe(r.light === 'verde' && r.state === 'lista');
        expect(r.light).toBe(READINESS_STATE_LIGHT[r.state]);
      }),
      { numRuns: 3000 },
    );
  });

  it('rojo is NEVER exportable; pagada is NEVER exportable', () => {
    fc.assert(
      fc.property(factsArb, (f) => {
        const r = evaluatePaymentReadiness(f, NOW);
        if (r.light === 'rojo') expect(r.exportable).toBe(false);
        if (r.state === 'pagada') expect(r.exportable).toBe(false);
        if (r.light !== 'verde') expect(r.exportable).toBe(false);
      }),
      { numRuns: 3000 },
    );
  });

  it('a paid economic-duplicate candidate reads pagada; its unpaid twin and every other duplicate signal stay red', () => {
    const candidate = facts({ duplicate: ctrl('exception', 'ECONOMIC_DUPLICATE_CANDIDATE') });
    const paid = { ...candidate, matchedBankOutflowClp: 1_000_000 };
    expect(evaluatePaymentReadiness(paid, NOW)).toMatchObject({ light: 'gris', state: 'pagada', outstandingClp: 0, exportable: false });
    for (const red of [
      candidate,
      { ...candidate, matchedBankOutflowClp: 999_999 },
      { ...candidate, matchedBankOutflowClp: 1_000_001 },
      { ...paid, reconciliation: ctrl('exception', 'DUPLICATE_PAYMENT_DETECTED') },
      { ...paid, reconciliation: ctrl('exception', 'OVERPAYMENT_IGNORING_CREDIT_NOTE') },
      { ...paid, latestDecision: decision('mark_duplicate') },
      { ...paid, duplicate: ctrl('exception', 'DOCUMENTARY_AMOUNT_MISMATCH') },
    ]) expect.soft(evaluatePaymentReadiness(red, NOW)).toMatchObject({ light: 'rojo', state: 'duplicada' });
  });

  it('an incomplete purchases file is never verde nor exportable, and red or paid invoices keep their state', () => {
    fc.assert(
      fc.property(factsArb, (f) => {
        const held = evaluatePaymentReadiness({ ...f, purchasesHold: 'falta una nota' }, NOW);
        const free = evaluatePaymentReadiness({ ...f, purchasesHold: null }, NOW);
        expect(held.light).not.toBe('verde');
        expect(held.exportable).toBe(false);
        if (free.light === 'rojo' || free.state === 'pagada') expect(held.state).toBe(free.state);
        else if (held.outstandingClp > 0 && free.state !== 'no_aplica') {
          expect(held).toMatchObject({ light: 'amarillo', state: 'retenida', purchasesHold: 'falta una nota' });
          expect(held.blockers).toContain('PURCHASES_INCOMPLETE');
        }
      }),
      { numRuns: 2000 },
    );
  });

  it('a check reads ok only with its own evidence in force, whatever rule decided the state', () => {
    fc.assert(
      fc.property(factsArb, (f) => {
        const { checks, light, state } = evaluatePaymentReadiness(f, NOW);
        expect(checks).toEqual(checksAt(f, NOW));
        if (checks.cession === 'ok') {
          expect(f.cession?.result).toBe('clean');
          expect(f.cession!.cleanValidUntil!.getTime()).toBeGreaterThan(NOW.getTime());
          expect(f.hasUnassessedCessionEvidence || f.confirmedCessionEvidenceCount > 0).toBe(false);
        }
        if (checks.bank === 'ok') {
          expect(f.bankCoverage!.covered && f.bankCoverage!.validUntil > NOW).toBe(true);
          expect([f.ambiguousBankPayments!.length, f.matchedBankOutflowClp]).toEqual([0, 0]);
        }
        if (checks.creditNotes === 'ok') {
          expect(f.purchasesCoverage!.covered && f.purchasesCoverage!.validUntil > NOW).toBe(true);
          expect([f.hasUnlinkedCreditNote, f.purchasesHold]).toEqual([false, null]);
        }
        if (light === 'verde') {
          expect(checks).toMatchObject({ cession: 'ok', creditNotes: 'ok', bank: 'ok' });
          expect(checks.duplicate).not.toBe('conflict');
          expect(checks.approval).toBe(state === 'lista' ? 'ok' : 'missing');
        }
      }),
      { numRuns: 3000 },
    );
    // A possible payment decides the state, and the missing files still show.
    expect(evaluatePaymentReadiness(facts({ ambiguousBankPayments: [POSSIBLE_PAYMENT], cession: null, purchasesCoverage: purchasesCoverageGap(['202612'], []) }), NOW).checks)
      .toEqual({ cession: 'missing', creditNotes: 'missing', bank: 'review', duplicate: 'missing', approval: 'missing' });
  });

  it('verde ALWAYS has validUntil > evaluatedAt', () => {
    fc.assert(
      fc.property(factsArb, (f) => {
        const r = evaluatePaymentReadiness(f, NOW);
        if (r.light === 'verde') {
          expect(r.validUntil).not.toBeNull();
          expect(r.validUntil!.getTime()).toBeGreaterThan(NOW.getTime());
          const deadlines = [
            f.cession!.cleanValidUntil!,
            f.bankCoverage!.covered ? f.bankCoverage!.validUntil : NOW,
            f.purchasesCoverage!.covered ? f.purchasesCoverage!.validUntil : NOW,
          ];
          expect(r.validUntil!.getTime()).toBe(Math.min(...deadlines.map((d) => d.getTime())));
        }
      }),
      { numRuns: 3000 },
    );
  });

  it('verde implies a settled, whole Registro file in force for EVERY month since the issue date', () => {
    const MONTHS = ['202609', '202610', '202611', '202612'];
    // The 9th of the next month in Chile, or null while it has not come.
    const CLOSES: Record<string, number> = { '202609': Date.parse('2026-10-09T03:00Z'), '202610': Date.parse('2026-11-09T03:00Z'), '202611': Date.parse('2026-12-09T03:00Z') };
    const often = <T,>(usual: T, ...others: T[]) => fc.oneof({ weight: 12, arbitrary: fc.constant(usual) }, { weight: 1, arbitrary: fc.constantFrom(...others) });
    const downloadArb = fc.oneof(
      { weight: 6, arbitrary: fc.integer({ min: 0, max: 23 * HOUR }) }, { weight: 1, arbitrary: fc.integer({ min: 0, max: 80 * 24 * HOUR }) },
    ).map((ago) => new Date(NOW.getTime() - ago).toISOString());
    const fileArb = (month: string) => fc.record({
      month: fc.constant(month), section: often('REGISTRO', 'PENDIENTE'), documentType: often<string | null>(null, '33', '61'),
      notReadCount: often(0, 1), answered: fc.boolean(), downloadedAt: downloadArb, documentCount: often<number | undefined>(3, 0, undefined),
    });
    const filesArb = fc.tuple(...MONTHS.map((month) => fc.array(fileArb(month), { minLength: 0, maxLength: 3 }))).map((files) => files.flat());
    let greens = 0;
    fc.assert(
      fc.property(fc.constantFrom(...MONTHS), filesArb, (issued, files) => {
        const readings: RecordedRcvReading[] = files.map(({ month, section, documentType, documentCount, ...rest }) => ({ recordedAt: NOW, reading: {
          ...rest, ...(documentCount === undefined ? {} : { documentCount }), filename: 'f', contentSha256: 'a'.repeat(64), creditNotes: [],
          scope: { section, month, documentType },
        } }));
        const issuedAt = new Date(`${issued.slice(0, 4)}-${issued.slice(4)}-01T00:00:00Z`);
        const purchasesCoverage = resolvePurchasesCoverage({ issuedAt, readings, evaluatedAt: NOW });
        const result = evaluatePaymentReadiness(facts({ purchasesCoverage }), NOW);
        const proves = (month: string) => files.some((f) => f.month === month && f.section === 'REGISTRO' && f.documentType === null &&
          (f.notReadCount === 0 || f.answered) &&
          (f.documentCount !== 0 || !files.some((g) => g.month === month && g.section === 'REGISTRO' && g.documentCount !== 0)) &&
          (Date.parse(f.downloadedAt) >= (CLOSES[month] ?? Infinity) || Date.parse(f.downloadedAt) + 24 * HOUR > NOW.getTime()));
        const all = MONTHS.filter((month) => month >= issued).every(proves);
        if (result.light === 'verde') greens += 1;
        if (result.light === 'verde') expect(all).toBe(true);
        expect(purchasesCoverage.covered).toBe(all);
      }),
      { numRuns: 3000 },
    );
    expect(greens).toBeGreaterThan(100);
  });

  it('exportable matches the strict fail-closed payment gate (Invariant 6 + D1)', () => {
    fc.assert(
      fc.property(factsArb, (f) => {
        const r = evaluatePaymentReadiness(f, NOW);
        const c1 = f.cession;
        const net =
          f.documentType === 'dte_61' ? 0 : Math.max(0, f.grossAmountClp - f.creditNoteDeductionClp);
        const activeApproval =
          f.latestDecision?.action === 'approve_for_payment' && f.latestDecision.status === 'active';
        const strictGate =
          c1 !== null &&
          c1.result === 'clean' &&
          c1.cleanValidUntil !== null &&
          c1.cleanValidUntil.getTime() > NOW.getTime() &&
          f.bankCoverage!.covered &&
          f.bankCoverage!.validUntil.getTime() > NOW.getTime() &&
          f.purchasesCoverage!.covered &&
          f.purchasesCoverage!.validUntil.getTime() > NOW.getTime() &&
          activeApproval &&
          f.confirmedCessionEvidenceCount === 0 &&
          !f.hasUnassessedCessionEvidence &&
          f.duplicate?.result !== 'exception' &&
          f.claimWindow?.result !== 'exception' &&
          !(
            f.reconciliation?.result === 'exception' &&
            ['DUPLICATE_PAYMENT_DETECTED', 'OVERPAYMENT_IGNORING_CREDIT_NOTE'].includes(
              f.reconciliation.reasonCode,
            )
          ) &&
          f.ambiguousBankPayments!.length === 0 && !f.hasUnlinkedCreditNote && !f.purchasesHold &&
          f.matchedBankOutflowClp === 0 &&
          net > 0 &&
          (f.latestBatchRecordedAt === null ||
            f.latestDecision!.recordedAt.getTime() > f.latestBatchRecordedAt.getTime());
        expect(r.exportable).toBe(strictGate);
      }),
      { numRuns: 5000 },
    );
  });

  it('amounts are consistent: outstanding = max(0, net - paid), net <= gross', () => {
    fc.assert(
      fc.property(factsArb, (f) => {
        const r = evaluatePaymentReadiness(f, NOW);
        expect(r.netPayableClp).toBeLessThanOrEqual(r.grossAmountClp);
        expect(r.outstandingClp).toBe(Math.max(0, r.netPayableClp - r.paidClp));
        if (r.exportable) expect(r.outstandingClp).toBe(r.netPayableClp);
      }),
      { numRuns: 2000 },
    );
  });

  it('is deterministic and never reads the wall clock (same input -> same output)', () => {
    fc.assert(
      fc.property(factsArb, (f) => {
        expect(evaluatePaymentReadiness(f, NOW)).toEqual(evaluatePaymentReadiness(f, NOW));
      }),
      { numRuns: 500 },
    );
  });

  it('summarizeReadiness totals equal per-light sums and approvedReady equals the exportable set', () => {
    fc.assert(
      fc.property(fc.array(factsArb, { maxLength: 40 }), (all) => {
        const results = all.map((f) => evaluatePaymentReadiness(f, NOW));
        const summary = summarizeReadiness(results.map((r) => toReadinessSummaryItem(r)));
        expect(summary.totalCount).toBe(results.length);
        const lightCount =
          summary.byLight.verde.count +
          summary.byLight.amarillo.count +
          summary.byLight.rojo.count +
          summary.byLight.gris.count;
        expect(lightCount).toBe(results.length);
        const lightNet =
          summary.byLight.verde.netClp +
          summary.byLight.amarillo.netClp +
          summary.byLight.rojo.netClp +
          summary.byLight.gris.netClp;
        expect(lightNet).toBe(summary.totalNetClp);
        const exportables = results.filter((r) => r.exportable);
        expect(summary.approvedReadyCount).toBe(exportables.length);
        expect(summary.approvedReadyClp).toBe(exportables.reduce((s, r) => s + r.netPayableClp, 0));
        expect(summary.possiblyPaidCount).toBe(
          results.filter((r) => r.blockers.includes('AMBIGUOUS_BANK_PAYMENT')).length,
        );
      }),
      { numRuns: 300 },
    );
  });

  it('a paid economic-duplicate candidate reads pagada; its unpaid twin and every other duplicate signal stay red', () => {
    const candidate = facts({ duplicate: ctrl('exception', 'ECONOMIC_DUPLICATE_CANDIDATE') });
    const paid = { ...candidate, matchedBankOutflowClp: 1_000_000 };
    expect(evaluatePaymentReadiness(paid, NOW)).toMatchObject({
      light: 'gris',
      state: 'pagada',
      outstandingClp: 0,
      exportable: false,
    });
    for (const red of [
      candidate,
      { ...candidate, matchedBankOutflowClp: 999_999 },
      { ...candidate, matchedBankOutflowClp: 1_000_001 },
      { ...paid, reconciliation: ctrl('exception', 'DUPLICATE_PAYMENT_DETECTED') },
      { ...paid, reconciliation: ctrl('exception', 'OVERPAYMENT_IGNORING_CREDIT_NOTE') },
      { ...paid, latestDecision: decision('mark_duplicate') },
      { ...paid, duplicate: ctrl('exception', 'DOCUMENTARY_AMOUNT_MISMATCH') },
    ]) {
      expect.soft(evaluatePaymentReadiness(red, NOW)).toMatchObject({
        light: 'rojo',
        state: 'duplicada',
      });
    }
  });
});

describe('diffReadiness', () => {
  it('reports a green invoice becoming held even when its approval is unchanged', () => {
    const approved = facts({ latestDecision: decision('approve_for_payment') });
    const summary = (f: PaymentReadinessFacts) => toReadinessSummaryItem(evaluatePaymentReadiness(f, NOW));
    const delta = diffReadiness([summary(approved)], [summary({ ...approved, ambiguousBankPayments: [POSSIBLE_PAYMENT] })]);
    expect(delta.newlyHeld).toHaveLength(1);
    expect(delta.summaryLinesEs).toEqual(['1 factura quedó retenida para revisión']);
  });
  it('reports added, newly red/green/paid and superseded approvals with Spanish summary lines', () => {
    const base = { netPayableClp: 100, outstandingClp: 100, exportable: false, hasActiveApproval: false, possiblyPaid: false };
    const before = [
      { ...base, obligationId: 'a', light: 'verde', state: 'lista', exportable: true, hasActiveApproval: true },
      { ...base, obligationId: 'b', light: 'verde', state: 'por_aprobar' },
      { ...base, obligationId: 'c', light: 'amarillo', state: 'sin_verificar' },
    ] as const;
    const after = [
      { ...base, obligationId: 'a', light: 'rojo', state: 'cedida', hasActiveApproval: false },
      { ...base, obligationId: 'b', light: 'gris', state: 'pagada', outstandingClp: 0 },
      { ...base, obligationId: 'c', light: 'verde', state: 'por_aprobar' },
      { ...base, obligationId: 'd', light: 'verde', state: 'por_aprobar', folio: '99' },
    ] as const;
    const delta = diffReadiness(before, after);
    expect(delta.addedCount).toBe(1);
    expect(delta.removedCount).toBe(0);
    expect(delta.changedCount).toBe(3);
    expect(delta.newlyRed.map((e) => e.obligationId)).toEqual(['a']);
    expect(delta.newlyGreen.map((e) => e.obligationId)).toEqual(['c', 'd']);
    expect(delta.newlyPaid.map((e) => e.obligationId)).toEqual(['b']);
    expect(delta.supersededApprovals).toEqual([
      { obligationId: 'a', folio: null, fromState: 'lista', toState: 'cedida' },
    ]);
    expect(delta.summaryLinesEs).toEqual([
      '+1 factura nueva',
      '1 pasó a rojo por cesión a factoring (no pagar sin revisar)',
      '1 quedó pagada según la cartola',
      '1 aprobación quedó anulada por nueva información',
      '2 pasaron a verde (lista para aprobar o pagar)',
    ]);
  });

  it('identical snapshots produce no changes', () => {
    const items = [
      {
        obligationId: 'x',
        light: 'gris',
        state: 'pagada',
        exportable: false,
        netPayableClp: 5,
        outstandingClp: 0,
        hasActiveApproval: true,
        possiblyPaid: false,
      },
    ] as const;
    const delta = diffReadiness(items, items);
    expect(delta).toMatchObject({ addedCount: 0, changedCount: 0, removedCount: 0 });
    expect(delta.summaryLinesEs).toEqual(['Sin cambios en el semáforo.']);
  });
});
