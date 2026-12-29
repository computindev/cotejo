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
