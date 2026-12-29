import { useEffect, useMemo, useState } from 'react';
import {
  Collapsible,
  CollapsiblePanel,
  CollapsibleTrigger,
} from '@ui-sdk/react/collapsible';
import { Toggle, ToggleGroup } from '@ui-sdk/react/toggle';
import { formatClp, formatWhen } from '../copy-es';
import {
  INITIAL_DEMO_FILES_STATE,
  evaluateGuidedDemoDossier,
  sortGuidedObligations,
  stateForPresetScenario,
  type GuidedBucket,
  type GuidedChangeDiff,
  type GuidedDemoFilesState,
  type GuidedObligationVerdict,
  type GuidedScenarioId,
  type GuidedSortMode,
  type GuidedSourceFileRequirement,
} from './guided-review-contract';

const SCENARIO_BUTTONS: ReadonlyArray<{ readonly id: GuidedScenarioId; readonly label: string }> = [
  { id: 'missing_files_initial', label: '1. Con archivos faltantes' },
  { id: 'all_files_loaded', label: '2. Archivos completos' },
  { id: 'late_cession_change', label: '3. Cambio: cesión tardía' },
  { id: 'expired_evidence', label: '4. Evidencia vencida' },
];

const SORT_BUTTONS: ReadonlyArray<{ readonly id: GuidedSortMode; readonly label: string }> = [
  { id: 'risk_priority', label: 'Riesgo, excepción y vencimiento' },
  { id: 'amount_desc', label: 'Mayor monto en riesgo' },
  { id: 'expiry_asc', label: 'Vence antes' },
];

function sourceStatusLabel(status: GuidedSourceFileRequirement['status']): string {
  switch (status) {
    case 'complete':
      return 'Al día';
    case 'missing':
      return 'Falta archivo';
    case 'partial':
      return 'Tramo faltante';
    case 'expired':
      return 'Vencido';
  }
}

function sourceChipClass(status: GuidedSourceFileRequirement['status']): string {
  if (status === 'complete') return 'guia-chip guia-chip-ok';
  if (status === 'expired' || status === 'missing') return 'guia-chip guia-chip-danger';
  return 'guia-chip guia-chip-warn';
}

function bucketBadgeLabel(bucket: GuidedBucket): string {
  switch (bucket) {
    case 'blocked_exception':
      return 'Bloqueada por conflicto';
    case 'uncertain_evidence':
      return 'Monto incierto (no disponible)';
    case 'verified_for_review':
      return 'Verificada para revisión humana';
  }
}

function bucketCardClass(bucket: GuidedBucket): string {
  switch (bucket) {
    case 'blocked_exception':
      return 'guia-card guia-card-blocked';
    case 'uncertain_evidence':
      return 'guia-card guia-card-uncertain';
    case 'verified_for_review':
      return 'guia-card guia-card-verified';
  }
}

function ChangeDiffBox({ diff, heading }: { readonly diff: GuidedChangeDiff; readonly heading: string }) {
  return (
    <section className="guia-diff-box" aria-label={heading}>
      <h3 className="guia-diff-title">{heading}</h3>
      <p className="guia-diff-summary">{diff.whatChanged}</p>
      <div className="guia-diff-grid">
        <div className="guia-diff-col">
          <span className="guia-diff-tag">Antes ({diff.previousVersion})</span>
          <strong>{diff.previousLabel}</strong>
          <span className="muted-text">
            Corte: {diff.previousCutoffAt ? formatWhen(diff.previousCutoffAt) : 'Sin archivo'}
          </span>
        </div>
        <div className="guia-diff-col">
          <span className="guia-diff-tag">Después ({diff.currentVersion})</span>
          <strong>{diff.currentLabel}</strong>
          <span className="muted-text">
            Corte: {diff.currentCutoffAt ? formatWhen(diff.currentCutoffAt) : 'Sin archivo'}
          </span>
        </div>
      </div>
      <p className="guia-diff-impact">{diff.impactOnAvailability}</p>
    </section>
  );
}

