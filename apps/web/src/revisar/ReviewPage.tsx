import { useEffect, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { isUnauthenticatedError, switchActiveEntity } from '../api';
import { decideDraft, openDraft, type DraftReview } from '../cockpit-api';
import {
  ACTION_COPY,
  ACTION_DONE_COPY,
  LIGHT_COPY,
  STATE_COPY,
  describeError,
  explainReadiness,
  formatClp,
  formatWhen,
} from '../copy-es';
import { Loading } from '../Loading';
import { SignInPanel } from '../SignInPanel';

function readTokenFromHash(): string | null {
  return new URLSearchParams(window.location.hash.slice(1)).get('draft');
}

/** Why this person cannot answer the request right now, or null when they can. */
function findBlockedReason(review: DraftReview): string | null {
  if (!review.canDecide) {
    return 'Tu rol no permite responder esta solicitud. Pídeselo a alguien de finanzas.';
  }
  if (review.stale) {
    return 'La información de esta factura cambió después de crear el enlace. Pide uno nuevo.';
  }
  if (review.draft.proposedAction === 'approve_for_payment' && !review.approvable) {
    return 'Esta factura ya no se puede aprobar.';
  }
  return null;
}

function ReviewCard({ token, review }: { token: string; review: DraftReview }) {
  const queryClient = useQueryClient();
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');
  const decide = useMutation({
    mutationFn: decideDraft,
    // Also on failure: the link may have been answered, or the invoice may have changed.
    onSettled: () => queryClient.invalidateQueries(),
  });

  const { draft, entity, item } = review;
  const { readiness } = item;
  const isApproval = draft.proposedAction === 'approve_for_payment';

  if (decide.data || review.answered) {
    const action = decide.data?.action ?? review.answered?.action ?? draft.proposedAction;
    return (
      <section className="card" role="status">
        <h1 className="page-title">{ACTION_DONE_COPY[action]}</h1>
        <p>
          Factura {item.folio} · {item.issuerName ?? item.issuerRut}
        </p>
        <p className="muted-text">
          {decide.data
            ? 'Quedó registrado. Ya puedes cerrar esta página.'
            : `Este enlace ya fue respondido por ${review.answered?.actorId ?? 'otra persona'}.`}
        </p>
        <a className="btn" href="/">
          Ir a Pagos
        </a>
      </section>
    );
  }

  const blockedReason = findBlockedReason(review);
  const acceptLabel = isApproval
    ? ACTION_COPY.approve_for_payment
    : `Confirmar: ${ACTION_COPY[draft.proposedAction]}`;

  return (
    <section className="card review-card" aria-label="Solicitud por responder">
      <p className="muted-text break-word">
        {entity?.legalName}
        {entity?.rut ? ` · ${entity.rut}` : ''}
      </p>
      <h1 className="page-title">
        <span aria-hidden="true">{LIGHT_COPY[readiness.light].icon}</span>{' '}
        {STATE_COPY[readiness.state].label}
      </h1>
      <p>{explainReadiness(readiness)}</p>

      <dl className="fact-list">
        <dt>Proveedor</dt>
        <dd className="break-word">
          {item.issuerName ? `${item.issuerName} (${item.issuerRut})` : item.issuerRut}
        </dd>
        <dt>Factura</dt>
        <dd>{item.folio}</dd>
        <dt>Monto a pagar</dt>
        <dd className="amount">{formatClp(readiness.outstandingClp)}</dd>
        <dt>Revisión de cesiones</dt>
        <dd>
          {review.cleanValidUntil
            ? `Vigente hasta ${formatWhen(review.cleanValidUntil)}`
            : 'Sin verificación vigente'}
        </dd>
      </dl>

      <blockquote className="quoted-note">
        <p className="break-word">“{draft.rationale}”</p>
        <footer className="muted-text break-word">
          Nota de {draft.requestedByUser ?? 'un asistente'} por medio de {draft.agentLabel}. Cotejo no
          la verificó.
        </footer>
      </blockquote>
      {review.preparedByYou && <p className="warning-text">Tú preparaste esta solicitud.</p>}

      {blockedReason && (
        <p className="error-text" role="alert">
          {blockedReason}
        </p>
      )}
      {!blockedReason && rejecting && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            decide.mutate({ token, outcome: 'reject', rationale: reason.trim() });
          }}
        >
          <label className="field">
            <span className="field-label">¿Por qué la rechazas?</span>
            <textarea
              className="textarea"
              rows={3}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              maxLength={1000}
              required
            />
          </label>
          <div className="button-stack">
            <button
              type="submit"
              className="btn btn-danger btn-lg"
              disabled={decide.isPending || reason.trim().length < 3}
            >
              {decide.isPending ? 'Guardando…' : 'Rechazar y retener el pago'}
            </button>
            <button
              type="button"
              className="btn btn-ghost btn-lg"
              onClick={() => setRejecting(false)}
            >
              Volver
            </button>
          </div>
        </form>
      )}
      {!blockedReason && !rejecting && (
        <div className="button-stack">
          <button
            type="button"
            className="btn btn-success btn-lg"
            disabled={decide.isPending}
            onClick={() => decide.mutate({ token, outcome: 'accept' })}
          >
            {decide.isPending ? 'Guardando…' : acceptLabel}
          </button>
          {isApproval ? (
            <button
              type="button"
              className="btn btn-lg"
              disabled={decide.isPending}
              onClick={() => setRejecting(true)}
            >
              Rechazar
            </button>
          ) : (
            <a className="btn btn-lg" href="/">
              Cerrar sin cambios
            </a>
          )}
        </div>
      )}
      {decide.isError && (
        <p className="error-text" role="alert">
          {describeError(decide.error)}
        </p>
      )}
      <p className="muted-text">
        El enlace vence el {formatWhen(new Date(draft.expiresAtEpochMs).toISOString())}.
      </p>
    </section>
  );
}

