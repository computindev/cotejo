import type { Obligation, SourceCoverageStatus } from '../types.js';
import type { CreditNoteAdjustment } from '../reconcile-payments.js';
import {
  NON_PAYABLE_TYPES,
  type AccountCurrencyControlTotals,
  type BatchReconciliationStatus,
  type ExportedBatchForReconciliation,
  type ObligationReconciliationDossier,
  type PersistedAllocationRecord,
  type StatementMovementRecord,
  type StatementScopeSnapshot,
} from './types.js';
import {
  computeEffectiveAllocationTotals,
  isPaymentAllocation,
  selectEffectiveAllocations,
} from './allocation-totals.js';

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

  // Apply append-only replacement semantics: latest bank-payment review (`reviewSeq`) and
  // explicit `supersedesAllocationId` replace prior allocations (including all grouped splits
  // and superseded holds) before calculating dossier balances, ambiguities, and control totals.
  const effectiveAllocations = selectEffectiveAllocations(input.allocations);

  const unresolvedAmbiguities = effectiveAllocations
    .filter((a) => a.allocationKind === 'ambiguous_hold')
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

  const effectiveAllocsByObl = new Map<string, PersistedAllocationRecord[]>();
  for (const a of effectiveAllocations) {
    if (a.obligationId) {
      const list = effectiveAllocsByObl.get(a.obligationId) ?? [];
      list.push(a);
      effectiveAllocsByObl.set(a.obligationId, list);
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
    const effectiveOblAllocs = (effectiveAllocsByObl.get(obl.id) ?? []).sort(
      (a, b) => a.recordedAt.getTime() - b.recordedAt.getTime() || a.id.localeCompare(b.id),
    );
    const unresolvedAmbIds = ambiguityIdsByObl.get(obl.id) ?? [];
    const exportedBatchIds = batchIdsByObl.get(obl.id) ?? [];
    const latestBatch = latestBatchByObl.get(obl.id) ?? null;

    const totals = computeEffectiveAllocationTotals(effectiveOblAllocs, movementPostedAtById);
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

    for (const alloc of effectiveOblAllocs) {
      if (!appliesToLatestAttempt(alloc)) continue;
      if (isPaymentAllocation(alloc)) {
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
  for (const a of effectiveAllocations) {
    if (!a.batchId || !a.movementId) continue;
    const acct = accountByMovementId.get(a.movementId);
    if (!acct) continue;
    const set = accountsByBatchId.get(a.batchId) ?? new Set<string>();
    set.add(acct);
    accountsByBatchId.set(a.batchId, set);
    if (a.obligationId) {
      const key = `${a.batchId}|${a.obligationId}`;
      const isPay = isPaymentAllocation(a);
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

      for (const a of effectiveAllocations) {
        if (!a.movementId || !bucketMovementIds.has(a.movementId)) continue;
        if (isPaymentAllocation(a)) {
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
          const isMarkedExpense = effectiveAllocations.some(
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