function ObligationGuidedCard({ item }: { readonly item: GuidedObligationVerdict }) {
  return (
    <article
      className={bucketCardClass(item.bucket)}
      aria-label={`Factura ${item.folio} · ${item.statusLabel}`}
      data-bucket={item.bucket}
      data-folio={item.folio}
    >
      <div className="guia-card-top">
        <div>
          <span className="guia-bucket-pill">{bucketBadgeLabel(item.bucket)}</span>
          <h3 className="guia-folio-title">
            Factura {item.folio} · {item.supplierName}
          </h3>
          <p className="muted-text">
            {item.documentTypeLabel} · RUT {item.supplierRut}
          </p>
        </div>
        <div className="guia-amount-col">
          <strong className="guia-amount tabular">{formatClp(item.amountClp)}</strong>
          <span className="muted-text">
            {item.bucket === 'verified_for_review'
              ? 'Verificado (sin aprobación)'
              : item.bucket === 'blocked_exception'
                ? `En riesgo: ${formatClp(item.amountAtRiskClp)}`
                : 'Incierto · no disponible'}
          </span>
        </div>
      </div>

      <p className="guia-reason">
        <strong>Qué pasa:</strong> {item.blockerReason}
      </p>

      {item.missingFileHint && (
        <p className="guia-missing-hint">
          <strong>Archivo / tramo requerido:</strong> {item.missingFileHint}
        </p>
      )}

      <dl className="guia-meta-list">
        <div>
          <dt>Fuente</dt>
          <dd>{item.sourceLabel}</dd>
        </div>
        <div>
          <dt>Hora de corte</dt>
          <dd>{item.cutoffAt ? formatWhen(item.cutoffAt) : 'Sin corte cargado'}</dd>
        </div>
        <div>
          <dt>Vigencia</dt>
          <dd>
            {item.isExpired && item.validUntil
              ? `Vencida el ${formatWhen(item.validUntil)}`
              : item.validUntil
                ? `Confiable hasta ${formatWhen(item.validUntil)}`
                : 'Sin vigencia hasta completar archivos'}
          </dd>
        </div>
        <div>
          <dt>Versión</dt>
          <dd className="mono">
            {item.revisionId} · Política v{item.policyVersion}
          </dd>
        </div>
        <div>
          <dt>Responsable</dt>
          <dd>{item.ownerRole}</dd>
        </div>
      </dl>

      <div className="guia-next-step">
        <strong>Siguiente paso:</strong> {item.nextStep}
      </div>

      {item.changeDiff && (
        <ChangeDiffBox
          diff={item.changeDiff}
          heading={`Antes y después en factura ${item.folio}`}
        />
      )}
    </article>
  );
}

export interface MobileGuidedReviewPageProps {
  readonly onBackToApp?: () => void;
}

