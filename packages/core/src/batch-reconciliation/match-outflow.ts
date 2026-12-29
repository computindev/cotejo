import { findMatchingSubsets } from './helpers.js';
import {
  makeGroupSignature,
  type MatcherContext,
} from './matcher-state.js';
import type {
  PersistedAllocationRecord,
  ProposedStatementAllocation,
  StatementMovementRecord,
} from './types.js';

export function matchOutflowMovement(
  ctx: MatcherContext,
  mov: StatementMovementRecord,
  priorHold: PersistedAllocationRecord | null,
  txRut: string | null,
  txFolio: string | null,
): void {
  const {
    toleranceClp,
    prepaymentWindowMs,
    matchWindowMs,
    isWithinDateWindow,
    postedAtById,
    runningAllocsByObl,
    allocatedBatchIds,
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
    resolveBatchIdForMovement,
    proposals,
    maybeEmitExpandedHold,
  } = ctx;

    // ---- B. Outflow movements (single payments, partial installments, grouped batch payments) ----

    // Rule 1: Explicit folio + normalized RUT (handles exact payments AND partial installments / varios abonos!)
    if (txRut && txFolio) {
      const folioCandidates = oblIndex.filter((o) => o.rut === txRut && o.folio === txFolio);
      if (priorHold) {
        const freshFolioCands =
          folioCandidates.length > 0
            ? folioCandidates.map((c) => c.obligation.id)
            : oblIndex
                .filter((o) => o.rut === txRut && o.remainingClp > 0)
                .map((o) => o.obligation.id);
        maybeEmitExpandedHold(
          mov,
          priorHold,
          freshFolioCands,
          'MULTIPLE_OBLIGATIONS_MATCH_FOLIO_AND_RUT',
        );
        return;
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
        return;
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
        return;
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
      return;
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
        return;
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
      return;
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
      return;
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
      return;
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
        return;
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
      return;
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
          return;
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
        return;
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
        return;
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
        return;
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
          return;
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
          return;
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
        return;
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
        return;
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
