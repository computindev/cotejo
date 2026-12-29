import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  fetchSession,
  setActiveEntityGuardScope,
  signOut,
  switchActiveEntity,
  type AppView,
} from './api';
import { ApiKeysPanel } from './ApiKeysPanel';
import { AuditDrawer } from './AuditDrawer';
import { ClaimWindowPanel } from './ClaimWindowPanel';
import { DuplicatesPanel } from './DuplicatesPanel';
import { ExceptionInbox } from './ExceptionInbox';
import { PolicyPanel } from './PolicyPanel';
import { ReconciliationPanel } from './ReconciliationPanel';
import { SignInPanel } from './SignInPanel';
import { ConnectAiPanel } from './agentes/ConnectAiPanel';
import { CopilotDrawer, type CopilotRequest } from './ayuda/CopilotDrawer';
import { CargaPage } from './carga/CargaPage';
import { describeError } from './copy-es';
import { MulticompanyPanel } from './multiempresa/MulticompanyPanel';
import { BatchHistory } from './pagos/BatchHistory';
import { SemaforoHome } from './pagos/SemaforoHome';

const MAIN_VIEWS: ReadonlyArray<[AppView, string]> = [
  ['pagos', 'Pagos'],
  ['cargar', 'Cargar archivos'],
  ['nominas', 'Nóminas'],
];

const MORE_VIEWS: ReadonlyArray<[AppView, string]> = [
  ['multicompany', 'Multiempresa y móvil'],
  ['guia', 'Guía móvil (demo)'],
  ['inbox', 'Bandeja'],
  ['reconciliation', 'Conciliación'],
  ['duplicates', 'Duplicados'],
  ['claim-window', 'Plazo 8d'],
  ['policies', 'Políticas'],
  ['agentes', 'Conectar asistente'],
  ['keys', 'Claves MCP'],
];

/** Mirrors the server's roles only to hide buttons; the server enforces them. */
const FINANCE_ROLES: ReadonlySet<string> = new Set(['owner', 'admin', 'cfo', 'controller']);
const INVITATION_ADMIN_ROLES: ReadonlySet<string> = new Set(['owner', 'admin']);
const REVIEW_ROLES: ReadonlySet<string> = new Set([
  'owner',
  'admin',
  'cfo',
  'controller',
  'analyst',
]);

export interface AppShellProps {
  view: AppView;
  filter: 'exceptions' | 'all';
  initialAuditId?: string;
  initialAsOf?: string;
  onChangeView: (next: AppView) => void;
  onChangeFilter: (next: 'exceptions' | 'all') => void;
}

