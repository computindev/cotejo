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
  createMcpApiKey,
  fetchMcpApiKeys,
  fetchServerHealth,
  getMcpApiKeyStatus,
  revokeMcpApiKey,
  type McpApiKeyLifecycleStatus,
  type McpApiKeySummary,
} from './api';
import { useCopy } from './browser';
import { Loading } from './Loading';
import { VaultPanel } from './VaultPanel';
import { describeError } from './copy-es';

const GROUPS: readonly { status: McpApiKeyLifecycleStatus; label: string; mark: string; explain: string }[] = [
  { status: 'active', label: 'Funcionan', mark: 'mark', explain: 'Quien tenga una de estas claves puede consultar esta empresa.' },
  { status: 'expired', label: 'Vencidas', mark: 'mark mark-done', explain: 'Dejaron de funcionar al cumplir su plazo.' },
  { status: 'revoked', label: 'Revocadas', mark: 'mark mark-done', explain: 'Alguien las cortó. Quedan aquí como historial.' },
];

/** With the year: a key can last until the next one. */
const formatDate = (iso: string) =>
  new Date(iso).toLocaleDateString('es-CL', { timeZone: 'America/Santiago', day: '2-digit', month: '2-digit', year: 'numeric' });

function lifeOf(key: McpApiKeySummary): string {
  if (key.revokedAt) return `revocada el ${formatDate(key.revokedAt)}`;
  return key.expiresAt ? `vence el ${formatDate(key.expiresAt)}` : 'no vence';
}

function KeyForm() {
  const queryClient = useQueryClient();
  const [label, setLabel] = useState('');
  const [days, setDays] = useState('90');
  const [drafts, setDrafts] = useState(false);
  const [copyState, copy] = useCopy();
  const create = useMutation({
    mutationFn: () => createMcpApiKey({
      label: label.trim(),
      scopes: drafts ? ['mcp:read', 'mcp:draft'] : ['mcp:read'],
      ...(days ? { expiresInDays: Number(days) } : {}),
    }),
    onSuccess: () => {
      setLabel('');
      return queryClient.invalidateQueries({ queryKey: ['apiKeys'] });
    },
  });
  if (create.data) {
    const { rawKey } = create.data;
    return (
      <section className="card" aria-label="Clave nueva">
        <h2 className="section-title break-word">Copia la clave de {create.data.label}</h2>
        <p>No se volverá a mostrar.</p>
        <pre className="payload-pre" data-testid="created-raw-key">{rawKey}</pre>
        <div className="button-row">
          <button type="button" className="btn btn-primary" onClick={() => void copy(rawKey)}>Copiar</button>
          <button type="button" className="btn btn-ghost" onClick={() => create.reset()}>Ya la guardé</button>
          {copyState === 'copied' && <span role="status">Copiada.</span>}
        </div>
        {copyState === 'failed' && <p className="warning-text">No pudimos copiar. Selecciona el texto y cópialo.</p>}
      </section>
    );
  }
  return (
    <form className="card" aria-label="Nueva clave" onSubmit={(event) => { event.preventDefault(); create.mutate(); }}>
      <h2 className="section-title">Nueva clave</h2>
      <p>Para Claude o Cursor es más fácil <a href="/configuracion/asistente">conectar el asistente</a>: crea la clave y la configuración juntas.</p>
      <div className="rule-fields">
        <label className="field">
          <span className="field-label">Quién la usará</span>
          <input className="input" required minLength={2} maxLength={120} value={label} placeholder="Asistente de tesorería" onChange={(e) => setLabel(e.target.value)} />
        </label>
        <label className="field">
          <span className="field-label">Cuánto dura</span>
          <select className="select" value={days} onChange={(e) => setDays(e.target.value)}>
            <option value="30">30 días</option>
            <option value="90">90 días</option>
            <option value="180">180 días</option>
            <option value="365">1 año</option>
            <option value="">No vence</option>
          </select>
        </label>
      </div>
      <label className="check-row">
        <input type="checkbox" className="checkbox" checked={drafts} onChange={(e) => setDrafts(e.target.checked)} />
        <span>Permitir que también prepare solicitudes para que una persona las apruebe</span>
      </label>
      <button type="submit" className="btn btn-primary fit" disabled={create.isPending || label.trim().length < 2}>
        {create.isPending ? 'Creando…' : 'Crear clave'}
      </button>
      {create.isError && <p className="error-text" role="alert">{describeError(create.error)}</p>}
    </form>
  );
}

