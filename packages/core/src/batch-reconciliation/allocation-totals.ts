import type { PersistedAllocationRecord } from './types.js';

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
export function isPaymentAllocation(
  alloc: Pick<
    PersistedAllocationRecord,
    'allocationKind' | 'resolutionType' | 'allocatedAmountClp'
  > & { obligationId?: string | null | undefined },
): boolean {
  if (
    alloc.allocationKind === 'payment_match' ||
    alloc.allocationKind === 'grouped_payment_split'
  ) {
    return true;
  }
  if (alloc.allocationKind === 'human_resolution') {
    if (alloc.resolutionType === 'assign_obligations') return true;
    if (
      alloc.resolutionType === 'assign_advance' &&
      alloc.allocatedAmountClp > 0 &&
      (alloc.obligationId === undefined || alloc.obligationId !== null)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Applies append-only replacement semantics to `reconciliation_allocations`:
 * - Excludes any allocation directly targeted by `supersedesAllocationId`.
 * - For any movement that has one or more human `bank_payment_reviews` (`reviewSeq != null`),
 *   ONLY the allocation row(s) belonging to that movement's latest `reviewSeq` remain effective,
 *   superseding all prior unreviewed allocations (including every split row of a grouped payment
 *   and any prior `ambiguous_hold`) as well as all earlier review revisions.
 * - For non-review supersession of a payment/split (without `reviewSeq`), excludes all prior
 *   non-human-resolution allocations of that same movement (e.g. sibling grouped split rows).
 */
export function selectEffectiveAllocations<
  T extends Pick<PersistedAllocationRecord, 'id' | 'movementId' | 'allocationKind'> & {
    supersedesAllocationId?: string | null | undefined;
    reviewSeq?: number | null | undefined;
  },
>(allocations: readonly T[]): T[] {
  const supersededIds = new Set<string>();
  const latestReviewSeqByMovement = new Map<string, number>();

  for (const alloc of allocations) {
    if (alloc.supersedesAllocationId) {
      supersededIds.add(alloc.supersedesAllocationId);
    }
    if (
      alloc.movementId !== null &&
      alloc.reviewSeq !== null &&
      alloc.reviewSeq !== undefined
    ) {
      const prev = latestReviewSeqByMovement.get(alloc.movementId);
      if (prev === undefined || alloc.reviewSeq > prev) {
        latestReviewSeqByMovement.set(alloc.movementId, alloc.reviewSeq);
      }
    }
  }

  const movementsWithSupersededNonHold = new Set<string>();
  for (const alloc of allocations) {
    if (
      alloc.movementId !== null &&
      supersededIds.has(alloc.id) &&
      alloc.allocationKind !== 'ambiguous_hold'
    ) {
      movementsWithSupersededNonHold.add(alloc.movementId);
    }
  }

  return allocations.filter((alloc) => {
    if (supersededIds.has(alloc.id)) return false;
    if (alloc.movementId !== null) {
      const latestSeq = latestReviewSeqByMovement.get(alloc.movementId);
      if (latestSeq !== undefined) {
        return alloc.reviewSeq === latestSeq;
      }
      if (
        movementsWithSupersededNonHold.has(alloc.movementId) &&
        alloc.allocationKind !== 'human_resolution'
      ) {
        return false;
      }
    }
    return true;
  });
}

export function computeEffectiveAllocationTotals(
  allocations: ReadonlyArray<
    Pick<
      PersistedAllocationRecord,
      'id' | 'movementId' | 'batchId' | 'allocationKind' | 'resolutionType' | 'allocatedAmountClp' | 'recordedAt'
    > & {
      obligationId?: string | null | undefined;
      effectiveAt?: Date | undefined;
      supersedesAllocationId?: string | null | undefined;
      reviewSeq?: number | null | undefined;
    }
  >,
  movementPostedAtById?: ReadonlyMap<string, Date>,
): EffectiveAllocationTotals {
  const effectiveAllocations = selectEffectiveAllocations(allocations);
  const isPayment = (a: (typeof effectiveAllocations)[number]) => isPaymentAllocation(a);

  const isRefundOrRejection = (a: (typeof effectiveAllocations)[number]) =>
    a.allocationKind === 'refund_return' ||
    a.allocationKind === 'confirmed_rejection' ||
    (a.allocationKind === 'human_resolution' &&
      (a.resolutionType === 'assign_refund' || a.resolutionType === 'confirm_rejection'));

  const effectiveTimeMs = (a: (typeof effectiveAllocations)[number]): number => {
    if (a.effectiveAt) return a.effectiveAt.getTime();
    if (a.movementId && movementPostedAtById) {
      const posted = movementPostedAtById.get(a.movementId);
      if (posted) return posted.getTime();
    }
    return a.recordedAt.getTime();
  };

  // Sort chronologically by effective movement time, with payments BEFORE refunds/rejections at equal timestamps
  const ordered = [...effectiveAllocations].sort((a, b) => {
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
