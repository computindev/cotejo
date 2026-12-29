import { useId } from 'react';
import { EXPORT_RECEIPT_DISCLAIMER_ES, type BatchRevisionId } from '../api';
import { describeBlockReason, describeError, formatClp, formatWhen, invoiceCount } from '../copy-es';
import { Loading } from '../Loading';
import { UiCheckbox } from '../ui/controls';
import {
  MIN_PROPOSAL_RATIONALE_LENGTH,
  canSubmitProposalApproval,
  type BatchChangeSummary,
  type BatchInvalidationNotice,
  type BatchReviewPhase,
  type BatchRevisionSnapshot,
} from './batch-review-model';

/** The server accepts at most this many invoices per batch. */
export const MAX_BATCH_ITEMS = 500;

export interface BatchReviewViewProps {
  readonly isLoading: boolean;
  readonly loadError: unknown;
  readonly remaining: number;
  readonly phase: BatchReviewPhase | null;
  readonly invalidationNotice: BatchInvalidationNotice | null;
  readonly transientError: unknown;
  readonly isExportPending: boolean;
  readonly isApprovePending: boolean;
  readonly onClose: () => void;
  readonly onHistory: () => void;
  readonly onRefresh: () => void;
  readonly onExport: () => void;
  readonly onConfirmCheckedChange: (checked: boolean) => void;
  readonly onRationaleChange: (rationale: string) => void;
  readonly onApproveProposal: () => void;
  readonly onDiscardProposal: () => void;
}

function RevisionMetaBar({
  revisionId,
  cutoffAt,
}: {
  readonly revisionId: BatchRevisionId;
  readonly cutoffAt: string;
}) {
  return (
    <div className="batch-meta-bar" data-testid="batch-meta-bar">
      <div className="batch-meta-item">
        <span className="muted-text">Revisión vigente</span>
        <code
          className="mono batch-revision-code"
          data-testid="batch-revision-id"
          data-revision-id={revisionId}
          title={revisionId}
        >
          {revisionId}
        </code>
      </div>
      <div className="batch-meta-item">
        <span className="muted-text">Hora de corte</span>
        <time dateTime={cutoffAt} data-testid="batch-cutoff-time">
          {formatWhen(cutoffAt)}
        </time>
      </div>
    </div>
  );
}

