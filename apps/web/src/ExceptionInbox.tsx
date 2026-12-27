import React, { useCallback, useEffect, useMemo, useState } from 'react';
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
  fetchSession,
  isUnauthenticatedError,
  matchPoliciesForItem,
  signOut,
  submitHumanDecision,
  switchActiveEntity,
  verifyDraft,
  type AppView,
  type DecisionAction,
  type MatchedPolicySuggestion,
  type QueueItem,
} from './api';
import { ApiKeysPanel } from './ApiKeysPanel';
import { AuditDrawer } from './AuditDrawer';
import { ClaimWindowPanel } from './ClaimWindowPanel';
import { CoveragePill } from './CoveragePill';
import { DuplicatesPanel } from './DuplicatesPanel';
import { PaymentBatchBar } from './PaymentBatchBar';
import { PolicyPanel } from './PolicyPanel';
import { ReconciliationPanel } from './ReconciliationPanel';
import { SignInPanel } from './SignInPanel';
import { SiiIngestPanel } from './SiiIngestPanel';

const columnHelper = createColumnHelper<QueueItem>();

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
  view?: AppView;
  filter: 'exceptions' | 'all';
  draftToken?: string;
  initialAuditId?: string;
  initialAsOf?: string;
  onChangeView?: (next: AppView) => void;
  onChangeFilter: (next: 'exceptions' | 'all') => void;
}

