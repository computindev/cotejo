import { useId } from 'react';
import { formatClp, formatWhen, invoiceCount } from '../copy-es';
import { Loading } from '../Loading';
import type { BatchAlertRecord, BatchHistorySummary } from './batch-history-api';
import {
  MIN_RECONCILE_RATIONALE_LENGTH,
  RECONCILE_OUTCOME_OPTIONS,
  ZERO_BANK_INSTRUCTIONS_NOTICE_ES,
  canSubmitReconciliation,
  describeReconciliationOutcomeEs,
  type BatchHistoryCardModel,
  type HistoryNotice,
  type ReconciliationSelection,
} from './batch-history-model';

export interface BatchReconcileDraft {
  readonly selection: ReconciliationSelection;
  readonly rationale: string;
}

export interface BatchCardFeedback {
  readonly tone: 'status' | 'alert';
  readonly messageEs: string;
}

export interface BatchHistoryCardState {
  readonly summary: BatchHistorySummary;
  readonly isLoading: boolean;
  readonly loadError: HistoryNotice | null;
  readonly model: BatchHistoryCardModel | null;
  readonly draft: BatchReconcileDraft;
  readonly isDownloading: boolean;
  readonly isReconciling: boolean;
  readonly feedback: BatchCardFeedback | null;
}

export interface BatchHistoryViewProps {
  readonly isListLoading: boolean;
  readonly listError: HistoryNotice | null;
  readonly globalNotice: HistoryNotice | null;
  readonly alerts: readonly BatchAlertRecord[];
  readonly cards: readonly BatchHistoryCardState[];
  readonly canReconcile: boolean;
  readonly onRefresh: () => void;
  readonly onDownloadCsv: (batchId: string, recordedAt: string) => void;
  readonly onSelectionChange: (batchId: string, selection: ReconciliationSelection) => void;
  readonly onRationaleChange: (batchId: string, rationale: string) => void;
  readonly onSubmitReconcile: (batchId: string) => void;
}

