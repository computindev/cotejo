import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  fetchInvoices,
  selectRecentSettled,
  type ReadinessLight,
  type ReadinessState,
  type SemaforoItem,
  type SemaforoResponse,
} from './cockpit-api';

function makeItem(input: {
  id: string;
  folio: string;
  light: ReadinessLight;
  state: ReadinessState;
  issuedAt: string;
  netClp?: number;
}): SemaforoItem {
  const net = input.netClp ?? 100_000;
  return {
    obligationId: input.id,
    issuerRut: '76086428-5',
    issuerName: 'Proveedor Prueba SpA',
    folio: input.folio,
    documentType: input.state === 'no_aplica' ? 'dte_61' : 'dte_33',
    issuedAt: input.issuedAt,
    cessionAssessmentId: 'assess-1',
    cessionReasonCode: 'CLEAN',
    cessionSources: [],
    readiness: {
      light: input.light,
      state: input.state,
      exportable: input.state === 'lista',
      grossAmountClp: net,
      creditNoteDeductionClp: 0,
      netPayableClp: net,
      outstandingClp: input.light === 'gris' ? 0 : net,
      blockers: [],
      checks: {
        cession: 'ok',
        creditNotes: 'ok',
        bank: 'ok',
        duplicate: 'ok',
        approval: input.state === 'lista' ? 'ok' : 'review',
      },
      validUntil: null,
    },
  };
}

function makeResponse(allItems: readonly SemaforoItem[], offset: number, limit: number): SemaforoResponse {
  const byLight = {
    verde: { count: 0, netClp: 0, outstandingClp: 0 },
    amarillo: { count: 0, netClp: 0, outstandingClp: 0 },
    rojo: { count: 0, netClp: 0, outstandingClp: 0 },
    gris: { count: 0, netClp: 0, outstandingClp: 0 },
  };
  for (const item of allItems) {
    const bucket = byLight[item.readiness.light];
    bucket.count += 1;
    bucket.netClp += item.readiness.netPayableClp;
    bucket.outstandingClp += item.readiness.outstandingClp;
  }
  return {
    evaluatedAt: '2026-12-29T12:00:00.000Z',
    coverage: { sii_rcv: null, sii_rpetc: null, bank_feed: null },
    rpetcPeriods: [],
    summary: {
      totalCount: allItems.length,
      byLight,
      approvedReadyCount: 0,
      approvedReadyClp: 0,
      pendingApprovalCount: 0,
      pendingApprovalClp: 0,
    },
    totalFiltered: allItems.length,
    items: allItems.slice(offset, offset + limit),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('selectRecentSettled and fetchInvoices', () => {
  it('sorts settled invoices by issuedAt descending before capping at 20 while preserving open order', async () => {
    const openItems = [
      makeItem({ id: 'open-red', folio: '10', light: 'rojo', state: 'cedida', issuedAt: '2026-01-01T00:00:00.000Z' }),
      makeItem({ id: 'open-yellow', folio: '20', light: 'amarillo', state: 'sin_verificar', issuedAt: '2026-12-01T00:00:00.000Z' }),
      makeItem({ id: 'open-green', folio: '30', light: 'verde', state: 'por_aprobar', issuedAt: '2026-06-01T00:00:00.000Z' }),
    ];

    // Server sorts gris by readiness.rule first: 20 older `no_aplica` credit notes precede newer `pagada` & `en_nomina`.
    const olderCreditNotes = Array.from({ length: 20 }, (_, index) => {
      const day = String(index + 1).padStart(2, '0');
      return makeItem({
        id: `nc-${day}`,
        folio: `NC-${day}`,
        light: 'gris',
        state: 'no_aplica',
        issuedAt: `2025-05-${day}T00:00:00.000Z`,
      });
    });
    const newerPaid = makeItem({
      id: 'paid-new',
      folio: '9001',
      light: 'gris',
      state: 'pagada',
      issuedAt: '2026-12-27T00:00:00.000Z',
    });
    const newerBatched = makeItem({
      id: 'batch-new',
      folio: '9002',
      light: 'gris',
      state: 'en_nomina',
      issuedAt: '2026-12-28T00:00:00.000Z',
    });

    const serverItems = [...openItems, ...olderCreditNotes, newerPaid, newerBatched];

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://localhost');
      const limit = Number(url.searchParams.get('limit') ?? '500');
      const offset = Number(url.searchParams.get('offset') ?? '0');
      return new Response(JSON.stringify(makeResponse(serverItems, offset, limit)), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const res = await fetchInvoices(20);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Open invoices stay in exact server order.
    expect(res.items.slice(0, 3).map((item) => item.obligationId)).toEqual([
      'open-red',
      'open-yellow',
      'open-green',
    ]);

    // Settled cap returns the 20 newest rows: en_nomina (Dec 28), pagada (Dec 27), then nc-20..nc-03.
    const settledIds = res.items.slice(3).map((item) => item.obligationId);
    expect(settledIds).toHaveLength(20);
    expect(settledIds[0]).toBe('batch-new');
    expect(settledIds[1]).toBe('paid-new');
    expect(settledIds[2]).toBe('nc-20');
    expect(settledIds[19]).toBe('nc-03');
    expect(settledIds).not.toContain('nc-02');
    expect(settledIds).not.toContain('nc-01');

    // Expanding the cap reveals strictly older rows (`nc-02`, `nc-01`) at the tail.
    const expanded = await fetchInvoices(120);
    const expandedSettled = expanded.items.slice(3).map((item) => item.obligationId);
    expect(expandedSettled).toHaveLength(22);
    expect(expandedSettled.slice(-2)).toEqual(['nc-02', 'nc-01']);
  });

  it('paginates past the first 500 items so newer settled rows on later pages are not truncated', async () => {
    const pageOneCreditNotes = Array.from({ length: 500 }, (_, index) =>
      makeItem({
        id: `nc-${String(index + 1).padStart(3, '0')}`,
        folio: `NC-${String(index + 1).padStart(3, '0')}`,
        light: 'gris',
        state: 'no_aplica',
        issuedAt: new Date(Date.UTC(2025, 0, 1) + index * 86_400_000).toISOString(),
      }),
    );
    const pageTwoBatched = makeItem({
      id: 'batch-latest',
      folio: '9999',
      light: 'gris',
      state: 'en_nomina',
      issuedAt: '2026-12-29T00:00:00.000Z',
    });
    const allItems = [...pageOneCreditNotes, pageTwoBatched];

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://localhost');
      const limit = Number(url.searchParams.get('limit') ?? '500');
      const offset = Number(url.searchParams.get('offset') ?? '0');
      return new Response(JSON.stringify(makeResponse(allItems, offset, limit)), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const res = await fetchInvoices(20);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(res.items).toHaveLength(20);
    expect(res.items[0]!.obligationId).toBe('batch-latest');
  });

  it('breaks ties deterministically by folio and obligationId when settled issuedAt matches', () => {
    const items = [
      makeItem({ id: 'b', folio: '200', light: 'gris', state: 'pagada', issuedAt: '2026-11-10T00:00:00.000Z' }),
      makeItem({ id: 'a', folio: '100', light: 'gris', state: 'en_nomina', issuedAt: '2026-11-10T00:00:00.000Z' }),
      makeItem({ id: 'c', folio: '100', light: 'gris', state: 'no_aplica', issuedAt: '2026-11-10T00:00:00.000Z' }),
    ];
    expect(selectRecentSettled(items, 3).map((item) => item.obligationId)).toEqual(['a', 'c', 'b']);
  });
});
