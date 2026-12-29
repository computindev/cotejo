import type { Obligation } from '../types.js';
import type { CreditNoteAdjustment } from '../reconcile-payments.js';
import { computeEffectiveAllocationTotals } from './allocation-totals.js';
import {
  GROUPED_BATCH_RE,
  extractFolioFromMemo,
  normalizeFolioPure,
  normalizeRutPure,
} from './helpers.js';
import {
  NON_PAYABLE_TYPES,
  ReconciliationAmbiguityReasonSchema,
  type ExportedBatchForReconciliation,
  type PersistedAllocationRecord,
  type ProposedStatementAllocation,
  type ReconciliationAmbiguityReason,
  type StatementMovementRecord,
} from './types.js';

export interface MatchBatchMovementsInput {
  obligations: readonly Obligation[];
  creditNotes: readonly CreditNoteAdjustment[];
  exportedBatches: readonly ExportedBatchForReconciliation[];
  existingAllocations: readonly PersistedAllocationRecord[];
  newMovements: readonly StatementMovementRecord[];
  /** Optional map of movementId -> postedAt for historical movements referenced by `existingAllocations`. */
  movementPostedAtById?: ReadonlyMap<string, Date>;
  toleranceClp?: number;
  /** Maximum days after `obligation.issuedAt` allowed for amount-only matching (default: 90). */
  matchWindowDays?: number;
  /** Maximum days before `obligation.issuedAt` allowed for amount-only prepayment matching (default: 7). */
  prepaymentWindowDays?: number;
}

export type RunningAlloc = Pick<
  PersistedAllocationRecord,
  | 'id'
  | 'movementId'
  | 'batchId'
  | 'allocationKind'
  | 'resolutionType'
  | 'allocatedAmountClp'
  | 'recordedAt'
> & { effectiveAt?: Date | undefined };

export interface OblIndexEntry {
  obligation: Obligation;
  rut: string | null;
  folio: string | null;
  netPayableClp: number;
  netPaidClp: number;
  remainingClp: number;
}

export interface GroupedPaymentGroup {
  movementId: string;
  totalAmountClp: number;
  postedAtMs: number;
  items: Array<{
    allocId: string;
    obligationId: string;
    allocatedAmountClp: number;
    batchId: string | null;
  }>;
  supplierRuts: Set<string>;
  signature: string;
  alreadyReturned: boolean;
}

export interface BatchRef {
  batchId: string;
  recordedAt: Date;
  netAmountClp: number;
}

export const makeGroupSignature = (
  items: ReadonlyArray<{ obligationId: string; amountClp: number }>,
): string =>
  items
    .map((i) => `${i.obligationId}:${i.amountClp}`)
    .sort()
    .join('|');

export interface MatcherContext {
  toleranceClp: number;
  MS_PER_DAY: number;
  matchWindowMs: number;
  prepaymentWindowMs: number;
  isWithinDateWindow: (postedAt: Date, issuedAt: Date) => boolean;
  postedAtById: Map<string, Date>;
  runningAllocsByObl: Map<string, RunningAlloc[]>;
  allocatedBatchIds: Set<string>;
  activeHoldByMovementId: Map<string, PersistedAllocationRecord>;
  reversedByAllocId: Map<string, number>;
  oblIndex: OblIndexEntry[];
  oblById: Map<string, OblIndexEntry>;
  groupedPaymentMovements: GroupedPaymentGroup[];
  splitAllocsByBatch: Map<string, Array<{ id: string; allocatedAmountClp: number }>>;
  returnedBatchIds: Set<string>;
  refreshGroupedReturnStates: () => void;
  registerGroupedPaymentMovement: (
    movementId: string,
    postedAtMs: number,
    items: Array<{
      allocId: string;
      obligationId: string;
      allocatedAmountClp: number;
      batchId: string | null;
    }>,
    alreadyReturned?: boolean,
  ) => void;
  applyProposalToOblIndex: (
    prop: ProposedStatementAllocation,
    mov: StatementMovementRecord,
  ) => string | null;
  batchesByObl: Map<string, BatchRef[]>;
  sortedBatches: ExportedBatchForReconciliation[];
  resolveBatchForMovement: (obligationId: string, postedAt: Date) => BatchRef | null;
  resolveBatchIdForMovement: (obligationId: string, postedAt: Date) => string | null;
  proposals: ProposedStatementAllocation[];
  sortedMovements: StatementMovementRecord[];
  advanceExistingAllocationsUpTo: (mov: StatementMovementRecord) => void;
  isChronologicallyEligibleForReturn: (o: OblIndexEntry, returnPostedAt: Date) => boolean;
  maybeEmitExpandedHold: (
    mov: StatementMovementRecord,
    priorHold: PersistedAllocationRecord,
    freshCandidateIds: readonly string[],
    fallbackReason: ReconciliationAmbiguityReason,
  ) => void;
}