function ReconcileForm({
  batchId,
  model,
  draft,
  canReconcile,
  isReconciling,
  onSelectionChange,
  onRationaleChange,
  onSubmitReconcile,
}: {
  readonly batchId: string;
  readonly model: BatchHistoryCardModel;
  readonly draft: BatchReconcileDraft;
  readonly canReconcile: boolean;
  readonly isReconciling: boolean;
  readonly onSelectionChange: (selection: ReconciliationSelection) => void;
  readonly onRationaleChange: (rationale: string) => void;
  readonly onSubmitReconcile: () => void;
}) {
  const rationaleId = useId();
  const groupName = `reconcile-outcome-${batchId}`;
  const canSubmit = canSubmitReconciliation({
    selection: draft.selection,
    rationale: draft.rationale,
    canReconcile,
    isPending: isReconciling,
    reconciliationRequired: model.reconciliationRequired,
  });

  return (
    <section
      className="bh-reconcile-panel"
      aria-label="Registrar conciliación bancaria de nómina superada"
      data-testid={`batch-reconcile-panel-${batchId}`}
    >
      <h3 className="card-title">Registrar resultado de verificación bancaria</h3>
      <p className="muted-text">{model.cannotRecallNoticeEs}</p>

      {!canReconcile ? (
        <p
          className="warning-text"
          role="status"
          data-testid={`batch-reconcile-readonly-${batchId}`}
        >
          Tu rol permite revisar el historial, pero solo una persona autorizada de finanzas puede
          registrar el resultado de conciliación bancaria.
        </p>
      ) : (
        <>
          <fieldset className="bh-outcome-fieldset">
            <legend className="field-label">¿Qué ocurrió con este archivo en el banco?</legend>
            <div className="bh-outcome-list">
              {RECONCILE_OUTCOME_OPTIONS.map((option) => (
                <label key={option.value} className="bh-outcome-option">
                  <input
                    type="radio"
                    name={groupName}
                    value={option.value}
                    checked={draft.selection === option.value}
                    disabled={isReconciling}
                    data-testid={`batch-reconcile-option-${option.value}-${batchId}`}
                    onChange={() => onSelectionChange(option.value)}
                  />
                  <span className="bh-outcome-copy">
                    <strong>{option.labelEs}</strong>
                    <span className="muted-text">{option.descriptionEs}</span>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>

          {draft.selection === 'still_uncertain' ? (
            <div
              className="alert alert-draft"
              role="status"
              data-testid={`batch-reconcile-uncertainty-hold-${batchId}`}
            >
              <strong>Bloqueo mantenido por incertidumbre:</strong> Mientras no confirmes con tu
              banco qué ocurrió con esta nómina, Cotejo mantiene el bloqueo activo y no permite
              destrabar las facturas ni emitir instrucciones bancarias.
            </div>
          ) : (
            <>
              <div className="field">
                <label className="field-label" htmlFor={rationaleId}>
                  Motivo y evidencia de verificación bancaria
                </label>
                <textarea
                  id={rationaleId}
                  className="textarea"
                  rows={2}
                  value={draft.rationale}
                  disabled={isReconciling}
                  data-testid={`batch-reconcile-rationale-${batchId}`}
                  placeholder="Ej.: Verificado en portal bancario y correo de tesorería; el archivo no fue cargado al banco."
                  onChange={(e) => onRationaleChange(e.target.value)}
                />
                {draft.rationale.trim().length > 0 &&
                  draft.rationale.trim().length < MIN_RECONCILE_RATIONALE_LENGTH && (
                    <span className="muted-text">
                      Escribe al menos {MIN_RECONCILE_RATIONALE_LENGTH} caracteres para registrar
                      el motivo.
                    </span>
                  )}
              </div>

              {draft.selection === 'settled_at_bank_confirmed' && (
                <p className="warning-text" data-testid={`batch-reconcile-settled-warn-${batchId}`}>
                  Al confirmar pago ejecutado en el banco, todas las facturas de esta nómina
                  permanecerán bloqueadas contra re-exportación para evitar pagos duplicados.
                </p>
              )}

              <div className="button-row">
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={!canSubmit}
                  data-testid={`batch-reconcile-submit-${batchId}`}
                  onClick={onSubmitReconcile}
                >
                  {isReconciling
                    ? 'Registrando conciliación…'
                    : 'Registrar resultado de conciliación'}
                </button>
              </div>
            </>
          )}
        </>
      )}
    </section>
  );
}

function BatchHistoryCard({
  card,
  canReconcile,
  onDownloadCsv,
  onSelectionChange,
  onRationaleChange,
  onSubmitReconcile,
}: {
  readonly card: BatchHistoryCardState;
  readonly canReconcile: boolean;
  readonly onDownloadCsv: (batchId: string, recordedAt: string) => void;
  readonly onSelectionChange: (batchId: string, selection: ReconciliationSelection) => void;
  readonly onRationaleChange: (batchId: string, rationale: string) => void;
  readonly onSubmitReconcile: (batchId: string) => void;
}) {
  const { summary, isLoading, loadError, model, draft, isDownloading, isReconciling, feedback } =
    card;
  const batchId = summary.id;

  return (
    <li
      className={`card bh-card${model?.statusTone === 'danger' ? ' bh-card-danger' : ''}`}
      data-testid={`batch-card-${batchId}`}
      data-lifecycle-status={model?.lifecycleStatus ?? 'loading'}
    >
      <div className="card-head">
        <div>
          <h2 className="card-title">
            <time dateTime={model?.exportedAt ?? summary.recordedAt} data-testid={`batch-date-${batchId}`}>
              {formatWhen(model?.exportedAt ?? summary.recordedAt)}
            </time>
          </h2>
          <p className="muted-text break-word" data-testid={`batch-actor-${batchId}`}>
            {invoiceCount(summary.rowCount)} · Responsable:{' '}
            <strong>{model?.responsibleActor ?? summary.exportedByEmail}</strong>
          </p>
        </div>
        <div className="bh-head-right">
          <strong className="amount">{formatClp(summary.totalAmountClp)}</strong>
          {model && (
            <span
              className={`status-chip bh-status bh-status-${model.statusTone}`}
              data-testid={`batch-status-${batchId}`}
            >
              {model.statusBadgeEs}
            </span>
          )}
        </div>
      </div>

      {isLoading && <Loading label="Verificando comprobante y estado en el servidor…" rows={2} />}

      {loadError && !isLoading && (
        <div className="alert alert-danger" role="alert" data-testid={`batch-error-${batchId}`}>
          <strong>{loadError.titleEs}</strong>
          <p>{loadError.detailEs}</p>
        </div>
      )}

      {model && (
        <>
          <div className="bh-meta-row">
            <div className="bh-meta-item">
              <span className="muted-text">Versión / Revisión</span>
              <code
                className="mono bh-code"
                data-testid={`batch-version-${batchId}`}
                data-revision-id={model.versionId ?? ''}
              >
                {model.versionLabelEs}
              </code>
            </div>
            {model.receiptId && (
              <div className="bh-meta-item">
                <span className="muted-text">Comprobante del servidor</span>
                <code className="mono bh-code" data-testid={`batch-receipt-id-${batchId}`}>
                  {model.receiptId}
                </code>
              </div>
            )}
          </div>

          <div className="bh-stages-grid" data-testid={`batch-bank-stages-${batchId}`}>
            <div className="bh-stage-box" data-testid={`batch-stage-file-${batchId}`}>
              <span className="muted-text">1. Archivo generado</span>
              <strong>{model.bankStages.generatedFileBadgeEs}</strong>
              <span className="muted-text">{model.bankStages.generatedFileDetailEs}</span>
            </div>
            <div className="bh-stage-box" data-testid={`batch-stage-submission-${batchId}`}>
              <span className="muted-text">2. Envío al banco</span>
              <strong>{model.bankStages.bankSubmissionBadgeEs}</strong>
              <span className="muted-text">{model.bankStages.bankSubmissionDetailEs}</span>
            </div>
            <div className="bh-stage-box" data-testid={`batch-stage-confirmation-${batchId}`}>
              <span className="muted-text">3. Confirmación bancaria</span>
              <strong>{model.bankStages.bankConfirmationBadgeEs}</strong>
              <span className="muted-text">{model.bankStages.bankConfirmationDetailEs}</span>
            </div>
          </div>

          {(model.lifecycleStatus === 'superseded_post_export' ||
            model.reconciliationRequired) && (
            <div
              className="alert alert-danger"
              role="alert"
              data-testid={`batch-cannot-recall-${batchId}`}
            >
              <div className="alert-head">
                <h3 className="alert-title">
                  Cesión detectada después de generar el archivo · Versión superada
                </h3>
              </div>
              <p>{model.cannotRecallNoticeEs}</p>
              {model.affectedItems.length > 0 ? (
                <div data-testid={`batch-affected-items-${batchId}`}>
                  <strong>Facturas afectadas por cesión posterior:</strong>
                  <ul className="plain-list compact-list">
                    {model.affectedItems.map((item) => (
                      <li key={item.obligationId}>
                        <span className="break-word">
                          {item.issuerName ?? item.issuerRut} · Factura {item.folio}
                        </span>
                        <span className="amount">{formatClp(item.netAmountClp)}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : (
                model.affectedObligationCount > 0 && (
                  <p data-testid={`batch-affected-items-${batchId}`}>
                    Documentos afectados reportados por la alerta:{' '}
                    <strong>{invoiceCount(model.affectedObligationCount)}</strong>.
                  </p>
                )
              )}
            </div>
          )}

          {model.lifecycleStatus === 'reconciliation_confirmed' && (
            <div
              className={`alert ${
                model.reconciliationOutcome === 'settled_at_bank_confirmed'
                  ? 'alert-draft'
                  : 'alert-success'
              }`}
              role="status"
              data-testid={`batch-reconciled-summary-${batchId}`}
            >
              <div className="alert-head">
                <h3 className="alert-title">
                  Conciliación registrada:{' '}
                  {model.reconciliationOutcome
                    ? describeReconciliationOutcomeEs(model.reconciliationOutcome)
                    : 'Confirmada'}
                </h3>
              </div>
              <p>
                Registrada por <strong>{model.reconciliationActorId ?? 'tesorería'}</strong>
                {model.reconciliationRecordedAt
                  ? ` el ${formatWhen(model.reconciliationRecordedAt)}`
                  : ''}
                {model.reconciliationReasonEs ? ` · Motivo: ${model.reconciliationReasonEs}` : ''}.
              </p>
              {model.reconciliationOutcome === 'settled_at_bank_confirmed' && (
                <p className="warning-text" data-testid={`batch-settled-hold-${batchId}`}>
                  Bloqueo de re-exportación mantenido: Cotejo impide volver a incluir estas
                  facturas en otra nómina porque el pago fue confirmado en el banco.
                </p>
              )}
            </div>
          )}

          <p className="bh-next-step" data-testid={`batch-next-step-${batchId}`}>
            <strong>Siguiente paso:</strong> {model.nextStepEs}
          </p>

          {feedback && (
            <div
              className={`alert ${feedback.tone === 'alert' ? 'alert-danger' : 'alert-success'}`}
              role={feedback.tone === 'alert' ? 'alert' : 'status'}
              data-testid={`batch-reconcile-feedback-${batchId}`}
            >
              {feedback.messageEs}
            </div>
          )}

          {model.canOperationalDownload ? (
            <div className="button-row">
              <button
                type="button"
                className="btn"
                disabled={isDownloading}
                data-testid={`batch-download-button-${batchId}`}
                onClick={() => onDownloadCsv(batchId, summary.recordedAt)}
              >
                {isDownloading ? 'Verificando controles…' : 'Descargar de nuevo'}
              </button>
            </div>
          ) : (
            <p className="warning-text" data-testid={`batch-download-blocked-${batchId}`}>
              {model.downloadBlockedReasonEs}
            </p>
          )}

          {model.reconciliationRequired && (
            <ReconcileForm
              batchId={batchId}
              model={model}
              draft={draft}
              canReconcile={canReconcile}
              isReconciling={isReconciling}
              onSelectionChange={(sel) => onSelectionChange(batchId, sel)}
              onRationaleChange={(val) => onRationaleChange(batchId, val)}
              onSubmitReconcile={() => onSubmitReconcile(batchId)}
            />
          )}

          {model.timeline.length > 0 && (
            <div className="bh-timeline-box" data-testid={`batch-timeline-${batchId}`}>
              <strong>Historial inmutable de esta versión:</strong>
              <ol className="bh-timeline-list">
                {model.timeline.map((ev) => (
                  <li key={ev.id} data-testid={`batch-timeline-event-${ev.eventType}-${batchId}`}>
                    <span>
                      <strong>{ev.labelEs}</strong> ·{' '}
                      <time dateTime={ev.recordedAt}>{formatWhen(ev.recordedAt)}</time> ·{' '}
                      <span className="muted-text">{ev.actorId}</span>
                    </span>
                    <span className="muted-text break-word">{ev.detailEs}</span>
                  </li>
                ))}
              </ol>
            </div>
          )}

          <ul className="plain-list compact-list" data-testid={`batch-items-${batchId}`}>
            {model.items.map((item) => (
              <li key={item.obligationId}>
                <span className="break-word">
                  {item.issuerName ?? item.issuerRut} · Factura {item.folio}
                </span>
                <span className="amount">{formatClp(item.netAmountClp)}</span>
              </li>
            ))}
          </ul>

          <p className="muted-text break-word" data-testid={`batch-disclaimer-${batchId}`}>
            {model.receiptDisclaimerEs}
          </p>
          <p className="muted-text break-word">
            Huella SHA-256 del archivo: <code className="mono">{summary.csvSha256}</code>
          </p>
        </>
      )}
    </li>
  );
}

/** Pure presentational view for Payment Batch History & Post-Export Reconciliation (#75). */
export function BatchHistoryView({
  isListLoading,
  listError,
  globalNotice,
  alerts,
  cards,
  canReconcile,
  onRefresh,
  onDownloadCsv,
  onSelectionChange,
  onRationaleChange,
  onSubmitReconcile,
}: BatchHistoryViewProps) {
  const reconciledBatchIds = new Set(
    cards
      .filter((c) => c.model !== null && !c.model.reconciliationRequired)
      .map((c) => c.summary.id),
  );
  const activeAlerts = alerts.filter(
    (a) => a.reconciliationRequired && !reconciledBatchIds.has(a.batchId),
  );

  return (
    <div className="page" data-testid="batch-history-page">
      <div className="page-head">
        <div>
          <h1 className="page-title">Nóminas</h1>
          <p className="muted-text">
            Historial inmutable de versiones generadas. El comprobante de archivo generado no
            acredita un pago bancario.
          </p>
        </div>
        <div className="button-row">
          <button
            type="button"
            className="btn"
            disabled={isListLoading}
            data-testid="batch-history-refresh-button"
            onClick={onRefresh}
          >
            Actualizar historial
          </button>
        </div>
      </div>

      {globalNotice && (
        <div className="alert alert-draft" role="alert" data-testid="batch-history-stale-alert">
          <div className="alert-head">
            <h2 className="alert-title">{globalNotice.titleEs}</h2>
          </div>
          <p>{globalNotice.detailEs}</p>
        </div>
      )}

      {activeAlerts.length > 0 && (
        <div className="alert alert-danger" role="alert" data-testid="batch-history-alerts-banner">
          <div className="alert-head">
            <h2 className="alert-title">
              {activeAlerts.length === 1
                ? 'Hay 1 alerta de cesión posterior a la exportación'
                : `Hay ${activeAlerts.length} alertas de cesión posterior a la exportación`}
            </h2>
          </div>
          <p>{ZERO_BANK_INSTRUCTIONS_NOTICE_ES}</p>
        </div>
      )}

      {isListLoading && <Loading label="Cargando el historial de nóminas…" />}

      {listError && !isListLoading && (
        <div className="alert alert-danger" role="alert" data-testid="batch-history-list-error">
          <strong>{listError.titleEs}</strong>
          <p>{listError.detailEs}</p>
        </div>
      )}

      {!isListLoading && !listError && cards.length === 0 && (
        <p className="card" data-testid="batch-history-empty">
          Todavía no hay nóminas. Prepara la primera desde Pagos.
        </p>
      )}

      <ul className="plain-list" data-testid="batch-history-list">
        {cards.map((card) => (
          <BatchHistoryCard
            key={card.summary.id}
            card={card}
            canReconcile={canReconcile}
            onDownloadCsv={onDownloadCsv}
            onSelectionChange={onSelectionChange}
            onRationaleChange={onRationaleChange}
            onSubmitReconcile={onSubmitReconcile}
          />
        ))}
      </ul>
    </div>
  );
}
