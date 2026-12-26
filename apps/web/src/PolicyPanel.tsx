import React, { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ApiError,
  createPolicy,
  describePolicyReason,
  fetchPolicies,
  normalizeRutClient,
  recordPolicyShadowOutcome,
  transitionPolicyMode,
  type DecisionAction,
  type PolicyDocumentType,
  type PolicyRule,
  type PolicyRuleDefinition,
  type PolicyRuleMode,
} from './api';
import { formatShortTimestamp } from './CoveragePill';

const LIFECYCLE_STAGES: readonly Exclude<PolicyRuleMode, 'archived'>[] = [
  'shadow',
  'propose',
  'enforce',
];

const ACTION_LABELS: Record<DecisionAction, string> = {
  approve_for_payment: 'Aprobar pago (approve_for_payment)',
  hold_payment: 'Retener pago (hold_payment)',
  redirect_to_cessionaire: 'Redirigir a factoring (redirect_to_cessionaire)',
  mark_duplicate: 'Marcar duplicado (mark_duplicate)',
  escalate: 'Escalar revisión (escalate)',
};

const DOC_TYPE_OPTIONS: Array<{ value: '' | PolicyDocumentType; label: string }> = [
  { value: '', label: 'Cualquier tipo DTE' },
  { value: 'dte_33', label: 'DTE 33 — Factura Electrónica' },
  { value: 'dte_34', label: 'DTE 34 — Factura Exenta' },
  { value: 'dte_61', label: 'DTE 61 — Nota de Crédito' },
  { value: 'dte_56', label: 'DTE 56 — Nota de Débito' },
  { value: 'dte_39', label: 'DTE 39 — Boleta Electrónica' },
  { value: 'other', label: 'Otro' },
];

interface CardFeedback {
  kind: 'error' | 'warning' | 'success';
  title: string;
  detail: string;
  code?: string;
}

function extractPolicyFeedbackFromError(err: unknown): CardFeedback {
  if (err instanceof ApiError) {
    const code = err.reason ?? err.code;
    const explanation = err.reason
      ? describePolicyReason(err.reason)
      : describePolicyReason(err.code);
    return {
      kind: 'error',
      title: `Transición rechazada (${err.status} ${err.code})`,
      detail: explanation !== code ? `${explanation} (${err.message})` : err.message,
      code,
    };
  }
  return {
    kind: 'error',
    title: 'Operación de política rechazada',
    detail: err instanceof Error ? err.message : String(err),
  };
}

function getModePillClass(mode: PolicyRuleMode): string {
  switch (mode) {
    case 'shadow':
      return 'pill pill-policy-shadow';
    case 'propose':
      return 'pill pill-policy-propose';
    case 'enforce':
      return 'pill pill-policy-enforce';
    case 'archived':
      return 'pill pill-na';
  }
}

function PolicyStepper({ mode }: { mode: PolicyRuleMode }) {
  const activeIdx =
    mode === 'archived' ? -1 : LIFECYCLE_STAGES.indexOf(mode);

  return (
    <div className="policy-stepper" aria-label={`Ciclo de vida: ${mode}`}>
      {LIFECYCLE_STAGES.map((stage, idx) => {
        const isCurrent = mode === stage;
        const isCompleted = activeIdx > idx;
        return (
          <React.Fragment key={stage}>
            <span
              className={`stepper-node ${
                isCurrent ? 'current' : isCompleted ? 'completed' : ''
              } ${mode === 'archived' ? 'archived' : ''}`}
            >
              <span className="stepper-dot" aria-hidden="true" />
              {stage}
            </span>
            {idx < LIFECYCLE_STAGES.length - 1 && (
              <span className="stepper-arrow" aria-hidden="true">
                →
              </span>
            )}
          </React.Fragment>
        );
      })}
      {mode === 'archived' && (
        <>
          <span className="stepper-arrow" aria-hidden="true">
            →
          </span>
          <span className="stepper-node current archived">
            <span className="stepper-dot" aria-hidden="true" />
            archived (terminal)
          </span>
        </>
      )}
    </div>
  );
}

export interface PolicyPanelProps {
  onBackToInbox?: () => void;
}

