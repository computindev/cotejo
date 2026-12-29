import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@ui-sdk/react/alert-dialog';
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
  type PolicyRuleMode,
} from './api';
import { Loading } from './Loading';
import { useOverview } from './SideStatus';
import { documentName } from './controles/ControlView';
import { ACTION_COPY, describeError, formatClp, formatWhen } from './copy-es';
import { UiSelect } from './ui/controls';

/** What each stage changes on screen. No stage decides anything by itself. */
const STAGES: readonly { mode: PolicyRuleMode; label: string; mark: string; explain: string }[] = [
  { mode: 'enforce', label: 'De confianza', mark: 'mark', explain: 'Su propuesta aparece primero en Cesiones. Un solo error le quita la confianza.' },
  { mode: 'propose', label: 'Proponen', mark: 'mark mark-missing', explain: 'Su propuesta aparece a lápiz en Cesiones y una persona decide.' },
  { mode: 'shadow', label: 'En prueba', mark: 'mark mark-done', explain: 'Todavía no aparecen en ninguna factura. Anota si habrían acertado.' },
  { mode: 'archived', label: 'Archivadas', mark: 'mark mark-done', explain: 'Ya no se usan. Quedan aquí como historial.' },
];

/** Matches a rule needs to reach each stage; the server checks them again. */
const NEXT: Partial<Record<PolicyRuleMode, { mode: PolicyRuleMode; needs: number; action: string }>> = {
  shadow: { mode: 'propose', needs: 1, action: 'Empezar a proponer' },
  propose: { mode: 'enforce', needs: 2, action: 'Marcar de confianza' },
};

/** The two answers Cesiones can act on. */
const ACTIONS = ['hold_payment', 'redirect_to_cessionaire'] as const satisfies readonly DecisionAction[];
const DOCUMENTS = ['dte_33', 'dte_34', 'dte_56'] as const satisfies readonly PolicyDocumentType[];

function explainError(err: unknown): string {
  if (err instanceof ApiError && err.reason) return describePolicyReason(err.reason);
  if (err instanceof ApiError && err.code === 'POLICY_ALREADY_EXISTS') return describePolicyReason(err.code);
  return describeError(err);
}

function useSupplierNames() {
  return new Map(useOverview().data?.suppliers?.map(({ rut, name }) => [rut, name]) ?? []);
}

const DOCUMENT_OPTIONS = [
  ...DOCUMENTS.map((type) => ({ value: type, label: documentName(type) })),
  { value: 'any' as const, label: 'Cualquier documento' },
];
const ACTION_OPTIONS = ACTIONS.map((value) => ({ value, label: ACTION_COPY[value] }));

function RuleForm() {
  const queryClient = useQueryClient();
  const names = useSupplierNames();
  const [rut, setRut] = useState('');
  const [documentType, setDocumentType] = useState<PolicyDocumentType | 'any'>('dte_33');
  const [max, setMax] = useState('');
  const [action, setAction] = useState<DecisionAction>('hold_payment');
  const [rationale, setRationale] = useState('');
  const create = useMutation({
    mutationFn: () => {
      const issuer = rut.trim() && normalizeRutClient(rut);
      return createPolicy({
        ruleKey: `${action}-${issuer || 'todos'}-${Date.now()}`,
        definition: {
          recommendedAction: action,
          rationaleTemplate: rationale.trim(),
          ...(issuer ? { matchIssuerRut: issuer } : {}),
          ...(documentType !== 'any' ? { matchDocumentType: documentType } : {}),
          ...(max ? { maxAmountClp: Number(max) } : {}),
        },
      });
    },
    onSuccess: () => {
      setRut('');
      setMax('');
      setRationale('');
      return queryClient.invalidateQueries({ queryKey: ['policies'] });
    },
  });
  return (
    <form className="card rule-form" aria-label="Nueva regla" onSubmit={(event) => { event.preventDefault(); create.mutate(); }}>
      <h2 className="section-title">Nueva regla</h2>
      <div className="rule-fields">
        <label className="field">
          <span className="field-label">Si la factura es de</span>
          <input className="input" list="rule-suppliers" value={rut} placeholder="Cualquier proveedor" pattern="[0-9.]+-?[0-9kK]" title="Un RUT, por ejemplo 76.086.428-5"
            onChange={(e) => setRut(e.target.value)} />
          <datalist id="rule-suppliers">{[...names].map(([value, name]) => <option key={value} value={value}>{name}</option>)}</datalist>
        </label>
        <UiSelect
          label="y es una"
          value={documentType}
          onValueChange={setDocumentType}
          options={DOCUMENT_OPTIONS}
        />
        <label className="field">
          <span className="field-label">de hasta</span>
          <input className="input" type="number" inputMode="numeric" min={0} step={1} value={max} placeholder="Cualquier monto" onChange={(e) => setMax(e.target.value)} />
        </label>
        <UiSelect
          label="proponer"
          value={action}
          onValueChange={setAction}
          options={ACTION_OPTIONS}
        />
      </div>
      <label className="field">
        <span className="field-label">Motivo que se propondrá</span>
        <input className="input" required minLength={3} maxLength={500} value={rationale} placeholder="Este proveedor suele ceder sus facturas" onChange={(e) => setRationale(e.target.value)} />
      </label>
      <div className="button-row">
        <button type="submit" className="btn btn-primary" disabled={create.isPending || rationale.trim().length < 3}>
          {create.isPending ? 'Creando…' : 'Crear en prueba'}
        </button>
        {create.isSuccess && <span role="status">Regla creada. Está en prueba.</span>}
      </div>
      {create.isError && <p className="error-text" role="alert">{explainError(create.error)}</p>}
    </form>
  );
}

