import { useEffect, useRef, useState } from 'react';
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { fetchSession } from '../api';
import { downloadText } from '../browser';
import {
  downloadHistoryBatchCsv,
  fetchBatchHistoryAlerts,
  fetchBatchHistoryDetail,
  fetchBatchHistoryList,
  reconcileSupersededBatch,
  type BatchHistoryDetail,
  type PostExportReconciliationOutcome,
} from './batch-history-api';
import {
  buildBatchHistoryCardModel,
  buildBlockedDownloadNotice,
  buildCompanySwitchHistoryNotice,
  buildSupersededDownloadNotice,
  canSubmitReconciliation,
  classifyHistoryError,
  createHistorySingleFlightGuard,
  mergeReconciliationIntoDetail,
  type HistoryNotice,
  type ReconciliationSelection,
} from './batch-history-model';
import {
  BatchHistoryView,
  type BatchCardFeedback,
  type BatchHistoryCardState,
  type BatchReconcileDraft,
} from './BatchHistoryView';
import './batch-history.css';

export { BatchHistoryView };

const FINANCE_ROLES: ReadonlySet<string> = new Set(['owner', 'admin', 'cfo', 'controller']);

const DEFAULT_DRAFT: BatchReconcileDraft = {
  selection: 'still_uncertain',
  rationale: '',
};

export interface BatchHistoryProps {
  /** Optional override for whether the active user may record bank reconciliation. */
  readonly canReconcile?: boolean;
  /** Optional active company scope key; defaults to the authenticated session active scope. */
  readonly entityScopeKey?: string;
}