function BlockedChangePanel({
  change,
  confirmChecked,
  rationale,
  transientError,
  isApprovePending,
  onConfirmCheckedChange,
  onRationaleChange,
  onApproveProposal,
  onDiscardProposal,
}: {
  readonly change: BatchChangeSummary;
  readonly confirmChecked: boolean;
  readonly rationale: string;
  readonly transientError: unknown;
  readonly isApprovePending: boolean;
  readonly onConfirmCheckedChange: (checked: boolean) => void;
  readonly onRationaleChange: (rationale: string) => void;
  readonly onApproveProposal: () => void;
  readonly onDiscardProposal: () => void;
}) {
  const rationaleId = useId();
  const canApprove = canSubmitProposalApproval({
    confirmChecked,
    rationale,
    isPending: isApprovePending,
    hasProposal: change.proposedRevision !== null,
  });

  return (
    <div className="batch-blocked-stack">
      <div className="alert alert-danger" role="alert" data-testid="batch-blocked-panel">
        <div className="alert-head">
          <h3 className="alert-title">
            Descarga detenida: la nómina cambió antes de generarse
          </h3>
        </div>
        <p>
          No se descargó nada. Cotejo detuvo toda la exportación al detectar un cambio material en
          los controles.
        </p>

        <div className="batch-diff-grid" data-testid="batch-diff-comparison">
          <div className="batch-diff-card" data-testid="batch-diff-before">
            <span className="muted-text">Antes (versión bloqueada)</span>
            <strong>
              {invoiceCount(change.beforeCount)} · {formatClp(change.beforeTotalClp)}
            </strong>
            <code
              className="mono batch-revision-code"
              data-testid="batch-before-revision-id"
              data-revision-id={change.beforeRevisionId}
            >
              {change.beforeRevisionId}
            </code>
          </div>

          <div className="batch-diff-card" data-testid="batch-diff-after">
            <span className="muted-text">
              {change.proposedRevision
                ? 'Después (propuesta del servidor)'
                : 'Después (sin versión pagable)'}
            </span>
            <strong>
              {invoiceCount(change.afterCount)} · {formatClp(change.afterTotalClp)}
            </strong>
            {change.afterRevisionId && (
              <code
                className="mono batch-revision-code"
                data-testid="batch-proposed-revision-id"
                data-revision-id={change.afterRevisionId}
              >
                {change.afterRevisionId}
              </code>
            )}
          </div>

          <div className="batch-diff-card batch-diff-delta" data-testid="batch-diff-delta">
            <span className="muted-text">Diferencia</span>
            <strong>
              -{invoiceCount(change.countDelta)} · -{formatClp(change.amountDeltaClp)}
            </strong>
            <span className="muted-text">
              Corte:{' '}
              <time dateTime={change.cutoffAt} data-testid="batch-blocked-cutoff-time">
                {formatWhen(change.cutoffAt)}
              </time>
            </span>
          </div>
        </div>

        <div className="batch-blocked-causes">
          <strong>Causa y facturas excluidas:</strong>
          <ul className="plain-list compact-list" data-testid="batch-blocked-items">
            {change.blockedDetails.map((item) => (
              <li
                key={`${item.obligationId}-${item.reasonCode}`}
                data-testid={`batch-blocked-item-${item.folio}`}
              >
                <span className="break-word">
                  <strong>Factura {item.folio}</strong>
                  {item.issuerLabel ? ` · ${item.issuerLabel}` : ''}: {item.causeEs}
                </span>
                {item.amountClp !== null && (
                  <span className="amount">{formatClp(item.amountClp)}</span>
                )}
              </li>
            ))}
          </ul>
        </div>

        <p className="batch-next-step" data-testid="batch-next-step">
          <strong>Próximo paso:</strong> {change.nextStepEs}
        </p>
      </div>

      {change.proposedRevision ? (
        <section
          className="batch-proposal-box"
          aria-label="Confirmar versión corregida de nómina"
          data-testid="batch-proposal-confirm-panel"
        >
          <h3 className="card-title">
            Aprobar nueva propuesta ({invoiceCount(change.afterCount)} ·{' '}
            {formatClp(change.afterTotalClp)})
          </h3>
          <p className="muted-text">
            La propuesta proviene directamente del servidor y exige tu confirmación explícita sobre
            la revisión vigente antes de habilitar la descarga.
          </p>

          {change.proposedItems.length > 0 && (
            <ul className="plain-list compact-list" data-testid="batch-proposed-items-list">
              {change.proposedItems.map((item) => (
                <li key={item.obligationId}>
                  <span className="break-word">
                    {item.issuerName ?? item.issuerRut} · Factura {item.folio}
                  </span>
                  <span className="amount">{formatClp(item.readiness.netPayableClp)}</span>
                </li>
              ))}
            </ul>
          )}

          <div className="field">
            <label className="field-label" htmlFor={rationaleId}>
              Motivo de aprobación de la versión corregida
            </label>
            <textarea
              id={rationaleId}
              className="textarea"
              rows={2}
              value={rationale}
              disabled={isApprovePending}
              data-testid="batch-proposal-rationale"
              placeholder={`Ej.: Excluimos facturas bloqueadas y aprobamos ${invoiceCount(change.afterCount)} por ${formatClp(change.afterTotalClp)}`}
              onChange={(e) => onRationaleChange(e.target.value)}
            />
            {rationale.trim().length > 0 &&
              rationale.trim().length < MIN_PROPOSAL_RATIONALE_LENGTH && (
                <span className="muted-text">
                  Ingresa al menos {MIN_PROPOSAL_RATIONALE_LENGTH} caracteres para registrar el
                  motivo.
                </span>
              )}
          </div>

          <UiCheckbox
            checked={confirmChecked}
            disabled={isApprovePending}
            testId="batch-proposal-confirm-checkbox"
            onCheckedChange={onConfirmCheckedChange}
            label={`Confirmo que revisé la diferencia de ${formatClp(change.amountDeltaClp)} y apruebo explícitamente la nueva versión de ${invoiceCount(change.afterCount)} por ${formatClp(change.afterTotalClp)}.`}
          />

          {Boolean(transientError) && (
            <p className="error-text" role="alert" data-testid="batch-transient-error">
              {describeError(transientError)}
            </p>
          )}

          <div className="button-row">
            <button
              type="button"
              className="btn btn-primary btn-lg"
              disabled={!canApprove}
              data-testid="batch-proposal-approve-button"
              onClick={onApproveProposal}
            >
              {isApprovePending
                ? 'Confirmando nueva versión…'
                : `Aprobar nueva versión (${invoiceCount(change.afterCount)})`}
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              disabled={isApprovePending}
              data-testid="batch-proposal-cancel-button"
              onClick={onDiscardProposal}
            >
              Descartar y volver a consultar
            </button>
          </div>
        </section>
      ) : (
        <div className="button-row">
          <button
            type="button"
            className="btn"
            data-testid="batch-proposal-cancel-button"
            onClick={onDiscardProposal}
          >
            Volver a consultar
          </button>
        </div>
      )}
    </div>
  );
}