export function ExceptionInbox({
  view = 'inbox',
  filter,
  draftToken,
  initialAuditId,
  initialAsOf,
  onChangeView,
  onChangeFilter,
}: InboxProps) {
  const queryClient = useQueryClient();
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [rationale, setRationale] = useState('');
  const [ingestOpen, setIngestOpen] = useState(false);
  const [auditObligationId, setAuditObligationId] = useState<string | null>(
    initialAuditId ?? null,
  );
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [pendingSuggestion, setPendingSuggestion] =
    useState<PendingPolicyConfirmation | null>(null);
  const [signedOutGate, setSignedOutGate] = useState(false);

  const sessionQuery = useQuery({
    queryKey: ['session'],
    queryFn: fetchSession,
    retry: false,
  });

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

  const draftQuery = useQuery({
    queryKey: ['draft', draftToken],
    queryFn: () => verifyDraft(draftToken!),
    enabled: Boolean(draftToken),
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

  const switchEntityMutation = useMutation({
    mutationFn: (vars: { tenantId: string; legalEntityId: string }) =>
      switchActiveEntity(vars.tenantId, vars.legalEntityId),
    onSuccess: () => {
      setSelectedIds(new Set());
      setAuditObligationId(null);
      setPendingSuggestion(null);
      setSelectedIndex(0);
      void queryClient.invalidateQueries({ queryKey: ['session'] });
      void queryClient.invalidateQueries({ queryKey: ['queue'] });
      void queryClient.invalidateQueries({ queryKey: ['reconciliation'] });
      void queryClient.invalidateQueries({ queryKey: ['duplicates'] });
      void queryClient.invalidateQueries({ queryKey: ['claimWindow'] });
      void queryClient.invalidateQueries({ queryKey: ['policies'] });
      void queryClient.invalidateQueries({ queryKey: ['apiKeys'] });
      void queryClient.invalidateQueries({ queryKey: ['vaultCredentials'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });

  const signOutMutation = useMutation({
    mutationFn: signOut,
    onSuccess: () => {
      setSignedOutGate(true);
      setSelectedIds(new Set());
      setAuditObligationId(null);
      setPendingSuggestion(null);
      queryClient.clear();
    },
  });

  const needsSignIn =
    signedOutGate ||
    (queueQuery.isError && isUnauthenticatedError(queueQuery.error)) ||
    (activePoliciesQuery.isError && isUnauthenticatedError(activePoliciesQuery.error));

  const session = sessionQuery.data ?? null;
  const items = queueQuery.data ?? [];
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
    if (view !== 'inbox' || needsSignIn) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (auditObligationId) return;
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
        setAuditObligationId(selectedItem.obligationId);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [view, needsSignIn, items.length, selectedItem, auditObligationId]);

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
              setAuditObligationId(info.row.original.obligationId);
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
    ],
  );

  const table = useReactTable({
    data: items,
    columns,
    getCoreRowModel: getCoreRowModel(),
  });

  const activeScopeKey = session
    ? `${session.activeScope.tenantId}:${session.activeScope.legalEntityId}`
    : '';

  return (
    <div className="cotejo-shell">
      <header className="cotejo-header">
        <div className="cotejo-brand">
          <div className="cotejo-title-row">
            <h1 className="cotejo-title">Cotejo — Bandeja por Excepción</h1>
            <span className="cotejo-env-pill">Bitemporal · Fail-Closed</span>
          </div>
          <p className="cotejo-subtitle">
            Control financiero continuo sobre DTE y RPETC · Nunca un falso clean sin evidencia
            vigente
          </p>
          {view === 'inbox' && !needsSignIn && (
            <div className="kbd-hints" aria-label="Atajos de teclado">
              <span className="kbd-hint-item">
                <kbd>J</kbd>/<kbd>K</kbd> navegar cola
              </span>
              <span className="kbd-hint-item">
                <kbd>Enter</kbd> abrir auditoría bitemporal
              </span>
              <span className="kbd-hint-item">
                <kbd>Esc</kbd> cerrar panel
              </span>
            </div>
          )}
        </div>

        <div className="header-right-stack">
          {/* Session / Multi-RUT Entity Switcher (gracefully hidden when /api/session is absent) */}
          {session && !needsSignIn && (
            <div className="session-bar" aria-label="Sesión y entidad legal activa">
              {session.memberships.length > 1 ? (
                <label className="entity-switcher">
                  <span className="entity-switcher-label">Entidad (RUT)</span>
                  <select
                    className="select select-compact mono"
                    value={activeScopeKey}
                    disabled={switchEntityMutation.isPending}
                    aria-label="Cambiar entidad legal activa"
                    onChange={(e) => {
                      const chosen = session.memberships.find(
                        (m) => `${m.tenantId}:${m.legalEntityId}` === e.target.value,
                      );
                      if (chosen) {
                        switchEntityMutation.mutate({
                          tenantId: chosen.tenantId,
                          legalEntityId: chosen.legalEntityId,
                        });
                      }
                    }}
                  >
                    {session.memberships.map((m) => (
                      <option
                        key={`${m.tenantId}:${m.legalEntityId}`}
                        value={`${m.tenantId}:${m.legalEntityId}`}
                      >
                        {m.legalName}
                        {m.rut ? ` (${m.rut})` : ''}
                      </option>
                    ))}
                  </select>
                </label>
              ) : (
                <span className="entity-badge mono">
                  {session.activeScope.legalName ?? session.activeScope.legalEntityId}
                  {session.activeScope.rut ? ` · ${session.activeScope.rut}` : ''}
                </span>
              )}

              <span className="session-user-pill mono" title={session.user.name ?? session.user.email}>
                {session.user.email}
              </span>

              <button
                type="button"
                className="btn btn-sm btn-ghost"
                disabled={signOutMutation.isPending}
                onClick={() => signOutMutation.mutate()}
              >
                Salir
              </button>
            </div>
          )}

          {!needsSignIn && (
            <div className="header-controls">
              {onChangeView && (
                <nav className="segmented" aria-label="Vistas principales">
                  <button
                    type="button"
                    className={`btn btn-seg ${view === 'inbox' ? 'active' : ''}`}
                    onClick={() => onChangeView('inbox')}
                  >
                    Bandeja
                  </button>
                  <button
                    type="button"
                    className={`btn btn-seg ${view === 'reconciliation' ? 'active' : ''}`}
                    onClick={() => onChangeView('reconciliation')}
                  >
                    Conciliación
                  </button>
                  <button
                    type="button"
                    className={`btn btn-seg ${view === 'duplicates' ? 'active' : ''}`}
                    onClick={() => onChangeView('duplicates')}
                  >
                    Duplicados
                  </button>
                  <button
                    type="button"
                    className={`btn btn-seg ${view === 'claim-window' ? 'active' : ''}`}
                    onClick={() => onChangeView('claim-window')}
                  >
                    Plazo 8d
                  </button>
                  <button
                    type="button"
                    className={`btn btn-seg ${view === 'policies' ? 'active' : ''}`}
                    onClick={() => onChangeView('policies')}
                  >
                    Políticas
                    {activePolicies.length > 0 && (
                      <span className="tab-count mono">{activePolicies.length}</span>
                    )}
                  </button>
                  <button
                    type="button"
                    className={`btn btn-seg ${view === 'keys' ? 'active' : ''}`}
                    onClick={() => onChangeView('keys')}
                  >
                    Claves MCP
                  </button>
                </nav>
              )}

              {view === 'inbox' && (
                <>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => setIngestOpen((prev) => !prev)}
                    aria-expanded={ingestOpen}
                  >
                    {ingestOpen ? 'Ocultar Ingesta SII' : 'Ingestar SII (RCV / RPETC)'}
                  </button>

                  <div className="segmented" role="group" aria-label="Filtro de bandeja">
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
                  </div>
                </>
              )}
            </div>
          )}
        </div>
      </header>

      {switchEntityMutation.isError && (
        <div className="alert alert-danger" role="alert">
          <div className="alert-head">
            <h3 className="alert-title">No se pudo cambiar de entidad legal</h3>
          </div>
          <p style={{ margin: 0 }}>{(switchEntityMutation.error as Error).message}</p>
        </div>
      )}

      {needsSignIn ? (
        <SignInPanel onSignedIn={() => setSignedOutGate(false)} />
      ) : view === 'reconciliation' ? (
        <>
          <ReconciliationPanel
            {...(onChangeView ? { onBackToInbox: () => onChangeView('inbox') } : {})}
            onInspectObligation={(id) => setAuditObligationId(id)}
          />
          {auditObligationId && (
            <AuditDrawer
              obligationId={auditObligationId}
              {...(initialAsOf && auditObligationId === initialAuditId
                ? { initialAsOf }
                : {})}
              onClose={() => setAuditObligationId(null)}
            />
          )}
        </>
      ) : view === 'duplicates' ? (
        <>
          <DuplicatesPanel
            {...(onChangeView ? { onBackToInbox: () => onChangeView('inbox') } : {})}
            onInspectObligation={(id) => setAuditObligationId(id)}
          />
          {auditObligationId && (
            <AuditDrawer
              obligationId={auditObligationId}
              {...(initialAsOf && auditObligationId === initialAuditId
                ? { initialAsOf }
                : {})}
              onClose={() => setAuditObligationId(null)}
            />
          )}
        </>
      ) : view === 'claim-window' ? (
        <>
          <ClaimWindowPanel
            {...(onChangeView ? { onBackToInbox: () => onChangeView('inbox') } : {})}
            onInspectObligation={(id) => setAuditObligationId(id)}
          />
          {auditObligationId && (
            <AuditDrawer
              obligationId={auditObligationId}
              {...(initialAsOf && auditObligationId === initialAuditId
                ? { initialAsOf }
                : {})}
              onClose={() => setAuditObligationId(null)}
            />
          )}
        </>
      ) : view === 'policies' ? (
        <PolicyPanel
          {...(onChangeView ? { onBackToInbox: () => onChangeView('inbox') } : {})}
        />
      ) : view === 'keys' ? (
        <ApiKeysPanel
          activeEntityName={session?.activeScope.legalName}
          activeEntityRut={session?.activeScope.rut}
          {...(onChangeView ? { onBackToInbox: () => onChangeView('inbox') } : {})}
        />
      ) : (
        <>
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

          {draftQuery.data?.valid && (
            <section className="alert alert-draft" aria-label="Borrador propuesto por agente">
              <div className="alert-head">
                <h3 className="alert-title">
                  Borrador propuesto por agente ({draftQuery.data.draft.agentLabel}) — Requiere
                  firma humana
                </h3>
              </div>
              <p style={{ margin: '0 0 10px' }}>
                Acción sugerida:{' '}
                <code className="mono">{draftQuery.data.draft.proposedAction}</code> · Motivo:{' '}
                {draftQuery.data.draft.rationale}
              </p>
              <button
                type="button"
                className="btn btn-warning"
                disabled={decisionMutation.isPending}
                onClick={() =>
                  decisionMutation.mutate({
                    obligationId: draftQuery.data!.draft.obligationId,
                    expectedAssessmentId: draftQuery.data!.draft.expectedAssessmentId,
                    action: draftQuery.data!.draft.proposedAction,
                    rationale: draftQuery.data!.draft.rationale,
                    idempotencyKey: buildDecisionIdempotencyKey({
                      obligationId: draftQuery.data!.draft.obligationId,
                      expectedAssessmentId: draftQuery.data!.draft.expectedAssessmentId,
                      action: draftQuery.data!.draft.proposedAction,
                    }),
                  })
                }
              >
                Confirmar decisión autenticada
              </button>
            </section>
          )}

          <SiiIngestPanel open={ingestOpen} onToggle={() => setIngestOpen((prev) => !prev)} />

          <PaymentBatchBar
            selectedItems={selectedForBatch}
            onClearSelection={() => setSelectedIds(new Set())}
            onInspectObligation={(id) => setAuditObligationId(id)}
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
                  onClick={() => setAuditObligationId(selectedItem.obligationId)}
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

          {auditObligationId && (
            <AuditDrawer
              obligationId={auditObligationId}
              {...(initialAsOf && auditObligationId === initialAuditId
                ? { initialAsOf }
                : {})}
              onClose={() => setAuditObligationId(null)}
            />
          )}
        </>
      )}
    </div>
  );
}
