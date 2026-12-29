import { useEffect, useState, type ReactNode } from 'react';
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
import { Icon, type IconName } from './Icon';
import { Loading } from './Loading';
import { PolicyPanel } from './PolicyPanel';
import { ReconciliationPanel } from './ReconciliationPanel';
import { FileFreshness, useOverview } from './SideStatus';
import { SignInPanel } from './SignInPanel';
import { ConnectAiPanel } from './agentes/ConnectAiPanel';
import { CopilotDrawer, type CopilotRequest } from './ayuda/CopilotDrawer';
import { useWide } from './browser';
import { CargaPage } from './carga/CargaPage';
import { describeError } from './copy-es';
import { MulticompanyPanel } from './multiempresa/MulticompanyPanel';
import { BatchHistory } from './pagos/BatchHistory';
import { SemaforoHome } from './pagos/SemaforoHome';
import { isDark, saveTheme } from './theme';

type NavItem = readonly [view: AppView, label: string, phoneLabel?: string];

const MAIN_VIEWS: readonly NavItem[] = [
  ['pagos', 'Pagos'],
  ['cargar', 'Cargar archivos', 'Cargar'],
  ['nominas', 'Nóminas'],
];

const CONTROL_VIEWS: readonly NavItem[] = [
  ['inbox', 'Cesiones'],
  ['reconciliation', 'Conciliación'],
  ['duplicates', 'Duplicados'],
  ['claim-window', 'Plazo de reclamo'],
];

const PORTFOLIO_VIEWS: readonly NavItem[] = [
  ['multicompany', 'Multiempresa y móvil'],
  ['guia', 'Guía móvil (demo)'],
];

const SETTINGS_VIEWS: readonly NavItem[] = [
  ['cuenta', 'Cuenta'],
  ['policies', 'Políticas'],
  ['agentes', 'Conectar asistente'],
  ['keys', 'Claves'],
];

const includes = (items: readonly NavItem[], view: AppView) => items.some(([key]) => key === view);

/** Mirrors the server's roles only to hide buttons; the server enforces them. */
const FINANCE_ROLES: ReadonlySet<string> = new Set(['owner', 'admin', 'cfo', 'controller']);
const KEY_ROLES: ReadonlySet<string> = new Set(['owner', 'admin', 'cfo']);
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
  initialAuditId?: string;
  initialAsOf?: string;
  onChangeView: (next: AppView) => void;
}

