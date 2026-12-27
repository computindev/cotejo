import { useCallback, useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  createColumnHelper,
  flexRender,
  getCoreRowModel,
  useReactTable,
} from '@tanstack/react-table';
import {
  buildDecisionIdempotencyKey,
  fetchPolicies,
  fetchQueue,
  isUnauthenticatedError,
  matchPoliciesForItem,
  submitHumanDecision,
  type DecisionAction,
  type MatchedPolicySuggestion,
  type QueueItem,
} from './api';
import { CoveragePill } from './CoveragePill';
import { PaymentBatchBar } from './PaymentBatchBar';
import { SiiIngestPanel } from './SiiIngestPanel';

const columnHelper = createColumnHelper<QueueItem>();

// Stable reference: a new [] per render makes useReactTable re-render forever while loading.
const NO_ITEMS: QueueItem[] = [];

const ACTION_SHORT_LABELS: Record<DecisionAction, string> = {
  approve_for_payment: 'Aprobar pago',
  hold_payment: 'Retener pago',
  redirect_to_cessionaire: 'Redirigir a factoring',
  mark_duplicate: 'Marcar duplicado',
  escalate: 'Escalar',
};

interface PendingPolicyConfirmation {
  obligationId: string;
  folio: string;
  expectedAssessmentId: string;
  suggestion: MatchedPolicySuggestion;
}

export interface InboxProps {
  filter: 'exceptions' | 'all';
  /** Keyboard triage pauses while the audit drawer is open. */
  auditOpen: boolean;
  onInspectObligation: (obligationId: string) => void;
  onChangeFilter: (next: 'exceptions' | 'all') => void;
}

