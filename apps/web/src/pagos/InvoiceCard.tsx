import { useState, type ReactNode } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { buildDecisionIdempotencyKey, submitHumanDecision, type DecisionAction } from '../api';
import type { ReadinessCheck, SemaforoItem } from '../cockpit-api';
import { CHECK_COPY, CONTROL_COPY, describeError, formatClp, formatDay } from '../copy-es';
import { Icon } from '../Icon';
import { ShareApproval } from '../revisar/ShareApproval';

export const CONTROLS = ['cession', 'creditNotes', 'bank', 'duplicate', 'approval'] as const;

const SIGN: Record<ReadinessCheck, ReactNode> = {
  ok: <Icon name="check" />,
  missing: null,
  review: '!',
  conflict: <Icon name="no" />,
};

/** The sign tells the states apart without colour. */
export function CheckMark({
  check,
  label,
  wide,
}: {
  check: ReadinessCheck;
  label?: string;
  wide?: boolean;
}) {
  return (
    <span className={`check check-${check}${wide ? ' check-wide' : ''}`}>
      {SIGN[check]}
      {label && <span className="sr-only">{label}</span>}
    </span>
  );
}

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
  const { light, checks } = readiness;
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
    <li className="invoice-row">
      <div className="invoice-line">
        <div>
          <h4 className="card-title break-word">{item.issuerName ?? item.issuerRut}</h4>
          <p className="muted-text">
            Factura {item.folio} · {formatDay(item.issuedAt.slice(0, 10))}
            {item.issuerName ? ` · ${item.issuerRut}` : ''}
          </p>
        </div>
        <strong className="amount">
          {formatClp(light === 'gris' ? readiness.netPayableClp : readiness.outstandingClp)}
        </strong>
        {light !== 'gris' && (
          <ul className="checks" aria-label={`Controles de la factura ${item.folio}`}>
            {CONTROLS.map((control) => (
              <li key={control} className={control === 'approval' ? 'check-person' : undefined}>
                <span className="check-name">{CONTROL_COPY[control]}</span>
                <CheckMark check={checks[control]} label={`: ${CHECK_COPY[checks[control]]}`} />
              </li>
            ))}
          </ul>
        )}
        <div className="invoice-actions">
          {approvable && canDecide && (
            <button
              type="button"
              className="btn btn-sm btn-success"
              onClick={() => setPanel('approve')}
            >
              Aprobar
            </button>
          )}
          {approvable && (
            <button type="button" className="btn btn-sm" onClick={() => setPanel('share')}>
              Pedir aprobación
            </button>
          )}
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            onClick={() => onAsk(item.obligationId, `¿Por qué está así la factura ${item.folio}?`)}
          >
            ¿Por qué?
          </button>
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            onClick={() => onInspect(item.obligationId)}
          >
            Historial
          </button>
        </div>
      </div>
      {approvable && panel === 'approve' && (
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
      {approvable && panel === 'share' && (
        <ShareApproval item={item} companyName={companyName} onClose={() => setPanel(null)} />
      )}
    </li>
  );
}