/** Pure presentational view exported for deterministic rendering and regression tests. */
export function BatchReviewView({
  isLoading,
  loadError,
  remaining,
  phase,
  invalidationNotice,
  transientError,
  isExportPending,
  isApprovePending,
  onClose,
  onHistory,
  onRefresh,
  onExport,
  onConfirmCheckedChange,
  onRationaleChange,
  onApproveProposal,
  onDiscardProposal,
}: BatchReviewViewProps) {
  const activeSnapshot: BatchRevisionSnapshot | null =
    phase?.kind === 'ready' || phase?.kind === 'proposal_approved' ? phase.snapshot : null;

  return (
    <section className="card batch-review" aria-label="Revisar nómina" data-testid="batch-review">
      <div className="card-head">
        <h2 className="section-title">Revisar nómina</h2>
        <div className="button-row">
          <button
            type="button"
            className="btn btn-sm"
            disabled={isLoading || isExportPending || isApprovePending}
            data-testid="batch-refresh-button"
            onClick={onRefresh}
          >
            Actualizar estado
          </button>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            data-testid="batch-close-button"
            onClick={onClose}
          >
            Cerrar
          </button>
        </div>
      </div>

      {invalidationNotice && (
        <div className="alert alert-draft" role="alert" data-testid="batch-invalidation-alert">
          <div className="alert-head">
            <h3 className="alert-title">{invalidationNotice.titleEs}</h3>
          </div>
          <p>{invalidationNotice.detailEs}</p>
          {invalidationNotice.blockedItems && invalidationNotice.blockedItems.length > 0 && (
            <ul className="plain-list compact-list">
              {invalidationNotice.blockedItems.map((item) => (
                <li key={`${item.obligationId}-${item.reason}`}>
                  Factura {item.folio}: {describeBlockReason(item.reason)}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {isLoading && <Loading label="Verificando cada factura…" />}
      {Boolean(loadError) && !isLoading && !invalidationNotice && (
        <div className="alert alert-danger" role="alert" data-testid="batch-load-error">
          <p className="error-text">{describeError(loadError)}</p>
        </div>
      )}
      {!isLoading && !loadError && !phase && (
        <p data-testid="batch-empty-state">No hay facturas aprobadas para pagar.</p>
      )}

      {phase?.kind === 'exported' && (
        <div className="alert alert-success" role="status" data-testid="batch-export-receipt">
          <div className="alert-head">
            <h3 className="alert-title">Archivo de nómina descargado</h3>
          </div>
          <p data-testid="batch-receipt-summary">
            <strong>{invoiceCount(phase.receipt.exportedCount)}</strong> por{' '}
            <strong>{formatClp(phase.receipt.totalAmountClp)}</strong>.
          </p>
          {phase.receipt.replayed && (
            <p className="muted-text" data-testid="batch-receipt-replayed">
              Se reutilizó la misma descarga idempotente; no se generó una nómina duplicada.
            </p>
          )}
          <div className="batch-receipt-meta">
            <span>
              Revisión exportada:{' '}
              <code
                className="mono batch-revision-code"
                data-testid="batch-receipt-revision-id"
                data-revision-id={phase.receipt.batchRevisionId ?? phase.exportedRevisionId}
              >
                {phase.receipt.batchRevisionId ?? phase.exportedRevisionId}
              </code>
            </span>
            {phase.receipt.batchId && (
              <span>
                Nómina: <code className="mono">{phase.receipt.batchId}</code>
              </span>
            )}
            {phase.receipt.csvSha256 && (
              <span className="break-word">
                SHA-256: <code className="mono">{phase.receipt.csvSha256}</code>
              </span>
            )}
          </div>
          <p className="warning-text" data-testid="batch-receipt-disclaimer">
            {phase.receipt.disclaimerEs || EXPORT_RECEIPT_DISCLAIMER_ES}
          </p>
          <div className="button-row">
            <button
              type="button"
              className="btn"
              data-testid="batch-view-history-button"
              onClick={onHistory}
            >
              Ver nóminas
            </button>
          </div>
        </div>
      )}

      {phase?.kind === 'blocked' && (
        <>
          <RevisionMetaBar
            revisionId={phase.snapshot.batchRevisionId}
            cutoffAt={phase.change.cutoffAt}
          />
          <BlockedChangePanel
            change={phase.change}
            confirmChecked={phase.confirmChecked}
            rationale={phase.rationale}
            transientError={transientError}
            isApprovePending={isApprovePending}
            onConfirmCheckedChange={onConfirmCheckedChange}
            onRationaleChange={onRationaleChange}
            onApproveProposal={onApproveProposal}
            onDiscardProposal={onDiscardProposal}
          />
        </>
      )}

      {activeSnapshot && (
        <>
          <RevisionMetaBar
            revisionId={activeSnapshot.batchRevisionId}
            cutoffAt={activeSnapshot.evaluatedAt}
          />

          {phase?.kind === 'ready' && phase.staleSupersededHint && (
            <p className="warning-text" role="status" data-testid="batch-stale-proposal-hint">
              Una propuesta anterior quedó desactualizada por nueva evidencia. Al continuar, el
              servidor generará una nueva propuesta sobre esta revisión vigente para tu
              confirmación explícita.
            </p>
          )}

          {phase?.kind === 'proposal_approved' && (
            <div
              className="alert alert-success"
              role="status"
              data-testid="batch-proposal-approved-banner"
            >
              <div className="alert-head">
                <h3 className="alert-title">Versión corregida aprobada</h3>
              </div>
              <p>
                Aprobaste explícitamente {invoiceCount(activeSnapshot.rowCount)} por{' '}
                {formatClp(activeSnapshot.totalAmountClp)} (antes{' '}
                {invoiceCount(phase.previousChange.beforeCount)} por{' '}
                {formatClp(phase.previousChange.beforeTotalClp)}). Ya puedes descargar el archivo
                CSV de esta revisión.
              </p>
            </div>
          )}

          <p className="batch-total" data-testid="batch-summary-total">
            {invoiceCount(activeSnapshot.rowCount)} ·{' '}
            <strong>{formatClp(activeSnapshot.totalAmountClp)}</strong>
          </p>

          <ul className="plain-list compact-list" data-testid="batch-ready-list">
            {activeSnapshot.items
              .filter((item) => item.readiness.exportable)
              .map((item) => (
                <li key={item.obligationId}>
                  <span className="break-word">
                    {item.issuerName ?? item.issuerRut} · Factura {item.folio}
                  </span>
                  <span className="amount">{formatClp(item.readiness.netPayableClp)}</span>
                </li>
              ))}
          </ul>

          {Boolean(transientError) && (
            <p className="error-text" role="alert" data-testid="batch-transient-error">
              {describeError(transientError)}
            </p>
          )}

          {remaining > 0 && (
            <p className="warning-text">
              Una nómina lleva hasta {MAX_BATCH_ITEMS} facturas. Quedarán {remaining} para la
              siguiente.
            </p>
          )}

          <button
            type="button"
            className="btn btn-success btn-lg"
            disabled={isExportPending}
            data-testid="batch-export-button"
            onClick={onExport}
          >
            {isExportPending
              ? 'Verificando revisión vigente…'
              : transientError
                ? 'Reintentar descarga'
                : phase?.kind === 'proposal_approved'
                  ? 'Descargar nómina corregida'
                  : 'Descargar nómina'}
          </button>
          <p className="muted-text">
            El archivo no incluye las cuentas bancarias de destino. Agrégalas en tu banco. El
            comprobante del archivo generado no acredita un pago ejecutado.
          </p>
        </>
      )}
    </section>
  );
}