export function ExceptionInbox({
  filter,
  auditOpen,
  onInspectObligation,
  onChangeFilter,
}: InboxProps) {
  const queryClient = useQueryClient();
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [rationale, setRationale] = useState('');
  const [ingestOpen, setIngestOpen] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [pendingSuggestion, setPendingSuggestion] =
    useState<PendingPolicyConfirmation | null>(null);

  const queueQuery = useQuery({
    queryKey: ['queue', filter],
    queryFn: () => fetchQueue(filter),
    retry: false,
  });

  const activePoliciesQuery = useQuery({
    queryKey: ['policies', 'active'],
    queryFn: () => fetchPolicies(false),
    retry: false,
  });

  const decisionMutation = useMutation({
    mutationFn: submitHumanDecision,
    onSuccess: () => {
      setRationale('');
      setPendingSuggestion(null);
      void queryClient.invalidateQueries({ queryKey: ['queue'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });

  const items = queueQuery.data ?? NO_ITEMS;
  const activePolicies = activePoliciesQuery.data ?? [];

  useEffect(() => {
    if (selectedIndex >= items.length && items.length > 0) {
      setSelectedIndex(items.length - 1);
    }
  }, [items.length, selectedIndex]);

  const selectedItem = items[selectedIndex] ?? null;

  // Clear stale pending suggestion if selected row changes to another obligation
  useEffect(() => {
    if (
      pendingSuggestion &&
      selectedItem &&
      pendingSuggestion.obligationId !== selectedItem.obligationId
    ) {
      setPendingSuggestion(null);
    }
  }, [pendingSuggestion, selectedItem]);

  const suggestionsByObligationId = useMemo(() => {
    const map = new Map<string, MatchedPolicySuggestion[]>();
    if (activePolicies.length === 0) return map;
    for (const item of items) {
      const matched = matchPoliciesForItem(item, activePolicies);
      if (matched.length > 0) {
        map.set(item.obligationId, matched);
      }
    }
    return map;
  }, [items, activePolicies]);

  const selectedItemSuggestions = selectedItem
    ? (suggestionsByObligationId.get(selectedItem.obligationId) ?? [])
    : [];

  const handleStagePolicySuggestion = useCallback(
    (item: QueueItem, rowIndex: number, suggestion: MatchedPolicySuggestion) => {
      if (!item.latestAssessment || suggestion.blockedByHardControl) return;
      setSelectedIndex(rowIndex);
      setRationale(`[${suggestion.ruleKey} v${suggestion.version}] ${suggestion.rationale}`);
      setPendingSuggestion({
        obligationId: item.obligationId,
        folio: item.folio,
        expectedAssessmentId: item.latestAssessment.id,
        suggestion,
      });
    },
    [],
  );

  const selectedForBatch = useMemo(
    () => items.filter((item) => selectedIds.has(item.obligationId)),
    [items, selectedIds],
  );

  const allVisibleSelected =
    items.length > 0 && items.every((item) => selectedIds.has(item.obligationId));

  const toggleRowSelection = useCallback((obligationId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(obligationId)) {
        next.delete(obligationId);
      } else {
        next.add(obligationId);
      }
      return next;
    });
  }, []);

  const toggleAllVisible = useCallback(() => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        for (const item of items) {
          next.delete(item.obligationId);
        }
      } else {
        for (const item of items) {
          next.add(item.obligationId);
        }
      }
      return next;
    });
  }, [allVisibleSelected, items]);

  // Keyboard-first triage: J/K navigation, Enter opens Audit Pack Drawer
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (auditOpen) return;
      const target = e.target;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        target instanceof HTMLButtonElement
      ) {
        return;
      }
      if (e.key === 'j' || e.key === 'ArrowDown') {
        e.preventDefault();
        setSelectedIndex((i) => Math.min(i + 1, Math.max(0, items.length - 1)));
      } else if (e.key === 'k' || e.key === 'ArrowUp') {
        e.preventDefault();
        setSelectedIndex((i) => Math.max(i - 1, 0));
      } else if (e.key === 'Enter' && selectedItem) {
        e.preventDefault();
        onInspectObligation(selectedItem.obligationId);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [items.length, selectedItem, auditOpen, onInspectObligation]);

  const metrics = useMemo(() => {
    let exceptions = 0;
    let missing = 0;
    let clean = 0;
    for (const item of items) {
      const r = item.latestAssessment?.result ?? 'missing_evidence';
      if (r === 'exception') exceptions += 1;
      else if (r === 'clean') clean += 1;
      else if (r === 'missing_evidence') missing += 1;
    }
    return { exceptions, missing, clean };
  }, [items]);

  const columns = useMemo(
    () => [
      columnHelper.display({
        id: 'select',
        header: () => (
          <input
            type="checkbox"
            className="checkbox"
            checked={allVisibleSelected}
            onChange={toggleAllVisible}
            aria-label="Seleccionar todas las obligaciones visibles"
          />
        ),
        cell: (info) => {
          const id = info.row.original.obligationId;
          return (
            <input
              type="checkbox"
              className="checkbox"
              checked={selectedIds.has(id)}
              onClick={(e) => e.stopPropagation()}
              onChange={() => toggleRowSelection(id)}
              aria-label={`Seleccionar folio ${info.row.original.folio}`}
            />
          );
        },
      }),
      columnHelper.accessor('issuerRut', {
        header: 'RUT Emisor',
        cell: (info) => <span className="mono">{info.getValue()}</span>,
      }),
      columnHelper.accessor('folio', {
        header: 'Folio',
        cell: (info) => (
          <div className="folio-cell">
            <span className="mono">{info.getValue()}</span>
            {info.row.original.hasDuplicateIngestion && (
              <span
                className="pill-dup"
                title={`Ingestado ${info.row.original.ingestionCount} veces`}
              >
                ×{info.row.original.ingestionCount}
              </span>
            )}
          </div>
        ),
      }),
      columnHelper.accessor('documentType', {
        header: 'Tipo',
        cell: (info) => <span className="mono">{info.getValue().toUpperCase()}</span>,
      }),
      columnHelper.accessor('amountClp', {
        header: 'Monto CLP',
        cell: (info) => (
          <span className="mono">${info.getValue().toLocaleString('es-CL')}</span>
        ),
      }),
      columnHelper.accessor((row) => row.latestAssessment?.result ?? 'missing_evidence', {
        id: 'status',
        header: 'Cobertura / Estado',
        cell: (info) => (
          <CoveragePill
            result={info.getValue()}
            cleanValidUntil={info.row.original.latestAssessment?.cleanValidUntil ?? null}
          />
        ),
      }),
      columnHelper.accessor((row) => row.latestAssessment?.reasonCode ?? 'NO_ASSESSMENT', {
        id: 'reason',
        header: 'Motivo Determinístico',
        cell: (info) => <span className="mono">{info.getValue()}</span>,
      }),
      columnHelper.display({
        id: 'policySuggestion',
        header: 'Sugerencia Política',
        cell: (info) => {
          const item = info.row.original;
          const matched = suggestionsByObligationId.get(item.obligationId);
          if (!matched || matched.length === 0) {
            return <span className="muted-text">—</span>;
          }
          const top = matched[0]!;
          return (
            <div className="policy-inline-cell" onClick={(e) => e.stopPropagation()}>
              <div className="policy-inline-badges">
                <span
                  className={`pill ${
                    top.mode === 'enforce' ? 'pill-policy-enforce' : 'pill-policy-propose'
                  }`}
                >
                  {top.mode}
                </span>
                <span className="mono policy-inline-key" title={top.rationale}>
                  {top.ruleKey}
                </span>
                {matched.length > 1 && (
                  <span className="muted-text mono">+{matched.length - 1}</span>
                )}
              </div>
              <div className="policy-inline-action-row">
                <span className="mono policy-inline-rec">
                  {ACTION_SHORT_LABELS[top.recommendedAction]}
                </span>
                {top.blockedByHardControl ? (
                  <span
                    className="policy-blocked-tag"
                    title="Guardrail cl.rpetc_cession: no se puede aprobar pago sin CLEAN vigente"
                  >
                    Bloqueada (RPETC)
                  </span>
                ) : (
                  <button
                    type="button"
                    className="btn btn-sm btn-policy-apply"
                    disabled={!item.latestAssessment}
                    onClick={() => handleStagePolicySuggestion(item, info.row.index, top)}
                  >
                    Aplicar sugerencia
                  </button>
                )}
              </div>
            </div>
          );
        },
      }),
      columnHelper.accessor('latestDecision', {
        id: 'decision',
        header: 'Decisión Humana',
        cell: (info) => {
          const dec = info.getValue();
          if (!dec) {
            return <span className="muted-text">Sin decisión</span>;
          }
          const isSuperseded = dec.status === 'superseded_by_recheck';
          return (
            <div className="decision-cell">
              <span className="mono">{dec.action}</span>
              <span
                className={`decision-status ${
                  dec.status === 'active' ? 'active' : isSuperseded ? 'superseded' : ''
                }`}
              >
                {dec.status}
              </span>
            </div>
          );
        },
      }),
      columnHelper.display({
        id: 'audit',
        header: 'Auditoría',
        cell: (info) => (
          <button
            type="button"
            className="btn btn-sm"
            onClick={(e) => {
              e.stopPropagation();
              onInspectObligation(info.row.original.obligationId);
            }}
          >
            Auditar
          </button>
        ),
      }),
    ],
    [
      allVisibleSelected,
      selectedIds,
      suggestionsByObligationId,
      toggleAllVisible,
      toggleRowSelection,
      handleStagePolicySuggestion,
      onInspectObligation,
    ],
  );

  const table = useReactTable({
    data: items,
    columns,
    getCoreRowModel: getCoreRowModel(),
  });

  return (
    <>
      <div className="page-head">
        <div>
          <h1 className="page-title">Bandeja por excepción</h1>
          <section className="kbd-hints" aria-label="Atajos de teclado">
            <span className="kbd-hint-item">
              <kbd>J</kbd>/<kbd>K</kbd> navegar cola
            </span>
            <span className="kbd-hint-item">
              <kbd>Enter</kbd> abrir auditoría bitemporal
            </span>
            <span className="kbd-hint-item">
              <kbd>Esc</kbd> cerrar panel
            </span>
          </section>
        </div>
        <div className="header-controls">
          <button
            type="button"
            className="btn"
            onClick={() => setIngestOpen((prev) => !prev)}
            aria-expanded={ingestOpen}
          >
            {ingestOpen ? 'Ocultar Ingesta SII' : 'Ingestar SII (RCV / RPETC)'}
          </button>
          <fieldset className="segmented" aria-label="Filtro de bandeja">
            <button
              type="button"
              className={`btn btn-seg ${filter === 'exceptions' ? 'active' : ''}`}
              onClick={() => onChangeFilter('exceptions')}
            >
              Solo Excepciones y Sin Evidencia
            </button>
            <button
              type="button"
              className={`btn btn-seg ${filter === 'all' ? 'active' : ''}`}
              onClick={() => onChangeFilter('all')}
            >
              Todas ({items.length})
            </button>
          </fieldset>
        </div>
      </div>

      <section className="kpi-strip" aria-label="Resumen de cobertura">
        <div className="kpi-card">
          <span className="kpi-label">Excepciones</span>
          <span className="kpi-value danger">{metrics.exceptions}</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">Sin Evidencia</span>
          <span className="kpi-value warning">{metrics.missing}</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">Clean + TTL</span>
          <span className="kpi-value success">{metrics.clean}</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">En Lote de Pago</span>
          <span className="kpi-value">{selectedForBatch.length}</span>
        </div>
      </section>

      <SiiIngestPanel open={ingestOpen} onToggle={() => setIngestOpen((prev) => !prev)} />

      <PaymentBatchBar
        selectedItems={selectedForBatch}
        onClearSelection={() => setSelectedIds(new Set())}
        onInspectObligation={(id) => onInspectObligation(id)}
      />

      {queueQuery.isLoading && <p className="muted-text">Cargando cola bitemporal…</p>}
      {queueQuery.isError && !isUnauthenticatedError(queueQuery.error) && (
        <p className="error-text" role="alert">
          Error cargando cola: {(queueQuery.error as Error).message}
        </p>
      )}

      <div className="table-wrap">
        <table className="cotejo-table">
          <thead>
            {table.getHeaderGroups().map((hg) => (
              <tr key={hg.id}>
                {hg.headers.map((header) => (
                  <th key={header.id}>
                    {flexRender(header.column.columnDef.header, header.getContext())}
                  </th>
                ))}
              </tr>
            ))}
          </thead>
          <tbody>
            {table.getRowModel().rows.length === 0 && !queueQuery.isLoading ? (
              <tr>
                <td colSpan={columns.length} className="empty-state">
                  No hay obligaciones en esta vista. Puedes ingestar un archivo RCV/RPETC o
                  cambiar el filtro a <strong>Todas</strong>.
                </td>
              </tr>
            ) : (
              table.getRowModel().rows.map((row, idx) => (
                <tr
                  key={row.id}
                  className={idx === selectedIndex ? 'row-focused' : undefined}
                  onClick={() => setSelectedIndex(idx)}
                >
                  {row.getVisibleCells().map((cell) => (
                    <td key={cell.id}>
                      {flexRender(cell.column.columnDef.cell, cell.getContext())}
                    </td>
                  ))}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {selectedItem && selectedItem.latestAssessment && (
        <section className="action-card" aria-label="Acción humana autenticada con CAS">
          <div className="action-card-head">
            <div>
              <h2 className="action-card-title">
                Folio <span className="mono">{selectedItem.folio}</span> (
                <span className="mono">{selectedItem.issuerRut}</span>) — Acción Humana con CAS
              </h2>
              <p className="action-card-summary">{selectedItem.latestAssessment.summary}</p>
            </div>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => onInspectObligation(selectedItem.obligationId)}
            >
              Auditar historial <kbd>Enter</kbd>
            </button>
          </div>

          {selectedItemSuggestions.length > 0 && (
            <div className="policy-suggestions-strip" aria-label="Políticas aplicables al folio">
              <span className="field-label">
                Sugerencias de Políticas Activas ({selectedItemSuggestions.length})
              </span>
              <div className="policy-suggestion-list">
                {selectedItemSuggestions.map((s) => (
                  <div key={`${s.ruleKey}-v${s.version}`} className="policy-suggestion-item">
                    <div className="form-row">
                      <span
                        className={`pill ${
                          s.mode === 'enforce' ? 'pill-policy-enforce' : 'pill-policy-propose'
                        }`}
                      >
                        {s.mode}
                      </span>
                      <strong className="mono">{s.ruleKey}</strong>
                      <span className="muted-text mono">v{s.version}</span>
                      <code className="mono policy-action-code">{s.recommendedAction}</code>
                    </div>
                    <p className="muted-text" style={{ margin: '4px 0 0' }}>
                      {s.rationale}
                    </p>
                    <div className="form-row" style={{ marginTop: 6 }}>
                      {s.blockedByHardControl ? (
                        <span className="policy-blocked-tag">
                          Bloqueada por control protegido cl.rpetc_cession (requiere CLEAN + TTL)
                        </span>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-sm btn-policy-apply"
                          onClick={() =>
                            handleStagePolicySuggestion(selectedItem, selectedIndex, s)
                          }
                        >
                          Preparar sugerencia para confirmación
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {pendingSuggestion &&
            pendingSuggestion.obligationId === selectedItem.obligationId && (
              <div
                className="alert alert-draft policy-confirm-strip"
                role="region"
                aria-label="Confirmación humana explícita de sugerencia de política"
              >
                <div className="alert-head">
                  <h3 className="alert-title">
                    Confirmación humana requerida — Política{' '}
                    <code className="mono">{pendingSuggestion.suggestion.ruleKey}</code> (
                    {pendingSuggestion.suggestion.mode})
                  </h3>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => setPendingSuggestion(null)}
                  >
                    Cancelar
                  </button>
                </div>
                <p style={{ margin: '0 0 10px' }}>
                  Folio <strong className="mono">{pendingSuggestion.folio}</strong> · Acción:{' '}
                  <code className="mono">{pendingSuggestion.suggestion.recommendedAction}</code>{' '}
                  · CAS:{' '}
                  <code className="mono">
                    {pendingSuggestion.expectedAssessmentId.slice(0, 8)}…
                  </code>
                </p>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={decisionMutation.isPending || rationale.trim().length < 3}
                  onClick={() =>
                    decisionMutation.mutate({
                      obligationId: pendingSuggestion.obligationId,
                      expectedAssessmentId: pendingSuggestion.expectedAssessmentId,
                      action: pendingSuggestion.suggestion.recommendedAction,
                      rationale: rationale.trim(),
                      idempotencyKey: buildDecisionIdempotencyKey({
                        obligationId: pendingSuggestion.obligationId,
                        expectedAssessmentId: pendingSuggestion.expectedAssessmentId,
                        action: pendingSuggestion.suggestion.recommendedAction,
                      }),
                    })
                  }
                >
                  {decisionMutation.isPending
                    ? 'Registrando decisión…'
                    : `Confirmar: ${ACTION_SHORT_LABELS[pendingSuggestion.suggestion.recommendedAction]}`}
                </button>
              </div>
            )}

          <div className="action-controls">
            <input
              type="text"
              className="input"
              value={rationale}
              onChange={(e) => setRationale(e.target.value)}
              placeholder="Justificación auditable (mín. 3 caracteres)…"
            />
            {(
              [
                ['approve_for_payment', 'Aprobar pago', 'btn-success'],
                ['hold_payment', 'Retener pago', 'btn-warning'],
                ['redirect_to_cessionaire', 'Redirigir a factoring', 'btn-danger'],
              ] as const
            ).map(([action, label, variant]) => (
              <button
                key={action}
                type="button"
                className={`btn ${variant}`}
                disabled={decisionMutation.isPending || rationale.trim().length < 3}
                onClick={() =>
                  decisionMutation.mutate({
                    obligationId: selectedItem.obligationId,
                    expectedAssessmentId: selectedItem.latestAssessment!.id,
                    action,
                    rationale: rationale.trim(),
                    idempotencyKey: buildDecisionIdempotencyKey({
                      obligationId: selectedItem.obligationId,
                      expectedAssessmentId: selectedItem.latestAssessment!.id,
                      action,
                    }),
                  })
                }
              >
                {label}
              </button>
            ))}
          </div>

          {decisionMutation.isError && (
            <p className="error-text" role="alert">
              {(decisionMutation.error as Error).message}
            </p>
          )}
        </section>
      )}
    </>
  );
}
