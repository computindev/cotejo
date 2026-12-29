import {
  GROUPED_BATCH_RE,
  findMatchingSubsets,
} from './helpers.js';
import {
  makeGroupSignature,
  type MatcherContext,
} from './matcher-state.js';
import type {
  PersistedAllocationRecord,
  ProposedStatementAllocation,
  ReconciliationAllocationKind,
  ReconciliationMatchRule,
  StatementMovementRecord,
} from './types.js';

export function matchInflowMovement(
  ctx: MatcherContext,
  mov: StatementMovementRecord,
  priorHold: PersistedAllocationRecord | null,
  txRut: string | null,
  txFolio: string | null,
): void {
  const {
    toleranceClp,
    postedAtById,
    runningAllocsByObl,
    reversedByAllocId,
    oblIndex,
    oblById,
    groupedPaymentMovements,
    returnedBatchIds,
    applyProposalToOblIndex,
    batchesByObl,
    sortedBatches,
    resolveBatchForMovement,
    resolveBatchIdForMovement,
    proposals,
    isChronologicallyEligibleForReturn,
    maybeEmitExpandedHold,
  } = ctx;

    // ---- A. Refund / return / bank rejection inflows ----
    if (mov.direction === 'inflow') {
      const isReturnOrReject =
        mov.movementKind === 'refund_or_return_inflow' ||
        mov.movementKind === 'bank_rejection_notice';
      if (!isReturnOrReject) {
        return;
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
              mov.postedAt.getTime() < g.postedAtMs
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
              a.effectiveAt ??
              (a.movementId ? postedAtById.get(a.movementId) : undefined) ??
              a.recordedAt
            ).getTime();
            return mov.postedAt.getTime() >= effAt;
          });
          if (hasMatchingUnreversedInstallment) {
            competingInstallmentIds.add(o.obligation.id);
          }
        }

        for (const g of groupedPaymentMovements) {
          if (
            !g.alreadyReturned &&
            g.totalAmountClp > mov.amountClp + toleranceClp &&
            mov.postedAt.getTime() >= g.postedAtMs &&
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
        let supplierReturnableIds: string[] = [];
        if (
          !txFolio &&
          txRut &&
          totalReturnInterpretations === 0 &&
          allConsolidatedReturnOblIds.length === 0
        ) {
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
            supplierReturnableIds = supplierReturnable.map((o) => o.obligation.id);
          }
        }
        const freshReturnCands = [
          ...candidates.map((c) => c.obligation.id),
          ...batchReturnCandidates.flatMap((b) => b.items.map((i) => i.obligationId)),
          ...supplierGroupedReturnCandidates.flatMap((g) => g.items.map((i) => i.obligationId)),
          ...allConsolidatedReturnOblIds,
          ...competingPartialRefundIds,
          ...supplierReturnableIds,
        ];
        maybeEmitExpandedHold(mov, priorHold, freshReturnCands, 'MULTIPLE_OUTFLOWS_MATCH_REFUND');
        return;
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
              mov.postedAt.getTime() >= g.postedAtMs &&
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
      return;
    }
}