export function MobileGuidedReviewPage({ onBackToApp }: MobileGuidedReviewPageProps) {
  const [filesState, setFilesState] = useState<GuidedDemoFilesState>(INITIAL_DEMO_FILES_STATE);
  const [sortMode, setSortMode] = useState<GuidedSortMode>('risk_priority');
  const [isOffline, setIsOffline] = useState<boolean>(() =>
    typeof navigator !== 'undefined' ? !navigator.onLine : false,
  );
  const [announcement, setAnnouncement] = useState<string>('');

  useEffect(() => {
    const handleOnline = () => {
      setIsOffline(false);
      setAnnouncement('Conexión restablecida.');
    };
    const handleOffline = () => {
      setIsOffline(true);
      setAnnouncement('Sin conexión a internet. Sigues viendo el último corte local guardado.');
    };
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  // The UI NEVER decides eligibility: it renders the strictly validated contract snapshot.
  const snapshot = useMemo(() => evaluateGuidedDemoDossier(filesState), [filesState]);
  const orderedItems = useMemo(
    () => sortGuidedObligations(snapshot.items, sortMode),
    [snapshot.items, sortMode],
  );

  const applyPreset = (id: GuidedScenarioId) => {
    setFilesState(stateForPresetScenario(id));
    setAnnouncement(`Escenario cargado: ${SCENARIO_BUTTONS.find((b) => b.id === id)?.label ?? id}`);
  };

  const loadSyntheticFile = (source: GuidedSourceFileRequirement['source']) => {
    const label = snapshot.sources.find((s) => s.source === source)?.sourceLabel ?? source;
    setFilesState((prev) => {
      if (source === 'sii_rcv') {
        return { ...prev, rcvNovemberLoaded: true };
      }
      if (source === 'sii_rpetc') {
        return { ...prev, rpetcCurrentLoaded: true, rpetcExpired: false };
      }
      return { ...prev, bankLateNovLoaded: true };
    });
    setAnnouncement(`Archivo sintético cargado para ${label}. Resumen recalculado por el contrato.`);
  };

  return (
    <div className="guia-shell">
      <a className="skip-link" href="#guia-main">
        Saltar al contenido principal
      </a>

      <header className="guia-header">
        <div className="guia-header-top">
          <div>
            <span className="cotejo-env-pill">Demo local autocontenida</span>
            <h1 className="guia-title">Revisión móvil guiada desde archivos</h1>
            <p className="muted-text">
              {snapshot.entityName} · RUT {snapshot.entityRut}
            </p>
          </div>
          {onBackToApp ? (
            <button type="button" className="btn btn-sm" onClick={onBackToApp}>
              Volver a Cotejo
            </button>
          ) : (
            <a className="btn btn-sm" href="/">
              Ir a inicio de sesión
            </a>
          )}
        </div>

        <section className="guia-status-strip" aria-label="Estado local y garantías de seguridad">
          <span className="guia-chip guia-chip-neutral">
            Conector automático: apagado (solo archivos)
          </span>
          <span className="guia-chip guia-chip-ok">
            Flujo gestionado: sin claves del SII ni del banco
          </span>
          {isOffline && (
            <span className="guia-chip guia-chip-warn" role="status">
              Sin conexión · modo local con último corte guardado
            </span>
          )}
          <span className="guia-chip guia-chip-neutral">
            {snapshot.trustValidUntil
              ? `Resumen confiable hasta ${formatWhen(snapshot.trustValidUntil)}`
              : 'Resumen sin confianza vigente: faltan archivos o evidencia vencida'}
          </span>
        </section>

        <p className="guia-guardrail-note">
          Vista guiada con expedientes inventados: no solicita credenciales de terceros ni habilita
          exportación de nóminas ni decisiones vinculantes por sí sola.
        </p>
      </header>

      <div className="sr-only" role="status" aria-live="polite">
        {announcement}
      </div>

      <main id="guia-main" tabIndex={-1} className="guia-main">
        <section className="guia-section" aria-label="Escenarios de demostración local">
          <h2 className="section-title">Probar escenarios del expediente sintético</h2>
          <ToggleGroup<GuidedScenarioId>
            className="guia-btn-row"
            aria-label="Seleccionar escenario sintético"
            value={[snapshot.scenarioId]}
            deselectable={false}
            onValueChange={(next) => {
              if (next[0]) applyPreset(next[0]);
            }}
          >
            {SCENARIO_BUTTONS.map((btn) => (
              <Toggle
                key={btn.id}
                value={btn.id}
                className={`btn btn-sm ${snapshot.scenarioId === btn.id ? 'btn-primary' : ''}`}
              >
                {btn.label}
              </Toggle>
            ))}
          </ToggleGroup>
          <p className="muted-text">
            Escenario activo: <strong>{snapshot.scenarioTitle}</strong> · Corte evaluado:{' '}
            {formatWhen(snapshot.evaluatedAt)}
          </p>
        </section>

        <section className="guia-section" aria-label="Resumen por certeza de montos">
          <h2 className="section-title">Montos separados por certeza</h2>
          <div className="guia-totals-grid">
            <div className="guia-total-card guia-total-blocked" data-testid="total-blocked">
              <span className="guia-total-label">Bloqueado por conflicto</span>
              <strong className="guia-total-amount tabular">
                {formatClp(snapshot.totals.blockedExceptionClp)}
              </strong>
              <span className="muted-text">No pagar al proveedor original</span>
            </div>
            <div className="guia-total-card guia-total-uncertain" data-testid="total-uncertain">
              <span className="guia-total-label">Monto incierto (no disponible)</span>
              <strong className="guia-total-amount tabular">
                {formatClp(snapshot.totals.uncertainAmountClp)}
              </strong>
              <span className="muted-text">No usar como disponible hasta completar archivos</span>
            </div>
            <div className="guia-total-card guia-total-verified" data-testid="total-verified">
              <span className="guia-total-label">Verificado para revisar</span>
              <strong className="guia-total-amount tabular">
                {formatClp(snapshot.totals.verifiedForReviewClp)}
              </strong>
              <span className="muted-text">
                {snapshot.trustValidUntil
                  ? `Vigente hasta ${formatWhen(snapshot.trustValidUntil)} · sin aprobación aún`
                  : 'Ningún monto disponible hasta renovar archivos vigentes'}
              </span>
            </div>
          </div>
        </section>

        {snapshot.topChangeNotice && (
          <ChangeDiffBox
            diff={snapshot.topChangeNotice}
            heading="Qué cambió en este corte (antes y después)"
          />
        )}

        <section className="guia-section" aria-label="Archivos y tramos requeridos">
          <h2 className="section-title">1. Archivos requeridos (RCV, RPETC y cartola)</h2>
          <p className="muted-text">
            Trabaja con archivos oficiales descargados por ti. Nunca te pediremos claves de terceros.
          </p>
          <ol className="guia-file-list">
            {snapshot.sources.map((src) => (
              <li
                key={src.source}
                className="guia-file-card"
                data-source={src.source}
                data-status={src.status}
              >
                <div className="guia-file-head">
                  <div>
                    <h3 className="card-title">{src.sourceLabel}</h3>
                    <p className="muted-text">
                      Archivo esperado: <code className="mono">{src.expectedFileName}</code> (
                      {src.expectedFormat})
                    </p>
                    <p className="muted-text">Tramo requerido: {src.requiredRangeLabel}</p>
                  </div>
                  <span className={sourceChipClass(src.status)}>
                    {sourceStatusLabel(src.status)}
                  </span>
                </div>

                {src.missingSegment ? (
                  <p className="guia-missing-hint" role="alert">
                    <strong>Qué falta:</strong> {src.missingSegment}
                  </p>
                ) : (
                  <p className="guia-ok-hint">
                    Corte: {src.lastCutoffAt ? formatWhen(src.lastCutoffAt) : '—'} · Válido hasta:{' '}
                    {src.validUntil ? formatWhen(src.validUntil) : '—'}
                  </p>
                )}

                <div className="guia-file-actions">
                  {src.status !== 'complete' && (
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() => loadSyntheticFile(src.source)}
                    >
                      Cargar {src.expectedFileName} (demo)
                    </button>
                  )}
                  <Collapsible className="guia-where-details">
                    <CollapsibleTrigger className="guia-where-trigger">
                      Dónde descargar este archivo
                    </CollapsibleTrigger>
                    <CollapsiblePanel>
                      <ol>
                        {src.whereSteps.map((step) => (
                          <li key={step}>{step}</li>
                        ))}
                      </ol>
                    </CollapsiblePanel>
                  </Collapsible>
                </div>
              </li>
            ))}
          </ol>
        </section>

        <section className="guia-section" aria-label="Facturas ordenadas por riesgo">
          <div className="guia-list-head">
            <div>
              <h2 className="section-title">2. Qué revisar primero ({orderedItems.length})</h2>
              <p className="muted-text">
                Ordenadas por monto en riesgo, conflicto confirmado y vencimiento.
              </p>
            </div>
            <ToggleGroup<GuidedSortMode>
              className="guia-btn-row"
              aria-label="Ordenar facturas"
              value={[sortMode]}
              deselectable={false}
              onValueChange={(next) => {
                if (next[0]) {
                  setSortMode(next[0]);
                  const chosen = SORT_BUTTONS.find((b) => b.id === next[0]);
                  setAnnouncement(`Lista ordenada por ${chosen?.label ?? next[0]}.`);
                }
              }}
            >
              {SORT_BUTTONS.map((btn) => (
                <Toggle
                  key={btn.id}
                  value={btn.id}
                  className={`btn btn-sm ${sortMode === btn.id ? 'btn-primary' : ''}`}
                >
                  {btn.label}
                </Toggle>
              ))}
            </ToggleGroup>
          </div>

          <div className="guia-obligation-list">
            {orderedItems.map((item) => (
              <ObligationGuidedCard key={item.obligationId} item={item} />
            ))}
          </div>
        </section>
      </main>
    </div>
  );
}
