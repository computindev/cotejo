import { useEffect, useRef, useState } from 'react';
import { ApiError } from '../api';
import { describeError, formatClp, formatWhen } from '../copy-es';
import {
  classifyServerApprovalError,
  describeApprovalBlocker,
  formatBoundedAccountReference,
  formatDocumentLabel,
  type ApprovalFlowAction,
  type ApprovalFlowState,
  type LocalConfirmationGuidance,
} from './approval-flow-state';
import {
  confirmLocalApprovalApi,
  issueLocalStepUpApi,
  type ApprovalRevisionSnapshot,
} from './multicompany-api';
import './local-approval-flow.css';

const STEPS: ReadonlyArray<{
  readonly id: 'preview' | 'reauth' | 'confirm' | 'receipt';
  readonly label: string;
}> = [
  { id: 'preview', label: '1. Vista previa' },
  { id: 'reauth', label: '2. Reautenticación' },
  { id: 'confirm', label: '3. Confirmación explícita' },
  { id: 'receipt', label: '4. Comprobante' },
];

const STAGE_ORDER: Record<ApprovalFlowState['stage'], number> = {
  idle: -1,
  loading_preview: 0,
  preview: 0,
  reauth: 1,
  confirm: 2,
  receipt: 3,
};

function extractApiErrorCode(err: unknown): string | null {
  if (err instanceof ApiError) return err.code;
  if (err instanceof Error) return err.message.split(':', 1)[0] ?? null;
  return null;
}

function ApprovalFactsSummary({
  snapshot,
  revisionId,
}: {
  readonly snapshot: ApprovalRevisionSnapshot;
  readonly revisionId: string;
}) {
  const primaryDoc = snapshot.documents[0]!;
  return (
    <dl className="mc-approval-dl" data-testid="mc-approval-summary">
      <dt>Empresa</dt>
      <dd data-testid="mc-approval-company">
        <strong>{snapshot.company.legalName}</strong> · RUT{' '}
        <code className="mono">{snapshot.company.entityRut}</code>
      </dd>

      <dt>Documento</dt>
      <dd data-testid="mc-approval-document">
        {formatDocumentLabel(primaryDoc.documentType, primaryDoc.folio)}
      </dd>

      <dt>Importe</dt>
      <dd className="tabular" data-testid="mc-approval-amount">
        <strong>{formatClp(snapshot.totalNetAmountClp)}</strong> ({snapshot.currency})
      </dd>

      <dt>Beneficiario</dt>
      <dd data-testid="mc-approval-beneficiary">
        {snapshot.payee
          ? `${snapshot.payee.legalName} (${snapshot.payee.issuerRut})`
          : 'Sin beneficiario verificado'}
      </dd>

      <dt>Cuenta verificada</dt>
      <dd data-testid="mc-approval-account">
        {formatBoundedAccountReference(snapshot.destinationAccount)}
      </dd>

      <dt>Vigencia</dt>
      <dd data-testid="mc-approval-validity">
        {snapshot.validUntil ? formatWhen(snapshot.validUntil) : 'Sin vigencia confirmada'}
      </dd>

      <dt>Revisión exacta</dt>
      <dd data-testid="mc-approval-revision">
        <code className="mono">{revisionId}</code>
      </dd>
    </dl>
  );
}

export function LocalConfirmationGuidanceBox({
  guidance,
}: {
  readonly guidance: LocalConfirmationGuidance;
}) {
  return (
    <div
      className="mc-local-guidance"
      role="status"
      data-testid="mc-local-confirmation-guidance"
      data-reason-code={guidance.reasonCode}
    >
      <p>
        <strong>Confirmación local requerida:</strong> {guidance.reasonEs}. No se ofrece
        aprobación remota para este documento.
      </p>
      <p className="muted-text">Cómo retomarlo en tu estación local:</p>
      <ol>
        {guidance.steps.map((step, idx) => (
          <li key={idx}>{step}</li>
        ))}
      </ol>
    </div>
  );
}

