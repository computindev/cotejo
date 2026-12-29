import { describe, expect, it } from 'vitest';
import {
  READINESS_STATE_LIGHT,
  READINESS_STATE_RULE,
  type PaymentReadinessResult,
  type ReadinessState,
} from '@cotejo/core';
import { sortSemaforoItems, type SemaforoItem } from '../src/readiness-repo.js';

function makeItem(input: {
  id: string;
  folio: string;
  state: ReadinessState;
  issuedAt: string;
  netClp?: number;
}): SemaforoItem {
  const light = READINESS_STATE_LIGHT[input.state];
  const rule = READINESS_STATE_RULE[input.state];
  const net = input.netClp ?? 100_000;
  const readiness: PaymentReadinessResult = {
    obligationId: input.id,
    evaluatedAt: new Date('2026-12-29T12:00:00.000Z'),
    light,
    state: input.state,
    rule,
    exportable: input.state === 'lista',
    hasActiveApproval: input.state === 'lista',
    recommendedAction: 'none',
    grossAmountClp: net,
    creditNoteDeductionClp: 0,
    netPayableClp: net,
    paidClp: light === 'gris' ? net : 0,
    outstandingClp: light === 'gris' ? 0 : net,
    blockers: [],
    caveats: [],
    ambiguousBankPayments: [],
    checks: {
      cession: 'ok',
      creditNotes: 'ok',
      bank: 'ok',
      duplicate: 'ok',
      approval: input.state === 'lista' ? 'ok' : 'review',
    },
    validUntil: null,
    purchasesHold: null,
  };
  return {
    obligationId: input.id,
    issuerRut: '76086428-5',
    issuerName: 'Proveedor Sintetico SpA',
    folio: input.folio,
    documentType: input.state === 'no_aplica' ? 'dte_61' : 'dte_33',
    issuedAt: new Date(input.issuedAt),
    grossAmountClp: net,
    creditNoteDeductionClp: 0,
    cessionAssessmentId: 'assess-1',
    cessionReasonCode: 'CLEAN',
    cessionSources: [],
    latestDecisionId: null,
    latestDecisionAction: null,
    latestDecisionStatus: null,
    latestBatchId: input.state === 'en_nomina' ? 'batch-1' : null,
    latestBatchRecordedAt: input.state === 'en_nomina' ? new Date(input.issuedAt) : null,
    readiness,
  };
}

describe('sortSemaforoItems (#73 P2 regression)', () => {
  it('orders settled (gris) items by issuedAt descending ahead of readiness.rule so 20 older credit notes never hide newer paid or batched invoices', () => {
    const olderCreditNotes = Array.from({ length: 20 }, (_, idx) => {
      const day = String(idx + 1).padStart(2, '0');
      return makeItem({
        id: `nc-${day}`,
        folio: `NC-${day}`,
        state: 'no_aplica',
        issuedAt: `2025-05-${day}T00:00:00.000Z`,
      });
    });
    const newerPaid = makeItem({
      id: 'paid-new',
      folio: '9001',
      state: 'pagada',
      issuedAt: '2026-12-27T00:00:00.000Z',
    });
    const newestBatched = makeItem({
      id: 'batch-newest',
      folio: '9002',
      state: 'en_nomina',
      issuedAt: '2026-12-28T00:00:00.000Z',
    });
    const olderZeroBalance = makeItem({
      id: 'zero-mid',
      folio: '8001',
      state: 'sin_saldo',
      issuedAt: '2026-06-15T00:00:00.000Z',
    });

    const sorted = sortSemaforoItems([
      ...olderCreditNotes,
      olderZeroBalance,
      newerPaid,
      newestBatched,
    ]);

    const first20 = sorted.slice(0, 20);
    const remaining = sorted.slice(20);

    expect(first20.slice(0, 3).map((i) => i.obligationId)).toEqual([
      'batch-newest',
      'paid-new',
      'zero-mid',
    ]);
    // Every item loaded later ("Cargar facturas más antiguas") is strictly older than or equal to the last item in the first 20.
    const oldestInFirst20Ms = first20[first20.length - 1]!.issuedAt.getTime();
    for (const laterItem of remaining) {
      expect(laterItem.issuedAt.getTime()).toBeLessThanOrEqual(oldestInFirst20Ms);
    }
  });

  it('preserves open-invoice ordering (rojo -> amarillo -> verde, readiness.rule ASC before issuedAt DESC)', () => {
    const items = [
      makeItem({ id: 'green-ready-old', folio: '10', state: 'lista', issuedAt: '2025-01-01T00:00:00.000Z' }),
      makeItem({ id: 'green-approve-new', folio: '11', state: 'por_aprobar', issuedAt: '2026-12-29T00:00:00.000Z' }),
      makeItem({ id: 'yellow-unverified-new', folio: '12', state: 'sin_verificar', issuedAt: '2026-12-29T00:00:00.000Z' }),
      makeItem({ id: 'yellow-held-old', folio: '13', state: 'retenida', issuedAt: '2025-01-01T00:00:00.000Z' }),
      makeItem({ id: 'red-dup-new', folio: '14', state: 'duplicada', issuedAt: '2026-12-29T00:00:00.000Z' }),
      makeItem({ id: 'red-ceded-old', folio: '15', state: 'cedida', issuedAt: '2025-01-01T00:00:00.000Z' }),
      makeItem({ id: 'gris-batched', folio: '16', state: 'en_nomina', issuedAt: '2026-12-29T00:00:00.000Z' }),
    ];

    const sorted = sortSemaforoItems(items);
    expect(sorted.map((i) => i.obligationId)).toEqual([
      'red-ceded-old',      // rojo rule 2
      'red-dup-new',        // rojo rule 3
      'yellow-held-old',    // amarillo rule 9
      'yellow-unverified-new', // amarillo rule 10
      'green-approve-new',  // verde rule 12
      'green-ready-old',    // verde rule 13
      'gris-batched',       // gris
    ]);
  });

  it('breaks ties deterministically among settled items with identical issuedAt by folio then obligationId', () => {
    const items = [
      makeItem({ id: 'b', folio: '200', state: 'en_nomina', issuedAt: '2026-11-10T00:00:00.000Z' }),
      makeItem({ id: 'd', folio: '100', state: 'pagada', issuedAt: '2026-11-10T00:00:00.000Z' }),
      makeItem({ id: 'a', folio: '100', state: 'en_nomina', issuedAt: '2026-11-10T00:00:00.000Z' }),
      makeItem({ id: 'c', folio: '300', state: 'no_aplica', issuedAt: '2026-11-10T00:00:00.000Z' }),
    ];
    expect(sortSemaforoItems(items).map((i) => i.obligationId)).toEqual(['a', 'd', 'b', 'c']);
  });
});