export function createMatcherContext(input: MatchBatchMovementsInput): MatcherContext {
  const toleranceClp = input.toleranceClp ?? 0;
  const MS_PER_DAY = 24 * 60 * 60 * 1000;
  const matchWindowMs = (input.matchWindowDays ?? 90) * MS_PER_DAY;
  const prepaymentWindowMs = (input.prepaymentWindowDays ?? 7) * MS_PER_DAY;
  const isWithinDateWindow = (postedAt: Date, issuedAt: Date): boolean => {
    const deltaMs = postedAt.getTime() - issuedAt.getTime();
    return deltaMs >= -prepaymentWindowMs && deltaMs <= matchWindowMs;
  };

  const payableObligations = input.obligations
    .filter((o) => !NON_PAYABLE_TYPES.has(o.documentType))
    .sort((a, b) => a.id.localeCompare(b.id));

  const cnByObl = new Map<string, number>();
  for (const cn of input.creditNotes) {
    cnByObl.set(cn.obligationId, (cnByObl.get(cn.obligationId) ?? 0) + cn.amountClp);
  }

  // Build movement postedAt chronology map combining historical movements + new movements
  const postedAtById = new Map<string, Date>(input.movementPostedAtById ?? []);
  for (const mov of input.newMovements) {
    postedAtById.set(mov.id, mov.postedAt);
  }

  type RunningAlloc = Pick<
    PersistedAllocationRecord,
    | 'id'
    | 'movementId'
    | 'batchId'
    | 'allocationKind'
    | 'resolutionType'
    | 'allocatedAmountClp'
    | 'recordedAt'
  > & { effectiveAt?: Date | undefined };

  // Track attempt- and chronology-aware running allocations per obligation,
  // plus already-allocated movement & grouped-batch IDs.
  // Unresolved `ambiguous_hold` movements are NOT excluded from reconsideration so that when
  // new eligible invoices arrive later, their candidate scope expands monotonically via a new
  // superseding `ambiguous_hold` (preserving immutable history and never auto-resolving a hold).
  const runningAllocsByObl = new Map<string, RunningAlloc[]>();
  const allocatedMovementIds = new Set<string>();
  const allocatedBatchIds = new Set<string>();
  const supersededAllocationIds = new Set<string>();
  for (const alloc of input.existingAllocations) {
    if (alloc.supersedesAllocationId) {
      supersededAllocationIds.add(alloc.supersedesAllocationId);
    }
  }
  const activeHoldByMovementId = new Map<string, PersistedAllocationRecord>();

  for (const alloc of input.existingAllocations) {
    if (alloc.movementId) {
      if (alloc.allocationKind === 'ambiguous_hold') {
        if (!supersededAllocationIds.has(alloc.id)) {
          activeHoldByMovementId.set(alloc.movementId, alloc);
        }
      } else {
        allocatedMovementIds.add(alloc.movementId);
      }
    }
    if (alloc.batchId && alloc.allocationKind === 'grouped_payment_split') {
      allocatedBatchIds.add(alloc.batchId);
    }
  }

  const reversedByAllocId = new Map<string, number>();
  const oblIndex = payableObligations.map((obl) => {
    const cn = cnByObl.get(obl.id) ?? 0;
    const netPayableClp = Math.max(0, obl.amountClp - cn);
    return {
      obligation: obl,
      rut: normalizeRutPure(obl.issuerRut),
      folio: normalizeFolioPure(obl.folio),
      netPayableClp,
      netPaidClp: 0,
      remainingClp: netPayableClp,
    };
  });
  const oblById = new Map(oblIndex.map((x) => [x.obligation.id, x]));

  // Track previously allocated multi-obligation grouped payments (e.g. `unique_supplier_grouped_payment`,
  // `unique_batch_grouped_payment`, or human-assigned splits) and batch split allocations so
  // returns—whether consolidated OR split into per-invoice folio refunds—consistently update
  // `alreadyReturned` and `returnedBatchIds` in both single-run and multi-run execution.
  interface GroupedPaymentGroup {
    movementId: string;
    totalAmountClp: number;
    postedAtMs: number;
    items: Array<{
      allocId: string;
      obligationId: string;
      allocatedAmountClp: number;
      batchId: string | null;
    }>;
    supplierRuts: Set<string>;
    signature: string;
    alreadyReturned: boolean;
  }
  const makeGroupSignature = (
    items: ReadonlyArray<{ obligationId: string; amountClp: number }>,
  ): string =>
    items
      .map((i) => `${i.obligationId}:${i.amountClp}`)
      .sort()
      .join('|');

  const groupedPaymentMovements: GroupedPaymentGroup[] = [];
  const splitAllocsByBatch = new Map<
    string,
    Array<{ id: string; allocatedAmountClp: number }>
  >();
  const returnedBatchIds = new Set<string>();

  const refreshGroupedReturnStates = (): void => {
    for (const g of groupedPaymentMovements) {
      if (
        !g.alreadyReturned &&
        g.items.length >= 2 &&
        g.items.every(
          (i) => (reversedByAllocId.get(i.allocId) ?? 0) >= i.allocatedAmountClp - toleranceClp,
        )
      ) {
        g.alreadyReturned = true;
      }
    }
    for (const [bId, allocs] of splitAllocsByBatch.entries()) {
      if (allocs.length === 0) continue;
      const allReversed = allocs.every(
        (a) => (reversedByAllocId.get(a.id) ?? 0) >= a.allocatedAmountClp - toleranceClp,
      );
      if (allReversed) {
        returnedBatchIds.add(bId);
      } else {
        returnedBatchIds.delete(bId);
      }
    }
  };

  const registerGroupedPaymentMovement = (
    movementId: string,
    postedAtMs: number,
    items: Array<{
      allocId: string;
      obligationId: string;
      allocatedAmountClp: number;
      batchId: string | null;
    }>,
    alreadyReturned = false,
  ): void => {
    if (items.length < 2) return;
    const totalAmountClp = items.reduce((s, i) => s + i.allocatedAmountClp, 0);
    const supplierRuts = new Set(
      items
        .map((i) => oblById.get(i.obligationId)?.rut)
        .filter((r): r is string => Boolean(r)),
    );
    const signature = makeGroupSignature(
      items.map((i) => ({ obligationId: i.obligationId, amountClp: i.allocatedAmountClp })),
    );
    groupedPaymentMovements.push({
      movementId,
      totalAmountClp,
      postedAtMs,
      items,
      supplierRuts,
      signature,
      alreadyReturned,
    });
  };

  let syntheticAllocSeq = 0;
  const proposedOblIdByAllocId = new Map<string, string>();
  const proposedAllocRecords: Array<{ alloc: RunningAlloc; isGroupedSplit: boolean }> = [];
  const applyProposalToOblIndex = (
    prop: ProposedStatementAllocation,
    mov: StatementMovementRecord,
  ): string | null => {
    if (!prop.obligationId) return null;
    const target = oblById.get(prop.obligationId);
    if (!target) return null;
    syntheticAllocSeq += 1;
    const allocId = `proposal:${syntheticAllocSeq}:${mov.id}`;
    const runningAlloc: RunningAlloc = {
      id: allocId,
      movementId: prop.movementId,
      batchId: prop.batchId,
      allocationKind: prop.allocationKind,
      resolutionType: null,
      allocatedAmountClp: prop.allocatedAmountClp,
      recordedAt: mov.recordedAt,
      effectiveAt: mov.postedAt,
    };
    proposedOblIdByAllocId.set(allocId, prop.obligationId);
    proposedAllocRecords.push({
      alloc: runningAlloc,
      isGroupedSplit: prop.allocationKind === 'grouped_payment_split',
    });
    const list = runningAllocsByObl.get(prop.obligationId) ?? [];
    list.push(runningAlloc);
    runningAllocsByObl.set(prop.obligationId, list);
    const eff = computeEffectiveAllocationTotals(list, postedAtById);
    target.netPaidClp = eff.netPaidClp;
    target.remainingClp = Math.max(0, target.netPayableClp - eff.netPaidClp);
    for (const a of list) {
      reversedByAllocId.set(a.id, eff.reversedAmountByAllocationId[a.id] ?? 0);
    }
    refreshGroupedReturnStates();
    return allocId;
  };

  // Map obligation -> all exported batches containing it (sorted newest-first)
  const batchesByObl = new Map<
    string,
    Array<{ batchId: string; recordedAt: Date; netAmountClp: number }>
  >();
  const sortedBatches = [...input.exportedBatches].sort(
    (a, b) => b.recordedAt.getTime() - a.recordedAt.getTime() || a.batchId.localeCompare(b.batchId),
  );
  for (const batch of sortedBatches) {
    for (const item of batch.items) {
      const list = batchesByObl.get(item.obligationId) ?? [];
      if (!list.some((x) => x.batchId === batch.batchId)) {
        list.push({
          batchId: batch.batchId,
          recordedAt: batch.recordedAt,
          netAmountClp: item.netAmountClp,
        });
      }
      batchesByObl.set(item.obligationId, list);
    }
  }

  /**
   * Associates a movement with the latest exported payment attempt chronologically compatible
   * with `postedAt` (so a historical June 3 rejection imported after a June 8 retry links to
   * the June 2 attempt, NEVER the June 8 retry).
   */
  const resolveBatchForMovement = (
    obligationId: string,
    postedAt: Date,
  ): { batchId: string; recordedAt: Date; netAmountClp: number } | null => {
    const batches = batchesByObl.get(obligationId);
    if (!batches || batches.length === 0) return null;
    const cutoffMs = postedAt.getTime() + 24 * 60 * 60 * 1000;
    return batches.find((b) => b.recordedAt.getTime() <= cutoffMs) ?? null;
  };
  const resolveBatchIdForMovement = (obligationId: string, postedAt: Date): string | null =>
    resolveBatchForMovement(obligationId, postedAt)?.batchId ?? null;

  const proposals: ProposedStatementAllocation[] = [];
  // Deterministic same-day priority order (independent of whether a movement is held or fresh
  // so Pass-1 and Pass-2 place every movement at the exact same point in the timeline):
  //   0 = explicit-folio outflows (unambiguous settlements first)
  //   1 = explicit grouped-batch outflows (e.g. `Pago nomina`)
  //   2 = plain folio-less outflows (evaluated against post-settlement balances)
  //   3 = inflows (returns/rejections always after same-day outflows)
  const movementPriority = (m: StatementMovementRecord): number => {
    if (m.direction !== 'outflow') return 3;
    const hasFolio = Boolean(
      normalizeFolioPure(m.referenceFolio) ?? extractFolioFromMemo(m.description),
    );
    if (hasFolio) return 0;
    if (m.movementKind === 'grouped_payment_outflow' || GROUPED_BATCH_RE.test(m.description)) {
      return 1;
    }
    return 2;
  };
  interface TimelineKey {
    timeMs: number;
    priority: number;
    fitId: string;
    id: string;
  }
  const compareTimelineKeys = (a: TimelineKey, b: TimelineKey): number =>
    a.timeMs - b.timeMs ||
    a.priority - b.priority ||
    a.fitId.localeCompare(b.fitId) ||
    a.id.localeCompare(b.id);
  const movementTimelineKey = (m: StatementMovementRecord): TimelineKey => ({
    timeMs: m.postedAt.getTime(),
    priority: movementPriority(m),
    fitId: m.fitId,
    id: m.id,
  });

  const newMovementsById = new Map(input.newMovements.map((m) => [m.id, m]));

  interface ReimportedAllocEntry {
    key: TimelineKey;
    sourceSnapshotId: string;
    alloc: RunningAlloc;
    movementId: string | null;
    rawAlloc: PersistedAllocationRecord;
  }

  const baseAllocs: Array<{ alloc: RunningAlloc; rawAlloc: PersistedAllocationRecord }> = [];
  const reimportedAllocs: ReimportedAllocEntry[] = [];

  for (const alloc of input.existingAllocations) {
    if (!alloc.obligationId) continue;
    const matchedMov = alloc.movementId ? newMovementsById.get(alloc.movementId) : undefined;
    if (!matchedMov) {
      baseAllocs.push({ alloc, rawAlloc: alloc });
      continue;
    }
    const key = movementTimelineKey(matchedMov);
    reimportedAllocs.push({
      key,
      sourceSnapshotId: matchedMov.sourceSnapshotId,
      alloc: { ...alloc, effectiveAt: new Date(key.timeMs) },
      movementId: matchedMov.id,
      rawAlloc: alloc,
    });
  }

  const applyAllocCollection = (
    entries: ReadonlyArray<{ alloc: RunningAlloc; rawAlloc: PersistedAllocationRecord }>,
    extraProposed: ReadonlyArray<{ alloc: RunningAlloc; isGroupedSplit: boolean }>,
  ): void => {
    runningAllocsByObl.clear();
    reversedByAllocId.clear();
    groupedPaymentMovements.length = 0;
    splitAllocsByBatch.clear();
    returnedBatchIds.clear();

    const groupedByMov = new Map<
      string,
      {
        postedAtMs: number;
        items: Array<{
          allocId: string;
          obligationId: string;
          allocatedAmountClp: number;
          batchId: string | null;
        }>;
      }
    >();
    const touchedOblIds = new Set<string>();

    const recordOne = (
      alloc: RunningAlloc,
      obligationId: string,
      isGroupedSplit: boolean,
    ): void => {
      const list = runningAllocsByObl.get(obligationId) ?? [];
      list.push(alloc);
      runningAllocsByObl.set(obligationId, list);
      touchedOblIds.add(obligationId);

      if (alloc.batchId && alloc.allocationKind === 'grouped_payment_split') {
        const bList = splitAllocsByBatch.get(alloc.batchId) ?? [];
        bList.push({ id: alloc.id, allocatedAmountClp: alloc.allocatedAmountClp });
        splitAllocsByBatch.set(alloc.batchId, bList);
      }
      if (isGroupedSplit && alloc.movementId) {
        const postedAtMs =
          alloc.effectiveAt?.getTime() ??
          postedAtById.get(alloc.movementId)?.getTime() ??
          alloc.recordedAt.getTime();
        const existing = groupedByMov.get(alloc.movementId) ?? { postedAtMs, items: [] };
        existing.items.push({
          allocId: alloc.id,
          obligationId,
          allocatedAmountClp: alloc.allocatedAmountClp,
          batchId: alloc.batchId,
        });
        groupedByMov.set(alloc.movementId, existing);
      }
    };

    for (const { alloc, rawAlloc } of entries) {
      if (!rawAlloc.obligationId) continue;
      const isGroupedSplit =
        rawAlloc.allocationKind === 'grouped_payment_split' ||
        (rawAlloc.allocationKind === 'human_resolution' &&
          rawAlloc.resolutionType === 'assign_obligations');
      recordOne(alloc, rawAlloc.obligationId, isGroupedSplit);
    }

    // Track obligation ID for proposed allocations via `proposedOblIdByAllocId`
    for (const p of extraProposed) {
      const oblId = proposedOblIdByAllocId.get(p.alloc.id);
      if (!oblId) continue;
      recordOne(p.alloc, oblId, p.isGroupedSplit);
    }

    for (const entry of oblIndex) {
      if (!touchedOblIds.has(entry.obligation.id)) {
        entry.netPaidClp = 0;
        entry.remainingClp = entry.netPayableClp;
        continue;
      }
      const list = runningAllocsByObl.get(entry.obligation.id) ?? [];
      const eff = computeEffectiveAllocationTotals(list, postedAtById);
      entry.netPaidClp = eff.netPaidClp;
      entry.remainingClp = Math.max(0, entry.netPayableClp - eff.netPaidClp);
      for (const a of list) {
        reversedByAllocId.set(a.id, eff.reversedAmountByAllocationId[a.id] ?? 0);
      }
    }
    for (const [movId, g] of groupedByMov.entries()) {
      registerGroupedPaymentMovement(movId, g.postedAtMs, g.items);
    }
    refreshGroupedReturnStates();

    // Preserve returned-batch markers for exported multi-item batches whose debit splits have
    // not arrived yet (e.g. a no-debit grouped batch rejection proposed earlier in the same run
    // before an allocation-state rebuild). Once payment splits exist for the batch,
    // `refreshGroupedReturnStates` owns the batch's return status so retries clear it accurately.
    const reversedByBatchAndObl = new Map<string, Map<string, number>>();
    const accumulateBatchReversal = (alloc: RunningAlloc, obligationId: string): void => {
      if (!alloc.batchId) return;
      const isReversal =
        alloc.allocationKind === 'refund_return' ||
        alloc.allocationKind === 'confirmed_rejection' ||
        (alloc.allocationKind === 'human_resolution' &&
          (alloc.resolutionType === 'assign_refund' ||
            alloc.resolutionType === 'confirm_rejection'));
      if (!isReversal) return;
      let perObl = reversedByBatchAndObl.get(alloc.batchId);
      if (!perObl) {
        perObl = new Map<string, number>();
        reversedByBatchAndObl.set(alloc.batchId, perObl);
      }
      perObl.set(obligationId, (perObl.get(obligationId) ?? 0) + alloc.allocatedAmountClp);
    };
    for (const { alloc, rawAlloc } of entries) {
      if (rawAlloc.obligationId) accumulateBatchReversal(alloc, rawAlloc.obligationId);
    }
    for (const p of extraProposed) {
      const oblId = proposedOblIdByAllocId.get(p.alloc.id);
      if (oblId) accumulateBatchReversal(p.alloc, oblId);
    }
    for (const batch of sortedBatches) {
      if (batch.items.length < 2 || splitAllocsByBatch.has(batch.batchId)) continue;
      const perObl = reversedByBatchAndObl.get(batch.batchId);
      if (!perObl) continue;
      const allItemsReturned = batch.items.every(
        (item) => (perObl.get(item.obligationId) ?? 0) >= item.netAmountClp - toleranceClp,
      );
      if (allItemsReturned) {
        returnedBatchIds.add(batch.batchId);
      }
    }
  };

  // Initialize upfront state for the fast path (Pass 1 / no re-imported allocations).
  if (reimportedAllocs.length === 0) {
    applyAllocCollection(baseAllocs, proposedAllocRecords);
  }

  let lastVisibilitySignature: string | null = null;
  let lastProposedCount = -1;
  const advanceExistingAllocationsUpTo = (mov: StatementMovementRecord): void => {
    if (reimportedAllocs.length === 0) return;
    const movKey = movementTimelineKey(mov);
    const movRecordedMs = mov.recordedAt.getTime();
    const visibleReimported: Array<{ alloc: RunningAlloc; rawAlloc: PersistedAllocationRecord }> =
      [];
    let sig = '';
    for (let i = 0; i < reimportedAllocs.length; i += 1) {
      const r = reimportedAllocs[i]!;
      // Apply consistent chronological visibility across snapshots for both payments and reversals:
      // hide any allocation strictly later on the timeline unless it was already persisted in an
      // earlier snapshot strictly before `mov` entered the ledger (`alloc.recordedAt < mov.recordedAt`).
      // This prevents asymmetric payment-visible / reversal-hidden phantom balances while preserving
      // pre-existing settled ledger visibility when a backdated late-RCV movement arrives.
      const shouldHide =
        compareTimelineKeys(r.key, movKey) > 0 &&
        (r.sourceSnapshotId === mov.sourceSnapshotId ||
          r.rawAlloc.recordedAt.getTime() >= movRecordedMs);
      if (!shouldHide) {
        visibleReimported.push({ alloc: r.alloc, rawAlloc: r.rawAlloc });
        sig += `${i},`;
      }
    }
    if (sig === lastVisibilitySignature && proposedAllocRecords.length === lastProposedCount) {
      return;
    }
    lastVisibilitySignature = sig;
    lastProposedCount = proposedAllocRecords.length;
    applyAllocCollection([...baseAllocs, ...visibleReimported], proposedAllocRecords);
  };

  const sortedMovements = [...input.newMovements]
    .filter((m) => !allocatedMovementIds.has(m.id))
    .sort((a, b) => compareTimelineKeys(movementTimelineKey(a), movementTimelineKey(b)));

  const isChronologicallyEligibleForReturn = (
    o: (typeof oblIndex)[number],
    returnPostedAt: Date,
  ): boolean => {
    const returnMs = returnPostedAt.getTime();
    const allocs = runningAllocsByObl.get(o.obligation.id) ?? [];
    let earliestPaymentMs: number | null = null;
    for (const a of allocs) {
      const isPay =
        a.allocationKind === 'payment_match' ||
        a.allocationKind === 'grouped_payment_split' ||
        (a.allocationKind === 'human_resolution' && a.resolutionType === 'assign_obligations');
      if (!isPay) continue;
      const t =
        a.effectiveAt?.getTime() ??
        (a.movementId ? postedAtById.get(a.movementId)?.getTime() : undefined) ??
        a.recordedAt.getTime();
      if (earliestPaymentMs === null || t < earliestPaymentMs) earliestPaymentMs = t;
    }
    if (o.netPaidClp > 0 && earliestPaymentMs !== null) {
      // A folio-less return/rejection must NEVER reverse a payment posted strictly after it.
      return returnMs >= earliestPaymentMs;
    }
    const batches = batchesByObl.get(o.obligation.id);
    if (batches && batches.length > 0) {
      const earliestBatchMs = batches[batches.length - 1]!.recordedAt.getTime();
      return returnMs >= earliestBatchMs - 2 * MS_PER_DAY;
    }
    return returnMs >= o.obligation.issuedAt.getTime() - prepaymentWindowMs;
  };

  const maybeEmitExpandedHold = (
    mov: StatementMovementRecord,
    priorHold: PersistedAllocationRecord,
    freshCandidateIds: readonly string[],
    fallbackReason: ReconciliationAmbiguityReason,
  ): void => {
    const priorSet = new Set(priorHold.candidateObligationIds);
    const merged = Array.from(
      new Set([...priorHold.candidateObligationIds, ...freshCandidateIds]),
    ).sort();
    if (merged.length > priorSet.size) {
      const parsedPriorReason = ReconciliationAmbiguityReasonSchema.safeParse(
        priorHold.ambiguityReason,
      );
      proposals.push({
        movementId: mov.id,
        obligationId: null,
        batchId: null,
        allocationKind: 'ambiguous_hold',
        matchRule: 'ambiguous_hold',
        allocatedAmountClp: mov.amountClp,
        candidateObligationIds: merged,
        ambiguityReason: parsedPriorReason.success ? parsedPriorReason.data : fallbackReason,
        causeCode: priorHold.causeCode,
        supersedesAllocationId: priorHold.id,
      });
    }
  };

  return {
    toleranceClp,
    MS_PER_DAY,
    matchWindowMs,
    prepaymentWindowMs,
    isWithinDateWindow,
    postedAtById,
    runningAllocsByObl,
    allocatedBatchIds,
    activeHoldByMovementId,
    reversedByAllocId,
    oblIndex,
    oblById,
    groupedPaymentMovements,
    splitAllocsByBatch,
    returnedBatchIds,
    refreshGroupedReturnStates,
    registerGroupedPaymentMovement,
    applyProposalToOblIndex,
    batchesByObl,
    sortedBatches,
    resolveBatchForMovement,
    resolveBatchIdForMovement,
    proposals,
    sortedMovements,
    advanceExistingAllocationsUpTo,
    isChronologicallyEligibleForReturn,
    maybeEmitExpandedHold,
  };
}
