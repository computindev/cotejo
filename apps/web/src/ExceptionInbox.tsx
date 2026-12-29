import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  buildDecisionIdempotencyKey,
  fetchPolicies,
  fetchQueue,
  matchPoliciesForItem,
  submitHumanDecision,
  type DecisionAction,
  type QueueItem,
} from './api';
import { ControlView } from './controles/ControlView';
import { CESSION_REASONS } from './controles/reasons';
import { ACTION_COPY, ACTION_DONE_COPY, describeError, formatWhen } from './copy-es';

/** Approving stays in Pagos, where every control is in view. */
const ACTIONS = ['redirect_to_cessionaire', 'hold_payment'] as const satisfies readonly DecisionAction[];

/** Only a ceded invoice can be paid to the factoring. */
const offers = (item: QueueItem, action: DecisionAction) =>
  action !== 'redirect_to_cessionaire' || item.latestAssessment?.result === 'exception';

export interface InboxProps {
  canDecide: boolean;
  onInspectObligation: (obligationId: string) => void;
  onUpload: () => void;
}

function DecisionForm({ item, action, suggested, onClose }: {
  item: QueueItem;
  action: DecisionAction;
  suggested: string;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [rationale, setRationale] = useState(suggested);
  const decision = useMutation({
    mutationFn: (expectedAssessmentId: string) => {
      const ids = { obligationId: item.obligationId, expectedAssessmentId, action };
      return submitHumanDecision({
        ...ids,
        rationale: rationale.trim(),
        // Timestamped: deciding the same again later is a new decision, not a replay.
        idempotencyKey: `${buildDecisionIdempotencyKey(ids)}-${Date.now()}`,
      });
    },
    onSuccess: () => {
      onClose();
      return queryClient.invalidateQueries();
    },
  });
  const assessmentId = item.latestAssessment?.id;
  return (
    <form className="share-box" aria-label={`${ACTION_COPY[action]}: factura ${item.folio}`} onSubmit={(event) => {
      event.preventDefault();
      if (assessmentId) decision.mutate(assessmentId);
    }}>
      <label className="field">
        <span className="field-label">Motivo (queda en el historial)</span>
        <input className="input" required minLength={3} maxLength={1000} value={rationale} onChange={(e) => setRationale(e.target.value)} />
      </label>
      <div className="button-row">
        <button type="submit" className="btn btn-primary" disabled={decision.isPending || !assessmentId || rationale.trim().length < 3}>
          {decision.isPending ? 'Guardando…' : ACTION_COPY[action]}
        </button>
        <button type="button" className="btn btn-ghost" disabled={decision.isPending} onClick={onClose}>Cancelar</button>
      </div>
      {decision.isError && <p className="error-text" role="alert">{describeError(decision.error)}</p>}
    </form>
  );
}

export function ExceptionInbox({ canDecide, onInspectObligation, onUpload }: InboxProps) {
  const [open, setOpen] = useState<{ id: string; action: DecisionAction; suggested: string } | null>(null);
  const queue = useQuery({ queryKey: ['queue'], queryFn: fetchQueue });
  const policies = useQuery({ queryKey: ['policies', 'active'], queryFn: () => fetchPolicies(false) }).data ?? [];

  const suggestions = (item: QueueItem) =>
    matchPoliciesForItem(item, policies).filter((s) => ACTIONS.some((action) => action === s.recommendedAction) && offers(item, s.recommendedAction));

  return (
    <ControlView
      title="Cesiones"
      lead="Facturas que el proveedor pudo vender a un factoring. Si está cedida, pagarle al proveedor no salda la deuda."
      source="sii_rpetc"
      query={queue}
      reasons={CESSION_REASONS}
      reasonOf={(item) => item.latestAssessment?.reasonCode ?? 'NO_ASSESSMENT'}
      onInspect={onInspectObligation}
      onUpload={onUpload}
      drawing={({ latestDecision: decision, ...item }) => {
        const [rule] = suggestions({ ...item, latestDecision: decision });
        if (decision?.status === 'active') {
          return (
            <span>
              <b className="ink">{ACTION_DONE_COPY[decision.action as DecisionAction] ?? decision.action}</b>
              <span className="muted-text break-word">{formatWhen(decision.recordedAt)} · {decision.rationale}</span>
            </span>
          );
        }
        if (rule) return <span className="pencil">Tu regla propone: {ACTION_COPY[rule.recommendedAction].toLowerCase()}</span>;
        return decision && <span className="muted-text">La decisión anterior quedó sin efecto</span>;
      }}
      actions={(item) => {
        // Without a recorded check there is nothing a decision could refer to.
        if (!canDecide || !item.latestAssessment?.id || item.latestAssessment.result === 'not_applicable') return null;
        const proposed = suggestions(item);
        return ACTIONS.filter((action) => offers(item, action)).map((action) => (
          <button key={action} type="button" className="btn btn-sm"
            onClick={() => setOpen({
              id: item.obligationId, action,
              suggested: proposed.find((s) => s.recommendedAction === action)?.rationale ?? '',
            })}>
            {ACTION_COPY[action]}
          </button>
        ));
      }}
      below={(item) => open?.id === item.obligationId && (
        <DecisionForm key={open.action} item={item} action={open.action} suggested={open.suggested} onClose={() => setOpen(null)} />
      )}
    />
  );
}