export function BatchHistory({ canReconcile: canReconcileProp, entityScopeKey }: BatchHistoryProps = {}) {
  const queryClient = useQueryClient();

  const sessionQuery = useQuery({
    queryKey: ['session'],
    queryFn: fetchSession,
    staleTime: Infinity,
    retry: false,
  });

  const activeScope = sessionQuery.data?.activeScope ?? null;
  const derivedScopeKey = activeScope
    ? `${activeScope.tenantId}:${activeScope.legalEntityId}`
    : 'default';
  const scopeKey = entityScopeKey ?? derivedScopeKey;

  const membership = sessionQuery.data?.memberships.find(
    (m) => `${m.tenantId}:${m.legalEntityId}` === derivedScopeKey,
  );
  const canReconcile = canReconcileProp ?? FINANCE_ROLES.has(membership?.role ?? '');

  const [draftsByBatch, setDraftsByBatch] = useState<Record<string, BatchReconcileDraft>>({});
  const [feedbackByBatch, setFeedbackByBatch] = useState<Record<string, BatchCardFeedback>>({});
  const [globalNotice, setGlobalNotice] = useState<HistoryNotice | null>(null);
  const [downloadingBatchId, setDownloadingBatchId] = useState<string | null>(null);
  const [reconcilingBatchId, setReconcilingBatchId] = useState<string | null>(null);

  const prevScopeKeyRef = useRef(scopeKey);
  const downloadGuardRef = useRef(createHistorySingleFlightGuard());
  const reconcileGuardRef = useRef(createHistorySingleFlightGuard());

  // Clear transient forms/feedback when active company changes; each company keeps independent cache keys.
  useEffect(() => {
    if (prevScopeKeyRef.current !== scopeKey) {
      prevScopeKeyRef.current = scopeKey;
      setDraftsByBatch({});
      setFeedbackByBatch({});
      setDownloadingBatchId(null);
      setReconcilingBatchId(null);
      setGlobalNotice(buildCompanySwitchHistoryNotice());
    }
  }, [scopeKey]);

  const batchesQuery = useQuery({
    queryKey: ['batchHistory', scopeKey, 'list'],
    queryFn: () => fetchBatchHistoryList(),
    retry: false,
  });

  const alertsQuery = useQuery({
    queryKey: ['batchHistory', scopeKey, 'alerts'],
    queryFn: () => fetchBatchHistoryAlerts(),
    retry: false,
  });

  const batches = batchesQuery.data?.batches ?? [];

  const detailQueries = useQueries({
    queries: batches.map((batch) => ({
      queryKey: ['batchHistory', scopeKey, 'detail', batch.id] as const,
      queryFn: () => fetchBatchHistoryDetail(batch.id),
      retry: false,
    })),
  });

  const refreshHistory = async () => {
    await queryClient.invalidateQueries({ queryKey: ['batchHistory', scopeKey] });
  };

  const handleGlobalNotice = (notice: HistoryNotice) => {
    setGlobalNotice(notice);
    if (notice.mustRefreshSession) {
      setDraftsByBatch({});
      setFeedbackByBatch({});
      void queryClient.invalidateQueries({ queryKey: ['session'] });
      queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== 'session' });
    } else if (notice.mustRefetchHistory) {
      void refreshHistory();
    }
  };

  const downloadMutation = useMutation({
    mutationFn: async (input: { batchId: string; recordedAt: string }) => {
      const guarded = await downloadGuardRef.current.run(async () => {
        setDownloadingBatchId(input.batchId);
        try {
          return await downloadHistoryBatchCsv(input.batchId, input.recordedAt);
        } finally {
          setDownloadingBatchId(null);
        }
      });
      return guarded.skipped ? null : { batchId: input.batchId, outcome: guarded.value };
    },
    onSuccess: (payload) => {
      if (!payload) return;
      const { outcome } = payload;
      if (outcome.ok) {
        setGlobalNotice(null);
        downloadText(outcome.csv, outcome.filename);
        return;
      }
      if (outcome.kind === 'superseded_reconciliation_required') {
        handleGlobalNotice(buildSupersededDownloadNotice());
        return;
      }
      handleGlobalNotice(buildBlockedDownloadNotice());
    },
    onError: (err) => {
      handleGlobalNotice(classifyHistoryError(err));
    },
  });

  const reconcileMutation = useMutation({
    mutationFn: async (input: {
      batchId: string;
      outcome: PostExportReconciliationOutcome;
      rationale: string;
    }) => {
      const guarded = await reconcileGuardRef.current.run(async () => {
        setReconcilingBatchId(input.batchId);
        try {
          return await reconcileSupersededBatch(input);
        } finally {
          setReconcilingBatchId(null);
        }
      });
      return guarded.skipped ? null : { input, result: guarded.value };
    },
    onSuccess: async (payload) => {
      if (!payload) return;
      const { input, result } = payload;
      setGlobalNotice(null);

      setDraftsByBatch((prev) => {
        const next = { ...prev };
        delete next[input.batchId];
        return next;
      });

      if (result.kind === 'confirmed') {
        queryClient.setQueryData<BatchHistoryDetail | undefined>(
          ['batchHistory', scopeKey, 'detail', input.batchId],
          (prev) => mergeReconciliationIntoDetail(prev, result.updated),
        );
        setFeedbackByBatch((prev) => ({
          ...prev,
          [input.batchId]: {
            tone: 'status',
            messageEs:
              input.outcome === 'settled_at_bank_confirmed'
                ? 'Pago confirmado en el banco registrado. El bloqueo de re-exportación permanece activo para impedir pagos duplicados.'
                : 'Resultado de conciliación bancaria registrado en el historial inmutable.',
          },
        }));
      } else if (result.kind === 'idempotent_already_confirmed') {
        queryClient.setQueryData(
          ['batchHistory', scopeKey, 'detail', input.batchId],
          result.detail,
        );
        setFeedbackByBatch((prev) => ({
          ...prev,
          [input.batchId]: {
            tone: 'status',
            messageEs:
              'La conciliación ya había quedado registrada con el mismo resultado en el servidor (repetición idempotente sin duplicar eventos).',
          },
        }));
      } else {
        queryClient.setQueryData(
          ['batchHistory', scopeKey, 'detail', input.batchId],
          result.detail,
        );
        setFeedbackByBatch((prev) => ({
          ...prev,
          [input.batchId]: {
            tone: 'alert',
            messageEs:
              'El estado de esta nómina ya había cambiado en el servidor antes de tu envío. Actualizamos la vista con el registro vigente.',
          },
        }));
      }

      await queryClient.invalidateQueries({ queryKey: ['batchHistory', scopeKey] });
      void queryClient.invalidateQueries({
        predicate: (q) => q.queryKey[0] !== 'session' && q.queryKey[0] !== 'batchHistory',
      });
    },
    onError: (err, input) => {
      const notice = classifyHistoryError(err);
      if (notice.mustRefreshSession || notice.mustRefetchHistory) {
        handleGlobalNotice(notice);
        return;
      }
      setFeedbackByBatch((prev) => ({
        ...prev,
        [input.batchId]: {
          tone: 'alert',
          messageEs: `${notice.titleEs}: ${notice.detailEs}`,
        },
      }));
    },
  });

  const cards: BatchHistoryCardState[] = batches.map((summary, idx) => {
    const detailQuery = detailQueries[idx];
    const detail = detailQuery?.data ?? null;
    const model = detail ? buildBatchHistoryCardModel(detail) : null;
    return {
      summary,
      isLoading: detailQuery?.isPending ?? true,
      loadError: detailQuery?.isError ? classifyHistoryError(detailQuery.error) : null,
      model,
      draft: draftsByBatch[summary.id] ?? DEFAULT_DRAFT,
      isDownloading: downloadingBatchId === summary.id,
      isReconciling: reconcilingBatchId === summary.id,
      feedback: feedbackByBatch[summary.id] ?? null,
    };
  });

  const handleSelectionChange = (batchId: string, selection: ReconciliationSelection) => {
    setDraftsByBatch((prev) => ({
      ...prev,
      [batchId]: { ...(prev[batchId] ?? DEFAULT_DRAFT), selection },
    }));
  };

  const handleRationaleChange = (batchId: string, rationale: string) => {
    setDraftsByBatch((prev) => ({
      ...prev,
      [batchId]: { ...(prev[batchId] ?? DEFAULT_DRAFT), rationale },
    }));
  };

  const handleSubmitReconcile = (batchId: string) => {
    const card = cards.find((c) => c.summary.id === batchId);
    if (!card?.model) return;
    if (
      !canSubmitReconciliation({
        selection: card.draft.selection,
        rationale: card.draft.rationale,
        canReconcile,
        isPending: reconcilingBatchId === batchId,
        reconciliationRequired: card.model.reconciliationRequired,
      })
    ) {
      return;
    }
    if (card.draft.selection === 'still_uncertain') return;
    reconcileMutation.mutate({
      batchId,
      outcome: card.draft.selection,
      rationale: card.draft.rationale.trim(),
    });
  };

  return (
    <BatchHistoryView
      isListLoading={batchesQuery.isPending}
      listError={batchesQuery.isError ? classifyHistoryError(batchesQuery.error) : null}
      globalNotice={globalNotice}
      alerts={alertsQuery.data?.alerts ?? []}
      cards={cards}
      canReconcile={canReconcile}
      onRefresh={() => {
        setGlobalNotice(null);
        void refreshHistory();
      }}
      onDownloadCsv={(batchId, recordedAt) =>
        downloadMutation.mutate({ batchId, recordedAt })
      }
      onSelectionChange={handleSelectionChange}
      onRationaleChange={handleRationaleChange}
      onSubmitReconcile={handleSubmitReconcile}
    />
  );
}
