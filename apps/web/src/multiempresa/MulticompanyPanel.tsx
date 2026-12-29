import { useCallback, useEffect, useReducer, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Toggle, ToggleGroup } from '@ui-sdk/react/toggle';
import { describeError, formatClp, formatWhen, SOURCE_COPY } from '../copy-es';
import { UiSelect } from '../ui/controls';
import {
  INITIAL_APPROVAL_FLOW_STATE,
  canOpenApprovalPreview,
  consumeMidFlowSwitchNotice,
  makeEntityKey,
  markMidFlowEntityKey,
  reduceApprovalFlow,
  resolveLocalConfirmationGuidance,
} from './approval-flow-state';
import { LocalApprovalFlow, LocalConfirmationGuidanceBox } from './LocalApprovalFlow';
import {
  createRoutineTemplateApi,
  fetchEntityInvitations,
  fetchMobileSummary,
  fetchMulticompanyPortfolio,
  fetchRoutineTemplates,
  previewExternalNoticeApi,
  previewLocalApprovalApi,
  replicateRoutineTemplateApi,
  revokeEntityInvitationApi,
  type ExternalNotice,
  type MulticompanySortMode,
  type ReplicateTemplateResponse,
} from './multicompany-api';

const ROLE_LABELS: Record<string, string> = {
  owner: 'Dueño / Aprobador',
  admin: 'Administrador / Aprobador',
  cfo: 'CFO / Aprobador',
  controller: 'Contralor / Aprobador',
  analyst: 'Revisor (sin aprobación)',
  document_contributor: 'Aporte de documentos',
  viewer: 'Solo lectura',
};

const CAPABILITY_LABELS: Record<string, string> = {
  read: 'Lectura',
  contribute_documents: 'Aporte de documentos',
  review: 'Revisión',
  approve: 'Aprobación local',
};

const SORT_OPTIONS: ReadonlyArray<{ id: MulticompanySortMode; label: string }> = [
  { id: 'urgency', label: 'Urgencia' },
  { id: 'responsible', label: 'Responsable' },
  { id: 'validity', label: 'Vigencia' },
];

export interface MulticompanyPanelProps {
  readonly canManageInvitations: boolean;
  readonly canReviewTemplates: boolean;
  readonly onSwitchEntity: (target: { tenantId: string; legalEntityId: string }) => void;
  readonly onInspectObligation: (obligationId: string) => void;
}

const MOBILE_PAGE_SIZE = 50;

