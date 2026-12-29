import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  READINESS_EXPIRES_SOON_MS,
  READINESS_STATE_LIGHT,
  diffReadiness,
  evaluatePaymentReadiness,
  summarizeReadiness,
  toReadinessSummaryItem,
  type PaymentReadinessFacts,
  type ReadinessControlFact,
  type ReadinessDecisionFact,
} from './payment-readiness.js';

const NOW = new Date('2026-12-27T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;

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
    latestDecision: null,
    latestBatchRecordedAt: null,
    ...overrides,
  };
}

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
  latestDecision: decisionArb,
  latestBatchRecordedAt: fc.option(offsetArb.map((o) => new Date(NOW.getTime() - Math.abs(o))), {
    nil: null,
  }),
  unlinkedCreditNoteCount: fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 2 })),
  ambiguousBankPaymentCount: fc.oneof(fc.constant(0), fc.integer({ min: 0, max: 2 })),
  rcvSnapshotPartial: fc.boolean(),
  bankSnapshotPartial: fc.boolean(),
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

  it('verde ALWAYS has validUntil > evaluatedAt', () => {
    fc.assert(
      fc.property(factsArb, (f) => {
        const r = evaluatePaymentReadiness(f, NOW);
        if (r.light === 'verde') {
          expect(r.validUntil).not.toBeNull();
          expect(r.validUntil!.getTime()).toBeGreaterThan(NOW.getTime());
        }
      }),
      { numRuns: 3000 },
    );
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
          f.matchedBankOutflowClp === 0 &&
          net > 0 &&
          (f.unlinkedCreditNoteCount ?? 0) === 0 &&
          (f.ambiguousBankPaymentCount ?? 0) === 0 &&
          !f.rcvSnapshotPartial &&
          !f.bankSnapshotPartial &&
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
  it('reports added, newly red/green/paid and superseded approvals with Spanish summary lines', () => {
    const base = { netPayableClp: 100, outstandingClp: 100, exportable: false, hasActiveApproval: false };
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
      },
    ] as const;
    const delta = diffReadiness(items, items);
    expect(delta).toMatchObject({ addedCount: 0, changedCount: 0, removedCount: 0 });
    expect(delta.summaryLinesEs).toEqual(['Sin cambios en el semáforo.']);
  });
});