export function PolicyPanel({ onBackToInbox }: PolicyPanelProps) {
  const queryClient = useQueryClient();
  const [includeArchived, setIncludeArchived] = useState(true);
  const [createOpen, setCreateOpen] = useState(true);

  // Create form state
  const [ruleKey, setRuleKey] = useState('');
  const [matchIssuerRut, setMatchIssuerRut] = useState('');
  const [matchDocumentType, setMatchDocumentType] = useState<'' | PolicyDocumentType>('dte_33');
  const [maxAmountClp, setMaxAmountClp] = useState('');
  const [recommendedAction, setRecommendedAction] =
    useState<DecisionAction>('redirect_to_cessionaire');
  const [rationaleTemplate, setRationaleTemplate] = useState('');
  const [createFeedback, setCreateFeedback] = useState<CardFeedback | null>(null);

  // Per-rule feedback map (errors / auto-demotions / promotions)
  const [cardFeedback, setCardFeedback] = useState<Record<string, CardFeedback>>({});

  const policiesQuery = useQuery({
    queryKey: ['policies', includeArchived ? 'all' : 'active'],
    queryFn: () => fetchPolicies(includeArchived),
    retry: false,
  });

  const invalidatePolicies = () => {
    void queryClient.invalidateQueries({ queryKey: ['policies'] });
  };

  const createMutation = useMutation({
    mutationFn: createPolicy,
    onSuccess: (created) => {
      setRuleKey('');
      setMatchIssuerRut('');
      setMaxAmountClp('');
      setRationaleTemplate('');
      setCreateFeedback({
        kind: 'success',
        title: `Regla ${created.ruleKey} creada en modo shadow (v${created.version})`,
        detail:
          'Registra al menos 1 coincidencia (+ Match) sin conflictos para promoverla a propose.',
      });
      invalidatePolicies();
    },
    onError: (err) => {
      setCreateFeedback(extractPolicyFeedbackFromError(err));
    },
  });

  const shadowOutcomeMutation = useMutation({
    mutationFn: (vars: { ruleKey: string; matched: boolean; previousMode: PolicyRuleMode }) =>
      recordPolicyShadowOutcome(vars.ruleKey, vars.matched),
    onSuccess: (updated, vars) => {
      const autoDemoted = !vars.matched && vars.previousMode === 'enforce' && updated.mode === 'propose';
      setCardFeedback((prev) => ({
        ...prev,
        [vars.ruleKey]: autoDemoted
          ? {
              kind: 'warning',
              title: `Auto-degradación aplicada: enforce → propose (v${updated.version})`,
              detail:
                'Al registrarse un conflicto en modo enforce, Cotejo degrada automáticamente la regla a propose y exige confirmación manual.',
              code: 'AUTO_DEMOTED_ON_CONFLICT',
            }
          : {
              kind: vars.matched ? 'success' : 'warning',
              title: vars.matched
                ? `Coincidencia registrada (+1 Match → v${updated.version})`
                : `Conflicto registrado (+1 Conflict → v${updated.version})`,
              detail: `Contadores actuales: ${updated.shadowMatches} match(es), ${updated.shadowConflicts} conflicto(s).`,
            },
      }));
      invalidatePolicies();
    },
    onError: (err, vars) => {
      setCardFeedback((prev) => ({
        ...prev,
        [vars.ruleKey]: extractPolicyFeedbackFromError(err),
      }));
    },
  });

  const transitionMutation = useMutation({
    mutationFn: (vars: { ruleKey: string; targetMode: PolicyRuleMode }) =>
      transitionPolicyMode(vars.ruleKey, vars.targetMode),
    onSuccess: (updated, vars) => {
      setCardFeedback((prev) => ({
        ...prev,
        [vars.ruleKey]: {
          kind: 'success',
          title: `Transición confirmada → ${updated.mode.toUpperCase()} (v${updated.version})`,
          detail: describePolicyReason(updated.reason),
          code: updated.reason,
        },
      }));
      invalidatePolicies();
    },
    onError: (err, vars) => {
      setCardFeedback((prev) => ({
        ...prev,
        [vars.ruleKey]: extractPolicyFeedbackFromError(err),
      }));
    },
  });

  const policies = policiesQuery.data ?? [];

  const counts = useMemo(() => {
    const acc = { shadow: 0, propose: 0, enforce: 0, archived: 0 };
    for (const p of policies) {
      acc[p.mode] += 1;
    }
    return acc;
  }, [policies]);

  const normalizedRutPreview =
    matchIssuerRut.trim().length >= 3 ? normalizeRutClient(matchIssuerRut) : null;

  const parsedMaxAmount =
    maxAmountClp.trim().length > 0 ? Number.parseInt(maxAmountClp.replace(/[^0-9]/g, ''), 10) : undefined;

  const ruleKeyValid = /^[a-zA-Z0-9._:-]{2,120}$/.test(ruleKey.trim());
  const canCreate =
    ruleKeyValid &&
    rationaleTemplate.trim().length >= 3 &&
    (parsedMaxAmount === undefined || (Number.isInteger(parsedMaxAmount) && parsedMaxAmount >= 0));

  const handleCreateSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canCreate) return;
    setCreateFeedback(null);

    const definition: PolicyRuleDefinition = {
      recommendedAction,
      rationaleTemplate: rationaleTemplate.trim(),
      ...(normalizedRutPreview ? { matchIssuerRut: normalizedRutPreview } : {}),
      ...(matchDocumentType ? { matchDocumentType } : {}),
      ...(parsedMaxAmount !== undefined ? { maxAmountClp: parsedMaxAmount } : {}),
    };

    createMutation.mutate({
      ruleKey: ruleKey.trim(),
      definition,
    });
  };

  return (
    <div className="policy-view">
      {/* AX-First Guardrail Callout */}
      <section className="alert alert-guardrail" aria-label="Guardrail AX-First de Políticas">
        <div className="alert-head">
          <h2 className="alert-title">
            Guardrail AX-First — Memoria de Decisiones Versionada (shadow → propose → enforce)
          </h2>
          {onBackToInbox && (
            <button type="button" className="btn btn-sm" onClick={onBackToInbox}>
              Volver a Bandeja
            </button>
          )}
        </div>
        <p className="guardrail-copy">
          Las políticas aceleran resoluciones repetitivas con historial <strong>append-only</strong>{' '}
          (verificado formalmente en <code className="mono">policy_lifecycle.tla.ts</code>), pero{' '}
          <strong>
            nunca pueden relajar controles regulatorios protegidos (
            <code className="mono">cl.rpetc_cession</code>)
          </strong>
          : una regla jamás aprobará un pago si la obligación no es <code className="mono">clean</code>{' '}
          con TTL vigente, y toda decisión vinculante sigue requiriendo{' '}
          <strong>confirmación humana autenticada</strong> con compare-and-swap (
          <code className="mono">expectedAssessmentId</code>).
        </p>
      </section>

      {/* Lifecycle Summary KPIs */}
      <section className="kpi-strip" aria-label="Resumen de políticas por etapa">
        <div className="kpi-card">
          <span className="kpi-label">Shadow (Observación)</span>
          <span className="kpi-value">{counts.shadow}</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">Propose (Sugerencias)</span>
          <span className="kpi-value warning">{counts.propose}</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">Enforce (Regla Activa)</span>
          <span className="kpi-value success">{counts.enforce}</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">Archived (Terminal)</span>
          <span className="kpi-value muted-kpi">{counts.archived}</span>
        </div>
      </section>

      {/* Create New Policy Form */}
      <section className="panel" aria-label="Crear nueva política en modo shadow">
        <div className="panel-header">
          <h2 className="panel-title">
            Nueva Política en Modo Shadow
            <span className="pill pill-policy-shadow">shadow v1</span>
          </h2>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setCreateOpen((prev) => !prev)}
            aria-expanded={createOpen}
          >
            {createOpen ? 'Ocultar formulario ▲' : 'Crear política ▼'}
          </button>
        </div>

        {createOpen && (
          <form className="policy-form" onSubmit={handleCreateSubmit}>
            <div className="policy-form-grid">
              <label className="field">
                <span className="field-label">Rule Key *</span>
                <input
                  type="text"
                  className="input mono"
                  value={ruleKey}
                  onChange={(e) => setRuleKey(e.target.value)}
                  placeholder="maestranza-dte33-factoring"
                  required
                />
                <span className="muted-text">
                  2–120 chars: letras, números, <code className="mono">. _ : -</code>
                </span>
              </label>

              <label className="field">
                <span className="field-label">RUT Emisor (opcional)</span>
                <input
                  type="text"
                  className="input mono"
                  value={matchIssuerRut}
                  onChange={(e) => setMatchIssuerRut(e.target.value)}
                  placeholder="76.555.444-K"
                />
                {normalizedRutPreview && (
                  <span className="muted-text mono">Canónico: {normalizedRutPreview}</span>
                )}
              </label>

              <label className="field">
                <span className="field-label">Tipo Documento (opcional)</span>
                <select
                  className="select"
                  value={matchDocumentType}
                  onChange={(e) =>
                    setMatchDocumentType(e.target.value as '' | PolicyDocumentType)
                  }
                >
                  {DOC_TYPE_OPTIONS.map((opt) => (
                    <option key={opt.value || 'any'} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>

              <label className="field">
                <span className="field-label">Monto Máximo CLP (opcional)</span>
                <input
                  type="number"
                  className="input mono"
                  min={0}
                  step={1000}
                  value={maxAmountClp}
                  onChange={(e) => setMaxAmountClp(e.target.value)}
                  placeholder="25000000"
                />
              </label>

              <label className="field">
                <span className="field-label">Acción Recomendada *</span>
                <select
                  className="select"
                  value={recommendedAction}
                  onChange={(e) => setRecommendedAction(e.target.value as DecisionAction)}
                >
                  {(Object.keys(ACTION_LABELS) as DecisionAction[]).map((action) => (
                    <option key={action} value={action}>
                      {ACTION_LABELS[action]}
                    </option>
                  ))}
                </select>
              </label>

              <label className="field policy-field-wide">
                <span className="field-label">Plantilla de Justificación Auditable *</span>
                <input
                  type="text"
                  className="input"
                  value={rationaleTemplate}
                  onChange={(e) => setRationaleTemplate(e.target.value)}
                  placeholder="Proveedor opera habitualmente con cesión RPETC; confirmar redirección a factoring."
                  maxLength={500}
                  required
                />
              </label>
            </div>

            <div className="form-row" style={{ justifyContent: 'space-between' }}>
              <span className="muted-text">
                Toda nueva regla inicia en <code className="mono">shadow</code> (v1, 0 matches, 0
                conflictos).
              </span>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={createMutation.isPending || !canCreate}
              >
                {createMutation.isPending ? 'Creando regla…' : 'Crear regla en shadow'}
              </button>
            </div>

            {createFeedback && (
              <div
                className={`alert ${
                  createFeedback.kind === 'error'
                    ? 'alert-danger'
                    : createFeedback.kind === 'warning'
                      ? 'alert-draft'
                      : 'alert-success'
                }`}
                role={createFeedback.kind === 'error' ? 'alert' : 'status'}
                style={{ marginBottom: 0 }}
              >
                <div className="alert-head">
                  <h3 className="alert-title">{createFeedback.title}</h3>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => setCreateFeedback(null)}
                  >
                    Cerrar
                  </button>
                </div>
                <p style={{ margin: 0 }}>{createFeedback.detail}</p>
              </div>
            )}
          </form>
        )}
      </section>

      {/* Policy List Header & Filter */}
      <div className="policy-list-bar">
        <div className="form-row">
          <h2 className="policy-section-heading">
            Políticas Versionadas ({policies.length})
          </h2>
          <label className="policy-checkbox-label">
            <input
              type="checkbox"
              className="checkbox"
              checked={includeArchived}
              onChange={(e) => setIncludeArchived(e.target.checked)}
            />
            Mostrar reglas archivadas
          </label>
        </div>
        <span className="muted-text">
          Promoción: <code className="mono">shadow → propose</code> (≥1 match, 0 conflictos) ·{' '}
          <code className="mono">propose → enforce</code> (≥2 matches, 0 conflictos)
        </span>
      </div>

      {policiesQuery.isLoading && <p className="muted-text">Cargando políticas…</p>}
      {policiesQuery.isError && (
        <div className="alert alert-danger" role="alert">
          <div className="alert-head">
            <h3 className="alert-title">Error cargando políticas</h3>
          </div>
          <p style={{ margin: 0 }}>{(policiesQuery.error as Error).message}</p>
        </div>
      )}

      {!policiesQuery.isLoading && !policiesQuery.isError && policies.length === 0 && (
        <div className="panel empty-state">
          No hay políticas registradas en esta entidad legal. Crea tu primera regla en modo{' '}
          <code className="mono">shadow</code> arriba.
        </div>
      )}

      <div className="policy-grid">
        {policies.map((rule) => (
          <PolicyCard
            key={`${rule.ruleKey}-v${rule.version}`}
            rule={rule}
            feedback={cardFeedback[rule.ruleKey] ?? null}
            onClearFeedback={() =>
              setCardFeedback((prev) => {
                const next = { ...prev };
                delete next[rule.ruleKey];
                return next;
              })
            }
            busy={shadowOutcomeMutation.isPending || transitionMutation.isPending}
            onRecordOutcome={(matched) =>
              shadowOutcomeMutation.mutate({
                ruleKey: rule.ruleKey,
                matched,
                previousMode: rule.mode,
              })
            }
            onTransition={(targetMode) =>
              transitionMutation.mutate({ ruleKey: rule.ruleKey, targetMode })
            }
          />
        ))}
      </div>
    </div>
  );
}

