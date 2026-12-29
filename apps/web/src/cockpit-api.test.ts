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
    issuerName: 'Proveedor Sintetico SpA',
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

function makeResponse(
  allItems: readonly SemaforoItem[],
  offset: number,
  limit: number,
): SemaforoResponse {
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

describe('selectRecentSettled and fetchInvoices (#73 P2 regression)', () => {
  it('sorts settled invoices newest-first before applying the cap while preserving open-invoice order', () => {
    const openItems = [
      makeItem({ id: 'open-red', folio: '10', light: 'rojo', state: 'cedida', issuedAt: '2026-01-01T00:00:00.000Z' }),
      makeItem({ id: 'open-yellow', folio: '20', light: 'amarillo', state: 'sin_verificar', issuedAt: '2026-12-01T00:00:00.000Z' }),
      makeItem({ id: 'open-green', folio: '30', light: 'verde', state: 'por_aprobar', issuedAt: '2026-06-01T00:00:00.000Z' }),
    ];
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
    const newestBatched = makeItem({
      id: 'batch-new',
      folio: '9002',
      light: 'gris',
      state: 'en_nomina',
      issuedAt: '2026-12-28T00:00:00.000Z',
    });

    const selected = selectRecentSettled(
      [...openItems, ...olderCreditNotes, newerPaid, newestBatched],
      20,
    );
    expect(selected.slice(0, 3).map((i) => i.obligationId)).toEqual([
      'open-red',
      'open-yellow',
      'open-green',
    ]);
    const settledIds = selected.slice(3).map((i) => i.obligationId);
    expect(settledIds).toHaveLength(20);
    expect(settledIds.slice(0, 2)).toEqual(['batch-new', 'paid-new']);
    expect(settledIds).not.toContain('nc-01');
    expect(settledIds).not.toContain('nc-02');
  });

  it('stops paginating once open + newest settled rows are loaded and never pulls excess historical pages', async () => {
    const open = [
      makeItem({ id: 'open-1', folio: '1', light: 'rojo', state: 'cedida', issuedAt: '2026-12-01T00:00:00.000Z' }),
    ];
    // Server returns gris newest-first: 600 total settled rows across 2 pages.
    const settledNewestFirst = Array.from({ length: 600 }, (_, idx) => {
      const ts = new Date(Date.parse('2026-12-29T00:00:00.000Z') - idx * 86_400_000).toISOString();
      return makeItem({
        id: `settled-${idx}`,
        folio: String(9000 - idx),
        light: 'gris',
        state: idx === 0 ? 'en_nomina' : idx === 1 ? 'pagada' : 'no_aplica',
        issuedAt: ts,
      });
    });
    const allItems = [...open, ...settledNewestFirst];

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input), 'http://localhost');
      const limit = Number(url.searchParams.get('limit') ?? '500');
      const offset = Number(url.searchParams.get('offset') ?? '0');
      return new Response(JSON.stringify(makeResponse(allItems, offset, limit)), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const firstLoad = await fetchInvoices(20);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(firstLoad.items).toHaveLength(21);
    expect(firstLoad.items[0]!.obligationId).toBe('open-1');
    expect(firstLoad.items[1]!.obligationId).toBe('settled-0');
    expect(firstLoad.items[2]!.obligationId).toBe('settled-1');
    expect(firstLoad.items[20]!.obligationId).toBe('settled-19');

    // Loading more older invoices strictly appends older settled rows.
    const expanded = await fetchInvoices(40);
    expect(expanded.items).toHaveLength(41);
    expect(expanded.items[21]!.obligationId).toBe('settled-20');
    expect(expanded.items[40]!.obligationId).toBe('settled-39');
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