export function ReviewPage() {
  const queryClient = useQueryClient();
  const [token, setToken] = useState(readTokenFromHash);

  // Take the token out of the address bar and history, on load and if another link is opened here.
  useEffect(() => {
    const capture = () => {
      const next = readTokenFromHash();
      if (!next) return;
      setToken(next);
      window.history.replaceState(window.history.state, '', '/review');
    };
    capture();
    window.addEventListener('hashchange', capture);
    return () => window.removeEventListener('hashchange', capture);
  }, []);

  const draftQuery = useQuery({
    queryKey: ['draft', token],
    queryFn: () => openDraft(token ?? ''),
    enabled: token !== null,
    retry: false,
  });
  const switchMutation = useMutation({
    mutationFn: (to: { tenantId: string; legalEntityId: string }) =>
      switchActiveEntity(to.tenantId, to.legalEntityId),
    onSuccess: () => queryClient.invalidateQueries(),
  });

  const result = draftQuery.data;
  let content: ReactNode;
  if (!token) {
    content = (
      <p className="card" role="alert">
        Este enlace está incompleto. Ábrelo de nuevo desde el mensaje original.
      </p>
    );
  } else if (draftQuery.isError && isUnauthenticatedError(draftQuery.error)) {
    content = <SignInPanel />;
  } else if (draftQuery.isError) {
    content = (
      <section className="card">
        <p className="error-text" role="alert">
          {describeError(draftQuery.error)}
        </p>
        <button type="button" className="btn" onClick={() => void draftQuery.refetch()}>
          Reintentar
        </button>
      </section>
    );
  } else if (!result) {
    content = <Loading label="Abriendo la solicitud…" />;
  } else if (result.kind === 'ready') {
    content = <ReviewCard key={token} token={token} review={result.review} />;
  } else {
    const { switchTo } = result;
    content = (
      <section className="card">
        <h1 className="page-title">Esta solicitud es de otra empresa</h1>
        {switchTo ? (
          <button
            type="button"
            className="btn btn-primary btn-lg"
            disabled={switchMutation.isPending}
            onClick={() => switchMutation.mutate(switchTo)}
          >
            Cambiar a {switchTo.legalName}
          </button>
        ) : (
          <p>Tu usuario no tiene acceso a ella.</p>
        )}
        {switchMutation.isError && (
          <p className="error-text" role="alert">
            {describeError(switchMutation.error)}
          </p>
        )}
      </section>
    );
  }

  return <main className="review-page">{content}</main>;
}