export function AppShell({
  view,
  filter,
  initialAuditId,
  initialAsOf,
  onChangeView,
  onChangeFilter,
}: AppShellProps) {
  const queryClient = useQueryClient();
  const moreRef = useRef<HTMLDetailsElement>(null);
  const [auditId, setAuditId] = useState<string | null>(initialAuditId ?? null);
  const [helpOpen, setHelpOpen] = useState(false);
  const [helpRequest, setHelpRequest] = useState<CopilotRequest | null>(null);

  const sessionQuery = useQuery({ queryKey: ['session'], queryFn: fetchSession, retry: false });

  useEffect(() => {
    setActiveEntityGuardScope(sessionQuery.data?.activeScope ?? null);
  }, [
    sessionQuery.data?.activeScope?.tenantId,
    sessionQuery.data?.activeScope?.legalEntityId,
    sessionQuery.data?.activeScope?.rut,
  ]);

  /** Drops every cached row, so one company's data never shows under another's name. */
  const forgetCompanyData = () => {
    setAuditId(null);
    setHelpOpen(false);
    setHelpRequest(null);
    queryClient.removeQueries({ predicate: (q) => q.queryKey[0] !== 'session' });
  };

  const switchMutation = useMutation({
    mutationFn: async (to: { tenantId: string; legalEntityId: string }) =>
      (await switchActiveEntity(to.tenantId, to.legalEntityId)) ?? (await fetchSession()),
    onSuccess: (next) => {
      setActiveEntityGuardScope(next?.activeScope ?? null);
      queryClient.setQueryData(['session'], next);
      forgetCompanyData();
    },
  });
  const signOutMutation = useMutation({
    mutationFn: signOut,
    onSuccess: () => {
      setActiveEntityGuardScope(null);
      queryClient.setQueryData(['session'], null);
      forgetCompanyData();
    },
  });

  if (sessionQuery.isPending) return <p className="muted-text page">Cargando…</p>;
  if (sessionQuery.isError) {
    return (
      <div className="page">
        <p className="error-text" role="alert">
          {describeError(sessionQuery.error)}
        </p>
        <button type="button" className="btn" onClick={() => void sessionQuery.refetch()}>
          Reintentar
        </button>
      </div>
    );
  }
  const session = sessionQuery.data;
  if (!session) {
    return (
      <main className="cotejo-shell">
        <SignInPanel />
      </main>
    );
  }

  const { activeScope, memberships, user } = session;
  if (!activeScope) {
    return (
      <main className="cotejo-shell">
        <div className="page">
          <section className="card" role="alert" data-testid="no-active-entity-scope">
            <h1 className="page-title">El acceso a la empresa activa ya no está vigente</h1>
            <p className="muted-text">
              La invitación fue revocada o la empresa fue quitada de tu cartera. No se muestra
              información de esa entidad.
            </p>
            {memberships.length > 0 ? (
              <div className="mc-portfolio-grid">
                {memberships.map((m) => (
                  <button
                    key={`${m.tenantId}:${m.legalEntityId}`}
                    type="button"
                    className="btn btn-primary"
                    disabled={switchMutation.isPending}
                    onClick={() => switchMutation.mutate(m)}
                  >
                    Abrir {m.legalName}
                    {m.rut ? ` (${m.rut})` : ''}
                  </button>
                ))}
              </div>
            ) : (
              <p className="muted-text">No tienes otras empresas vigentes en esta sesión.</p>
            )}
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => signOutMutation.mutate()}
            >
              Cerrar sesión
            </button>
          </section>
        </div>
      </main>
    );
  }

  const scopeKey = `${activeScope.tenantId}:${activeScope.legalEntityId}`;
  const membership = memberships.find((m) => `${m.tenantId}:${m.legalEntityId}` === scopeKey);
  const companyName = activeScope.legalName ?? membership?.legalName ?? 'tu empresa';
  const canDecide = FINANCE_ROLES.has(membership?.role ?? '');
  const canManageInvitations = INVITATION_ADMIN_ROLES.has(membership?.role ?? '');
  const canReviewTemplates = REVIEW_ROLES.has(membership?.role ?? '');
  const backToInbox = () => onChangeView('inbox');

  const renderView = (): ReactNode => {
    switch (view) {
      case 'multicompany':
        return (
          <MulticompanyPanel
            canManageInvitations={canManageInvitations}
            canReviewTemplates={canReviewTemplates}
            onSwitchEntity={(target) => switchMutation.mutate(target)}
            onInspectObligation={setAuditId}
          />
        );
      case 'cargar':
        return <CargaPage onDone={() => onChangeView('pagos')} />;
      case 'nominas':
        return <BatchHistory />;
      case 'agentes':
        return <ConnectAiPanel />;
      case 'inbox':
        return (
          <ExceptionInbox
            filter={filter}
            auditOpen={auditId !== null}
            onInspectObligation={setAuditId}
            onChangeFilter={onChangeFilter}
          />
        );
      case 'reconciliation':
        return (
          <ReconciliationPanel onBackToInbox={backToInbox} onInspectObligation={setAuditId} />
        );
      case 'duplicates':
        return <DuplicatesPanel onBackToInbox={backToInbox} onInspectObligation={setAuditId} />;
      case 'claim-window':
        return <ClaimWindowPanel onBackToInbox={backToInbox} onInspectObligation={setAuditId} />;
      case 'policies':
        return <PolicyPanel onBackToInbox={backToInbox} />;
      case 'keys':
        return (
          <ApiKeysPanel
            activeEntityName={activeScope.legalName}
            activeEntityRut={activeScope.rut}
            onBackToInbox={backToInbox}
          />
        );
      default:
        return (
          <SemaforoHome
            companyName={companyName}
            canDecide={canDecide}
            onUpload={() => onChangeView('cargar')}
            onHistory={() => onChangeView('nominas')}
            onInspect={setAuditId}
            onAsk={(obligationId, question) => {
              setHelpRequest({ obligationId, question });
              setHelpOpen(true);
            }}
          />
        );
    }
  };

  const navButton = ([key, label]: readonly [AppView, string]) => (
    <button
      key={key}
      type="button"
      className={`btn btn-seg ${view === key ? 'active' : ''}`}
      aria-current={view === key ? 'page' : undefined}
      onClick={() => {
        if (moreRef.current) moreRef.current.open = false;
        onChangeView(key);
      }}
    >
      {label}
    </button>
  );

  return (
    <div className="cotejo-shell">
      <header className="app-header">
        <div className="app-header-row">
          <strong className="app-brand">Cotejo</strong>
          <section className="session-bar" aria-label="Sesión y empresa activa">
            {memberships.length > 1 ? (
              <select
                className="select select-compact"
                value={scopeKey}
                disabled={switchMutation.isPending}
                aria-label="Cambiar entidad legal activa"
                onChange={(e) => {
                  const chosen = memberships.find(
                    (m) => `${m.tenantId}:${m.legalEntityId}` === e.target.value,
                  );
                  if (chosen) switchMutation.mutate(chosen);
                }}
              >
                {memberships.map((m) => (
                  <option
                    key={`${m.tenantId}:${m.legalEntityId}`}
                    value={`${m.tenantId}:${m.legalEntityId}`}
                  >
                    {m.legalName}
                    {m.rut ? ` (${m.rut})` : ''}
                  </option>
                ))}
              </select>
            ) : (
              <span className="entity-badge">
                {companyName}
                {activeScope.rut ? ` · ${activeScope.rut}` : ''}
              </span>
            )}
            <span className="session-user-pill" title={user.name ?? user.email}>
              {user.email}
            </span>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              disabled={signOutMutation.isPending}
              onClick={() => signOutMutation.mutate()}
            >
              Salir
            </button>
          </section>
        </div>
        <div className="app-header-row">
          <nav className="app-nav" aria-label="Vistas principales">
            {MAIN_VIEWS.map(navButton)}
            <details ref={moreRef} className="more-menu">
              <summary className="btn btn-seg">Más ▾</summary>
              <div className="more-menu-items">{MORE_VIEWS.map(navButton)}</div>
            </details>
          </nav>
          <button
            type="button"
            className="btn"
            aria-expanded={helpOpen}
            onClick={() => {
              setHelpRequest(null);
              setHelpOpen(!helpOpen);
            }}
          >
            Ayuda
          </button>
        </div>
      </header>

      {(switchMutation.isError || signOutMutation.isError) && (
        <p className="error-text" role="alert">
          {describeError(switchMutation.error ?? signOutMutation.error)}
        </p>
      )}

      {/* The key remounts the view, so no selection survives a company change. */}
      <main key={scopeKey}>{renderView()}</main>

      {helpOpen && (
        <CopilotDrawer
          key={`help-${scopeKey}`}
          request={helpRequest}
          onInspect={setAuditId}
          onClose={() => {
            // Escape closes the history on top first.
            if (!auditId) setHelpOpen(false);
          }}
        />
      )}
      {auditId && (
        <AuditDrawer
          obligationId={auditId}
          {...(initialAsOf && auditId === initialAuditId ? { initialAsOf } : {})}
          onClose={() => setAuditId(null)}
        />
      )}
    </div>
  );
}