function KeyRow({ item, canManage }: { item: McpApiKeySummary; canManage: boolean }) {
  const queryClient = useQueryClient();
  const revoke = useMutation({
    mutationFn: () => revokeMcpApiKey(item.id),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['apiKeys'] }),
  });
  return (
    <li className="invoice-row" aria-label={item.label}>
      <div className="rule-line">
        <div>
          <h3 className="card-title break-word">{item.label}</h3>
          <p className="muted-text break-word">
            {item.scopes.includes('mcp:draft') ? 'Consulta y prepara solicitudes' : 'Solo consulta'}
            {' · '}creada el {formatDate(item.createdAt)} · {lifeOf(item)} · <span className="mono">{item.keyPrefix}…</span>
          </p>
        </div>
        {canManage && getMcpApiKeyStatus(item) === 'active' && (
          <AlertDialog>
            <AlertDialogTrigger className="btn btn-sm" aria-label={`Revocar ${item.label}`}>
              Revocar
            </AlertDialogTrigger>
            <AlertDialogBackdrop className="sheet-back" />
            <AlertDialogContent className="alert-dialog">
              <AlertDialogTitle className="section-title">Revocar {item.label}</AlertDialogTitle>
              <AlertDialogDescription className="muted-text">
                Dejará de funcionar ahora y no se puede deshacer.
              </AlertDialogDescription>
              {revoke.isError && (
                <p className="error-text" role="alert">{describeError(revoke.error)}</p>
              )}
              <div className="button-row">
                <AlertDialogClose className="btn btn-sm btn-ghost" disabled={revoke.isPending}>
                  Cancelar
                </AlertDialogClose>
                <AlertDialogClose
                  className="btn btn-sm btn-danger"
                  disabled={revoke.isPending}
                  action={() => revoke.mutateAsync()}
                >
                  {revoke.isPending ? 'Revocando…' : 'Revocar para siempre'}
                </AlertDialogClose>
              </div>
            </AlertDialogContent>
          </AlertDialog>
        )}
      </div>
    </li>
  );
}

export function ApiKeysPanel({ canManage, companyName, companyRut }: { canManage: boolean; companyName: string; companyRut: string | null }) {
  const keys = useQuery({ queryKey: ['apiKeys'], queryFn: fetchMcpApiKeys });
  const health = useQuery({ queryKey: ['serverHealth'], queryFn: fetchServerHealth, staleTime: 60_000 });
  return (
    <div className="page">
      <p className="lead">
        Una clave deja que un asistente consulte solo esta empresa. No puede aprobar, pagar ni cambiar nada.
      </p>
      {canManage ? <KeyForm /> : <p>Solo el dueño, un administrador o el CFO pueden crear o revocar claves.</p>}
      {keys.isError && (
        <>
          <p className="error-text" role="alert">{describeError(keys.error)}</p>
          <button type="button" className="btn fit" onClick={() => void keys.refetch()}>Reintentar</button>
        </>
      )}
      {keys.isPending && <Loading label="Cargando las claves…" rows={2} />}
      {keys.data?.length === 0 && <p>Todavía no hay claves.</p>}
      {GROUPS.map(({ status, label, mark, explain }) => {
        const items = keys.data?.filter((key) => getMcpApiKeyStatus(key) === status) ?? [];
        return items.length > 0 && (
          <section key={status} className="reason-group" aria-label={label}>
            <div className="reason">
              <h2 className={mark}>{label} · {items.length}</h2>
              <p>{explain}</p>
            </div>
            <ul className="plain-list ledger">
              {items.map((item) => <KeyRow key={item.id} item={item} canManage={canManage} />)}
            </ul>
          </section>
        );
      })}
      {health.data?.vaultConfigured === false && (
        <p className="muted-text">Este servidor no guarda claves de bancos ni del SII.</p>
      )}
      {health.data && health.data.vaultConfigured !== false && (
        <VaultPanel activeEntityName={companyName} activeEntityRut={companyRut} />
      )}
    </div>
  );
}
