import { useEffect, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, exportPaymentBatch, getActiveEntityGuardScopeKey } from '../api';
import { downloadText } from '../browser';
import {
  approveBatchProposal,
  fetchApprovedIds,
  fetchBatchProposals,
  previewBatch,
  type BatchProposalRecord,
} from '../cockpit-api';
import {
  BatchReviewView,
  MAX_BATCH_ITEMS,
  type BatchReviewViewProps,
} from './BatchReviewView';
import {
  buildBatchChangeSummary,
  buildBatchReviewQueryKey,
  buildCompanySwitchInvalidation,
  canSubmitProposalApproval,
  classifyBatchInvalidation,
  createApprovedReplacementSnapshot,
  createSingleFlightGuard,
  ensureIdempotencyKeyForRevision,
  findMatchingPendingProposal,
  findStalePendingProposalForObligations,
  nextBatchReviewMountId,
  proposalRecordToReplacementProposal,
  rotateIdempotencyKey,
  snapshotFromPreview,
  type BatchIdempotencyState,
  type BatchInvalidationNotice,
  type BatchReviewPhase,
  type BatchRevisionSnapshot,
} from './batch-review-model';

export { BatchReviewView, type BatchReviewViewProps };

export interface BatchReviewProps {
  readonly onClose: () => void;
  readonly onHistory: () => void;
  /** Optional active company scope key; defaults to the active entity guard scope. */
  readonly entityScopeKey?: string;
}

interface LoadedBatchReview {
  readonly remaining: number;
  readonly phase: BatchReviewPhase | null;
}

async function hydratePendingProposalPhase(
  proposal: BatchProposalRecord,
): Promise<Extract<BatchReviewPhase, { kind: 'blocked' }>> {
  const requestedPreview = await previewBatch(proposal.requestedObligationIds);
  const beforeSnapshot = snapshotFromPreview(requestedPreview);
  const blockedItems =
    requestedPreview.blockedItems.length > 0
      ? requestedPreview.blockedItems
      : proposal.blockingCauses;
  const change = buildBatchChangeSummary({
    beforeSnapshot,
    blockedItems,
    proposedRevision: proposalRecordToReplacementProposal(proposal),
    cutoffAt: proposal.recordedAt,
  });
  return {
    kind: 'blocked',
    snapshot: beforeSnapshot,
    change,
    proposalId: proposal.id,
    confirmChecked: false,
    rationale: '',
  };
}

async function loadBatchReviewState(): Promise<LoadedBatchReview> {
  const [ids, proposalsRes] = await Promise.all([fetchApprovedIds(), fetchBatchProposals()]);
  const batchIds = ids.slice(0, MAX_BATCH_ITEMS);
  const remaining = Math.max(0, ids.length - batchIds.length);

  if (batchIds.length === 0) {
    return { remaining: 0, phase: null };
  }

  const preview = await previewBatch(batchIds);
  const snapshot = snapshotFromPreview(preview);

  // Match ONLY an open proposal pinned to the exact live revision.
  // If a prior proposal exists for the same obligations with a stale revision, never loop on it:
  // proceeding with the live revision lets the server supersede the stale proposal and emit
  // 409 BATCH_REVISION_REQUIRES_NEW_APPROVAL with a fresh proposal bound to the live revision.
  const pendingByRev = findMatchingPendingProposal(proposalsRes.proposals, {
    batchRevisionId: preview.batchRevisionId,
  });
  if (pendingByRev) {
    return {
      remaining,
      phase: await hydratePendingProposalPhase(pendingByRev),
    };
  }

  if (!preview.exportable) {
    const change = buildBatchChangeSummary({
      beforeSnapshot: snapshot,
      blockedItems: preview.blockedItems,
      proposedRevision: preview.proposedRevision,
      cutoffAt: preview.evaluatedAt,
    });
    return {
      remaining,
      phase: {
        kind: 'blocked',
        snapshot,
        change,
        proposalId: preview.proposedRevision?.proposalId ?? null,
        confirmChecked: false,
        rationale: '',
      },
    };
  }

  const stalePending = findStalePendingProposalForObligations(proposalsRes.proposals, {
    liveBatchRevisionId: preview.batchRevisionId,
    obligationIds: batchIds,
  });

  return {
    remaining,
    phase: {
      kind: 'ready',
      snapshot,
      ...(stalePending ? { staleSupersededHint: true } : {}),
    },
  };
}