export function AppShell({
  view,
  initialAuditId,
  initialAsOf,
  onChangeView,
}: AppShellProps) {
  const queryClient = useQueryClient();
  const [auditId, setAuditId] = useState<string | null>(initialAuditId ?? null);
  const [helpOpen, setHelpOpen] = useState(false);
  const [helpRequest, setHelpRequest] = useState<CopilotRequest | null>(null);

  const [dark, setDark] = useState(isDark);
  const wide = useWide();

  const sessionQuery = useQuery({ queryKey: ['session'], queryFn: fetchSession, retry: false });

  useEffect(() => {
    setActiveEntityGuardScope(sessionQuery.data?.activeScope ?? null);
  }, [
    sessionQuery.data?.activeScope?.tenantId,
    sessionQuery.data?.activeScope?.legalEntityId,
    sessionQuery.data?.activeScope?.rut,
  ]);

  const overview = useOverview(Boolean(sessionQuery.data?.activeScope)).data;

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

  if (sessionQuery.isPending) {
    return (
      <main className="cotejo-shell">
        <Loading label="Cargando…" blocks={3} />
      </main>
    );
  }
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
              className="btn btn-sm btn-ghost fit"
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

  const controlProps = {
    canDecide,
    onInspectObligation: setAuditId,
    onUpload: () => onChangeView('cargar'),
  };

  const signOutButton = (
    <button
      type="button"
      className="btn"
      disabled={signOutMutation.isPending}
      onClick={() => signOutMutation.mutate()}
    >
      <Icon name="salir" />Salir
    </button>
  );

  const accountSettings = (
    <div className="page">
      <section className="card setting-row" aria-label="Tu cuenta">
        <div>
          <b className="break-word">{user.name ?? user.email}</b>
          <p className="muted-text break-word">
            {user.email} · {canDecide ? 'Puede aprobar pagos' : 'Puede revisar, no aprobar'}
          </p>
        </div>
        {signOutButton}
      </section>
      <section className="card setting-row" aria-label="Empresa activa">
        <div>
          <b className="break-word">{companyName}</b>
          <p className="muted-text">{activeScope.rut ?? 'Sin RUT registrado'}</p>
        </div>
      </section>
      <section className="card setting-row" aria-label="Apariencia">
        <div>
          <b id="dark-mode-label">Modo oscuro</b>
          <p className="muted-text">Se guarda en este navegador.</p>
        </div>
        <button
          type="button"
          role="switch"
          aria-labelledby="dark-mode-label"
          aria-checked={dark}
          data-checked={dark ? '' : undefined}
          className="switch"
          onClick={() => {
            const next = !dark;
            setDark(next);
            saveTheme(next);
          }}
        >
          <span aria-hidden="true" />
        </button>
      </section>
      <section className="card" aria-label="Cartera y guía móvil">
        <div className="button-row">
          <button type="button" className="btn" onClick={() => onChangeView('multicompany')}>
            <Icon name="multicompany" />Multiempresa y móvil
          </button>
          <button type="button" className="btn" onClick={() => onChangeView('guia')}>
            <Icon name="guia" />Guía móvil (demo)
          </button>
        </div>
      </section>
    </div>
  );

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
        return (
          <>
            {!wide && <FileFreshness />}
            <CargaPage onDone={() => onChangeView('pagos')} />
          </>
        );
      case 'nominas':
        return <BatchHistory />;
      case 'cuenta':
        return accountSettings;
      case 'agentes':
        return <ConnectAiPanel />;
      case 'inbox':
        return <ExceptionInbox {...controlProps} />;
      case 'reconciliation':
        return <ReconciliationPanel {...controlProps} />;
      case 'duplicates':
        return <DuplicatesPanel {...controlProps} />;
      case 'claim-window':
        return <ClaimWindowPanel {...controlProps} />;
      case 'policies':
        return <PolicyPanel canDecide={canDecide} />;
      case 'keys':
        return (
          <ApiKeysPanel
            canManage={KEY_ROLES.has(membership?.role ?? '')}
            companyName={companyName}
            companyRut={activeScope.rut ?? null}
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

  const counts: Partial<Record<AppView, number>> = overview
    ? {
        pagos: overview.summary.pendingApprovalCount,
        nominas: overview.summary.approvedReadyCount,
      }
    : {};
  const navButton = ([key, label, phoneLabel]: NavItem, icon: IconName, current = view === key) => (
    <button
      key={label}
      type="button"
      aria-label={label}
      className="nav-item"
      aria-current={current ? 'page' : undefined}
      onClick={() => onChangeView(key)}
    >
      <Icon name={icon} />
      <span className="nav-label">{wide ? label : (phoneLabel ?? label)}</span>
      {Boolean(counts[key]) && (
        <span className="nav-count" aria-hidden="true">
          {counts[key]}
        </span>
      )}
    </button>
  );
  const inSettings = includes(SETTINGS_VIEWS, view);
  const inControls = includes(CONTROL_VIEWS, view);
  const settingsButton = navButton(['cuenta', 'Configuración', 'Ajustes'], 'ajustes', inSettings);
  /** Sections of the current area: settings everywhere, controls only where the side menu does not list them. */
  const sections = (items: readonly NavItem[], name: string) => (
    <nav className="chips sections" aria-label={name}>
      {items.map(([key, label]) => (
        <button
          key={key}
          type="button"
          className="chip"
          aria-current={view === key ? 'page' : undefined}
          onClick={() => onChangeView(key)}
        >
          <Icon name={key as IconName} />{label}
        </button>
      ))}
    </nav>
  );
  const company = (
    <section className="company" aria-label="Sesión y empresa activa">
      {memberships.length > 1 ? (
        <select
          className="select"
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
        <>
          <b className="break-word">{companyName}</b>
          {activeScope.rut && <span className="muted-text">{activeScope.rut}</span>}
        </>
      )}
    </section>
  );
  const helpButton = (
    <button
      type="button"
      className="nav-item"
      aria-label="Ayuda"
      aria-expanded={helpOpen}
      onClick={() => {
        setHelpRequest(null);
        setHelpOpen(!helpOpen);
      }}
    >
      <Icon name="ayuda" />
      <span className="nav-label">Ayuda</span>
    </button>
  );

  return (
    <div className="app-shell">
      {wide ? (
        <aside className="side">
          <strong className="app-brand">Cotejo</strong>
          {company}
          <nav aria-label="Vistas principales">
            {MAIN_VIEWS.map((item) => navButton(item, item[0] as IconName))}
            <span className="nav-group">Controles</span>
            {CONTROL_VIEWS.map((item) => navButton(item, item[0] as IconName))}
            <span className="nav-group">Cartera</span>
            {PORTFOLIO_VIEWS.map((item) => navButton(item, item[0] as IconName))}
          </nav>
          <FileFreshness />
          <div className="side-foot">
            {settingsButton}
            {helpButton}
          </div>
        </aside>
      ) : (
        <>
          <header className="phone-top">
            <strong className="app-brand">Cotejo</strong>
            {company}
            {helpButton}
          </header>
          <nav className="phone-nav" aria-label="Vistas principales">
            {MAIN_VIEWS.map((item) => navButton(item, item[0] as IconName))}
            {navButton(['inbox', 'Controles'], 'reconciliation', inControls)}
            {settingsButton}
          </nav>
        </>
      )}

      <div className="app-main">
        {(switchMutation.isError || signOutMutation.isError) && (
          <p className="error-text" role="alert">
            {describeError(switchMutation.error ?? signOutMutation.error)}
          </p>
        )}

        {/* The key remounts the view, so no selection survives a company change. */}
        <main key={scopeKey}>
          {inSettings && (
            <>
              <h1 className="page-title">Configuración</h1>
              {sections(SETTINGS_VIEWS, 'Secciones de configuración')}
            </>
          )}
          {inControls && !wide && sections(CONTROL_VIEWS, 'Controles')}
          {renderView()}
        </main>
      </div>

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
