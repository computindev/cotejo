import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { buildDecisionIdempotencyKey, submitHumanDecision, type DecisionAction } from '../api';
import type { SemaforoItem } from '../cockpit-api';
import { LIGHT_COPY, STATE_COPY, describeError, formatClp, formatDay, formatWhen } from '../copy-es';
import { ShareApproval } from '../revisar/ShareApproval';

/** Same states the server accepts for an approval link. */
const APPROVABLE_STATES: ReadonlySet<string> = new Set(['por_aprobar', 'vence_pronto', 'en_nomina']);

export interface InvoiceCardProps {
  item: SemaforoItem;
  companyName: string;
  canDecide: boolean;
  onInspect: (obligationId: string) => void;
  onAsk: (obligationId: string, question: string) => void;
}

export function InvoiceCard({ item, companyName, canDecide, onInspect, onAsk }: InvoiceCardProps) {
  const queryClient = useQueryClient();
  const [panel, setPanel] = useState<'approve' | 'share' | null>(null);
  const [rationale, setRationale] = useState('');
  const { readiness } = item;
  const copy = STATE_COPY[readiness.state];
  const approvable =
    APPROVABLE_STATES.has(readiness.state) && item.cessionAssessmentId !== null;

  const decision = useMutation({
    mutationFn: (action: DecisionAction) => {
      if (!item.cessionAssessmentId) throw new Error('ASSESSMENT_MISSING');
      const ids = {
        obligationId: item.obligationId,
        expectedAssessmentId: item.cessionAssessmentId,
        action,
      };
      return submitHumanDecision({
        ...ids,
        rationale: rationale.trim(),
        // Timestamped: re-approving after a bank rejection is a new decision, not a replay.
        idempotencyKey: `${buildDecisionIdempotencyKey(ids)}-${Date.now()}`,
      });
    },
    onSuccess: () => {
      setPanel(null);
      setRationale('');
      return queryClient.invalidateQueries();
    },
  });

  return (
    <li className={`card invoice-card light-${readiness.light}`}>
      <div className="card-head">
        <div>
          <h3 className="card-title break-word">{item.issuerName ?? item.issuerRut}</h3>
          <p className="muted-text">
            Factura {item.folio}
            {item.issuerName ? ` · ${item.issuerRut}` : ''}
          </p>
        </div>
        <strong className="amount">{formatClp(readiness.outstandingClp)}</strong>
      </div>
      <p>
        <span aria-hidden="true">{LIGHT_COPY[readiness.light].icon}</span>{' '}
        <strong>{copy.label}.</strong> {copy.explain}
        {readiness.light === 'verde' && readiness.validUntil && (
          <> Vigente hasta {formatWhen(readiness.validUntil)}.</>
        )}
      </p>

      {readiness.light === 'verde' && item.cessionSources.length > 0 && (
        <details className="tech-details">
          <summary>¿Qué archivos lo respaldan?</summary>
          <ul>
            {item.cessionSources.map((source) => (
              <li key={source.snapshotId}>
                Cesiones del SII
                {source.from && source.to
                  ? ` del ${formatDay(source.from)} al ${formatDay(source.to)}`
                  : ''}
                . Descargado el {formatWhen(source.downloadedAt)}
                {source.recordedBy ? `, subido por ${source.recordedBy}` : ''}.
              </li>
            ))}
          </ul>
        </details>
      )}

      <div className="button-row">
        {approvable && canDecide && (
          <button type="button" className="btn btn-success" onClick={() => setPanel('approve')}>
            Aprobar
          </button>
        )}
        {approvable && (
          <button type="button" className="btn" onClick={() => setPanel('share')}>
            Pedir aprobación
          </button>
        )}
        <button
          type="button"
          className="btn btn-ghost"
          onClick={() => onAsk(item.obligationId, `¿Por qué está así la factura ${item.folio}?`)}
        >
          ¿Por qué?
        </button>
        <button
          type="button"
          className="btn btn-ghost"
          onClick={() => onInspect(item.obligationId)}
        >
          Ver historial
        </button>
      </div>

      {panel === 'approve' && (
        <form
          className="share-box"
          aria-label={`Aprobar la factura ${item.folio}`}
          onSubmit={(e) => {
            e.preventDefault();
            decision.mutate('approve_for_payment');
          }}
        >
          <label className="field">
            <span className="field-label">Motivo (queda en el historial)</span>
            <input
              className="input"
              value={rationale}
              onChange={(e) => setRationale(e.target.value)}
              placeholder="Ej.: servicio recibido conforme"
              minLength={3}
              maxLength={1000}
              required
            />
          </label>
          <div className="button-row">
            <button
              type="submit"
              className="btn btn-success"
              disabled={decision.isPending || rationale.trim().length < 3}
            >
              {decision.isPending ? 'Aprobando…' : `Aprobar ${formatClp(readiness.outstandingClp)}`}
            </button>
            <button type="button" className="btn btn-ghost" onClick={() => setPanel(null)}>
              Cancelar
            </button>
          </div>
          {decision.isError && (
            <p className="error-text" role="alert">
              {describeError(decision.error)}
            </p>
          )}
        </form>
      )}
      {panel === 'share' && (
        <ShareApproval item={item} companyName={companyName} onClose={() => setPanel(null)} />
      )}

      <details className="tech-details">
        <summary>Detalle técnico</summary>
        <p className="mono break-word">
          {item.documentType} · {readiness.state} · {item.cessionReasonCode ?? 'sin evaluación'}
          {readiness.blockers.length > 0 ? ` · ${readiness.blockers.join(', ')}` : ''}
        </p>
      </details>
    </li>
  );
}