export function BatchReview({ onClose, onHistory, entityScopeKey }: BatchReviewProps) {
  const queryClient = useQueryClient();
  const activeScopeKey = entityScopeKey ?? getActiveEntityGuardScopeKey() ?? 'default';

  const [mountId] = useState(nextBatchReviewMountId);
  const [refreshSeq, setRefreshSeq] = useState(0);
  const [phaseOverride, setPhaseOverride] = useState<BatchReviewPhase | null>(null);
  const [invalidationNotice, setInvalidationNotice] = useState<BatchInvalidationNotice | null>(
    null,
  );
  const [transientError, setTransientError] = useState<unknown>(null);

  const idempotencyRef = useRef<BatchIdempotencyState>(rotateIdempotencyKey(null));
  const exportGuardRef = useRef(createSingleFlightGuard());
  const approveGuardRef = useRef(createSingleFlightGuard());
  const prevScopeKeyRef = useRef(activeScopeKey);

  const reviewQuery = useQuery({
    queryKey: buildBatchReviewQueryKey(activeScopeKey, mountId, refreshSeq),
    queryFn: loadBatchReviewState,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
  });

  const activePhase = phaseOverride ?? reviewQuery.data?.phase ?? null;

  // Keep idempotency key pinned to the active revision across retries, rotating on genuine revision change.
  useEffect(() => {
    const rev =
      activePhase?.kind === 'ready' || activePhase?.kind === 'proposal_approved'
        ? activePhase.snapshot.batchRevisionId
        : null;
    if (rev !== null) {
      idempotencyRef.current = ensureIdempotencyKeyForRevision(idempotencyRef.current, rev);
    }
  }, [activePhase]);

  // If the active company changes while BatchReview is open, invalidate immediately and re-fetch.
  useEffect(() => {
    if (prevScopeKeyRef.current !== activeScopeKey) {
      prevScopeKeyRef.current = activeScopeKey;
      idempotencyRef.current = rotateIdempotencyKey(null);
      setPhaseOverride(null);
      setTransientError(null);
      setInvalidationNotice(buildCompanySwitchInvalidation());
      setRefreshSeq((n) => n + 1);
    }
  }, [activeScopeKey]);

  const invalidateAndRefetch = (notice: BatchInvalidationNotice | null) => {
    idempotencyRef.current = rotateIdempotencyKey(null);
    setPhaseOverride(null);
    setTransientError(null);
    setInvalidationNotice(notice);
    if (notice?.mustRefreshSession) {
      void queryClient.invalidateQueries({ queryKey: ['session'] });
      queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== 'session' });
    }
    if (!notice || notice.mustRefetchReview) {
      setRefreshSeq((n) => n + 1);
    }
  };

  const handleLoadError = reviewQuery.error ? classifyBatchInvalidation(reviewQuery.error) : null;
  const effectiveInvalidation = invalidationNotice ?? handleLoadError;

  const exportMutation = useMutation({
    mutationFn: async (snapshot: BatchRevisionSnapshot) => {
      const guarded = await exportGuardRef.current.run(async () => {
        idempotencyRef.current = ensureIdempotencyKeyForRevision(
          idempotencyRef.current,
          snapshot.batchRevisionId,
        );
        return exportPaymentBatch([...snapshot.obligationIds], {
          idempotencyKey: idempotencyRef.current.key,
          expectedBatchRevisionId: snapshot.batchRevisionId,
        });
      });
      return guarded.skipped ? null : { outcome: guarded.value, snapshot };
    },
    onSuccess: async (payload) => {
      if (!payload) return;
      const { outcome, snapshot } = payload;
      setTransientError(null);

      if (outcome.ok) {
        downloadText(outcome.csv, outcome.filename);
        setInvalidationNotice(null);
        setPhaseOverride({
          kind: 'exported',
          receipt: outcome,
          exportedRevisionId: snapshot.batchRevisionId,
        });
        await queryClient.invalidateQueries({
          predicate: (q) => q.queryKey[0] !== 'batchReview',
        });
        return;
      }

      if (outcome.error === 'PAYMENT_BATCH_BLOCKED') {
        const change = buildBatchChangeSummary({
          beforeSnapshot: snapshot,
          blockedItems: outcome.blockedItems,
          proposedRevision: outcome.proposedRevision,
          cutoffAt: outcome.evaluatedAt ?? snapshot.evaluatedAt,
        });
        const proposalId = outcome.proposedRevision?.proposalId ?? null;
        setInvalidationNotice(null);
        setPhaseOverride({
          kind: 'blocked',
          snapshot,
          change,
          proposalId,
          confirmChecked: false,
          rationale: '',
        });
        void queryClient.invalidateQueries({
          predicate: (q) => q.queryKey[0] !== 'batchReview',
        });

        // Best-effort refresh of exact server proposal cutoff timestamp (`recordedAt`).
        if (proposalId && !outcome.evaluatedAt) {
          const proposals = await fetchBatchProposals().catch(() => null);
          const matched = proposals
            ? findMatchingPendingProposal(proposals.proposals, { proposalId })
            : null;
          if (matched) {
            setPhaseOverride((prev) =>
              prev && prev.kind === 'blocked' && prev.proposalId === proposalId
                ? {
                    ...prev,
                    change: { ...prev.change, cutoffAt: matched.recordedAt },
                  }
                : prev,
            );
          }
        }
        return;
      }

      if (outcome.error === 'BATCH_REVISION_REQUIRES_NEW_APPROVAL') {
        try {
          const proposals = await fetchBatchProposals();
          const matched = findMatchingPendingProposal(proposals.proposals, {
            proposalId: outcome.proposalId,
            batchRevisionId: outcome.proposedBatchRevisionId,
          });
          if (matched) {
            const hydrated = await hydratePendingProposalPhase(matched);
            setInvalidationNotice(null);
            setPhaseOverride(hydrated);
            return;
          }
        } catch (hydrationErr) {
          const notice = classifyBatchInvalidation(hydrationErr);
          if (notice) {
            invalidateAndRefetch(notice);
            return;
          }
        }
        invalidateAndRefetch(
          classifyBatchInvalidation(
            new ApiError({
              status: 409,
              code: 'STALE_BATCH_REVISION',
              message: 'BATCH_REVISION_REQUIRES_NEW_APPROVAL',
            }),
          ),
        );
        return;
      }

      if (outcome.error === 'STALE_BATCH_REVISION') {
        invalidateAndRefetch(
          classifyBatchInvalidation(
            new ApiError({
              status: 409,
              code: 'STALE_BATCH_REVISION',
              message: `STALE_BATCH_REVISION: expected ${outcome.expectedBatchRevisionId}, live ${outcome.liveBatchRevisionId}`,
            }),
          ),
        );
      }
    },
    onError: (err) => {
      const notice = classifyBatchInvalidation(err);
      if (notice) {
        if (notice.mustRefetchReview || notice.mustRefreshSession) {
          invalidateAndRefetch(notice);
        } else {
          setInvalidationNotice(notice);
        }
        return;
      }
      // Transient error: keep active phase AND keep the exact same idempotencyKey for safe retry.
      setTransientError(err);
    },
  });

  const approveMutation = useMutation({
    mutationFn: async (blockedPhase: Extract<BatchReviewPhase, { kind: 'blocked' }>) => {
      const guarded = await approveGuardRef.current.run(async () => {
        const proposed = blockedPhase.change.proposedRevision;
        if (!proposed) {
          throw new ApiError({
            status: 409,
            code: 'BATCH_PROPOSAL_NOT_FOUND',
            message: 'No server replacement proposal available',
          });
        }

        if (blockedPhase.proposalId) {
          const approved = await approveBatchProposal({
            proposalId: blockedPhase.proposalId,
            expectedBatchRevisionId: proposed.proposedBatchRevisionId,
            rationale: blockedPhase.rationale.trim(),
          });
          return {
            kind: 'approved_proposal' as const,
            approved,
            previousChange: blockedPhase.change,
          };
        }

        // Read-only preview block without a persisted server proposal yet:
        // re-verify against the server and approve any pending server proposal for that revision.
        const [livePreview, proposalsRes] = await Promise.all([
          previewBatch(proposed.proposedObligationIds),
          fetchBatchProposals(),
        ]);
        if (
          !livePreview.exportable ||
          livePreview.batchRevisionId !== proposed.proposedBatchRevisionId
        ) {
          throw new ApiError({
            status: 409,
            code: 'STALE_BATCH_REVISION',
            message: 'STALE_BATCH_REVISION: replacement preview changed before confirmation',
          });
        }
        const pending = findMatchingPendingProposal(proposalsRes.proposals, {
          batchRevisionId: livePreview.batchRevisionId,
          obligationIds: proposed.proposedObligationIds,
        });
        if (pending) {
          const approved = await approveBatchProposal({
            proposalId: pending.id,
            expectedBatchRevisionId: livePreview.batchRevisionId,
            rationale: blockedPhase.rationale.trim(),
          });
          return {
            kind: 'approved_proposal' as const,
            approved,
            previousChange: blockedPhase.change,
          };
        }
        return {
          kind: 'revalidated_ready' as const,
          snapshot: snapshotFromPreview(livePreview),
        };
      });
      return guarded.skipped ? null : guarded.value;
    },
    onSuccess: (result) => {
      if (!result) return;
      setTransientError(null);
      setInvalidationNotice(null);

      if (result.kind === 'approved_proposal') {
        const nextSnapshot = createApprovedReplacementSnapshot(
          result.approved,
          result.previousChange,
        );
        // Rotate idempotency key for the genuinely new approved revision.
        idempotencyRef.current = rotateIdempotencyKey(nextSnapshot.batchRevisionId);
        setPhaseOverride({
          kind: 'proposal_approved',
          snapshot: nextSnapshot,
          previousChange: result.previousChange,
          approvedProposal: result.approved,
        });
        void queryClient.invalidateQueries({
          predicate: (q) => q.queryKey[0] !== 'batchReview',
        });
        return;
      }

      idempotencyRef.current = rotateIdempotencyKey(result.snapshot.batchRevisionId);
      setPhaseOverride({ kind: 'ready', snapshot: result.snapshot });
    },
    onError: (err) => {
      const notice = classifyBatchInvalidation(err);
      if (notice) {
        invalidateAndRefetch(notice);
        return;
      }
      setTransientError(err);
    },
  });

  const handleConfirmCheckedChange = (checked: boolean) => {
    setPhaseOverride((prev) => {
      const current = prev ?? reviewQuery.data?.phase ?? null;
      if (!current || current.kind !== 'blocked') return prev;
      return { ...current, confirmChecked: checked };
    });
  };

  const handleRationaleChange = (rationale: string) => {
    setPhaseOverride((prev) => {
      const current = prev ?? reviewQuery.data?.phase ?? null;
      if (!current || current.kind !== 'blocked') return prev;
      return { ...current, rationale };
    });
  };

  const handleExport = () => {
    if (!activePhase) return;
    if (activePhase.kind !== 'ready' && activePhase.kind !== 'proposal_approved') return;
    exportMutation.mutate(activePhase.snapshot);
  };

  const handleApproveProposal = () => {
    if (!activePhase || activePhase.kind !== 'blocked') return;
    if (
      !canSubmitProposalApproval({
        confirmChecked: activePhase.confirmChecked,
        rationale: activePhase.rationale,
        isPending: approveMutation.isPending,
        hasProposal: activePhase.change.proposedRevision !== null,
      })
    ) {
      return;
    }
    approveMutation.mutate(activePhase);
  };

  const handleRefresh = () => {
    invalidateAndRefetch(null);
  };

  return (
    <BatchReviewView
      isLoading={reviewQuery.isPending}
      loadError={reviewQuery.isError ? reviewQuery.error : null}
      remaining={reviewQuery.data?.remaining ?? 0}
      phase={activePhase}
      invalidationNotice={effectiveInvalidation}
      transientError={transientError}
      isExportPending={exportMutation.isPending}
      isApprovePending={approveMutation.isPending}
      onClose={onClose}
      onHistory={onHistory}
      onRefresh={handleRefresh}
      onExport={handleExport}
      onConfirmCheckedChange={handleConfirmCheckedChange}
      onRationaleChange={handleRationaleChange}
      onApproveProposal={handleApproveProposal}
      onDiscardProposal={handleRefresh}
    />
  );
}
