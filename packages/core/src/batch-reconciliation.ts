import { z } from 'zod';
import type { DocumentType, Obligation, SourceCoverageStatus } from './types.js';
import type { CreditNoteAdjustment } from './reconcile-payments.js';

const NON_PAYABLE_TYPES: ReadonlySet<DocumentType> = new Set(['dte_61']);

export const BatchReconciliationStatusSchema = z.enum([
  'paid',
  'partially_paid',
  'confirmed_rejected',
  'unknown',
  'missing_evidence',
]);
export type BatchReconciliationStatus = z.infer<typeof BatchReconciliationStatusSchema>;

export const BankMovementKindSchema = z.enum([
  'payment_outflow',
  'grouped_payment_outflow',
  'refund_or_return_inflow',
  'credit_inflow',
  'bank_rejection_notice',
]);
export type BankMovementKind = z.infer<typeof BankMovementKindSchema>;

export const ReconciliationAllocationKindSchema = z.enum([
  'payment_match',
  'grouped_payment_split',
  'refund_return',
  'confirmed_rejection',
  'ambiguous_hold',
  'human_resolution',
]);
export type ReconciliationAllocationKind = z.infer<typeof ReconciliationAllocationKindSchema>;

export const ReconciliationMatchRuleSchema = z.enum([
  'unique_folio_and_rut',
  'unique_batch_grouped_payment',
  'unique_supplier_grouped_payment',
  'unique_exact_net_amount_and_rut',
  'unique_refund_return_match',
  'unique_confirmed_rejection',
  'human_assigned',
  'ambiguous_hold',
  'unmatched_outflow',
]);
export type ReconciliationMatchRule = z.infer<typeof ReconciliationMatchRuleSchema>;

export const ReconciliationAmbiguityReasonSchema = z.enum([
  'MULTIPLE_OBLIGATIONS_MATCH_FOLIO_AND_RUT',
  'EXPLICIT_FOLIO_NOT_FOUND',
  'MULTIPLE_OBLIGATIONS_MATCH_AMOUNT_AND_RUT',
  'MULTIPLE_BATCHES_MATCH_GROUPED_AMOUNT',
  'MULTIPLE_SUPPLIER_SUBSETS_MATCH_GROUPED_AMOUNT',
  'PARTIAL_PAYMENT_WITHOUT_UNIQUE_OBLIGATION',
  'MULTIPLE_OUTFLOWS_MATCH_REFUND',
  'UNATTRIBUTED_OUTFLOW_CANDIDATE_BATCH',
]);
export type ReconciliationAmbiguityReason = z.infer<typeof ReconciliationAmbiguityReasonSchema>;

export const ReconciliationResolutionTypeSchema = z.enum([
  'assign_obligations',
  'assign_refund',
  'confirm_rejection',
  'mark_non_payable_expense',
]);
export type ReconciliationResolutionType = z.infer<typeof ReconciliationResolutionTypeSchema>;

export interface StatementScopeSnapshot {
  id: string;
  accountKey: string;
  currency: string;
  status: SourceCoverageStatus;
  windowStart: Date | null;
  windowEnd: Date | null;
  effectiveAt: Date;
  validUntil: Date;
  recordedAt: Date;
}

export interface StatementMovementRecord {
  id: string;
  sourceSnapshotId: string;
  accountKey: string;
  currency: string;
  fitId: string;
  dedupKey: string;
  direction: 'outflow' | 'inflow';
  movementKind: BankMovementKind;
  amountClp: number;
  postedAt: Date;
  counterpartyRut: string | null;
  counterpartyName: string;
  description: string;
  referenceFolio: string | null;
  recordedAt: Date;
}

export interface ExportedBatchForReconciliation {
  batchId: string;
  totalAmountClp: number;
  recordedAt: Date;
  currency: string;
  items: Array<{
    obligationId: string;
    netAmountClp: number;
  }>;
}

export interface PersistedAllocationRecord {
  id: string;
  movementId: string | null;
  obligationId: string | null;
  batchId: string | null;
  allocationKind: ReconciliationAllocationKind;
  matchRule: ReconciliationMatchRule;
  allocatedAmountClp: number;
  candidateObligationIds: string[];
  ambiguityReason: string | null;
  resolutionType: ReconciliationResolutionType | null;
  causeCode: string;
  rationale: string | null;
  actorId: string;
  supersedesAllocationId: string | null;
  recordedAt: Date;
}

export interface ProposedStatementAllocation {
  movementId: string;
  obligationId: string | null;
  batchId: string | null;
  allocationKind: ReconciliationAllocationKind;
  matchRule: ReconciliationMatchRule;
  allocatedAmountClp: number;
  candidateObligationIds: string[];
  ambiguityReason: ReconciliationAmbiguityReason | null;
  causeCode: string;
  /** When refreshing an existing unresolved `ambiguous_hold` with newly arrived eligible invoices. */
  supersedesAllocationId?: string | null;
}

export interface ObligationReconciliationDossier {
  obligationId: string;
  issuerRut: string;
  folio: string;
  documentType: DocumentType;
  currency: string;
  grossAmountClp: number;
  creditNotesTotalClp: number;
  netPayableClp: number;
  grossPaidClp: number;
  refundedClp: number;
  netPaidClp: number;
  remainingBalanceClp: number;
  status: BatchReconciliationStatus;
  reasonCode: string;
  /** False while paid, partially_paid, unknown, ambiguous, or missing_evidence. */
  mayRepeatPayment: boolean;
  /** Always 0: reconciliation NEVER instructs payments. */
  paymentInstructionsEmitted: 0;
  exportedBatchIds: string[];
  linkedPaymentMovementIds: string[];
  linkedRefundMovementIds: string[];
  confirmedRejectionMovementIds: string[];
  unresolvedAmbiguityIds: string[];
  allocationHistory: PersistedAllocationRecord[];
}

export interface AccountCurrencyControlTotals {
  accountKey: string;
  currency: string;
  windowStart: string | null;
  windowEnd: string | null;
  statementStatus: SourceCoverageStatus | 'missing';
  snapshotCount: number;
  latestSnapshotId: string | null;
  exportedBatchesTotalClp: number;
  /**
   * Exported batch amount in this currency not yet attributable to any specific account when
   * multiple accounts share the same currency (exposed separately so each account's
   * `differenceExportedVsNetObservedClp` never compares entity-wide exports against one account).
   */
  unassignedExportedBatchesTotalClp: number;
  statementOutflowsTotalClp: number;
  statementRefundsInflowsTotalClp: number;
  netStatementOutflowsTotalClp: number;
  allocatedPaymentsClp: number;
  allocatedRefundsClp: number;
  netAllocatedClp: number;
  unallocatedOutflowsClp: number;
  differenceExportedVsNetObservedClp: number;
  pendingBalanceClp: number;
  unresolvedAmbiguityCount: number;
  countsByStatus: Record<BatchReconciliationStatus, number>;
  paymentInstructionsEmitted: 0;
}

// --- Pure normalization & classification helpers ---

function computeRutDv(bodyDigits: string): string {
  let sum = 0;
  let multiplier = 2;
  for (let i = bodyDigits.length - 1; i >= 0; i -= 1) {
    sum += Number(bodyDigits[i]) * multiplier;
    multiplier = multiplier === 7 ? 2 : multiplier + 1;
  }
  const remainder = 11 - (sum % 11);
  if (remainder === 11) return '0';
  if (remainder === 10) return 'K';
  return String(remainder);
}

function normalizeRutPure(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/[^0-9kK]/g, '').toUpperCase();
  if (cleaned.length < 2) return null;
  const body = cleaned.slice(0, -1).replace(/^0+/, '') || '0';
  const dv = cleaned.slice(-1);
  if (!/^\d{1,9}$/.test(body) || !/^[0-9K]$/.test(dv)) return null;
  return `${body}-${dv}`;
}

function isValidRutPure(normalized: string): boolean {
  const [body, dv] = normalized.split('-');
  if (!body || !dv || !/^\d{1,9}$/.test(body)) return false;
  return computeRutDv(body) === dv;
}