export function MulticompanyPanel({
  canManageInvitations,
  canReviewTemplates,
  onSwitchEntity,
  onInspectObligation,
}: MulticompanyPanelProps) {
  const queryClient = useQueryClient();
  const [sortMode, setSortMode] = useState<MulticompanySortMode>('urgency');
  const [offset, setOffset] = useState(0);
  const [lastSeenRevision, setLastSeenRevision] = useState<string | null>(null);
  const [targetEntityKey, setTargetEntityKey] = useState<string>('');
  const [templateKeyInput, setTemplateKeyInput] = useState('rutina-semanal-pagos');
  const [templateNameInput, setTemplateNameInput] = useState('Rutina semanal de control previo');
  const [lastReplication, setLastReplication] = useState<ReplicateTemplateResponse | null>(null);
  const [lastNotice, setLastNotice] = useState<ExternalNotice | null>(null);
  const [approvalState, dispatchApproval] = useReducer(
    reduceApprovalFlow,
    INITIAL_APPROVAL_FLOW_STATE,
  );

  const portfolioQuery = useQuery({
    queryKey: ['multicompany', 'portfolio'],
    queryFn: fetchMulticompanyPortfolio,
    retry: false,
  });

  const summaryQuery = useQuery({
    queryKey: ['multicompany', 'mobile-summary', sortMode, offset, lastSeenRevision],
    queryFn: () =>
      fetchMobileSummary(sortMode, {
        previousRevisionId: lastSeenRevision,
        limit: MOBILE_PAGE_SIZE,
        offset,
      }),
    retry: false,
  });

  const templatesQuery = useQuery({
    queryKey: ['multicompany', 'templates'],
    queryFn: fetchRoutineTemplates,
    retry: false,
  });

  const invitationsQuery = useQuery({
    queryKey: ['multicompany', 'invitations'],
    queryFn: fetchEntityInvitations,
    enabled: canManageInvitations,
    retry: false,
  });

  const createTemplateMutation = useMutation({
    mutationFn: () =>
      createRoutineTemplateApi({
        templateKey: templateKeyInput.trim(),
        name: templateNameInput.trim(),
        description:
          'Definición declarativa de rutina semanal sin datos, expedientes, credenciales ni permisos.',
        scheduleCadence: 'weekly',
        requiredSources: ['sii_rcv', 'sii_rpetc', 'bank_feed'],
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['multicompany', 'templates'] });
    },
  });

  const replicateMutation = useMutation({
    mutationFn: (args: {
      templateKey: string;
      targetTenantId: string;
      targetLegalEntityId: string;
    }) => replicateRoutineTemplateApi(args),
    onSuccess: (res) => {
      setLastReplication(res);
    },
  });

  const noticeMutation = useMutation({
    mutationFn: () =>
      previewExternalNoticeApi({
        eventCategory: summary?.syncStatus.deviceState === 'device_offline'
          ? 'sync_offline'
          : summary?.syncStatus.isStale
            ? 'evidence_expired'
            : 'pending_review',
        urgency: (summary?.totals.criticalCount ?? 0) > 0 ? 'critical' : 'high',
      }),
    onSuccess: (res) => {
      setLastNotice(res.notice);
    },
  });

  const revokeMutation = useMutation({
    mutationFn: (invitationId: string) =>
      revokeEntityInvitationApi({
        invitationId,
        reasonCode: 'REVOKED_DURING_REVIEW_UI',
        mode: 'revoked',
      }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['multicompany', 'invitations'] });
      void queryClient.invalidateQueries({ queryKey: ['multicompany', 'portfolio'] });
    },
  });

  const summary = summaryQuery.data;
  const portfolio = portfolioQuery.data;
  const otherEntities = (portfolio?.entities ?? []).filter((e) => !e.isActive);
  const activeEntityKey = summary
    ? makeEntityKey(summary.entityScope.tenantId, summary.entityScope.legalEntityId)
    : '';
  const canApproveInActiveEntity = Boolean(
    summary?.entityScope.capabilities.includes('approve'),
  );

  useEffect(() => {
    if (!summary) return;
    const switchNotice = consumeMidFlowSwitchNotice(activeEntityKey);
    if (switchNotice) {
      dispatchApproval({
        type: 'INVALIDATE',
        reason: switchNotice.reason,
        messageEs: switchNotice.messageEs,
      });
      return;
    }
    dispatchApproval({ type: 'SYNC_WITH_SUMMARY', summary });
  }, [summary, activeEntityKey]);

  useEffect(() => {
    if (!summary) return;
    const isMidFlow =
      approvalState.stage === 'loading_preview' ||
      approvalState.stage === 'preview' ||
      approvalState.stage === 'reauth' ||
      approvalState.stage === 'confirm';
    if (isMidFlow) {
      markMidFlowEntityKey(approvalState.entityKey);
    } else if (approvalState.invalidationNotice?.reason !== 'ENTITY_SWITCHED') {
      markMidFlowEntityKey(null);
    }
  }, [summary, approvalState.stage, approvalState.entityKey, approvalState.invalidationNotice?.reason]);

  const canOpenPreview = canOpenApprovalPreview(approvalState);

  const handleOpenApprovalPreview = useCallback(
    async (itemRef: string, obligationId: string) => {
      if (!activeEntityKey || !canOpenPreview) return;
      dispatchApproval({
        type: 'OPEN_PREVIEW',
        entityKey: activeEntityKey,
        itemRef,
        obligationId,
      });
      try {
        const preview = await previewLocalApprovalApi({ obligationId });
        dispatchApproval({
          type: 'PREVIEW_LOADED',
          entityKey: activeEntityKey,
          obligationId,
          preview,
        });
      } catch (err) {
        dispatchApproval({
          type: 'PREVIEW_FAILED',
          messageEs: `No se pudo cargar la vista previa de aprobación: ${describeError(err)}`,
        });
      }
    },
    [activeEntityKey, canOpenPreview],
  );

  const handleSwitchEntityWithCleanup = useCallback(
    (target: { tenantId: string; legalEntityId: string }) => {
      if (approvalState.stage === 'receipt') {
        dispatchApproval({ type: 'CLOSE_RECEIPT' });
      } else if (approvalState.stage !== 'idle') {
        dispatchApproval({
          type: 'INVALIDATE',
          reason: 'ENTITY_SWITCHED',
          messageEs:
            'Cambiaste de empresa/RUT. Se limpió todo el estado transitorio de reautenticación y confirmación; revisa la empresa activa antes de confirmar.',
        });
      }
      onSwitchEntity(target);
    },
    [approvalState.stage, onSwitchEntity],
  );

  const handleRefreshMulticompany = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['multicompany'] });
  }, [queryClient]);

  if (summaryQuery.isError) {
    return (
      <div className="page">
        <section className="card mc-error-card" role="alert" data-testid="multicompany-access-denied">
          <h1 className="page-title">Acceso restringido o revocado para este RUT</h1>
          <p className="error-text">{describeError(summaryQuery.error)}</p>
          <p className="muted-text">
            No se entrega información posterior de entidades sin invitación vigente.
          </p>
          <button
            type="button"
            className="btn"
            onClick={() => void queryClient.invalidateQueries({ queryKey: ['session'] })}
          >
            Actualizar cartera vigente
          </button>
        </section>
      </div>
    );
  }

  return (
    <div className="page mc-page">
      <section className="card mc-active-banner" aria-label="Contexto de RUT activo">
        <div className="mc-banner-head">
          <div>
            <span className="cotejo-env-pill">Aislamiento estricto por RUT</span>
            <h1 className="page-title">Bandeja multiempresa y resumen móvil</h1>
            {summary && (
              <p className="mc-entity-identity" data-testid="mc-active-entity">
                <strong>{summary.entityScope.legalName}</strong> · RUT{' '}
                <code className="mono">{summary.entityScope.entityRut}</code>
                {summary.entityScope.firmName ? ` · Estudio: ${summary.entityScope.firmName}` : ''}
              </p>
            )}
          </div>
          {summary && (
            <div className="mc-role-box" data-testid="mc-active-role">
              <span className="guia-chip guia-chip-neutral">
                Rol: {ROLE_LABELS[summary.entityScope.activeRole] ?? summary.entityScope.activeRole}
              </span>
              <div className="mc-cap-row">
                {summary.entityScope.capabilities.map((cap) => (
                  <span key={cap} className="guia-chip guia-chip-ok">
                    {CAPABILITY_LABELS[cap] ?? cap}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>
        <p className="muted-text">
          Cada consulta, resumen y cola opera sobre un único RUT bajo FORCE RLS. Las cabeceras de
          entidad esperada impiden confusión entre pestañas.
        </p>
      </section>

      <section className="card" aria-label="Cartera de empresas autorizadas">
        <h2 className="section-title">
          Empresas vigentes en tu cartera ({portfolio?.count ?? 0})
        </h2>
        <p className="muted-text">
          Solo aparecen entidades con invitación o membresía activa. Las filas de un RUT nunca se
          mezclan con las de otro.
        </p>
        {portfolioQuery.isLoading && <p className="muted-text">Cargando cartera aislada…</p>}
        <div className="mc-portfolio-grid" data-testid="mc-portfolio-list">
          {(portfolio?.entities ?? []).map((ent) => (
            <article
              key={`${ent.tenantId}:${ent.legalEntityId}`}
              className={`mc-portfolio-card ${ent.isActive ? 'mc-portfolio-card-active' : ''}`}
              data-testid={`portfolio-rut-${ent.entityRut ?? ent.legalEntityId}`}
            >
              <div className="mc-portfolio-top">
                <strong>{ent.legalName}</strong>
                <span className="mono">{ent.entityRut ?? 'Sin RUT'}</span>
              </div>
              <p className="muted-text">
                {ROLE_LABELS[ent.role] ?? ent.role}
                {ent.firmName ? ` · ${ent.firmName}` : ''}
              </p>
              <div className="mc-chip-row">
                <span className={`guia-chip ${ent.isStale ? 'guia-chip-warn' : 'guia-chip-ok'}`}>
                  {ent.deviceState === 'device_offline'
                    ? 'Equipo apagado'
                    : ent.isStale
                      ? 'Obsoleto / falta corte'
                      : 'Al día'}
                </span>
                <span className="guia-chip guia-chip-neutral">
                  Pendientes: {ent.pendingCount}
                </span>
              </div>
              {ent.isActive ? (
                <span className="mc-active-tag">Empresa activa en vista</span>
              ) : (
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() =>
                    handleSwitchEntityWithCleanup({
                      tenantId: ent.tenantId,
                      legalEntityId: ent.legalEntityId,
                    })
                  }
                >
                  Cambiar a este RUT
                </button>
              )}
            </article>
          ))}
        </div>
      </section>

      {summary && (
        <>
          <section className="card" aria-label="Estado de sincronización, cobertura y vigencia">
            <div className="mc-section-head">
              <h2 className="section-title">Sincronización, cobertura y cambios</h2>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => setLastSeenRevision(summary.changesSinceLastReview.currentRevisionId)}
              >
                Marcar versión actual como revisada
              </button>
            </div>

            <div className="mc-status-grid" data-testid="mc-sync-status">
              <div className="mc-stat-box">
                <span className="muted-text">Última sincronización</span>
                <strong>
                  {summary.syncStatus.lastSyncAt
                    ? formatWhen(summary.syncStatus.lastSyncAt)
                    : 'Sin sincronización registrada'}
                </strong>
              </div>
              <div className="mc-stat-box">
                <span className="muted-text">Condición del equipo</span>
                <strong data-testid="mc-device-state">
                  {summary.syncStatus.deviceState === 'device_offline'
                    ? 'Equipo local apagado'
                    : summary.syncStatus.deviceState === 'online'
                      ? 'Equipo en línea'
                      : 'Conector apagado (solo archivos)'}
                </strong>
              </div>
              <div className="mc-stat-box">
                <span className="muted-text">Vigencia del resumen</span>
                <strong data-testid="mc-stale-state">
                  {summary.syncStatus.isStale ? 'Estado obsoleto' : 'Vigente'}
                </strong>
              </div>
            </div>

            {summary.syncStatus.deviceOfflineWarning && (
              <p className="guia-missing-hint" role="status">
                {summary.syncStatus.deviceOfflineWarning}
              </p>
            )}

            <div className="mc-chip-row" aria-label="Cobertura por fuente">
              {summary.syncStatus.coverage.map((cov) => (
                <span
                  key={cov.source}
                  className={`guia-chip ${cov.fresh ? 'guia-chip-ok' : 'guia-chip-danger'}`}
                >
                  {SOURCE_COPY[cov.source]}: {cov.status}
                  {cov.validUntil ? ` (hasta ${formatWhen(cov.validUntil)})` : ''}
                </span>
              ))}
            </div>

            <div className="guia-diff-box" data-testid="mc-changes-box">
              <h3 className="guia-diff-title">Qué cambió desde tu última revisión</h3>
              <p>{summary.changesSinceLastReview.summaryEs}</p>
              <p className="muted-text mono">
                Versión actual: {summary.changesSinceLastReview.currentRevisionId.slice(0, 18)}…
              </p>
            </div>
          </section>

          <section className="card" aria-label="Pendientes ordenados del RUT activo">
            <div className="mc-section-head">
              <div>
                <h2 className="section-title">
                  Pendientes de {summary.entityScope.legalName} ({summary.totals.totalPendingCount})
                </h2>
                {(summary.pagination.hasMore || summary.pagination.offset > 0) && (
                  <p className="muted-text" data-testid="mc-pagination-status">
                    Mostrando {summary.pagination.offset + 1}–
                    {summary.pagination.offset + summary.pagination.returnedCount} de{' '}
                    {summary.pagination.totalPendingCount} pendientes ordenados.
                  </p>
                )}
                <p className="muted-text">
                  {summary.totals.amountsRedacted
                    ? 'Detalle acotado por tu invitación: montos, proveedor y folio permanecen ocultos.'
                    : `Bloqueado: ${formatClp(summary.totals.blockedClp ?? 0)} · Incierto: ${formatClp(summary.totals.uncertainClp ?? 0)} · Verificado: ${formatClp(summary.totals.verifiedReadyClp ?? 0)}`}
                </p>
              </div>
              <ToggleGroup<MulticompanySortMode>
                className="guia-btn-row"
                aria-label="Ordenar pendientes"
                value={[sortMode]}
                deselectable={false}
                onValueChange={(next) => {
                  if (next[0]) {
                    setSortMode(next[0]);
                    setOffset(0);
                  }
                }}
              >
                {SORT_OPTIONS.map((opt) => (
                  <Toggle
                    key={opt.id}
                    value={opt.id}
                    className={`btn btn-sm ${sortMode === opt.id ? 'btn-primary' : ''}`}
                  >
                    {opt.label}
                  </Toggle>
                ))}
              </ToggleGroup>
            </div>

            {approvalState.invalidationNotice && (
              <div
                className="mc-approval-banner mc-approval-banner-warn"
                role="alert"
                data-testid="mc-approval-invalidated"
                data-reason={approvalState.invalidationNotice.reason}
                style={{ marginBottom: '0.75rem' }}
              >
                {approvalState.invalidationNotice.messageEs}
              </div>
            )}

            {approvalState.stage === 'receipt' && (
              <div data-testid="mc-approval-receipt-container" style={{ marginBottom: '0.75rem' }}>
                <LocalApprovalFlow
                  state={approvalState}
                  activeEntityKey={activeEntityKey}
                  deviceState={summary.syncStatus.deviceState}
                  dispatch={dispatchApproval}
                  onApprovalConfirmed={handleRefreshMulticompany}
                  onRefreshRequired={handleRefreshMulticompany}
                />
              </div>
            )}

            {summary.items.length === 0 ? (
              <p className="muted-text">No hay pendientes abiertos para este RUT.</p>
            ) : (
              <div className="mc-items-list" data-testid="mc-pending-items">
                {summary.items.map((item) => {
                  const localGuidance = resolveLocalConfirmationGuidance({
                    entityName: summary.entityScope.legalName,
                    entityRut: summary.entityScope.entityRut,
                    deviceState: summary.syncStatus.deviceState,
                    canApproveByRole: canApproveInActiveEntity,
                    item,
                  });
                  const canStartLocalCircuit =
                    item.confirmationCircuit.canConfirm &&
                    Boolean(item.obligationId) &&
                    localGuidance === null;
                  const isFlowTarget =
                    approvalState.stage !== 'idle' &&
                    approvalState.stage !== 'receipt' &&
                    approvalState.itemRef === item.itemRef;

                  return (
                    <article
                      key={item.itemRef}
                      className={`guia-card ${
                        item.light === 'rojo'
                          ? 'guia-card-blocked'
                          : item.light === 'amarillo'
                            ? 'guia-card-uncertain'
                            : 'guia-card-verified'
                      }`}
                      data-testid={`mc-item-${item.folio ?? item.itemRef}`}
                    >
                      <div className="guia-card-top">
                        <div>
                          <span className="guia-bucket-pill">
                            Urgencia: {item.urgency.toUpperCase()} · {item.statusLabel}
                          </span>
                          <h3 className="guia-folio-title">
                            {item.folio
                              ? `Factura ${item.folio}`
                              : `Referencia opaca ${item.itemRef}`}
                          </h3>
                          <p className="muted-text">
                            {item.supplierName
                              ? `${item.supplierName} (${item.supplierRut ?? ''})`
                              : 'Proveedor restringido por alcance móvil'}
                          </p>
                        </div>
                        <div className="guia-amount-col">
                          <strong className="guia-amount tabular">
                            {item.amountClp !== null
                              ? formatClp(item.amountClp)
                              : 'Monto oculto'}
                          </strong>
                          <span className="muted-text">Responsable: {item.responsibleRole}</span>
                        </div>
                      </div>

                      <p className="muted-text">
                        Vigencia:{' '}
                        {item.isExpired
                          ? 'Vencida'
                          : item.validUntil
                            ? formatWhen(item.validUntil)
                            : 'Sin vigencia confirmada'}
                        {' · '}Siguiente paso: {item.nextStep}
                      </p>

                      <div className="mc-item-actions">
                        {item.obligationId && (
                          <button
                            type="button"
                            className="btn btn-sm"
                            onClick={() => onInspectObligation(item.obligationId!)}
                          >
                            Ver auditoría
                          </button>
                        )}
                        {canStartLocalCircuit ? (
                          <button
                            type="button"
                            className="btn btn-sm btn-success"
                            disabled={!canOpenPreview}
                            data-testid={`mc-open-approval-preview-${item.folio ?? item.itemRef}`}
                            onClick={() =>
                              void handleOpenApprovalPreview(item.itemRef, item.obligationId!)
                            }
                          >
                            Revisar y aprobar versión
                          </button>
                        ) : (
                          <span className="muted-text" data-testid="mc-confirmation-blocked-reason">
                            Confirmación bloqueada:{' '}
                            {item.confirmationCircuit.blockedReason ?? 'LOCAL_CONFIRMATION_REQUIRED'}
                          </span>
                        )}
                      </div>

                      {localGuidance && <LocalConfirmationGuidanceBox guidance={localGuidance} />}

                      {isFlowTarget && (
                        <LocalApprovalFlow
                          state={approvalState}
                          activeEntityKey={activeEntityKey}
                          deviceState={summary.syncStatus.deviceState}
                          dispatch={dispatchApproval}
                          onApprovalConfirmed={handleRefreshMulticompany}
                          onRefreshRequired={handleRefreshMulticompany}
                        />
                      )}
                    </article>
                  );
                })}
              </div>
            )}

            {(summary.pagination.offset > 0 || summary.pagination.hasMore) && (
              <div
                className="mc-item-actions"
                style={{ marginTop: '0.75rem' }}
                data-testid="mc-pagination-controls"
              >
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={summary.pagination.offset === 0}
                  onClick={() => setOffset(Math.max(0, summary.pagination.offset - MOBILE_PAGE_SIZE))}
                >
                  Página anterior
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={!summary.pagination.hasMore}
                  onClick={() => setOffset(summary.pagination.offset + MOBILE_PAGE_SIZE)}
                >
                  Siguiente página
                </button>
              </div>
            )}
          </section>
        </>
      )}

      {canReviewTemplates && (
        <section className="card" aria-label="Replicación de plantillas de rutina sin datos">
          <h2 className="section-title">Plantillas de rutina (solo definiciones, cero datos)</h2>
          <p className="muted-text">
            Replica la definición de una rutina en otro RUT autorizado sin arrastrar expedientes,
            credenciales ni permisos.
          </p>

          <form
            className="mc-template-form"
            onSubmit={(e) => {
              e.preventDefault();
              createTemplateMutation.mutate();
            }}
          >
            <input
              type="text"
              className="input"
              aria-label="Clave de plantilla"
              value={templateKeyInput}
              onChange={(e) => setTemplateKeyInput(e.target.value)}
              required
            />
            <input
              type="text"
              className="input"
              aria-label="Nombre de plantilla"
              value={templateNameInput}
              onChange={(e) => setTemplateNameInput(e.target.value)}
              required
            />
            <button
              type="submit"
              className="btn btn-sm"
              disabled={createTemplateMutation.isPending}
            >
              Guardar plantilla en este RUT
            </button>
          </form>
          {createTemplateMutation.isError && (
            <p className="error-text" role="alert">
              {describeError(createTemplateMutation.error)}
            </p>
          )}

          <div className="mc-template-list" data-testid="mc-templates-list">
            {(templatesQuery.data?.templates ?? []).map((tpl) => (
              <div key={tpl.id} className="mc-template-row">
                <div>
                  <strong>{tpl.name}</strong>{' '}
                  <code className="mono">
                    {tpl.templateKey} v{tpl.version}
                  </code>
                  {tpl.replicatedFromTemplateKey && (
                    <span className="guia-chip guia-chip-neutral">
                      Replicada desde {tpl.replicatedFromTemplateKey}
                    </span>
                  )}
                </div>
                {otherEntities.length > 0 && (
                  <div className="mc-replicate-controls">
                    <UiSelect
                      compact
                      ariaLabel={`Destino para replicar ${tpl.templateKey}`}
                      value={
                        targetEntityKey ||
                        `${otherEntities[0]!.tenantId}:${otherEntities[0]!.legalEntityId}`
                      }
                      onValueChange={setTargetEntityKey}
                      options={otherEntities.map((e) => ({
                        value: `${e.tenantId}:${e.legalEntityId}`,
                        label: `${e.legalName} (${e.entityRut ?? ''})`,
                      }))}
                    />
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={replicateMutation.isPending}
                      onClick={() => {
                        const chosenKey =
                          targetEntityKey ||
                          `${otherEntities[0]!.tenantId}:${otherEntities[0]!.legalEntityId}`;
                        const [targetTenantId, targetLegalEntityId] = chosenKey.split(':');
                        if (targetTenantId && targetLegalEntityId) {
                          replicateMutation.mutate({
                            templateKey: tpl.templateKey,
                            targetTenantId,
                            targetLegalEntityId,
                          });
                        }
                      }}
                    >
                      Replicar sin datos
                    </button>
                  </div>
                )}
              </div>
            ))}
          </div>

          {lastReplication && (
            <p className="guia-ok-hint" role="status" data-testid="mc-replication-result">
              Plantilla <code className="mono">{lastReplication.template.templateKey}</code>{' '}
              replicada · Expedientes copiados: {lastReplication.copiedDossiers} · Credenciales:{' '}
              {lastReplication.copiedCredentials} · Permisos: {lastReplication.copiedPermissions}.
            </p>
          )}
          {replicateMutation.isError && (
            <p className="error-text" role="alert">
              {describeError(replicateMutation.error)}
            </p>
          )}
        </section>
      )}

      {canReviewTemplates && (
        <section className="card" aria-label="Aviso externo sin fuga de datos sensibles">
          <div className="mc-section-head">
            <div>
              <h2 className="section-title">Proyección de aviso externo (cero fugas)</h2>
              <p className="muted-text">
                Dirige a la sesión autenticada sin revelar montos, RUT, beneficiarios ni enlaces
                reutilizables con autoridad.
              </p>
            </div>
            <button
              type="button"
              className="btn btn-sm"
              disabled={noticeMutation.isPending}
              onClick={() => noticeMutation.mutate()}
            >
              Generar aviso externo seguro
            </button>
          </div>
          {lastNotice && (
            <div className="mc-notice-preview" data-testid="mc-external-notice-preview">
              <p>
                <strong>Mensaje:</strong> {lastNotice.messageEs}
              </p>
              <p className="mono">
                Enlace autenticado: {lastNotice.authenticatedEntryUrl} · Token de autoridad:{' '}
                {String(lastNotice.containsAuthorityToken)}
              </p>
            </div>
          )}
        </section>
      )}

      {canManageInvitations && (
        <section className="card" aria-label="Invitaciones por empresa y auditoría reservada">
          <h2 className="section-title">
            Invitaciones de este RUT ({invitationsQuery.data?.count ?? 0})
          </h2>
          <p className="muted-text">
            Revocar o quitar una empresa detiene entregas posteriores al estudio, manteniendo la
            auditoría reservada para sus responsables.
          </p>
          <div className="mc-invitations-list" data-testid="mc-invitations-list">
            {(invitationsQuery.data?.invitations ?? []).map((inv) => (
              <div
                key={inv.id}
                className="mc-template-row"
                data-testid={`invitation-${inv.inviteeEmail}`}
              >
                <div>
                  <strong>{inv.inviteeEmail}</strong> ({inv.firmName}) ·{' '}
                  <span>{ROLE_LABELS[inv.role] ?? inv.role}</span> · Estado:{' '}
                  <strong className="mono">{inv.status}</strong>
                </div>
                {inv.status === 'active' && (
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    disabled={revokeMutation.isPending}
                    onClick={() => revokeMutation.mutate(inv.id)}
                  >
                    Revocar invitación
                  </button>
                )}
              </div>
            ))}
          </div>
          {(invitationsQuery.data?.auditTrail.length ?? 0) > 0 && (
            <p className="muted-text" data-testid="mc-audit-trail-count">
              Eventos inmutables de auditoría reservados a responsables:{' '}
              <strong>{invitationsQuery.data?.auditTrail.length}</strong>
            </p>
          )}
        </section>
      )}
    </div>
  );
}