interface PolicyCardProps {
  rule: PolicyRule;
  feedback: CardFeedback | null;
  busy: boolean;
  onClearFeedback: () => void;
  onRecordOutcome: (matched: boolean) => void;
  onTransition: (targetMode: PolicyRuleMode) => void;
}

function PolicyCard({
  rule,
  feedback,
  busy,
  onClearFeedback,
  onRecordOutcome,
  onTransition,
}: PolicyCardProps) {
  const isArchived = rule.mode === 'archived';
  const def = rule.definition;

  return (
    <article className={`policy-card ${isArchived ? 'is-archived' : ''}`}>
      <div className="policy-card-head">
        <div className="policy-card-identity">
          <div className="form-row">
            <h3 className="policy-rule-key mono">{rule.ruleKey}</h3>
            <span className={getModePillClass(rule.mode)}>{rule.mode}</span>
            <span className="pill pill-version mono">v{rule.version}</span>
          </div>
          <span className="muted-text">
            Último evento: <code className="mono">{rule.lastEventType ?? 'created'}</code>
            {rule.lastActorId ? ` · por ${rule.lastActorId}` : ''} ·{' '}
            {formatShortTimestamp(rule.recordedAt)}
          </span>
        </div>

        <PolicyStepper mode={rule.mode} />
      </div>

      {/* Criteria & Evidence Metrics */}
      <div className="policy-body-grid">
        <div className="policy-criteria">
          <span className="field-label">Condiciones de Coincidencia</span>
          <div className="policy-chip-row">
            <span className="criteria-chip mono">
              RUT: {def.matchIssuerRut ?? 'Cualquiera'}
            </span>
            <span className="criteria-chip mono">
              Doc: {def.matchDocumentType ? def.matchDocumentType.toUpperCase() : 'Cualquiera'}
            </span>
            <span className="criteria-chip mono">
              Tope:{' '}
              {def.maxAmountClp !== undefined
                ? `≤ $${def.maxAmountClp.toLocaleString('es-CL')} CLP`
                : 'Sin tope'}
            </span>
          </div>

          <div className="policy-recommendation">
            <span className="field-label">Acción Sugerida</span>
            <div className="form-row">
              <code className="mono policy-action-code">{def.recommendedAction}</code>
              {def.recommendedAction === 'approve_for_payment' && (
                <span className="pill pill-missing" title="Guardrail cl.rpetc_cession">
                  Requiere CLEAN + TTL
                </span>
              )}
            </div>
            <p className="policy-rationale">{def.rationaleTemplate}</p>
          </div>
        </div>

        <div className="policy-metrics">
          <div className="policy-counter">
            <span className="kpi-label">Shadow Matches</span>
            <strong className="policy-counter-value success mono">{rule.shadowMatches}</strong>
            <span className="muted-text">
              {rule.mode === 'shadow'
                ? 'Meta propose: ≥ 1'
                : rule.mode === 'propose'
                  ? 'Meta enforce: ≥ 2'
                  : 'Evidencia acumulada'}
            </span>
          </div>
          <div className="policy-counter">
            <span className="kpi-label">Shadow Conflicts</span>
            <strong
              className={`policy-counter-value mono ${
                rule.shadowConflicts > 0 ? 'danger' : ''
              }`}
            >
              {rule.shadowConflicts}
            </strong>
            <span className="muted-text">
              {rule.mode === 'enforce'
                ? 'Conflicto auto-degrada a propose'
                : '0 conflictos para promover'}
            </span>
          </div>
        </div>
      </div>

      {/* Controls */}
      <div className="policy-actions-bar">
        <div className="policy-action-group">
          <span className="field-label">Evidencia Shadow</span>
          <div className="form-row">
            <button
              type="button"
              className="btn btn-sm"
              disabled={busy || isArchived}
              onClick={() => onRecordOutcome(true)}
            >
              + Match
            </button>
            <button
              type="button"
              className="btn btn-sm btn-outline-danger"
              disabled={busy || isArchived}
              title={
                rule.mode === 'enforce'
                  ? 'Registrar un conflicto en modo enforce degrada automáticamente esta regla a propose'
                  : 'Registrar un conflicto entre la regla y el criterio humano'
              }
              onClick={() => onRecordOutcome(false)}
            >
              + Conflict
            </button>
          </div>
          {rule.mode === 'enforce' && (
            <span className="policy-conflict-note">
              En <code className="mono">enforce</code>, un conflicto degrada automáticamente a{' '}
              <code className="mono">propose</code>.
            </span>
          )}
        </div>

        <div className="policy-action-group">
          <span className="field-label">Transiciones de Ciclo de Vida</span>
          <div className="form-row">
            {rule.mode === 'shadow' && (
              <>
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  disabled={busy}
                  onClick={() => onTransition('propose')}
                >
                  Promote to Propose
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={busy}
                  title="El motor verificará que no se salte la etapa propose (409 CANNOT_SKIP_PROPOSE_STAGE)"
                  onClick={() => onTransition('enforce')}
                >
                  Promote to Enforce
                </button>
              </>
            )}

            {rule.mode === 'propose' && (
              <>
                <button
                  type="button"
                  className="btn btn-sm btn-success"
                  disabled={busy}
                  onClick={() => onTransition('enforce')}
                >
                  Promote to Enforce
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={busy}
                  onClick={() => onTransition('shadow')}
                >
                  Demote to Shadow
                </button>
              </>
            )}

            {rule.mode === 'enforce' && (
              <>
                <button
                  type="button"
                  className="btn btn-sm btn-warning"
                  disabled={busy}
                  onClick={() => onTransition('propose')}
                >
                  Demote to Propose
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={busy}
                  onClick={() => onTransition('shadow')}
                >
                  Demote to Shadow
                </button>
              </>
            )}

            {!isArchived ? (
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                disabled={busy}
                onClick={() => onTransition('archived')}
              >
                Archive
              </button>
            ) : (
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                disabled={busy}
                title="Estado terminal: intentar transicionar devuelve 409 ARCHIVED_RULE_IS_TERMINAL"
                onClick={() => onTransition('shadow')}
              >
                Terminal (ARCHIVED)
              </button>
            )}
          </div>
        </div>
      </div>

      {feedback && (
        <div
          className={`alert policy-card-alert ${
            feedback.kind === 'error'
              ? 'alert-danger'
              : feedback.kind === 'warning'
                ? 'alert-draft'
                : 'alert-success'
          }`}
          role={feedback.kind === 'error' ? 'alert' : 'status'}
        >
          <div className="alert-head">
            <h4 className="alert-title">
              {feedback.title}
              {feedback.code && (
                <span className="pill pill-version mono" style={{ marginLeft: 8 }}>
                  {feedback.code}
                </span>
              )}
            </h4>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={onClearFeedback}
            >
              Descartar
            </button>
          </div>
          <p style={{ margin: 0 }}>{feedback.detail}</p>
        </div>
      )}
    </article>
  );
}