export interface LocalApprovalFlowProps {
  readonly state: ApprovalFlowState;
  readonly activeEntityKey: string;
  readonly deviceState: 'online' | 'device_offline' | 'connector_off_files_only';
  readonly dispatch: (action: ApprovalFlowAction) => void;
  readonly onApprovalConfirmed: () => void;
  readonly onRefreshRequired: () => void;
}

export function LocalApprovalFlow({
  state,
  activeEntityKey,
  deviceState,
  dispatch,
  onApprovalConfirmed,
  onRefreshRequired,
}: LocalApprovalFlowProps) {
  // Transient-only React state for password input. NEVER written to localStorage,
  // sessionStorage, query cache, URL, or telemetry; cleared immediately on submit/cancel/stage change.
  const [reauthPassword, setReauthPassword] = useState('');
  const [rationale, setRationale] = useState('Aprobación humana de revisión verificada');
  const [reauthPending, setReauthPending] = useState(false);
  const [reauthError, setReauthError] = useState<string | null>(null);
  const [confirmPending, setConfirmPending] = useState(false);
  const [confirmError, setConfirmError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Synchronous double-click / double-submit guard independent of React render batching.
  const reauthInFlightRef = useRef(false);
  const confirmInFlightRef = useRef(false);

  // Clear password immediately whenever stage or entity changes, or on unmount.
  useEffect(() => {
    setReauthPassword('');
    setReauthError(null);
    setConfirmError(null);
    return () => {
      setReauthPassword('');
    };
  }, [state.stage, activeEntityKey, state.obligationId]);

  // Monitor challenge TTL expiration while in `confirm` stage (paused while a confirmation POST is in flight).
  useEffect(() => {
    if (state.stage !== 'confirm' || !state.challenge) return;
    const tick = () => {
      const current = Date.now();
      setNowMs(current);
      if (!confirmInFlightRef.current && !state.confirmInFlight) {
        dispatch({ type: 'CHECK_CHALLENGE_EXPIRY', nowMs: current });
      }
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [state.stage, state.challenge, state.confirmInFlight, dispatch]);

  if (state.stage === 'idle') {
    return null;
  }

  const currentIdx = STAGE_ORDER[state.stage];

  const handleReauthSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (reauthInFlightRef.current || state.stage !== 'reauth' || !state.preview) return;
    const proof = reauthPassword;
    // Immediately clear transient password input before network roundtrip.
    setReauthPassword('');
    if (proof.length < 6) {
      setReauthError('Ingresa tu contraseña de sesión (mínimo 6 caracteres).');
      return;
    }

    reauthInFlightRef.current = true;
    setReauthPending(true);
    setReauthError(null);
    const boundEntityKey = state.entityKey ?? activeEntityKey;
    try {
      const challenge = await issueLocalStepUpApi({
        revisionId: state.preview.revisionId,
        reauthProof: proof,
      });
      const idempotencyKey =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? `mc-confirm-${crypto.randomUUID()}`
          : `mc-confirm-${Date.now()}-${Math.random().toString(16).slice(2)}`;
      dispatch({
        type: 'REAUTH_VERIFIED',
        entityKey: boundEntityKey,
        challenge,
        idempotencyKey,
      });
    } catch (err) {
      const code = extractApiErrorCode(err);
      const invalidation = classifyServerApprovalError(code);
      if (invalidation) {
        dispatch({
          type: 'INVALIDATE',
          reason: invalidation.reason,
          messageEs: invalidation.messageEs,
        });
        onRefreshRequired();
      } else {
        setReauthError(describeError(err));
      }
    } finally {
      reauthInFlightRef.current = false;
      setReauthPending(false);
    }
  };

  const handleExplicitConfirm = async () => {
    if (
      confirmInFlightRef.current ||
      state.stage !== 'confirm' ||
      !state.preview ||
      !state.challenge ||
      !state.idempotencyKey
    ) {
      return;
    }

    const currentNow = Date.now();
    const expiresMs = Date.parse(state.challenge.expiresAt);
    if (!Number.isFinite(expiresMs) || currentNow >= expiresMs) {
      dispatch({ type: 'CHECK_CHALLENGE_EXPIRY', nowMs: currentNow });
      return;
    }

    const expectedAssessmentId =
      state.preview.snapshot.documents[0]?.expectedAssessmentId ??
      state.preview.snapshot.evidence.cessionAssessmentId;
    if (!expectedAssessmentId) {
      dispatch({
        type: 'INVALIDATE',
        reason: 'ACCOUNT_OR_EVIDENCE_CHANGED',
        messageEs:
          'No existe una evaluación de cesiones vigente para confirmar. Inicia una nueva revisión.',
      });
      onRefreshRequired();
      return;
    }

    const trimmedRationale = rationale.trim();
    if (trimmedRationale.length < 3) {
      setConfirmError('Ingresa un motivo breve de al menos 3 caracteres.');
      return;
    }

    confirmInFlightRef.current = true;
    setConfirmPending(true);
    setConfirmError(null);
    dispatch({ type: 'CONFIRM_STARTED' });
    const boundEntityKey = state.entityKey ?? activeEntityKey;

    try {
      const accountId = state.preview.snapshot.destinationAccount?.accountId;
      const confirmed = await confirmLocalApprovalApi({
        obligationId: state.preview.snapshot.documents[0]!.obligationId,
        expectedAssessmentId,
        expectedRevisionId: state.preview.revisionId,
        ...(accountId ? { accountId } : {}),
        stepUpChallengeId: state.challenge.challengeId,
        idempotencyKey: state.idempotencyKey,
        rationale: trimmedRationale,
      });
      dispatch({
        type: 'CONFIRM_SUCCEEDED',
        entityKey: boundEntityKey,
        receipt: confirmed,
      });
      onApprovalConfirmed();
    } catch (err) {
      const code = extractApiErrorCode(err);
      const invalidation = classifyServerApprovalError(code);
      if (invalidation) {
        dispatch({
          type: 'INVALIDATE',
          reason: invalidation.reason,
          messageEs: invalidation.messageEs,
        });
        onRefreshRequired();
      } else {
        dispatch({ type: 'CONFIRM_FAILED_RECOVERABLE' });
        dispatch({ type: 'CHECK_CHALLENGE_EXPIRY', nowMs: Date.now() });
        setConfirmError(describeError(err));
      }
    } finally {
      confirmInFlightRef.current = false;
      setConfirmPending(false);
    }
  };

  const remainingChallengeSeconds =
    state.stage === 'confirm' && state.challenge
      ? Math.max(0, Math.ceil((Date.parse(state.challenge.expiresAt) - nowMs) / 1000))
      : null;

  const previewLocalPolicyBlocked =
    state.stage === 'preview' &&
    state.preview !== null &&
    (deviceState === 'device_offline' ||
      !state.preview.canConfirm ||
      !state.preview.approvable);

  return (
    <section
      className="mc-approval-panel"
      aria-label="Flujo de aprobación vinculada a revisión exacta"
      data-testid="mc-approval-flow"
      data-stage={state.stage}
    >
      <ol
        className="mc-approval-stepper"
        aria-label="Etapas del circuito de aprobación"
        data-testid="mc-approval-stepper"
      >
        {STEPS.map((step, idx) => {
          const isActive = idx === currentIdx;
          const isDone = idx < currentIdx;
          return (
            <li
              key={step.id}
              className={`mc-approval-step ${
                isActive
                  ? 'mc-approval-step-active'
                  : isDone
                    ? 'mc-approval-step-done'
                    : ''
              }`}
              aria-current={isActive ? 'step' : undefined}
              data-testid={`mc-approval-step-${step.id}`}
            >
              {step.label}
            </li>
          );
        })}
      </ol>

      {state.stage === 'loading_preview' && (
        <div role="status" data-testid="mc-approval-loading">
          <p className="muted-text">
            Cargando vista previa autorizada por el servidor y calculando revisión exacta…
          </p>
          <button
            type="button"
            className="btn btn-sm"
            data-testid="mc-approval-cancel"
            onClick={() => dispatch({ type: 'CANCEL' })}
          >
            Cancelar
          </button>
        </div>
      )}

      {state.stage === 'preview' && state.preview && (
        <div data-testid="mc-approval-stage-preview">
          <div className="mc-approval-banner" role="status">
            <strong>Vista previa (sin decisión registrada):</strong> revisa todos los datos
            autorizados por el servidor antes de reautenticarte. Los agentes solo leen o proponen
            borradores; la firma bancaria permanece fuera de Cotejo.
          </div>

          <ApprovalFactsSummary
            snapshot={state.preview.snapshot}
            revisionId={state.preview.revisionId}
          />

          {previewLocalPolicyBlocked ? (
            <LocalConfirmationGuidanceBox
              guidance={{
                required: true,
                reasonCode: state.preview.blockers[0] ?? 'LOCAL_CONFIRMATION_REQUIRED',
                reasonEs: describeApprovalBlocker(
                  state.preview.blockers[0] ?? 'LOCAL_CONFIRMATION_REQUIRED',
                ),
                steps: [
                  `Abre tu estación local de Cotejo en ${state.preview.snapshot.company.legalName} (RUT ${state.preview.snapshot.company.entityRut}).`,
                  'Actualiza los archivos oficiales vigentes o completa la verificación independiente de la cuenta bancaria.',
                  'Genera una nueva vista previa con la revisión vigente y confirma localmente.',
                ],
              }}
            />
          ) : (
            <div className="mc-approval-actions" style={{ marginTop: '0.75rem' }}>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                data-testid="mc-approval-start-reauth"
                onClick={() => dispatch({ type: 'START_REAUTH' })}
              >
                Continuar a reautenticación
              </button>
              <button
                type="button"
                className="btn btn-sm"
                data-testid="mc-approval-cancel"
                onClick={() => dispatch({ type: 'CANCEL' })}
              >
                Cancelar
              </button>
            </div>
          )}

          {previewLocalPolicyBlocked && (
            <div className="mc-approval-actions" style={{ marginTop: '0.5rem' }}>
              <button
                type="button"
                className="btn btn-sm"
                data-testid="mc-approval-cancel"
                onClick={() => dispatch({ type: 'CANCEL' })}
              >
                Cerrar vista previa
              </button>
            </div>
          )}
        </div>
      )}

      {state.stage === 'reauth' && state.preview && (
        <form onSubmit={(e) => void handleReauthSubmit(e)} data-testid="mc-approval-stage-reauth">
          <div
            className="mc-approval-banner mc-approval-banner-warn"
            role="status"
            data-testid="mc-approval-reauth-notice"
          >
            <strong>Paso 2 · Solo verificación de identidad:</strong> reautenticarte{' '}
            <strong>NO aprueba</strong> esta factura y deja <strong>0 decisiones</strong>{' '}
            registradas. Luego deberás confirmar explícitamente esta revisión exacta.
          </div>

          <ApprovalFactsSummary
            snapshot={state.preview.snapshot}
            revisionId={state.preview.revisionId}
          />

          <label className="field" style={{ marginTop: '0.75rem' }}>
            <span className="field-label">
              Contraseña de tu sesión Cotejo (reautenticación transitoria)
            </span>
            <input
              type="password"
              className="input"
              autoComplete="current-password"
              data-testid="mc-approval-reauth-password"
              value={reauthPassword}
              onChange={(e) => setReauthPassword(e.target.value)}
              minLength={6}
              required
              disabled={reauthPending}
            />
          </label>

          {reauthError && (
            <p className="error-text" role="alert" data-testid="mc-approval-reauth-error">
              {reauthError}
            </p>
          )}

          <div className="mc-approval-actions" style={{ marginTop: '0.6rem' }}>
            <button
              type="submit"
              className="btn btn-sm btn-primary"
              data-testid="mc-approval-submit-reauth"
              disabled={reauthPending || reauthPassword.length < 6}
            >
              {reauthPending ? 'Verificando identidad…' : 'Verificar identidad (sin aprobar)'}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              data-testid="mc-approval-cancel"
              disabled={reauthPending}
              onClick={() => dispatch({ type: 'CANCEL' })}
            >
              Cancelar
            </button>
          </div>
        </form>
      )}

      {state.stage === 'confirm' && state.preview && state.challenge && (
        <div data-testid="mc-approval-stage-confirm">
          <div
            className="mc-approval-banner mc-approval-banner-warn"
            role="status"
            data-testid="mc-approval-confirm-notice"
          >
            <strong>Identidad verificada · Aún 0 decisiones registradas.</strong> Desafío temporal{' '}
            <code className="mono">{state.challenge.challengeId.slice(0, 8)}…</code> vigente por{' '}
            <span data-testid="mc-approval-challenge-ttl">{remainingChallengeSeconds ?? 0}s</span>.
            Confirma explícitamente para registrar <strong>1 sola aprobación</strong> vinculada a
            esta revisión exacta.
          </div>

          <ApprovalFactsSummary
            snapshot={state.preview.snapshot}
            revisionId={state.preview.revisionId}
          />

          <label className="field" style={{ marginTop: '0.75rem' }}>
            <span className="field-label">Motivo de aprobación (registrado en auditoría)</span>
            <input
              type="text"
              className="input"
              data-testid="mc-approval-rationale"
              value={rationale}
              onChange={(e) => setRationale(e.target.value)}
              minLength={3}
              maxLength={500}
              disabled={confirmPending}
            />
          </label>

          {confirmError && (
            <p className="error-text" role="alert" data-testid="mc-approval-confirm-error">
              {confirmError}
            </p>
          )}

          <div className="mc-approval-actions" style={{ marginTop: '0.6rem' }}>
            <button
              type="button"
              className="btn btn-sm btn-success"
              data-testid="mc-approval-confirm-btn"
              disabled={confirmPending}
              onClick={() => void handleExplicitConfirm()}
            >
              {confirmPending
                ? 'Registrando aprobación…'
                : 'Confirmar aprobación de esta revisión'}
            </button>
            <button
              type="button"
              className="btn btn-sm"
              data-testid="mc-approval-cancel"
              disabled={confirmPending}
              onClick={() => dispatch({ type: 'CANCEL' })}
            >
              Cancelar (sin aprobar)
            </button>
          </div>
        </div>
      )}

      {state.stage === 'receipt' && state.receipt && (
        <div data-testid="mc-approval-stage-receipt">
          <div
            className="mc-approval-banner mc-approval-banner-ok"
            role="status"
            data-testid="mc-approval-receipt"
          >
            <strong>Comprobante · Aprobación confirmada por el servidor.</strong> Decisión{' '}
            <code className="mono" data-testid="mc-receipt-decision-id">
              {state.receipt.decisionId}
            </code>{' '}
            · Vínculo{' '}
            <code className="mono" data-testid="mc-receipt-binding-id">
              {state.receipt.id}
            </code>{' '}
            · Registrada el {formatWhen(state.receipt.recordedAt)}.
          </div>

          <ApprovalFactsSummary
            snapshot={state.receipt.snapshot}
            revisionId={state.receipt.revisionId}
          />

          <p className="muted-text" style={{ marginTop: '0.5rem' }}>
            Esta aprobación queda vinculada exclusivamente a la revisión{' '}
            <code className="mono" data-testid="mc-receipt-revision-id">
              {state.receipt.revisionId}
            </code>
            . La firma y ejecución del pago se realizan en tu banco fuera de Cotejo.
          </p>

          <div className="mc-approval-actions" style={{ marginTop: '0.5rem' }}>
            <button
              type="button"
              className="btn btn-sm"
              data-testid="mc-approval-close"
              onClick={() => dispatch({ type: 'CLOSE_RECEIPT' })}
            >
              Cerrar comprobante
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