function RuleRow({ rule, canDecide }: { rule: PolicyRule; canDecide: boolean }) {
  const queryClient = useQueryClient();
  const names = useSupplierNames();
  const change = useMutation({
    mutationFn: (to: PolicyRuleMode | boolean) =>
      typeof to === 'boolean' ? recordPolicyShadowOutcome(rule.ruleKey, to) : transitionPolicyMode(rule.ruleKey, to),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['policies'] }),
  });
  const { matchIssuerRut: rut, matchDocumentType: type, maxAmountClp: max, recommendedAction, rationaleTemplate } = rule.definition;
  const next = NEXT[rule.mode];
  const missing = next ? Math.max(0, next.needs - rule.shadowMatches) : 0;
  const button = (label: string, to: PolicyRuleMode | boolean, style = '') => (
    <button type="button" className={`btn btn-sm ${style}`} disabled={change.isPending} onClick={() => change.mutate(to)}>{label}</button>
  );
  const title = `${type ? documentName(type) : 'Cualquier documento'} de ${rut ? (names.get(rut) ?? rut) : 'cualquier proveedor'}${max === undefined ? '' : ` hasta ${formatClp(max)}`}`;
  return (
    <li className="invoice-row" aria-label={title}>
      <div className="rule-line">
        <div>
          <h3 className="card-title break-word">{title}</h3>
          <p className="rule-proposal"><span className="pencil">{ACTION_COPY[recommendedAction]}</span> <span className="break-word">{rationaleTemplate}</span></p>
          <p className="muted-text break-word">
            Último cambio {formatWhen(rule.recordedAt)}{rule.lastActorId ? ` · ${rule.lastActorId}` : ''}
          </p>
        </div>
        <div className="tally">
          <span><b>{rule.shadowMatches}</b> {rule.shadowMatches === 1 ? 'acierto' : 'aciertos'}</span>
          <span className={rule.shadowConflicts ? 'tally-bad' : undefined}><b>{rule.shadowConflicts}</b> {rule.shadowConflicts === 1 ? 'error' : 'errores'}</span>
        </div>
      </div>
      {next && (rule.shadowConflicts > 0 || missing > 0) && (
        <p className="muted-text">
          {rule.shadowConflicts > 0
            ? 'Se equivocó, así que ya no puede avanzar. Archívala y crea una más precisa.'
            : `${missing === 1 ? 'Falta 1 acierto' : `Faltan ${missing} aciertos`} para avanzar.`}
        </p>
      )}
      {canDecide && rule.mode !== 'archived' && (
        <div className="button-row">
          {button('Acertó', true)}
          {button('Se equivocó', false)}
          {next && rule.shadowConflicts === 0 && missing === 0 && button(next.action, next.mode, 'btn-primary')}
          {rule.mode === 'enforce' && button('Quitar la confianza', 'propose')}
          {rule.mode === 'propose' && button('Volver a prueba', 'shadow')}
          <AlertDialog>
            <AlertDialogTrigger className="btn btn-sm btn-ghost" disabled={change.isPending}>
              Archivar
            </AlertDialogTrigger>
            <AlertDialogBackdrop className="sheet-back" />
            <AlertDialogContent className="alert-dialog">
              <AlertDialogTitle className="section-title">Archivar esta regla</AlertDialogTitle>
              <AlertDialogDescription className="muted-text">
                Archivar no se puede deshacer. La regla dejará de proponerse en Cesiones y quedará solo como historial.
              </AlertDialogDescription>
              {change.isError && <p className="error-text" role="alert">{explainError(change.error)}</p>}
              <div className="button-row">
                <AlertDialogClose className="btn btn-sm btn-ghost" disabled={change.isPending}>
                  Cancelar
                </AlertDialogClose>
                <AlertDialogClose
                  className="btn btn-sm btn-danger"
                  disabled={change.isPending}
                  action={() => change.mutateAsync('archived')}
                >
                  {change.isPending ? 'Archivando…' : 'Archivar para siempre'}
                </AlertDialogClose>
              </div>
            </AlertDialogContent>
          </AlertDialog>
        </div>
      )}
      {change.isError && <p className="error-text" role="alert">{explainError(change.error)}</p>}
    </li>
  );
}

export function PolicyPanel({ canDecide }: { canDecide: boolean }) {
  const policies = useQuery({ queryKey: ['policies', 'all'], queryFn: () => fetchPolicies(true) });
  return (
    <div className="page">
      <p className="lead">
        Una regla recuerda qué haces siempre con cierto proveedor y te lo propone en Cesiones.
        Nunca paga, aprueba ni retiene por su cuenta.
      </p>
      {canDecide && <RuleForm />}
      {policies.isError && (
        <>
          <p className="error-text" role="alert">{describeError(policies.error)}</p>
          <button type="button" className="btn fit" onClick={() => void policies.refetch()}>Reintentar</button>
        </>
      )}
      {policies.isPending && <Loading label="Cargando las reglas…" rows={2} />}
      {policies.data?.length === 0 && <p>Todavía no hay reglas.</p>}
      {STAGES.map(({ mode, label, mark, explain }) => {
        const rules = policies.data?.filter((rule) => rule.mode === mode) ?? [];
        return rules.length > 0 && (
          <section key={mode} className="reason-group" aria-label={label}>
            <div className="reason">
              <h2 className={mark}>{label}</h2>
              <p>{explain}</p>
            </div>
            <ul className="plain-list ledger">
              {rules.map((rule) => <RuleRow key={rule.ruleKey} rule={rule} canDecide={canDecide} />)}
            </ul>
          </section>
        );
      })}
    </div>
  );
}