function extractRutFromMemo(text: string | undefined): string | null {
  if (!text) return null;
  for (const m of text.matchAll(/\b(\d{1,2}\.?\d{3}\.?\d{3}-[\dkK])\b/g)) {
    const norm = normalizeRutPure(m[1]);
    if (norm && isValidRutPure(norm)) return norm;
  }
  for (const m of text.matchAll(/\bRUT\s*[:#-]?\s*(\d{7,8}[\dkK])\b/gi)) {
    const norm = normalizeRutPure(m[1]);
    if (norm && isValidRutPure(norm)) return norm;
  }
  return null;
}

function normalizeFolioPure(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/^0+/, '');
  return trimmed.length > 0 ? trimmed.toUpperCase() : null;
}

function extractFolioFromMemo(text: string | undefined): string | null {
  if (!text) return null;
  const patterns = [
    /\b(?:folio|fact(?:ura)?|doc(?:umento)?)\s*(?:n[°ºo.]?)?\s*[:#-]?\s*0*(\d{1,12})\b/i,
    /\bdte\s*(?:33|34|56|61|39)?\s*(?:folio|n[°ºo.]?)?\s*[:#-]?\s*0*(\d{1,12})\b/i,
    /\bF-0*(\d{1,12})\b/i,
  ];
  for (const pat of patterns) {
    const m = pat.exec(text);
    if (m?.[1]) return normalizeFolioPure(m[1]);
  }
  return null;
}

const REFUND_OR_RETURN_RE =
  /\b(?:devoluci[oó]n|devuelto|reversa|reverso|reintegro|retorno|refund|returned|chargeback)\b/i;
const REJECTION_RE =
  /\b(?:rechazo|rechazad[oa]|tef\s+rechazad[oa]|pago\s+rechazad[oa]|rejected|bounced)\b/i;
const GROUPED_BATCH_RE = /\b(?:n[oó]mina|lote|pago\s+agrupado|batch)\b/i;

/**
 * Classifies an imported bank movement into a reproducible movement kind without
 * ever mutating raw bank data.
 */
export function classifyBankMovementKind(input: {
  direction: 'outflow' | 'inflow';
  description: string;
}): BankMovementKind {
  if (input.direction === 'inflow') {
    if (REJECTION_RE.test(input.description)) {
      return 'bank_rejection_notice';
    }
    if (REFUND_OR_RETURN_RE.test(input.description)) {
      return 'refund_or_return_inflow';
    }
    return 'credit_inflow';
  }
  if (GROUPED_BATCH_RE.test(input.description)) {
    return 'grouped_payment_outflow';
  }
  return 'payment_outflow';
}

interface SubsetSearchResult {
  subsets: Array<Array<{ obligationId: string; remainingClp: number }>>;
  searchTruncated: boolean;
  /** All eligible candidate obligation IDs (`0 < remainingClp <= targetAmountClp + toleranceClp`). */
  eligibleObligationIds: string[];
}

/**
 * Finds subsets of `items` (capped at `maxItems` and `maxSubsetSize=6`) whose
 * `remainingClp` sums to `targetAmountClp` (within `toleranceClp`).
 * Stops early as soon as 2 distinct subsets are found (proving ambiguity!) AND marks
 * `searchTruncated = true` whenever early termination or cap limits could hide additional
 * matching subsets/candidates so callers retain every eligible obligation in the hold.
 */
function findMatchingSubsets(
  items: ReadonlyArray<{ obligationId: string; remainingClp: number }>,
  targetAmountClp: number,
  toleranceClp: number,
  maxItems = 12,
  maxSubsetSize = 6,
): SubsetSearchResult {
  const eligible = items.filter(
    (i) => i.remainingClp > 0 && i.remainingClp <= targetAmountClp + toleranceClp,
  );
  const eligibleObligationIds = eligible.map((e) => e.obligationId);
  let searchTruncated = eligible.length > maxItems;
  const candidates = eligible.slice(0, maxItems);
  const found: Array<Array<{ obligationId: string; remainingClp: number }>> = [];

  function dfs(
    idx: number,
    sum: number,
    chosen: Array<{ obligationId: string; remainingClp: number }>,
  ) {
    if (found.length >= 2) {
      // Early stop before exploring remaining candidates/subsets: mark truncated so callers
      // include every eligible obligation rather than omitting unvisited candidates (e.g. D).
      searchTruncated = true;
      return;
    }
    if (chosen.length >= 2 && Math.abs(sum - targetAmountClp) <= toleranceClp) {
      found.push([...chosen]);
      return;
    }
    if (sum > targetAmountClp + toleranceClp || idx >= candidates.length) {
      return;
    }
    if (chosen.length >= maxSubsetSize) {
      // Another item could still complete a larger subset summing to targetAmountClp
      searchTruncated = true;
      return;
    }
    const item = candidates[idx]!;
    chosen.push(item);
    dfs(idx + 1, sum + item.remainingClp, chosen);
    chosen.pop();
    dfs(idx + 1, sum, chosen);
  }

  dfs(0, 0, []);
  return { subsets: found, searchTruncated, eligibleObligationIds };
}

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

/**
 * Pure, reproducible matcher that resolves ONLY unique matches and assigns every
 * ambiguous movement (duplicate candidates, ambiguous grouped payments, ambiguous
 * partial payments without folio, ambiguous refunds) to `ambiguous_hold` for human
 * review. Never guesses and never instructs payments.
 */
export function matchStatementMovementsToBatchesAndObligations(
  input: MatchBatchMovementsInput,
): ProposedStatementAllocation[] {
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
    if (!alloc.obligationId) continue;
    const list = runningAllocsByObl.get(alloc.obligationId) ?? [];
    list.push(alloc);
    runningAllocsByObl.set(alloc.obligationId, list);
  }

  const reversedByAllocId = new Map<string, number>();
  const oblIndex = payableObligations.map((obl) => {
    const cn = cnByObl.get(obl.id) ?? 0;
    const netPayableClp = Math.max(0, obl.amountClp - cn);
    const eff = computeEffectiveAllocationTotals(
      runningAllocsByObl.get(obl.id) ?? [],
      postedAtById,
    );
    for (const [allocId, revAmt] of Object.entries(eff.reversedAmountByAllocationId)) {
      reversedByAllocId.set(allocId, (reversedByAllocId.get(allocId) ?? 0) + revAmt);
    }
    return {
      obligation: obl,
      rut: normalizeRutPure(obl.issuerRut),
      folio: normalizeFolioPure(obl.folio),
      netPayableClp,
      netPaidClp: eff.netPaidClp,
      remainingClp: Math.max(0, netPayableClp - eff.netPaidClp),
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
  const applyProposalToOblIndex = (
    prop: ProposedStatementAllocation,
    mov: StatementMovementRecord,
  ): string | null => {
    if (!prop.obligationId) return null;
    const target = oblById.get(prop.obligationId);
    if (!target) return null;
    syntheticAllocSeq += 1;
    const allocId = `proposal:${syntheticAllocSeq}:${mov.id}`;
    const list = runningAllocsByObl.get(prop.obligationId) ?? [];
    list.push({
      id: allocId,
      movementId: prop.movementId,
      batchId: prop.batchId,
      allocationKind: prop.allocationKind,
      resolutionType: null,
      allocatedAmountClp: prop.allocatedAmountClp,
      recordedAt: mov.recordedAt,
      effectiveAt: mov.postedAt,
    });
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

  {
    const existingGroupedByMov = new Map<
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
    for (const alloc of input.existingAllocations) {
      if (alloc.batchId && alloc.allocationKind === 'grouped_payment_split') {
        const list = splitAllocsByBatch.get(alloc.batchId) ?? [];
        list.push({ id: alloc.id, allocatedAmountClp: alloc.allocatedAmountClp });
        splitAllocsByBatch.set(alloc.batchId, list);
      }
      if (!alloc.movementId || !alloc.obligationId) continue;
      const isGroupedSplit =
        alloc.allocationKind === 'grouped_payment_split' ||
        (alloc.allocationKind === 'human_resolution' && alloc.resolutionType === 'assign_obligations');
      if (!isGroupedSplit) continue;
      const existing = existingGroupedByMov.get(alloc.movementId) ?? {
        postedAtMs: postedAtById.get(alloc.movementId)?.getTime() ?? alloc.recordedAt.getTime(),
        items: [],
      };
      existing.items.push({
        allocId: alloc.id,
        obligationId: alloc.obligationId,
        allocatedAmountClp: alloc.allocatedAmountClp,
        batchId: alloc.batchId,
      });
      existingGroupedByMov.set(alloc.movementId, existing);
    }
    for (const [movId, g] of existingGroupedByMov.entries()) {
      registerGroupedPaymentMovement(movId, g.postedAtMs, g.items);
    }
    refreshGroupedReturnStates();
  }

  const proposals: ProposedStatementAllocation[] = [];
  // Deterministic same-day priority order:
  //   0 = explicit-folio outflows (unambiguous settlements first)
  //   1 = explicit grouped-batch outflows (e.g. `Pago nomina`)
  //   2 = plain folio-less outflows (evaluated against post-settlement balances)
  //   3 = inflows (returns/rejections always after same-day outflows)
  const movementPriority = (m: StatementMovementRecord): number => {
    if (m.direction !== 'outflow') return 3;
    if (activeHoldByMovementId.has(m.id)) return 2;
    const hasFolio = Boolean(
      normalizeFolioPure(m.referenceFolio) ?? extractFolioFromMemo(m.description),
    );
    if (hasFolio) return 0;
    if (m.movementKind === 'grouped_payment_outflow' || GROUPED_BATCH_RE.test(m.description)) {
      return 1;
    }
    return 2;
  };
  const sortedMovements = [...input.newMovements]
    .filter((m) => !allocatedMovementIds.has(m.id))
    .sort(
      (a, b) =>
        a.postedAt.getTime() - b.postedAt.getTime() ||
        movementPriority(a) - movementPriority(b) ||
        a.fitId.localeCompare(b.fitId) ||
        a.id.localeCompare(b.id),
    );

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
      return returnMs >= earliestPaymentMs - 2 * MS_PER_DAY;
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

  for (const mov of sortedMovements) {
    const movCurrency = (mov.currency || 'CLP').toUpperCase();
    // SII RCV obligations in Cotejo are denominated in CLP; never auto-match foreign-currency movements to CLP invoices.
    if (movCurrency !== 'CLP') {
      continue;
    }

    const priorHold = activeHoldByMovementId.get(mov.id) ?? null;
    const txRut = normalizeRutPure(mov.counterpartyRut) ?? extractRutFromMemo(mov.description);
    const txFolio = normalizeFolioPure(mov.referenceFolio) ?? extractFolioFromMemo(mov.description);

    // ---- A. Refund / return / bank rejection inflows ----
    if (mov.direction === 'inflow') {
      const isReturnOrReject =
        mov.movementKind === 'refund_or_return_inflow' ||
        mov.movementKind === 'bank_rejection_notice';
      if (!isReturnOrReject) {
        continue;
      }

      const isExplicitRejection = mov.movementKind === 'bank_rejection_notice';
      const allocKind: ReconciliationAllocationKind = isExplicitRejection
        ? 'confirmed_rejection'
        : 'refund_return';
      const matchRule: ReconciliationMatchRule = isExplicitRejection
        ? 'unique_confirmed_rejection'
        : 'unique_refund_return_match';

      // Candidates: obligations that were paid OR exported in a batch
      let candidates = oblIndex.filter((o) => {
        const wasPaidOrExported = o.netPaidClp > 0 || batchesByObl.has(o.obligation.id);
        if (!wasPaidOrExported) return false;
        if (txRut && o.rut !== txRut) return false;
        if (txFolio) return o.folio === txFolio;
        // Without folio: anchor return eligibility to payment/batch chronology rather than
        // invoice age so late returns (>90d after issuance) still reconcile cleanly while
        // historical returns predating the payment/batch are excluded.
        if (!isChronologicallyEligibleForReturn(o, mov.postedAt)) return false;
        // Without folio: match exact netPaid or exported netPayable amount
        const matchesPaid = o.netPaidClp > 0 && Math.abs(o.netPaidClp - mov.amountClp) <= toleranceClp;
        const matchesExported =
          batchesByObl.has(o.obligation.id) &&
          Math.abs(o.netPayableClp - mov.amountClp) <= toleranceClp;
        return matchesPaid || matchesExported;
      });

      // Narrow further if RUT was missing and exact folio matched uniquely
      if (candidates.length === 0 && !txRut && txFolio) {
        candidates = oblIndex.filter(
          (o) => (o.netPaidClp > 0 || batchesByObl.has(o.obligation.id)) && o.folio === txFolio,
        );
      }

      // Evaluate grouped batch return/rejection candidates TOGETHER with single-obligation
      // candidates whenever no folio was supplied, so conflicting single-vs-batch returns
      // (e.g., 40+60 batch AND separate 100 invoice) are ALWAYS routed to `ambiguous_hold`.
      const batchReturnCandidates = !txFolio
        ? sortedBatches.filter((b) => {
            if (
              returnedBatchIds.has(b.batchId) ||
              b.currency !== mov.currency ||
              b.items.length < 2 ||
              Math.abs(b.totalAmountClp - mov.amountClp) > toleranceClp ||
              mov.postedAt.getTime() < b.recordedAt.getTime() - 2 * 24 * 60 * 60 * 1000
            ) {
              return false;
            }
            if (txRut) {
              const batchRuts = new Set(
                b.items
                  .map((i) => oblById.get(i.obligationId)?.rut)
                  .filter((r): r is string => Boolean(r)),
              );
              return batchRuts.size === 1 && batchRuts.has(txRut);
            }
            return true;
          })
        : [];

      const batchReturnSignatures = new Set(
        batchReturnCandidates.map((b) =>
          makeGroupSignature(b.items.map((i) => ({ obligationId: i.obligationId, amountClp: i.netAmountClp }))),
        ),
      );

      // Also consider returns of previously allocated supplier-grouped payments (not in one multi-item batch)
      const supplierGroupedReturnCandidates = !txFolio
        ? groupedPaymentMovements.filter((g) => {
            if (
              g.alreadyReturned ||
              batchReturnSignatures.has(g.signature) ||
              Math.abs(g.totalAmountClp - mov.amountClp) > toleranceClp ||
              mov.postedAt.getTime() < g.postedAtMs - 2 * 24 * 60 * 60 * 1000
            ) {
              return false;
            }
            // Only match a grouped payment whose items still have sufficient netPaidClp to reverse
            const stillPaid = g.items.every(
              (i) => (oblById.get(i.obligationId)?.netPaidClp ?? 0) >= i.allocatedAmountClp - toleranceClp,
            );
            if (!stillPaid) return false;
            if (txRut) {
              return g.supplierRuts.size === 1 && g.supplierRuts.has(txRut);
            }
            return true;
          })
        : [];

      const totalGroupedReturnCandidates =
        batchReturnCandidates.length + supplierGroupedReturnCandidates.length;
      const totalReturnInterpretations = candidates.length + totalGroupedReturnCandidates;
      const hasGroupedReturnEvidence = GROUPED_BATCH_RE.test(mov.description) || Boolean(txRut);

      // When no folio is supplied, ALSO check whether:
      //  (a) any consolidated subset of >=2 separately paid/exported obligations from the same
      //      supplier sums to `mov.amountClp` (e.g. A=100 vs B=40+C=60),
      //  (b) another obligation has an unreversed individual payment installment matching
      //      `mov.amountClp` (e.g. A=40 vs B=100 paid via 40+60 installments), OR
      //  (c) another paid/exported obligation, grouped payment, or multi-item batch with a
      //      strictly larger amount could receive `mov` as a partial refund/rejection
      //      (e.g. A=40 vs B=100 paid in full receiving a 40-CLP return without folio).
      // Never auto-assign a folio-less return when any competing interpretation exists.
      const consolidatedReturnSubsets: string[][] = [];
      const truncatedConsolidatedOblIds = new Set<string>();
      const competingInstallmentIds = new Set<string>();
      const competingPartialRefundIds = new Set<string>();

      if (!txFolio) {
        const rutsToInspect = txRut
          ? [txRut]
          : Array.from(
              new Set(
                oblIndex
                  .filter(
                    (o) =>
                      o.rut !== null &&
                      isChronologicallyEligibleForReturn(o, mov.postedAt) &&
                      (o.netPaidClp > 0 || batchesByObl.has(o.obligation.id)),
                  )
                  .map((o) => o.rut!),
              ),
            );

        for (const rut of rutsToInspect) {
          const supplierReturnable = oblIndex.filter(
            (o) =>
              o.rut === rut &&
              isChronologicallyEligibleForReturn(o, mov.postedAt) &&
              (o.netPaidClp > 0 || batchesByObl.has(o.obligation.id)),
          );
          if (supplierReturnable.length < 2) continue;

          const primaryView = supplierReturnable.map((o) => ({
            obligationId: o.obligation.id,
            remainingClp: o.netPaidClp > 0 ? o.netPaidClp : o.netPayableClp,
          }));
          const views: Array<Array<{ obligationId: string; remainingClp: number }>> = [primaryView];
          if (
            supplierReturnable.some(
              (o) =>
                o.netPaidClp > 0 &&
                batchesByObl.has(o.obligation.id) &&
                o.netPayableClp !== o.netPaidClp,
            )
          ) {
            views.push(
              supplierReturnable.map((o) => ({
                obligationId: o.obligation.id,
                remainingClp: batchesByObl.has(o.obligation.id) ? o.netPayableClp : o.netPaidClp,
              })),
            );
          }

          for (const view of views) {
            const strictlySmaller = view.filter(
              (x) => x.remainingClp > 0 && x.remainingClp < mov.amountClp + toleranceClp,
            );
            if (strictlySmaller.length < 2) continue;
            const totalSmaller = strictlySmaller.reduce((sum, x) => sum + x.remainingClp, 0);
            if (totalSmaller < mov.amountClp - toleranceClp) continue;
            const check = findMatchingSubsets(strictlySmaller, mov.amountClp, toleranceClp);
            for (const subset of check.subsets) {
              consolidatedReturnSubsets.push(subset.map((s) => s.obligationId));
            }
            if (check.searchTruncated) {
              for (const id of check.eligibleObligationIds) {
                truncatedConsolidatedOblIds.add(id);
              }
            }
          }
        }

        const returnCandidateIdSet = new Set(candidates.map((c) => c.obligation.id));
        for (const o of oblIndex) {
          if (txRut && o.rut !== txRut) continue;
          if (!isChronologicallyEligibleForReturn(o, mov.postedAt)) continue;
          const hasLargerPaid = o.netPaidClp > mov.amountClp + toleranceClp;
          const hasLargerExported =
            batchesByObl.has(o.obligation.id) && o.netPayableClp > mov.amountClp + toleranceClp;
          if (hasLargerPaid || hasLargerExported) {
            competingPartialRefundIds.add(o.obligation.id);
          }
          if (returnCandidateIdSet.has(o.obligation.id)) continue;
          if (!hasLargerPaid) continue;
          const allocs = runningAllocsByObl.get(o.obligation.id) ?? [];
          const hasMatchingUnreversedInstallment = allocs.some((a) => {
            const isPaymentAlloc =
              a.allocationKind === 'payment_match' ||
              a.allocationKind === 'grouped_payment_split' ||
              (a.allocationKind === 'human_resolution' &&
                a.resolutionType === 'assign_obligations');
            if (!isPaymentAlloc) return false;
            if (Math.abs(a.allocatedAmountClp - mov.amountClp) > toleranceClp) return false;
            const unreversed = a.allocatedAmountClp - (reversedByAllocId.get(a.id) ?? 0);
            if (unreversed < mov.amountClp - toleranceClp) return false;
            const effAt = (
              (a.movementId ? postedAtById.get(a.movementId) : undefined) ?? a.recordedAt
            ).getTime();
            return mov.postedAt.getTime() >= effAt - 2 * 24 * 60 * 60 * 1000;
          });
          if (hasMatchingUnreversedInstallment) {
            competingInstallmentIds.add(o.obligation.id);
          }
        }

        for (const g of groupedPaymentMovements) {
          if (
            !g.alreadyReturned &&
            g.totalAmountClp > mov.amountClp + toleranceClp &&
            mov.postedAt.getTime() >= g.postedAtMs - 2 * 24 * 60 * 60 * 1000 &&
            (txRut ? g.supplierRuts.has(txRut) : GROUPED_BATCH_RE.test(mov.description))
          ) {
            for (const item of g.items) competingPartialRefundIds.add(item.obligationId);
          }
        }
        for (const b of sortedBatches) {
          if (
            !returnedBatchIds.has(b.batchId) &&
            b.currency === mov.currency &&
            b.items.length >= 2 &&
            b.totalAmountClp > mov.amountClp + toleranceClp &&
            mov.postedAt.getTime() >= b.recordedAt.getTime() - 2 * 24 * 60 * 60 * 1000 &&
            (txRut
              ? b.items.some((i) => oblById.get(i.obligationId)?.rut === txRut)
              : GROUPED_BATCH_RE.test(mov.description))
          ) {
            for (const item of b.items) competingPartialRefundIds.add(item.obligationId);
          }
        }
      }

      const hasCompetingReturnInterpretation = (
        matchedObligationIds?: ReadonlySet<string>,
      ): boolean => {
        if (competingInstallmentIds.size > 0) return true;
        if (competingPartialRefundIds.size > 0) {
          if (
            !matchedObligationIds ||
            Array.from(competingPartialRefundIds).some((id) => !matchedObligationIds.has(id))
          ) {
            return true;
          }
        }
        for (const subset of consolidatedReturnSubsets) {
          if (
            !matchedObligationIds ||
            subset.length !== matchedObligationIds.size ||
            !subset.every((id) => matchedObligationIds.has(id))
          ) {
            return true;
          }
        }
        if (truncatedConsolidatedOblIds.size > 0) {
          if (
            !matchedObligationIds ||
            Array.from(truncatedConsolidatedOblIds).some((id) => !matchedObligationIds.has(id))
          ) {
            return true;
          }
        }
        return false;
      };

      const allConsolidatedReturnOblIds = Array.from(
        new Set([
          ...consolidatedReturnSubsets.flat(),
          ...truncatedConsolidatedOblIds,
          ...competingInstallmentIds,
        ]),
      );

      // If this return/rejection movement already has an unresolved `ambiguous_hold`, NEVER
      // auto-resolve it; monotonically refresh its candidate scope if newly eligible invoices
      // arrived since the hold was originally recorded.
      if (priorHold) {
        const supplierReturnableIds =
          !txFolio && txRut
            ? oblIndex
                .filter(
                  (o) =>
                    o.rut === txRut &&
                    isChronologicallyEligibleForReturn(o, mov.postedAt) &&
                    (o.netPaidClp > 0 || batchesByObl.has(o.obligation.id)),
                )
                .map((o) => o.obligation.id)
            : [];
        const freshReturnCands = [
          ...candidates.map((c) => c.obligation.id),
          ...batchReturnCandidates.flatMap((b) => b.items.map((i) => i.obligationId)),
          ...supplierGroupedReturnCandidates.flatMap((g) => g.items.map((i) => i.obligationId)),
          ...allConsolidatedReturnOblIds,
          ...competingPartialRefundIds,
          ...supplierReturnableIds,
        ];
        maybeEmitExpandedHold(mov, priorHold, freshReturnCands, 'MULTIPLE_OUTFLOWS_MATCH_REFUND');
        continue;
      }

      if (
        candidates.length === 1 &&
        totalGroupedReturnCandidates === 0 &&
        !hasCompetingReturnInterpretation(new Set([candidates[0]!.obligation.id]))
      ) {
        const target = candidates[0]!;
        const matchedBatch = resolveBatchForMovement(target.obligation.id, mov.postedAt);
        const requiredAttemptClp = matchedBatch ? matchedBatch.netAmountClp : target.netPayableClp;
        const hasOnlyFutureBatches =
          batchesByObl.has(target.obligation.id) && matchedBatch === null;

        // Fail-closed on pre-export returns/rejections (posted >24h before every recorded export)
        // AND partial/inconsistent rejection notices: hold for human review rather than attaching
        // historical evidence to a future attempt or authorizing a repeat payment!
        if (hasOnlyFutureBatches && target.netPaidClp === 0) {
          proposals.push({
            movementId: mov.id,
            obligationId: null,
            batchId: null,
            allocationKind: 'ambiguous_hold',
            matchRule: 'ambiguous_hold',
            allocatedAmountClp: mov.amountClp,
            candidateObligationIds: [target.obligation.id],
            ambiguityReason: 'MULTIPLE_OUTFLOWS_MATCH_REFUND',
            causeCode: 'PRE_EXPORT_REJECTION_REQUIRES_HUMAN_REVIEW',
          });
        } else if (isExplicitRejection && hasOnlyFutureBatches) {
          proposals.push({
            movementId: mov.id,
            obligationId: null,
            batchId: null,
            allocationKind: 'ambiguous_hold',
            matchRule: 'ambiguous_hold',
            allocatedAmountClp: mov.amountClp,
            candidateObligationIds: [target.obligation.id],
            ambiguityReason: 'MULTIPLE_OUTFLOWS_MATCH_REFUND',
            causeCode: 'PRE_EXPORT_REJECTION_REQUIRES_HUMAN_REVIEW',
          });
        } else if (
          isExplicitRejection &&
          Math.abs(mov.amountClp - requiredAttemptClp) > toleranceClp
        ) {
          proposals.push({
            movementId: mov.id,
            obligationId: null,
            batchId: null,
            allocationKind: 'ambiguous_hold',
            matchRule: 'ambiguous_hold',
            allocatedAmountClp: mov.amountClp,
            candidateObligationIds: [target.obligation.id],
            ambiguityReason: 'MULTIPLE_OUTFLOWS_MATCH_REFUND',
            causeCode: 'PARTIAL_OR_INCONSISTENT_REJECTION_REQUIRES_HUMAN_REVIEW',
          });
        } else {
          const prop: ProposedStatementAllocation = {
            movementId: mov.id,
            obligationId: target.obligation.id,
            batchId: matchedBatch?.batchId ?? null,
            allocationKind: allocKind,
            matchRule,
            allocatedAmountClp: mov.amountClp,
            candidateObligationIds: [target.obligation.id],
            ambiguityReason: null,
            causeCode: isExplicitRejection
              ? 'BANK_REJECTION_CONFIRMED'
              : 'BANK_REFUND_RETURN_MATCHED',
          };
          proposals.push(prop);
          applyProposalToOblIndex(prop, mov);
        }
      } else if (
        candidates.length === 0 &&
        batchReturnCandidates.length === 1 &&
        supplierGroupedReturnCandidates.length === 0 &&
        hasGroupedReturnEvidence &&
        !hasCompetingReturnInterpretation(
          new Set(batchReturnCandidates[0]!.items.map((i) => i.obligationId)),
        )
      ) {
        const batch = batchReturnCandidates[0]!;
        const batchIsFuture =
          batch.recordedAt.getTime() > mov.postedAt.getTime() + 24 * 60 * 60 * 1000;
        const anyItemOnlyFutureBatches = batch.items.some(
          (i) => resolveBatchForMovement(i.obligationId, mov.postedAt) === null,
        );
        if (batchIsFuture || anyItemOnlyFutureBatches) {
          proposals.push({
            movementId: mov.id,
            obligationId: null,
            batchId: null,
            allocationKind: 'ambiguous_hold',
            matchRule: 'ambiguous_hold',
            allocatedAmountClp: mov.amountClp,
            candidateObligationIds: batch.items.map((i) => i.obligationId).sort(),
            ambiguityReason: 'MULTIPLE_OUTFLOWS_MATCH_REFUND',
            causeCode: 'PRE_EXPORT_REJECTION_REQUIRES_HUMAN_REVIEW',
          });
        } else {
          returnedBatchIds.add(batch.batchId);
          const batchSig = makeGroupSignature(
            batch.items.map((i) => ({ obligationId: i.obligationId, amountClp: i.netAmountClp })),
          );
          for (const g of groupedPaymentMovements) {
            if (
              !g.alreadyReturned &&
              (g.signature === batchSig || g.items.every((i) => i.batchId === batch.batchId))
            ) {
              g.alreadyReturned = true;
            }
          }
          for (const item of batch.items) {
            const prop: ProposedStatementAllocation = {
              movementId: mov.id,
              obligationId: item.obligationId,
              batchId: batch.batchId,
              allocationKind: allocKind,
              matchRule,
              allocatedAmountClp: item.netAmountClp,
              candidateObligationIds: batch.items.map((i) => i.obligationId),
              ambiguityReason: null,
              causeCode: isExplicitRejection
                ? 'GROUPED_BATCH_REJECTION_CONFIRMED'
                : 'GROUPED_BATCH_REFUND_RETURN_MATCHED',
            };
            proposals.push(prop);
            applyProposalToOblIndex(prop, mov);
          }
        }
      } else if (
        candidates.length === 0 &&
        batchReturnCandidates.length === 0 &&
        supplierGroupedReturnCandidates.length === 1 &&
        hasGroupedReturnEvidence &&
        !hasCompetingReturnInterpretation(
          new Set(supplierGroupedReturnCandidates[0]!.items.map((i) => i.obligationId)),
        )
      ) {
        const grp = supplierGroupedReturnCandidates[0]!;
        const groupIsFuture = grp.postedAtMs > mov.postedAt.getTime() + 24 * 60 * 60 * 1000;
        const anyItemOnlyFutureBatches =
          isExplicitRejection &&
          grp.items.some(
            (i) =>
              batchesByObl.has(i.obligationId) &&
              resolveBatchForMovement(i.obligationId, mov.postedAt) === null,
          );
        if (groupIsFuture || anyItemOnlyFutureBatches) {
          proposals.push({
            movementId: mov.id,
            obligationId: null,
            batchId: null,
            allocationKind: 'ambiguous_hold',
            matchRule: 'ambiguous_hold',
            allocatedAmountClp: mov.amountClp,
            candidateObligationIds: grp.items.map((i) => i.obligationId).sort(),
            ambiguityReason: 'MULTIPLE_OUTFLOWS_MATCH_REFUND',
            causeCode: 'PRE_EXPORT_REJECTION_REQUIRES_HUMAN_REVIEW',
          });
        } else {
          grp.alreadyReturned = true;
          for (const item of grp.items) {
            const prop: ProposedStatementAllocation = {
              movementId: mov.id,
              obligationId: item.obligationId,
              batchId: item.batchId ?? resolveBatchIdForMovement(item.obligationId, mov.postedAt),
              allocationKind: allocKind,
              matchRule,
              allocatedAmountClp: item.allocatedAmountClp,
              candidateObligationIds: grp.items.map((i) => i.obligationId),
              ambiguityReason: null,
              causeCode: isExplicitRejection
                ? 'GROUPED_SUPPLIER_REJECTION_CONFIRMED'
                : 'GROUPED_SUPPLIER_REFUND_RETURN_MATCHED',
            };
            proposals.push(prop);
            applyProposalToOblIndex(prop, mov);
          }
        }
      } else if (totalReturnInterpretations >= 1 || allConsolidatedReturnOblIds.length > 0) {
        const allCandIds = Array.from(
          new Set([
            ...candidates.map((c) => c.obligation.id),
            ...batchReturnCandidates.flatMap((b) => b.items.map((i) => i.obligationId)),
            ...supplierGroupedReturnCandidates.flatMap((g) => g.items.map((i) => i.obligationId)),
            ...allConsolidatedReturnOblIds,
            ...competingPartialRefundIds,
          ]),
        ).sort();
        proposals.push({
          movementId: mov.id,
          obligationId: null,
          batchId: null,
          allocationKind: 'ambiguous_hold',
          matchRule: 'ambiguous_hold',
          allocatedAmountClp: mov.amountClp,
          candidateObligationIds: allCandIds,
          ambiguityReason: 'MULTIPLE_OUTFLOWS_MATCH_REFUND',
          causeCode:
            totalGroupedReturnCandidates > 0 || allConsolidatedReturnOblIds.length > 0
              ? 'AMBIGUOUS_GROUPED_REFUND_REQUIRES_HUMAN_REVIEW'
              : 'AMBIGUOUS_REFUND_REQUIRES_HUMAN_REVIEW',
        });
      } else if (!txFolio) {
        // Plausible partial OR consolidated return/rejection without folio:
        //  - partial return (e.g. 40 CLP against a paid 100-CLP invoice or grouped payment), OR
        //  - consolidated return of separately allocated payments for the same supplier
        //    (e.g. 40-CLP + 60-CLP separate outflows receiving one 100-CLP return without folio).
        // Hold for human review instead of silently dropping the return and leaving obligations `paid`.
        const matchingGroupedPartialIds = groupedPaymentMovements
          .filter(
            (g) =>
              !g.alreadyReturned &&
              g.totalAmountClp > mov.amountClp + toleranceClp &&
              mov.postedAt.getTime() >= g.postedAtMs - 2 * 24 * 60 * 60 * 1000 &&
              (txRut ? g.supplierRuts.has(txRut) : GROUPED_BATCH_RE.test(mov.description)),
          )
          .flatMap((g) => g.items.map((i) => i.obligationId));

        let supplierReturnHoldIds: string[] = [];
        if (txRut) {
          const supplierReturnable = oblIndex.filter(
            (o) =>
              o.rut === txRut &&
              isChronologicallyEligibleForReturn(o, mov.postedAt) &&
              (o.netPaidClp > 0 || batchesByObl.has(o.obligation.id)),
          );
          const combinedReturnableClp = supplierReturnable.reduce(
            (sum, o) =>
              sum + Math.max(o.netPaidClp, batchesByObl.has(o.obligation.id) ? o.netPayableClp : 0),
            0,
          );
          if (
            supplierReturnable.length > 0 &&
            combinedReturnableClp >= mov.amountClp - toleranceClp
          ) {
            supplierReturnHoldIds = supplierReturnable.map((o) => o.obligation.id);
          }
        }

        const partialReturnOblIds = Array.from(
          new Set([
            ...competingPartialRefundIds,
            ...matchingGroupedPartialIds,
            ...supplierReturnHoldIds,
            ...(!txRut && GROUPED_BATCH_RE.test(mov.description)
              ? sortedBatches
                  .filter(
                    (b) =>
                      !returnedBatchIds.has(b.batchId) &&
                      b.currency === mov.currency &&
                      b.items.length >= 2 &&
                      b.totalAmountClp > mov.amountClp + toleranceClp &&
                      mov.postedAt.getTime() >= b.recordedAt.getTime() - 2 * 24 * 60 * 60 * 1000,
                  )
                  .flatMap((b) => b.items.map((i) => i.obligationId))
              : []),
          ]),
        ).sort();

        if (partialReturnOblIds.length > 0) {
          proposals.push({
            movementId: mov.id,
            obligationId: null,
            batchId: null,
            allocationKind: 'ambiguous_hold',
            matchRule: 'ambiguous_hold',
            allocatedAmountClp: mov.amountClp,
            candidateObligationIds: partialReturnOblIds,
            ambiguityReason: 'MULTIPLE_OUTFLOWS_MATCH_REFUND',
            causeCode: 'PARTIAL_REFUND_WITHOUT_FOLIO_REQUIRES_HUMAN_REVIEW',
          });
        }
      }
      continue;
    }

    // ---- B. Outflow movements (single payments, partial installments, grouped batch payments) ----

    // Rule 1: Explicit folio + normalized RUT (handles exact payments AND partial installments / varios abonos!)
    if (txRut && txFolio) {
      const folioCandidates = oblIndex.filter((o) => o.rut === txRut && o.folio === txFolio);
      if (priorHold) {
        const supplierOpenIds = oblIndex
          .filter((o) => o.rut === txRut && o.remainingClp > 0)
          .map((o) => o.obligation.id);
        maybeEmitExpandedHold(
          mov,
          priorHold,
          [...folioCandidates.map((c) => c.obligation.id), ...supplierOpenIds],
          'MULTIPLE_OBLIGATIONS_MATCH_FOLIO_AND_RUT',
        );
        continue;
      }
      if (folioCandidates.length === 1) {
        const target = folioCandidates[0]!;
        const prop: ProposedStatementAllocation = {
          movementId: mov.id,
          obligationId: target.obligation.id,
          batchId: resolveBatchIdForMovement(target.obligation.id, mov.postedAt),
          allocationKind: 'payment_match',
          matchRule: 'unique_folio_and_rut',
          allocatedAmountClp: mov.amountClp,
          candidateObligationIds: [target.obligation.id],
          ambiguityReason: null,
          causeCode: 'MATCHED_BY_UNIQUE_FOLIO_AND_RUT',
        };
        proposals.push(prop);
        applyProposalToOblIndex(prop, mov);
        continue;
      }
      if (folioCandidates.length > 1) {
        proposals.push({
          movementId: mov.id,
          obligationId: null,
          batchId: null,
          allocationKind: 'ambiguous_hold',
          matchRule: 'ambiguous_hold',
          allocatedAmountClp: mov.amountClp,
          candidateObligationIds: folioCandidates.map((c) => c.obligation.id),
          ambiguityReason: 'MULTIPLE_OBLIGATIONS_MATCH_FOLIO_AND_RUT',
          causeCode: 'AMBIGUOUS_FOLIO_AND_RUT_REQUIRES_HUMAN_REVIEW',
        });
        continue;
      }
      // Explicit folio + RUT did NOT match any obligation: NEVER fall back to amount-only matching
      // against a different invoice from the same supplier. Hold conflicting references for review.
      const supplierOpenIds = oblIndex
        .filter((o) => o.rut === txRut && o.remainingClp > 0)
        .map((o) => o.obligation.id);
      if (supplierOpenIds.length > 0) {
        proposals.push({
          movementId: mov.id,
          obligationId: null,
          batchId: null,
          allocationKind: 'ambiguous_hold',
          matchRule: 'ambiguous_hold',
          allocatedAmountClp: mov.amountClp,
          candidateObligationIds: supplierOpenIds,
          ambiguityReason: 'EXPLICIT_FOLIO_NOT_FOUND',
          causeCode: 'EXPLICIT_FOLIO_MISMATCH_REQUIRES_HUMAN_REVIEW',
        });
      }
      continue;
    }
    if (txFolio && !txRut) {
      // Explicit folio without RUT: include settled obligations too so a possible duplicate
      // debit referencing an already-paid invoice's folio is held for review instead of dropped.
      const folioOnlyCandidates = oblIndex.filter((o) => o.folio === txFolio);
      if (priorHold) {
        maybeEmitExpandedHold(
          mov,
          priorHold,
          folioOnlyCandidates.map((c) => c.obligation.id),
          'EXPLICIT_FOLIO_NOT_FOUND',
        );
        continue;
      }
      if (folioOnlyCandidates.length > 0) {
        proposals.push({
          movementId: mov.id,
          obligationId: null,
          batchId: null,
          allocationKind: 'ambiguous_hold',
          matchRule: 'ambiguous_hold',
          allocatedAmountClp: mov.amountClp,
          candidateObligationIds: folioOnlyCandidates.map((c) => c.obligation.id),
          ambiguityReason: 'EXPLICIT_FOLIO_NOT_FOUND',
          causeCode: 'EXPLICIT_FOLIO_WITHOUT_RUT_REQUIRES_HUMAN_REVIEW',
        });
      }
      continue;
    }

    // Rule 2: Grouped batch payment (single bank outflow matching totalAmountClp of a multi-item exported batch).
    // Counterparty identity MUST be respected before matching a batch by total:
    //  - If the movement names a counterparty RUT (`txRut`), only a batch whose items ALL belong
    //    to `txRut` is compatible (and if a single invoice from `txRut` also matches by exact amount,
    //    route to `ambiguous_hold` rather than guessing).
    //  - If the movement has NO counterparty RUT (`txRut === null`), require explicit grouped-batch
    //    evidence (`movementKind === 'grouped_payment_outflow'`) to auto-split; plain unattributed
    //    amount-only outflows matching a batch total are routed to `ambiguous_hold`.
    const matchingBatches = sortedBatches.filter((b) => {
      if (
        b.currency !== mov.currency ||
        b.items.length < 2 ||
        Math.abs(b.totalAmountClp - mov.amountClp) > toleranceClp ||
        mov.postedAt.getTime() < b.recordedAt.getTime() - 2 * 24 * 60 * 60 * 1000
      ) {
        return false;
      }
      if (txRut) {
        const batchRuts = new Set(
          b.items
            .map((i) => oblById.get(i.obligationId)?.rut)
            .filter((r): r is string => Boolean(r)),
        );
        return batchRuts.size === 1 && batchRuts.has(txRut);
      }
      return true;
    });
    const freshBatchCandidates = matchingBatches.filter((b) => !allocatedBatchIds.has(b.batchId));
    const freshBatchSignatures = new Set(
      freshBatchCandidates.map((b) =>
        makeGroupSignature(
          b.items.map((i) => ({ obligationId: i.obligationId, amountClp: i.netAmountClp })),
        ),
      ),
    );
    const returnedRetryBatchCandidates = matchingBatches.filter((b) => {
      if (!allocatedBatchIds.has(b.batchId) || !returnedBatchIds.has(b.batchId)) return false;
      const sig = makeGroupSignature(
        b.items.map((i) => ({ obligationId: i.obligationId, amountClp: i.netAmountClp })),
      );
      if (freshBatchSignatures.has(sig)) return false;
      return b.items.every(
        (i) => (oblById.get(i.obligationId)?.remainingClp ?? 0) >= i.netAmountClp - toleranceClp,
      );
    });
    const batchCandidates = [...freshBatchCandidates, ...returnedRetryBatchCandidates];
    const alreadyAllocatedBatches = matchingBatches.filter((b) => allocatedBatchIds.has(b.batchId));
    const nonReturnedPaidBatches = alreadyAllocatedBatches.filter(
      (b) => !returnedBatchIds.has(b.batchId),
    );

    // Unified candidate collection for folio-less outflows (`!txFolio`) across ALL competing
    // sources so every auto-match guard and every `ambiguous_hold` sees the exact same complete
    // universe:
    //   1. Multi-item exported batches (fresh/returned-retry `batchCandidates` + `nonReturnedPaidBatches`)
    //   2. Prior non-returned grouped payments (`matchingPriorSupplierGroups`)
    //   3. Prior unreversed individual payment installments (`matchingPriorInstallmentOblIds`)
    //   4. Exact single-invoice candidates — open OR settled (`exactAmountCandidates`)
    //   5. Open supplier obligations & multi-invoice subsets (`openSupplierObls`, `openSubsetCheck`)
    const matchingPriorSupplierGroups = !txFolio
      ? groupedPaymentMovements.filter((g) => {
          if (g.alreadyReturned) return false;
          if (Math.abs(g.totalAmountClp - mov.amountClp) > toleranceClp) return false;
          if (txRut && !(g.supplierRuts.size === 1 && g.supplierRuts.has(txRut))) return false;
          return g.items.every((i) => {
            const obl = oblById.get(i.obligationId);
            return Boolean(obl && isWithinDateWindow(mov.postedAt, obl.obligation.issuedAt));
          });
        })
      : [];

    const matchingPriorInstallmentOblIds = !txFolio
      ? oblIndex
          .filter((o) => {
            if (txRut) {
              if (o.rut !== txRut) return false;
            } else if (!batchesByObl.has(o.obligation.id)) {
              return false;
            }
            const allocs = runningAllocsByObl.get(o.obligation.id) ?? [];
            return allocs.some((a) => {
              const isPaymentAlloc =
                a.allocationKind === 'payment_match' ||
                a.allocationKind === 'grouped_payment_split' ||
                (a.allocationKind === 'human_resolution' &&
                  a.resolutionType === 'assign_obligations');
              if (!isPaymentAlloc) return false;
              if (Math.abs(a.allocatedAmountClp - mov.amountClp) > toleranceClp) return false;
              const unreversed = a.allocatedAmountClp - (reversedByAllocId.get(a.id) ?? 0);
              if (unreversed < mov.amountClp - toleranceClp) return false;
              const effAt = (
                (a.movementId ? postedAtById.get(a.movementId) : undefined) ?? a.recordedAt
              ).getTime();
              const withinAllocWindow =
                mov.postedAt.getTime() >= effAt - prepaymentWindowMs &&
                mov.postedAt.getTime() <= effAt + matchWindowMs;
              return isWithinDateWindow(mov.postedAt, o.obligation.issuedAt) || withinAllocWindow;
            });
          })
          .map((o) => o.obligation.id)
      : [];

    const exactAmountCandidates = !txFolio
      ? oblIndex.filter((o) => {
          if (txRut) {
            if (o.rut !== txRut) return false;
          } else if (!batchesByObl.has(o.obligation.id)) {
            return false;
          }
          if (!isWithinDateWindow(mov.postedAt, o.obligation.issuedAt)) return false;
          const matchesRemaining =
            o.remainingClp > 0 && Math.abs(o.remainingClp - mov.amountClp) <= toleranceClp;
          const matchesNet = Math.abs(o.netPayableClp - mov.amountClp) <= toleranceClp;
          const matchesBatchItem =
            !txRut &&
            (batchesByObl.get(o.obligation.id) ?? []).some(
              (b) => Math.abs(b.netAmountClp - mov.amountClp) <= toleranceClp,
            );
          return matchesRemaining || matchesNet || matchesBatchItem;
        })
      : [];

    const openSupplierObls =
      txRut && !txFolio
        ? oblIndex
            .filter(
              (o) =>
                o.rut === txRut &&
                o.remainingClp > 0 &&
                isWithinDateWindow(mov.postedAt, o.obligation.issuedAt),
            )
            .map((o) => ({ obligationId: o.obligation.id, remainingClp: o.remainingClp }))
        : [];
    const openSupplierIdsForTxRut = openSupplierObls.map((o) => o.obligationId);

    const collectCompetingOutflowCandidates = (): string[] =>
      Array.from(
        new Set([
          ...batchCandidates.flatMap((b) => b.items.map((i) => i.obligationId)),
          ...nonReturnedPaidBatches.flatMap((b) => b.items.map((i) => i.obligationId)),
          ...matchingPriorSupplierGroups.flatMap((g) => g.items.map((i) => i.obligationId)),
          ...matchingPriorInstallmentOblIds,
          ...exactAmountCandidates.map((o) => o.obligation.id),
          ...openSupplierIdsForTxRut,
        ]),
      ).sort();

    // If this folio-less outflow ALREADY has an unresolved `ambiguous_hold`, NEVER auto-resolve
    // it; monotonically expand its candidate scope if newly eligible invoices arrived since the
    // hold was recorded (preserving immutable history via `supersedesAllocationId`).
    if (priorHold) {
      maybeEmitExpandedHold(
        mov,
        priorHold,
        collectCompetingOutflowCandidates(),
        'MULTIPLE_OBLIGATIONS_MATCH_AMOUNT_AND_RUT',
      );
      continue;
    }

    // If a distinct outflow matches an already-allocated (non-returned) grouped batch total with
    // no open batch candidate, NEVER drop it — hold every competing candidate across all sources!
    if (batchCandidates.length === 0 && nonReturnedPaidBatches.length >= 1 && !txFolio) {
      proposals.push({
        movementId: mov.id,
        obligationId: null,
        batchId: null,
        allocationKind: 'ambiguous_hold',
        matchRule: 'ambiguous_hold',
        allocatedAmountClp: mov.amountClp,
        candidateObligationIds: collectCompetingOutflowCandidates(),
        ambiguityReason: 'MULTIPLE_BATCHES_MATCH_GROUPED_AMOUNT',
        causeCode: 'POSSIBLE_DUPLICATE_GROUPED_BATCH_PAYMENT_REQUIRES_HUMAN_REVIEW',
      });
      continue;
    }

    if (batchCandidates.length >= 1 && !txFolio) {
      const hasExplicitGroupedEvidence =
        mov.movementKind === 'grouped_payment_outflow' || Boolean(txRut);

      // When a RUT-bearing outflow (without folio) matches a single-supplier exported batch,
      // also check whether ANOTHER open subset of that same supplier's invoices sums to
      // `mov.amountClp` (e.g., exported batch {A=40, B=60} vs open {C=30, D=70}).
      let hasCompetingSupplierSubset = false;
      if (txRut && batchCandidates.length === 1) {
        const batchItemIds = new Set(batchCandidates[0]!.items.map((i) => i.obligationId));
        const outsideBatchOpen = openSupplierObls.filter((o) => !batchItemIds.has(o.obligationId));
        if (outsideBatchOpen.length > 0 && openSupplierObls.length >= 2) {
          const subsetCheck = findMatchingSubsets(openSupplierObls, mov.amountClp, toleranceClp);
          const sameAsBatch = (subset: ReadonlyArray<{ obligationId: string }>) =>
            subset.length === batchItemIds.size && subset.every((s) => batchItemIds.has(s.obligationId));
          const competing = subsetCheck.subsets.filter((s) => !sameAsBatch(s));
          const allOpenSum = openSupplierObls.reduce((s, o) => s + o.remainingClp, 0);
          if (
            competing.length > 0 ||
            (subsetCheck.searchTruncated && allOpenSum >= mov.amountClp - toleranceClp)
          ) {
            hasCompetingSupplierSubset = true;
          }
        }
      }

      if (matchingPriorSupplierGroups.length > 0) {
        hasCompetingSupplierSubset = true;
      }
      if (batchCandidates.length === 1 && matchingPriorInstallmentOblIds.length > 0) {
        const batchItemIdsForInst = new Set(batchCandidates[0]!.items.map((i) => i.obligationId));
        if (matchingPriorInstallmentOblIds.some((id) => !batchItemIdsForInst.has(id))) {
          hasCompetingSupplierSubset = true;
        }
      }

      if (
        batchCandidates.length === 1 &&
        nonReturnedPaidBatches.length === 0 &&
        hasExplicitGroupedEvidence &&
        exactAmountCandidates.length === 0 &&
        !hasCompetingSupplierSubset
      ) {
        const batch = batchCandidates[0]!;
        allocatedBatchIds.add(batch.batchId);
        const batchGroupItems: Array<{
          allocId: string;
          obligationId: string;
          allocatedAmountClp: number;
          batchId: string | null;
        }> = [];
        for (const item of batch.items) {
          const prop: ProposedStatementAllocation = {
            movementId: mov.id,
            obligationId: item.obligationId,
            batchId: batch.batchId,
            allocationKind: 'grouped_payment_split',
            matchRule: 'unique_batch_grouped_payment',
            allocatedAmountClp: item.netAmountClp,
            candidateObligationIds: batch.items.map((i) => i.obligationId),
            ambiguityReason: null,
            causeCode: 'MATCHED_BY_UNIQUE_GROUPED_BATCH_TOTAL',
          };
          proposals.push(prop);
          const allocId = applyProposalToOblIndex(prop, mov);
          if (allocId) {
            batchGroupItems.push({
              allocId,
              obligationId: item.obligationId,
              allocatedAmountClp: item.netAmountClp,
              batchId: batch.batchId,
            });
            const bList = splitAllocsByBatch.get(batch.batchId) ?? [];
            bList.push({ id: allocId, allocatedAmountClp: item.netAmountClp });
            splitAllocsByBatch.set(batch.batchId, bList);
          }
        }
        registerGroupedPaymentMovement(mov.id, mov.postedAt.getTime(), batchGroupItems);
        refreshGroupedReturnStates();
        continue;
      }

      proposals.push({
        movementId: mov.id,
        obligationId: null,
        batchId: null,
        allocationKind: 'ambiguous_hold',
        matchRule: 'ambiguous_hold',
        allocatedAmountClp: mov.amountClp,
        candidateObligationIds: collectCompetingOutflowCandidates(),
        ambiguityReason:
          nonReturnedPaidBatches.length > 0
            ? 'MULTIPLE_BATCHES_MATCH_GROUPED_AMOUNT'
            : hasCompetingSupplierSubset
              ? 'MULTIPLE_SUPPLIER_SUBSETS_MATCH_GROUPED_AMOUNT'
              : hasExplicitGroupedEvidence
                ? 'MULTIPLE_BATCHES_MATCH_GROUPED_AMOUNT'
                : 'UNATTRIBUTED_OUTFLOW_CANDIDATE_BATCH',
        causeCode:
          nonReturnedPaidBatches.length > 0
            ? 'POSSIBLE_DUPLICATE_GROUPED_BATCH_PAYMENT_REQUIRES_HUMAN_REVIEW'
            : hasCompetingSupplierSubset
              ? 'AMBIGUOUS_BATCH_VS_SUPPLIER_SUBSET_REQUIRES_HUMAN_REVIEW'
              : hasExplicitGroupedEvidence
                ? 'AMBIGUOUS_GROUPED_BATCH_REQUIRES_HUMAN_REVIEW'
                : 'UNATTRIBUTED_OUTFLOW_MATCHES_BATCH_TOTAL_WITHOUT_BATCH_EVIDENCE',
      });
      continue;
    }

    // Rule 3 & Rule 4: Exact net-payable / supplier-grouped matching within date window
    if (txRut) {
      if (exactAmountCandidates.length === 1) {
        const target = exactAmountCandidates[0]!;
        // Before asserting uniqueness on a single-invoice amount match (with NO folio),
        // check ALL competing interpretations:
        //  (a) any previously allocated (non-returned) supplier-grouped payment of the same amount,
        //  (b) any competing prior unreversed installment on another invoice of the same supplier,
        //  (c) any open grouped subset (>= 2 open obligations, including `target`'s remaining balance),
        //  (d) if `target` is ALREADY settled (`remainingClp === 0`), any other open obligation for
        //      this supplier that could have received this debit as a partial/excess payment!
        const competingSubsets =
          openSupplierObls.length >= 2
            ? findMatchingSubsets(openSupplierObls, mov.amountClp, toleranceClp)
            : { subsets: [], searchTruncated: false, eligibleObligationIds: [] };
        const allOpenTotal = openSupplierObls.reduce((s, o) => s + o.remainingClp, 0);
        const hasOpenSubsetConflict =
          competingSubsets.subsets.length > 0 ||
          (competingSubsets.searchTruncated && allOpenTotal >= mov.amountClp - toleranceClp);
        const competingPriorInstallmentIds = matchingPriorInstallmentOblIds.filter(
          (id) => id !== target.obligation.id,
        );
        const settledTargetCompetesWithOpenSupplier =
          target.remainingClp === 0 && openSupplierObls.length > 0;

        if (
          matchingPriorSupplierGroups.length > 0 ||
          competingPriorInstallmentIds.length > 0 ||
          hasOpenSubsetConflict ||
          settledTargetCompetesWithOpenSupplier
        ) {
          proposals.push({
            movementId: mov.id,
            obligationId: null,
            batchId: null,
            allocationKind: 'ambiguous_hold',
            matchRule: 'ambiguous_hold',
            allocatedAmountClp: mov.amountClp,
            candidateObligationIds: collectCompetingOutflowCandidates(),
            ambiguityReason:
              (competingPriorInstallmentIds.length > 0 || settledTargetCompetesWithOpenSupplier) &&
              matchingPriorSupplierGroups.length === 0 &&
              !hasOpenSubsetConflict
                ? 'MULTIPLE_OBLIGATIONS_MATCH_AMOUNT_AND_RUT'
                : 'MULTIPLE_SUPPLIER_SUBSETS_MATCH_GROUPED_AMOUNT',
            causeCode:
              matchingPriorSupplierGroups.length > 0
                ? 'POSSIBLE_DUPLICATE_SUPPLIER_GROUPED_PAYMENT_REQUIRES_HUMAN_REVIEW'
                : competingPriorInstallmentIds.length > 0
                  ? 'POSSIBLE_DUPLICATE_INSTALLMENT_PAYMENT_REQUIRES_HUMAN_REVIEW'
                  : settledTargetCompetesWithOpenSupplier
                    ? 'POSSIBLE_DUPLICATE_OR_PARTIAL_OUTFLOW_REQUIRES_HUMAN_REVIEW'
                    : competingSubsets.searchTruncated
                      ? 'SINGLE_OR_GROUPED_SUBSET_SEARCH_TRUNCATED_REQUIRES_HUMAN_REVIEW'
                      : 'SINGLE_AND_GROUPED_SUBSET_BOTH_MATCH_REQUIRES_HUMAN_REVIEW',
          });
          continue;
        }
        const prop: ProposedStatementAllocation = {
          movementId: mov.id,
          obligationId: target.obligation.id,
          batchId: resolveBatchIdForMovement(target.obligation.id, mov.postedAt),
          allocationKind: 'payment_match',
          matchRule: 'unique_exact_net_amount_and_rut',
          allocatedAmountClp: mov.amountClp,
          candidateObligationIds: [target.obligation.id],
          ambiguityReason: null,
          causeCode: 'MATCHED_BY_UNIQUE_NET_AMOUNT_AND_RUT',
        };
        proposals.push(prop);
        applyProposalToOblIndex(prop, mov);
        continue;
      }
      if (exactAmountCandidates.length > 1) {
        proposals.push({
          movementId: mov.id,
          obligationId: null,
          batchId: null,
          allocationKind: 'ambiguous_hold',
          matchRule: 'ambiguous_hold',
          allocatedAmountClp: mov.amountClp,
          candidateObligationIds: collectCompetingOutflowCandidates(),
          ambiguityReason: 'MULTIPLE_OBLIGATIONS_MATCH_AMOUNT_AND_RUT',
          causeCode: 'AMBIGUOUS_AMOUNT_AND_RUT_REQUIRES_HUMAN_REVIEW',
        });
        continue;
      }

      // Rule 4: Supplier grouped payment (multiple open obligations for same RUT within date window summing to exact outflow amount)
      // If a distinct outflow matches a previously allocated supplier-grouped payment OR an
      // unreversed individual installment for this supplier, NEVER silently drop it (and never
      // auto-guess if an open subset or open partial-payment target exists): hold all candidates!
      if (matchingPriorSupplierGroups.length > 0 || matchingPriorInstallmentOblIds.length > 0) {
        const subsetCheck =
          openSupplierObls.length >= 2
            ? findMatchingSubsets(openSupplierObls, mov.amountClp, toleranceClp)
            : { subsets: [], searchTruncated: false, eligibleObligationIds: [] };
        proposals.push({
          movementId: mov.id,
          obligationId: null,
          batchId: null,
          allocationKind: 'ambiguous_hold',
          matchRule: 'ambiguous_hold',
          allocatedAmountClp: mov.amountClp,
          candidateObligationIds: collectCompetingOutflowCandidates(),
          ambiguityReason:
            matchingPriorSupplierGroups.length > 0 ||
            subsetCheck.subsets.length > 0 ||
            subsetCheck.searchTruncated
              ? 'MULTIPLE_SUPPLIER_SUBSETS_MATCH_GROUPED_AMOUNT'
              : 'MULTIPLE_OBLIGATIONS_MATCH_AMOUNT_AND_RUT',
          causeCode:
            matchingPriorSupplierGroups.length > 0
              ? 'POSSIBLE_DUPLICATE_SUPPLIER_GROUPED_PAYMENT_REQUIRES_HUMAN_REVIEW'
              : 'POSSIBLE_DUPLICATE_INSTALLMENT_PAYMENT_REQUIRES_HUMAN_REVIEW',
        });
        continue;
      }

      if (openSupplierObls.length >= 2) {
        const subsetResult = findMatchingSubsets(openSupplierObls, mov.amountClp, toleranceClp);
        if (!subsetResult.searchTruncated && subsetResult.subsets.length === 1) {
          const subset = subsetResult.subsets[0]!;
          const splitItems: Array<{
            allocId: string;
            obligationId: string;
            allocatedAmountClp: number;
            batchId: string | null;
          }> = [];
          for (const item of subset) {
            const itemBatchId = resolveBatchIdForMovement(item.obligationId, mov.postedAt);
            const prop: ProposedStatementAllocation = {
              movementId: mov.id,
              obligationId: item.obligationId,
              batchId: itemBatchId,
              allocationKind: 'grouped_payment_split',
              matchRule: 'unique_supplier_grouped_payment',
              allocatedAmountClp: item.remainingClp,
              candidateObligationIds: subset.map((s) => s.obligationId),
              ambiguityReason: null,
              causeCode: 'MATCHED_BY_UNIQUE_SUPPLIER_GROUPED_SUM',
            };
            proposals.push(prop);
            const allocId = applyProposalToOblIndex(prop, mov);
            if (allocId) {
              splitItems.push({
                allocId,
                obligationId: item.obligationId,
                allocatedAmountClp: item.remainingClp,
                batchId: itemBatchId,
              });
              if (itemBatchId) {
                const bList = splitAllocsByBatch.get(itemBatchId) ?? [];
                bList.push({ id: allocId, allocatedAmountClp: item.remainingClp });
                splitAllocsByBatch.set(itemBatchId, bList);
              }
            }
          }
          registerGroupedPaymentMovement(mov.id, mov.postedAt.getTime(), splitItems);
          continue;
        }
        const totalOpenSupplierClp = openSupplierObls.reduce((s, o) => s + o.remainingClp, 0);
        if (
          subsetResult.subsets.length > 1 ||
          (subsetResult.searchTruncated &&
            (subsetResult.subsets.length > 0 ||
              totalOpenSupplierClp >= mov.amountClp - toleranceClp))
        ) {
          proposals.push({
            movementId: mov.id,
            obligationId: null,
            batchId: null,
            allocationKind: 'ambiguous_hold',
            matchRule: 'ambiguous_hold',
            allocatedAmountClp: mov.amountClp,
            candidateObligationIds: collectCompetingOutflowCandidates(),
            ambiguityReason: 'MULTIPLE_SUPPLIER_SUBSETS_MATCH_GROUPED_AMOUNT',
            causeCode: subsetResult.searchTruncated
              ? 'SUPPLIER_SUBSET_SEARCH_TRUNCATED_REQUIRES_HUMAN_REVIEW'
              : 'AMBIGUOUS_SUPPLIER_GROUPED_SUM_REQUIRES_HUMAN_REVIEW',
          });
          continue;
        }
      }

      // Partial or excess folio-less outflow for a supplier with open obligations within date window -> ambiguous hold!
      if (openSupplierIdsForTxRut.length === 1) {
        const isExcess = mov.amountClp > oblById.get(openSupplierIdsForTxRut[0]!)!.remainingClp;
        proposals.push({
          movementId: mov.id,
          obligationId: null,
          batchId: null,
          allocationKind: 'ambiguous_hold',
          matchRule: 'ambiguous_hold',
          allocatedAmountClp: mov.amountClp,
          candidateObligationIds: collectCompetingOutflowCandidates(),
          ambiguityReason: 'PARTIAL_PAYMENT_WITHOUT_UNIQUE_OBLIGATION',
          causeCode: isExcess
            ? 'EXCESS_OUTFLOW_WITHOUT_FOLIO_REQUIRES_HUMAN_REVIEW'
            : 'PARTIAL_OUTFLOW_WITHOUT_FOLIO_REQUIRES_HUMAN_REVIEW',
        });
        continue;
      }
      if (openSupplierIdsForTxRut.length > 1) {
        proposals.push({
          movementId: mov.id,
          obligationId: null,
          batchId: null,
          allocationKind: 'ambiguous_hold',
          matchRule: 'ambiguous_hold',
          allocatedAmountClp: mov.amountClp,
          candidateObligationIds: collectCompetingOutflowCandidates(),
          ambiguityReason: 'PARTIAL_PAYMENT_WITHOUT_UNIQUE_OBLIGATION',
          causeCode: 'AMBIGUOUS_PARTIAL_OUTFLOW_REQUIRES_HUMAN_REVIEW',
        });
        continue;
      }
    }

    // Rule 5: Unattributed outflow (no RUT and no folio) matching any exported single item
    // (open or settled), prior non-returned grouped payment, or prior unreversed installment on
    // an exported obligation within date window -> ambiguous hold!
    if (!txRut && !txFolio) {
      const unattributedCandidates = collectCompetingOutflowCandidates();
      if (unattributedCandidates.length > 0) {
        proposals.push({
          movementId: mov.id,
          obligationId: null,
          batchId: null,
          allocationKind: 'ambiguous_hold',
          matchRule: 'ambiguous_hold',
          allocatedAmountClp: mov.amountClp,
          candidateObligationIds: unattributedCandidates,
          ambiguityReason: 'UNATTRIBUTED_OUTFLOW_CANDIDATE_BATCH',
          causeCode: 'UNATTRIBUTED_OUTFLOW_MATCHES_EXPORTED_AMOUNT',
        });
      }
    }
  }

  return proposals;
}

export interface ComputeDossiersAndTotalsInput {
  obligations: readonly Obligation[];
  creditNotes: readonly CreditNoteAdjustment[];
  exportedBatches: readonly ExportedBatchForReconciliation[];
  snapshots: readonly StatementScopeSnapshot[];
  movements: readonly StatementMovementRecord[];
  allocations: readonly PersistedAllocationRecord[];
  /** Optional postedAt chronology for allocations whose movement is not in `movements` (e.g. legacy `bank_tx` evidence). */
  movementPostedAtById?: ReadonlyMap<string, Date>;
  evaluatedAt: Date;
  defaultAccountKey?: string;
  defaultCurrency?: string;
  toleranceClp?: number;
}

export interface EffectiveAllocationTotals {
  grossPaidClp: number;
  refundedClp: number;
  netPaidClp: number;
  paymentMovementIds: string[];
  refundMovementIds: string[];
  rejectionMovementIds: string[];
  /**
   * Reversed/offset CLP attributed to each specific payment allocation `id`
   * (preserving exact movement/attempt reversal attribution regardless of import order).
   */
  reversedAmountByAllocationId: Record<string, number>;
}

/**
 * Computes effective gross paid, refunded/reversed, and net paid amounts across an
 * obligation's append-only allocation history, along with per-payment reversal attribution.
 *
 * Guarantees:
 * - Orders events by movement chronology (`movementPostedAtById` when available, falling back to
 *   `recordedAt`) so importing a return statement before an older debit statement still offsets
 *   the original debit identically.
 * - At equal timestamps, processes payments BEFORE refunds/rejections so random UUID
 *   tie-breaking can never invert a same-statement payment + return pair.
 * - A rejection or refund NEVER offsets a future payment posted at a later timestamp.
 * - A rejection/refund tied to a specific `batchId` offsets payments from that same batch
 *   (or prior unbatched payments) and NEVER consumes a different batch.
 * - When attributing a reversal to eligible prior payments, prefers an exact-amount match
 *   before falling back to chronological FIFO so out-of-order imports reverse the actual
 *   debited transfer rather than nibbling an unrelated installment.
 */
export function computeEffectiveAllocationTotals(
  allocations: ReadonlyArray<
    Pick<
      PersistedAllocationRecord,
      'id' | 'movementId' | 'batchId' | 'allocationKind' | 'resolutionType' | 'allocatedAmountClp' | 'recordedAt'
    > & { effectiveAt?: Date | undefined }
  >,
  movementPostedAtById?: ReadonlyMap<string, Date>,
): EffectiveAllocationTotals {
  const isPayment = (a: (typeof allocations)[number]) =>
    a.allocationKind === 'payment_match' ||
    a.allocationKind === 'grouped_payment_split' ||
    (a.allocationKind === 'human_resolution' && a.resolutionType === 'assign_obligations');

  const isRefundOrRejection = (a: (typeof allocations)[number]) =>
    a.allocationKind === 'refund_return' ||
    a.allocationKind === 'confirmed_rejection' ||
    (a.allocationKind === 'human_resolution' &&
      (a.resolutionType === 'assign_refund' || a.resolutionType === 'confirm_rejection'));

  const effectiveTimeMs = (a: (typeof allocations)[number]): number => {
    if (a.effectiveAt) return a.effectiveAt.getTime();
    if (a.movementId && movementPostedAtById) {
      const posted = movementPostedAtById.get(a.movementId);
      if (posted) return posted.getTime();
    }
    return a.recordedAt.getTime();
  };

  // Sort chronologically by effective movement time, with payments BEFORE refunds/rejections at equal timestamps
  const ordered = [...allocations].sort((a, b) => {
    const dt = effectiveTimeMs(a) - effectiveTimeMs(b);
    if (dt !== 0) return dt;
    const rankA = isPayment(a) ? 0 : isRefundOrRejection(a) ? 1 : 2;
    const rankB = isPayment(b) ? 0 : isRefundOrRejection(b) ? 1 : 2;
    if (rankA !== rankB) return rankA - rankB;
    return a.id.localeCompare(b.id);
  });

  let grossPaidClp = 0;
  let refundedClp = 0;
  const observedPayments: Array<{
    id: string;
    batchId: string | null;
    remainingClp: number;
  }> = [];
  const reversedAmountByAllocationId: Record<string, number> = {};
  const paymentMovIds = new Set<string>();
  const refundMovIds = new Set<string>();
  const rejectionMovIds = new Set<string>();

  const consumeFromPool = (
    pool: Array<{ id: string; batchId: string | null; remainingClp: number }>,
    amountClp: number,
  ): number => {
    let remaining = amountClp;
    if (remaining <= 0) return 0;

    // Prefer an exact-amount match among eligible prior payments before FIFO consumption
    const exact = pool.find((p) => p.remainingClp === remaining);
    if (exact) {
      exact.remainingClp = 0;
      refundedClp += remaining;
      reversedAmountByAllocationId[exact.id] =
        (reversedAmountByAllocationId[exact.id] ?? 0) + remaining;
      return remaining;
    }

    let consumed = 0;
    for (const p of pool) {
      if (remaining <= 0) break;
      if (p.remainingClp <= 0) continue;
      const take = Math.min(p.remainingClp, remaining);
      p.remainingClp -= take;
      remaining -= take;
      consumed += take;
      refundedClp += take;
      reversedAmountByAllocationId[p.id] =
        (reversedAmountByAllocationId[p.id] ?? 0) + take;
    }
    return consumed;
  };

  for (const alloc of ordered) {
    if (isPayment(alloc)) {
      grossPaidClp += alloc.allocatedAmountClp;
      observedPayments.push({
        id: alloc.id,
        batchId: alloc.batchId,
        remainingClp: alloc.allocatedAmountClp,
      });
      if (alloc.movementId) paymentMovIds.add(alloc.movementId);
    } else if (isRefundOrRejection(alloc)) {
      if (
        alloc.allocationKind === 'confirmed_rejection' ||
        (alloc.allocationKind === 'human_resolution' && alloc.resolutionType === 'confirm_rejection')
      ) {
        if (alloc.movementId) rejectionMovIds.add(alloc.movementId);
      } else {
        if (alloc.movementId) refundMovIds.add(alloc.movementId);
      }

      if (alloc.batchId) {
        let remainingToOffset = alloc.allocatedAmountClp;
        const sameBatchPool = observedPayments.filter(
          (p) => p.batchId === alloc.batchId && p.remainingClp > 0,
        );
        remainingToOffset -= consumeFromPool(sameBatchPool, remainingToOffset);

        // Also allow offsetting prior unbatched/human-assigned payments (never a different batch!)
        if (remainingToOffset > 0) {
          const unbatchedPool = observedPayments.filter(
            (p) => p.batchId === null && p.remainingClp > 0,
          );
          consumeFromPool(unbatchedPool, remainingToOffset);
        }
      } else {
        // Human-resolved or unbatched refund/rejection: offset against observed payments up to this timestamp only
        const eligiblePool = observedPayments.filter((p) => p.remainingClp > 0);
        consumeFromPool(eligiblePool, alloc.allocatedAmountClp);
      }
    }
  }

  return {
    grossPaidClp,
    refundedClp,
    netPaidClp: Math.max(0, grossPaidClp - refundedClp),
    paymentMovementIds: [...paymentMovIds].sort(),
    refundMovementIds: [...refundMovIds].sort(),
    rejectionMovementIds: [...rejectionMovIds].sort(),
    reversedAmountByAllocationId,
  };
}

/**
 * Pure deterministic dossier + control-totals aggregator per obligation and per (accountKey, currency).
 *
 * Hard Invariants:
 * 1. Missing movement in an incomplete/partial/stale/missing statement NEVER proves rejection -> `missing_evidence`.
 * 2. Missing movement in a complete statement with an exported batch and NO confirmed rejection notice -> `unknown`.
 * 3. `confirmed_rejected` requires explicit confirmed rejection or full return/refund evidence with zero active ambiguity.
 * 4. `mayRepeatPayment` is FALSE whenever `paid`, `partially_paid`, `unknown`, `missing_evidence`, or any ambiguity exists.
 * 5. `paymentInstructionsEmitted` is ALWAYS 0.
 */
export function evaluateBatchReconciliationDossiers(
  input: ComputeDossiersAndTotalsInput,
): {
  dossiers: ObligationReconciliationDossier[];
  controlTotalsByAccount: AccountCurrencyControlTotals[];
  unresolvedAmbiguities: PersistedAllocationRecord[];
} {
  const toleranceClp = input.toleranceClp ?? 0;
  const defaultAccountKey = input.defaultAccountKey ?? 'default';
  const defaultCurrency = input.defaultCurrency ?? 'CLP';
  const evalMs = input.evaluatedAt.getTime();

  const payableObligations = input.obligations
    .filter((o) => !NON_PAYABLE_TYPES.has(o.documentType))
    .sort((a, b) => a.id.localeCompare(b.id));

  const cnByObl = new Map<string, number>();
  for (const cn of input.creditNotes) {
    cnByObl.set(cn.obligationId, (cnByObl.get(cn.obligationId) ?? 0) + cn.amountClp);
  }

  // Track which ambiguous_hold allocations have been superseded by a human_resolution
  const supersededAllocationIds = new Set<string>();
  for (const alloc of input.allocations) {
    if (alloc.supersedesAllocationId) {
      supersededAllocationIds.add(alloc.supersedesAllocationId);
    }
  }

  const unresolvedAmbiguities = input.allocations
    .filter(
      (a) => a.allocationKind === 'ambiguous_hold' && !supersededAllocationIds.has(a.id),
    )
    .sort((a, b) => a.recordedAt.getTime() - b.recordedAt.getTime() || a.id.localeCompare(b.id));

  const ambiguityIdsByObl = new Map<string, string[]>();
  for (const amb of unresolvedAmbiguities) {
    for (const candId of amb.candidateObligationIds) {
      const list = ambiguityIdsByObl.get(candId) ?? [];
      list.push(amb.id);
      ambiguityIdsByObl.set(candId, list);
    }
  }

  const batchIdsByObl = new Map<string, string[]>();
  const latestBatchByObl = new Map<
    string,
    { batchId: string; recordedAt: Date; itemNetAmountClp: number }
  >();
  for (const b of input.exportedBatches) {
    for (const item of b.items) {
      const list = batchIdsByObl.get(item.obligationId) ?? [];
      if (!list.includes(b.batchId)) list.push(b.batchId);
      batchIdsByObl.set(item.obligationId, list);
      const prev = latestBatchByObl.get(item.obligationId);
      if (
        !prev ||
        b.recordedAt.getTime() > prev.recordedAt.getTime() ||
        (b.recordedAt.getTime() === prev.recordedAt.getTime() && b.batchId > prev.batchId)
      ) {
        latestBatchByObl.set(item.obligationId, {
          batchId: b.batchId,
          recordedAt: b.recordedAt,
          itemNetAmountClp: item.netAmountClp,
        });
      }
    }
  }

  // Determine statement completeness/freshness per currency (and across accounts in that currency).
  // A partial/expired statement in one account for the obligation's currency prevents assuming
  // complete visibility; statements in a different currency never corrupt CLP coverage.
  const snapshotsByCurrency = new Map<string, StatementScopeSnapshot[]>();
  for (const s of input.snapshots) {
    const cur = (s.currency || defaultCurrency).toUpperCase();
    const list = snapshotsByCurrency.get(cur) ?? [];
    list.push(s);
    snapshotsByCurrency.set(cur, list);
  }

  const coverageForCurrency = (currency: string) => {
    const snaps = [...(snapshotsByCurrency.get(currency) ?? [])].sort(
      (a, b) => b.recordedAt.getTime() - a.recordedAt.getTime() || a.id.localeCompare(b.id),
    );
    if (snaps.length === 0) {
      return {
        hasCompleteFresh: false,
        reasonIfIncomplete: 'BANK_STATEMENT_MISSING' as const,
        coversBatchDate: (_batchMs: number) => false,
      };
    }
    // Latest snapshot per accountKey within this currency
    const latestByAccount = new Map<string, StatementScopeSnapshot>();
    const completeSnapsByAccount = new Map<string, StatementScopeSnapshot[]>();
    for (const s of snaps) {
      const acc = s.accountKey || defaultAccountKey;
      if (!latestByAccount.has(acc)) latestByAccount.set(acc, s);
      if (s.status === 'complete') {
        const list = completeSnapsByAccount.get(acc) ?? [];
        list.push(s);
        completeSnapsByAccount.set(acc, list);
      }
    }
    const latestPerAccount = [...latestByAccount.values()];
    const anyIncomplete = latestPerAccount.some((s) => s.status !== 'complete');
    if (anyIncomplete) {
      return {
        hasCompleteFresh: false,
        reasonIfIncomplete: 'BANK_STATEMENT_INCOMPLETE' as const,
        coversBatchDate: (_batchMs: number) => false,
      };
    }
    const anyExpired = latestPerAccount.some((s) => s.validUntil.getTime() < evalMs);
    if (anyExpired) {
      return {
        hasCompleteFresh: false,
        reasonIfIncomplete: 'BANK_STATEMENT_EXPIRED' as const,
        coversBatchDate: (_batchMs: number) => false,
      };
    }
    const accountKeys = [...latestByAccount.keys()];
    return {
      hasCompleteFresh: true,
      reasonIfIncomplete: null,
      coversBatchDate: (batchMs: number) =>
        accountKeys.every((acc) => {
          const accComplete = completeSnapsByAccount.get(acc) ?? [];
          return accComplete.some(
            (s) =>
              (s.windowStart === null || s.windowStart.getTime() <= batchMs) &&
              (s.windowEnd === null || s.windowEnd.getTime() >= batchMs),
          );
        }),
    };
  };

  const allocsByObl = new Map<string, PersistedAllocationRecord[]>();
  for (const a of input.allocations) {
    if (a.obligationId) {
      const list = allocsByObl.get(a.obligationId) ?? [];
      list.push(a);
      allocsByObl.set(a.obligationId, list);
    }
  }

  const movementPostedAtById = new Map<string, Date>(input.movementPostedAtById ?? []);
  for (const m of input.movements) {
    movementPostedAtById.set(m.id, m.postedAt);
  }

  const dossiers: ObligationReconciliationDossier[] = payableObligations.map((obl) => {
    const cnTotal = cnByObl.get(obl.id) ?? 0;
    const netPayableClp = Math.max(0, obl.amountClp - cnTotal);
    const oblAllocs = (allocsByObl.get(obl.id) ?? []).sort(
      (a, b) => a.recordedAt.getTime() - b.recordedAt.getTime() || a.id.localeCompare(b.id),
    );
    const unresolvedAmbIds = ambiguityIdsByObl.get(obl.id) ?? [];
    const exportedBatchIds = batchIdsByObl.get(obl.id) ?? [];
    const latestBatch = latestBatchByObl.get(obl.id) ?? null;

    const totals = computeEffectiveAllocationTotals(oblAllocs, movementPostedAtById);
    const { grossPaidClp, refundedClp, netPaidClp } = totals;
    const remainingBalanceClp = Math.max(0, netPayableClp - netPaidClp);

    let latestAttemptConfirmedRejectedClp = 0;
    let latestAttemptGrossPaidClp = 0;
    let latestAttemptRefundedClp = 0;

    const appliesToLatestAttempt = (alloc: PersistedAllocationRecord): boolean => {
      if (!latestBatch) return true;
      // When the allocation is explicitly bound to an attempt, it applies ONLY to that attempt
      // (so a historical rejection linked to an earlier batch never certifies a newer retry!).
      if (alloc.batchId !== null) {
        return alloc.batchId === latestBatch.batchId;
      }
      const posted = alloc.movementId ? movementPostedAtById.get(alloc.movementId) : undefined;
      const effTimeMs = posted ? posted.getTime() : alloc.recordedAt.getTime();
      return effTimeMs >= latestBatch.recordedAt.getTime() - 24 * 60 * 60 * 1000;
    };

    for (const alloc of oblAllocs) {
      if (!appliesToLatestAttempt(alloc)) continue;
      if (
        alloc.allocationKind === 'payment_match' ||
        alloc.allocationKind === 'grouped_payment_split' ||
        (alloc.allocationKind === 'human_resolution' && alloc.resolutionType === 'assign_obligations')
      ) {
        latestAttemptGrossPaidClp += alloc.allocatedAmountClp;
      } else if (
        alloc.allocationKind === 'refund_return' ||
        (alloc.allocationKind === 'human_resolution' && alloc.resolutionType === 'assign_refund')
      ) {
        latestAttemptRefundedClp += alloc.allocatedAmountClp;
      } else if (
        alloc.allocationKind === 'confirmed_rejection' ||
        (alloc.allocationKind === 'human_resolution' && alloc.resolutionType === 'confirm_rejection')
      ) {
        latestAttemptConfirmedRejectedClp += alloc.allocatedAmountClp;
      }
    }

    const requiredAttemptAmountClp = latestBatch ? latestBatch.itemNetAmountClp : netPayableClp;
    const hasConfirmedRejectionForLatestAttempt =
      latestAttemptConfirmedRejectedClp > 0 &&
      latestAttemptConfirmedRejectedClp >= requiredAttemptAmountClp - toleranceClp;
    const hasFullRefundForLatestAttempt =
      latestAttemptGrossPaidClp > 0 &&
      latestAttemptRefundedClp >= latestAttemptGrossPaidClp - toleranceClp &&
      latestAttemptGrossPaidClp >= requiredAttemptAmountClp - toleranceClp;

    let status: BatchReconciliationStatus;
    let reasonCode: string;

    const oblCurrency = defaultCurrency.toUpperCase();
    const curCoverage = coverageForCurrency(oblCurrency);

    if (unresolvedAmbIds.length > 0) {
      status = 'unknown';
      reasonCode = 'AMBIGUOUS_BANK_MOVEMENT_PENDING_REVIEW';
    } else if (netPayableClp === 0 || netPaidClp >= netPayableClp - toleranceClp) {
      status = 'paid';
      reasonCode =
        netPaidClp > netPayableClp + toleranceClp
          ? 'OVERPAID_OR_DUPLICATE_OBSERVED'
          : totals.paymentMovementIds.length > 1
            ? 'PAID_VIA_MULTIPLE_INSTALLMENTS'
            : 'PAID_CONFIRMED_IN_STATEMENT';
    } else if (netPaidClp > 0) {
      status = 'partially_paid';
      reasonCode =
        refundedClp > 0 ? 'PARTIALLY_PAID_AFTER_REFUND' : 'PARTIALLY_PAID_IN_STATEMENT';
    } else if (hasConfirmedRejectionForLatestAttempt || hasFullRefundForLatestAttempt) {
      status = 'confirmed_rejected';
      reasonCode = hasConfirmedRejectionForLatestAttempt
        ? 'BANK_REJECTION_CONFIRMED'
        : 'FULL_REFUND_OR_RETURN_CONFIRMED';
    } else if (!curCoverage.hasCompleteFresh) {
      // Hard invariant: missing movement in an incomplete/stale/missing statement NEVER proves rejection.
      status = 'missing_evidence';
      reasonCode = curCoverage.reasonIfIncomplete ?? 'BANK_STATEMENT_MISSING';
    } else if (exportedBatchIds.length > 0) {
      // Exported in a batch, complete statement exists, yet no outflow and no rejection notice observed -> unknown!
      const batchRecordedAt = latestBatch?.recordedAt;
      const statementCoversBatchDate =
        !batchRecordedAt || curCoverage.coversBatchDate(batchRecordedAt.getTime());
      if (!statementCoversBatchDate) {
        status = 'missing_evidence';
        reasonCode = 'BANK_STATEMENT_DOES_NOT_COVER_BATCH_DATE';
      } else {
        status = 'unknown';
        reasonCode = 'EXPORTED_BATCH_OUTCOME_UNCONFIRMED';
      }
    } else {
      status = 'missing_evidence';
      reasonCode = 'NO_PAYMENT_OR_BATCH_RECORDED';
    }

    const mayRepeatPayment = status === 'confirmed_rejected' && unresolvedAmbIds.length === 0;

    return {
      obligationId: obl.id,
      issuerRut: obl.issuerRut,
      folio: obl.folio,
      documentType: obl.documentType,
      currency: defaultCurrency,
      grossAmountClp: obl.amountClp,
      creditNotesTotalClp: cnTotal,
      netPayableClp,
      grossPaidClp,
      refundedClp,
      netPaidClp,
      remainingBalanceClp,
      status,
      reasonCode,
      mayRepeatPayment,
      paymentInstructionsEmitted: 0,
      exportedBatchIds,
      linkedPaymentMovementIds: totals.paymentMovementIds,
      linkedRefundMovementIds: totals.refundMovementIds,
      confirmedRejectionMovementIds: totals.rejectionMovementIds,
      unresolvedAmbiguityIds: unresolvedAmbIds,
      allocationHistory: oblAllocs,
    };
  });

  // Group control totals per (accountKey, currency)
  const accountBuckets = new Map<
    string,
    {
      accountKey: string;
      currency: string;
      snapshots: StatementScopeSnapshot[];
      movements: StatementMovementRecord[];
    }
  >();

  const ensureBucket = (accountKey: string, currency: string) => {
    const key = `${accountKey}|${currency}`;
    let b = accountBuckets.get(key);
    if (!b) {
      b = { accountKey, currency, snapshots: [], movements: [] };
      accountBuckets.set(key, b);
    }
    return b;
  };

  for (const s of input.snapshots) {
    ensureBucket(s.accountKey || defaultAccountKey, s.currency || defaultCurrency).snapshots.push(s);
  }
  for (const m of input.movements) {
    ensureBucket(m.accountKey || defaultAccountKey, m.currency || defaultCurrency).movements.push(m);
  }
  if (accountBuckets.size === 0) {
    ensureBucket(defaultAccountKey, defaultCurrency);
  }

  const totalExportedByCurrency = new Map<string, number>();
  for (const b of input.exportedBatches) {
    const cur = (b.currency || defaultCurrency).toUpperCase();
    totalExportedByCurrency.set(cur, (totalExportedByCurrency.get(cur) ?? 0) + b.totalAmountClp);
  }

  // Scope exported batch totals to each `(accountKey, currency)` bucket so multiple accounts in
  // the same currency never duplicate the entity-wide exported total and report false differences.
  // When > 1 account exists for a currency, attribute each batch/item to the account whose
  // allocations observed it, and expose any still-unobserved exported amount separately via
  // `unassignedExportedBatchesTotalClp`.
  const accountCountByCurrency = new Map<string, number>();
  for (const bucket of accountBuckets.values()) {
    accountCountByCurrency.set(
      bucket.currency,
      (accountCountByCurrency.get(bucket.currency) ?? 0) + 1,
    );
  }

  const accountByMovementId = new Map<string, string>(
    input.movements.map((m) => [m.id, m.accountKey || defaultAccountKey]),
  );
  const accountsByBatchId = new Map<string, Set<string>>();
  const accountByBatchAndObl = new Map<string, string>();
  for (const a of input.allocations) {
    if (!a.batchId || !a.movementId) continue;
    const acct = accountByMovementId.get(a.movementId);
    if (!acct) continue;
    const set = accountsByBatchId.get(a.batchId) ?? new Set<string>();
    set.add(acct);
    accountsByBatchId.set(a.batchId, set);
    if (a.obligationId) {
      const key = `${a.batchId}|${a.obligationId}`;
      const isPay =
        a.allocationKind === 'payment_match' ||
        a.allocationKind === 'grouped_payment_split' ||
        (a.allocationKind === 'human_resolution' && a.resolutionType === 'assign_obligations');
      if (isPay || !accountByBatchAndObl.has(key)) {
        accountByBatchAndObl.set(key, acct);
      }
    }
  }

  const exportedByAccountCurrency = new Map<string, number>();
  const unassignedExportedByCurrency = new Map<string, number>();
  for (const b of input.exportedBatches) {
    const cur = (b.currency || defaultCurrency).toUpperCase();
    const acctCount = accountCountByCurrency.get(cur) ?? 0;
    if (acctCount <= 1) continue;

    const batchAccts = accountsByBatchId.get(b.batchId);
    if (batchAccts && batchAccts.size === 1) {
      const soleAcct = [...batchAccts][0]!;
      const key = `${soleAcct}|${cur}`;
      exportedByAccountCurrency.set(
        key,
        (exportedByAccountCurrency.get(key) ?? 0) + b.totalAmountClp,
      );
    } else if (batchAccts && batchAccts.size > 1) {
      let attributedSum = 0;
      for (const item of b.items) {
        const itemAcct = accountByBatchAndObl.get(`${b.batchId}|${item.obligationId}`);
        if (itemAcct) {
          const key = `${itemAcct}|${cur}`;
          exportedByAccountCurrency.set(
            key,
            (exportedByAccountCurrency.get(key) ?? 0) + item.netAmountClp,
          );
          attributedSum += item.netAmountClp;
        }
      }
      const rem = Math.max(0, b.totalAmountClp - attributedSum);
      if (rem > 0) {
        unassignedExportedByCurrency.set(
          cur,
          (unassignedExportedByCurrency.get(cur) ?? 0) + rem,
        );
      }
    } else {
      unassignedExportedByCurrency.set(
        cur,
        (unassignedExportedByCurrency.get(cur) ?? 0) + b.totalAmountClp,
      );
    }
  }

  const controlTotalsByAccount: AccountCurrencyControlTotals[] = [...accountBuckets.values()]
    .sort((a, b) => a.accountKey.localeCompare(b.accountKey) || a.currency.localeCompare(b.currency))
    .map((bucket) => {
      const snaps = [...bucket.snapshots].sort(
        (a, b) => b.recordedAt.getTime() - a.recordedAt.getTime() || a.id.localeCompare(b.id),
      );
      const latest = snaps[0] ?? null;

      let windowStartMs = Infinity;
      let windowEndMs = -Infinity;
      for (const s of snaps) {
        if (s.windowStart && s.windowStart.getTime() < windowStartMs) {
          windowStartMs = s.windowStart.getTime();
        }
        if (s.windowEnd && s.windowEnd.getTime() > windowEndMs) {
          windowEndMs = s.windowEnd.getTime();
        }
      }
      for (const m of bucket.movements) {
        if (m.postedAt.getTime() < windowStartMs) windowStartMs = m.postedAt.getTime();
        if (m.postedAt.getTime() > windowEndMs) windowEndMs = m.postedAt.getTime();
      }

      let statementOutflowsTotalClp = 0;
      let statementRefundsInflowsTotalClp = 0;
      const bucketMovementIds = new Set<string>();
      for (const m of bucket.movements) {
        bucketMovementIds.add(m.id);
        if (m.direction === 'outflow') {
          statementOutflowsTotalClp += m.amountClp;
        } else if (
          m.movementKind === 'refund_or_return_inflow' ||
          m.movementKind === 'bank_rejection_notice'
        ) {
          statementRefundsInflowsTotalClp += m.amountClp;
        }
      }

      let allocatedPaymentsClp = 0;
      let allocatedRefundsClp = 0;
      const allocatedOutflowIds = new Set<string>();
      let bucketUnresolvedAmbiguities = 0;

      for (const amb of unresolvedAmbiguities) {
        if (amb.movementId && bucketMovementIds.has(amb.movementId)) {
          bucketUnresolvedAmbiguities += 1;
        }
      }

      for (const a of input.allocations) {
        if (!a.movementId || !bucketMovementIds.has(a.movementId)) continue;
        if (
          a.allocationKind === 'payment_match' ||
          a.allocationKind === 'grouped_payment_split' ||
          (a.allocationKind === 'human_resolution' && a.resolutionType === 'assign_obligations')
        ) {
          allocatedPaymentsClp += a.allocatedAmountClp;
          allocatedOutflowIds.add(a.movementId);
        } else if (
          a.allocationKind === 'refund_return' ||
          a.allocationKind === 'confirmed_rejection' ||
          (a.allocationKind === 'human_resolution' &&
            (a.resolutionType === 'assign_refund' || a.resolutionType === 'confirm_rejection'))
        ) {
          allocatedRefundsClp += a.allocatedAmountClp;
        }
      }

      let unallocatedOutflowsClp = 0;
      for (const m of bucket.movements) {
        if (m.direction === 'outflow' && !allocatedOutflowIds.has(m.id)) {
          const isMarkedExpense = input.allocations.some(
            (a) =>
              a.movementId === m.id &&
              a.allocationKind === 'human_resolution' &&
              a.resolutionType === 'mark_non_payable_expense',
          );
          if (!isMarkedExpense) {
            unallocatedOutflowsClp += m.amountClp;
          }
        }
      }

      const currencyDossiers = dossiers.filter((d) => d.currency === bucket.currency);
      const bucketCountsByStatus: Record<BatchReconciliationStatus, number> = {
        paid: 0,
        partially_paid: 0,
        confirmed_rejected: 0,
        unknown: 0,
        missing_evidence: 0,
      };
      let bucketPendingBalanceClp = 0;
      for (const d of currencyDossiers) {
        bucketCountsByStatus[d.status] += 1;
        bucketPendingBalanceClp += d.remainingBalanceClp;
      }

      const netStatementOutflowsTotalClp = Math.max(
        0,
        statementOutflowsTotalClp - statementRefundsInflowsTotalClp,
      );
      const acctCountForCur = accountCountByCurrency.get(bucket.currency) ?? 1;
      const exportedBatchesTotalClp =
        acctCountForCur <= 1
          ? (totalExportedByCurrency.get(bucket.currency) ?? 0)
          : (exportedByAccountCurrency.get(`${bucket.accountKey}|${bucket.currency}`) ?? 0);
      const unassignedExportedBatchesTotalClp =
        acctCountForCur <= 1 ? 0 : (unassignedExportedByCurrency.get(bucket.currency) ?? 0);

      return {
        accountKey: bucket.accountKey,
        currency: bucket.currency,
        windowStart: Number.isFinite(windowStartMs) ? new Date(windowStartMs).toISOString() : null,
        windowEnd: Number.isFinite(windowEndMs) ? new Date(windowEndMs).toISOString() : null,
        statementStatus: latest ? latest.status : 'missing',
        snapshotCount: snaps.length,
        latestSnapshotId: latest?.id ?? null,
        exportedBatchesTotalClp,
        unassignedExportedBatchesTotalClp,
        statementOutflowsTotalClp,
        statementRefundsInflowsTotalClp,
        netStatementOutflowsTotalClp,
        allocatedPaymentsClp,
        allocatedRefundsClp,
        netAllocatedClp: Math.max(0, allocatedPaymentsClp - allocatedRefundsClp),
        unallocatedOutflowsClp,
        differenceExportedVsNetObservedClp: exportedBatchesTotalClp - netStatementOutflowsTotalClp,
        pendingBalanceClp: bucketPendingBalanceClp,
        unresolvedAmbiguityCount: bucketUnresolvedAmbiguities,
        countsByStatus: bucketCountsByStatus,
        paymentInstructionsEmitted: 0,
      };
    });

  return {
    dossiers,
    controlTotalsByAccount,
    unresolvedAmbiguities,
  };
}
