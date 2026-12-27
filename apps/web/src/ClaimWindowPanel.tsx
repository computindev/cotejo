import React, { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  createColumnHelper,
  flexRender,
  getCoreRowModel,
  useReactTable,
} from '@tanstack/react-table';
import {
  describeClaimWindowReason,
  fetchClaimWindow,
  isExceptionOrMissingEvidence,
  isRcvSnapshotFresh,
  scanClaimWindow,
  summarizeClaimWindowItems,
  type ClaimWindowItem,
  type ScanClaimWindowResponse,
} from './api';
import { CoveragePill, formatShortTimestamp } from './CoveragePill';

const columnHelper = createColumnHelper<ClaimWindowItem>();

// Stable reference: a new [] per render makes useReactTable re-render forever while loading.
const NO_ITEMS: ClaimWindowItem[] = [];

const URGENT_THRESHOLD_OPTIONS = [1, 2, 3] as const;

function formatShortDate(iso: string | null): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString('es-CL', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
}

function formatDaysRemaining(days: number): string {
  const rounded = Number.isInteger(days) ? String(days) : days.toFixed(1);
  return `${rounded} ${days === 1 ? 'día' : 'días'}`;
}

export interface ClaimWindowPanelProps {
  onBackToInbox?: () => void;
  onInspectObligation?: (obligationId: string) => void;
}

export function ClaimWindowPanel({
  onBackToInbox,
  onInspectObligation,
}: ClaimWindowPanelProps) {
  const queryClient = useQueryClient();

  const [filter, setFilter] = useState<'exceptions' | 'all'>('exceptions');
  const [urgentThresholdDays, setUrgentThresholdDays] = useState<number>(2);
  const [scanResult, setScanResult] = useState<ScanClaimWindowResponse | null>(null);

  // Fetch full entity set once and derive exception-first view via useMemo so KPI strip
  // and Todas counter always reflect the full entity without redundant double-fetching.
  const claimWindowQuery = useQuery({
    queryKey: ['claimWindow', 'all'],
    queryFn: () => fetchClaimWindow('all'),
    staleTime: 20_000,
    retry: false,
  });

  const scanMutation = useMutation({
    mutationFn: (days: number) => scanClaimWindow(days),
    onSuccess: (data) => {
      setScanResult(data);
      void queryClient.invalidateQueries({ queryKey: ['claimWindow'] });
      void queryClient.invalidateQueries({ queryKey: ['queue'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });

  const allItems = claimWindowQuery.data?.items ?? NO_ITEMS;
  const items = useMemo(
    () =>
      filter === 'exceptions'
        ? allItems.filter(isExceptionOrMissingEvidence)
        : allItems,
    [allItems, filter],
  );
  const latestRcvSnapshot = claimWindowQuery.data?.latestRcvSnapshot ?? null;
  const rcvCoverage = isRcvSnapshotFresh(latestRcvSnapshot);

  const metrics = useMemo(() => summarizeClaimWindowItems(allItems), [allItems]);

  const columns = useMemo(
    () => [
      columnHelper.accessor('issuerRut', {
        header: 'RUT Emisor',
        cell: (info) => <span className="mono">{info.getValue()}</span>,
      }),
      columnHelper.accessor('folio', {
        header: 'Folio',
        cell: (info) => <span className="mono">{info.getValue()}</span>,
      }),
      columnHelper.accessor('documentType', {
        header: 'Tipo',
        cell: (info) => (
          <span className="pill pill-version mono">{info.getValue().toUpperCase()}</span>
        ),
      }),
      columnHelper.accessor('amountClp', {
        header: 'Monto CLP',
        cell: (info) => (
          <strong className="mono">${info.getValue().toLocaleString('es-CL')}</strong>
        ),
      }),
      columnHelper.display({
        id: 'deadlineCountdown',
        header: 'Plazo 8d / Cuenta Regresiva',
        cell: (info) => {
          const item = info.row.original;
          const isApplicable = item.documentType.toLowerCase() === 'dte_33';

          if (!isApplicable || item.claimDeadlineAt === null) {
            return <span className="muted-text mono">No aplica</span>;
          }

          const isUrgent =
            !item.irrevocablyAccepted &&
            item.daysRemaining !== null &&
            item.daysRemaining <= urgentThresholdDays;

          return (
            <div className="cw-deadline-cell">
              <span
                className="mono"
                title={`Recepción SII: ${item.siiReceivedAt ?? '—'} · Vencimiento: ${item.claimDeadlineAt}`}
              >
                {formatShortDate(item.claimDeadlineAt)}
              </span>
              {item.irrevocablyAccepted ? (
                <span
                  className="pill pill-cw-irrevocable mono"
                  title="Plazo legal de 8 días vencido o aceptación expresa (Ley 19.983 Art. 3)"
                >
                  Irrevocable
                </span>
              ) : item.daysRemaining !== null ? (
                <span
                  className={`pill ${isUrgent ? 'pill-cw-urgent' : 'pill-cw-safe'} mono`}
                  title={`Días transcurridos: ${item.daysElapsed ?? '—'} · Restantes: ${item.daysRemaining}`}
                >
                  {formatDaysRemaining(item.daysRemaining)}
                </span>
              ) : (
                <span className="muted-text mono">Sin fecha SII</span>
              )}
            </div>
          );
        },
      }),
      columnHelper.display({
        id: 'ley19983Risk',
        header: 'Riesgo Ley 19.983',
        cell: (info) => {
          const item = info.row.original;
          const hasInoponibleConflict =
            item.irrevocablyAccepted && item.isCeded && item.linkedCreditNoteCount > 0;

          if (!item.isCeded && item.linkedCreditNoteCount === 0) {
            return <span className="muted-text mono">Sin conflicto</span>;
          }

          return (
            <div className="cw-risk-cell">
              {item.isCeded && (
                <span
                  className={`pill ${hasInoponibleConflict ? 'pill-exception' : 'pill-cw-ceded'} mono`}
                  title="Factura registrada como cedida en el RPETC del SII"
                >
                  Cedida RPETC
                </span>
              )}
              {item.linkedCreditNoteCount > 0 && (
                <span
                  className={`pill ${hasInoponibleConflict ? 'pill-exception' : 'pill-cw-cn'} mono`}
                  title={`${item.linkedCreditNoteCount} Nota(s) de Crédito DTE 61 vinculada(s)`}
                >
                  NC vinculadas: {item.linkedCreditNoteCount}
                </span>
              )}
            </div>
          );
        },
      }),
      columnHelper.accessor((row) => row.latestAssessment?.result ?? 'missing_evidence', {
        id: 'cwVerdict',
        header: 'Veredicto Control #4',
        cell: (info) => (
          <CoveragePill
            result={info.getValue()}
            cleanValidUntil={info.row.original.latestAssessment?.cleanValidUntil ?? null}
          />
        ),
      }),
      columnHelper.accessor((row) => row.latestAssessment?.reasonCode ?? 'NO_ASSESSMENT', {
        id: 'cwReason',
        header: 'Motivo Control #4',
        cell: (info) => {
          const code = info.getValue();
          const desc = describeClaimWindowReason(code);
          return (
            <div
              className="recon-reason-cell"
              title={info.row.original.latestAssessment?.summary ?? desc.detail}
            >
              <span className="recon-reason-label">{desc.label}</span>
              <code className="mono recon-reason-code">{code}</code>
            </div>
          );
        },
      }),
      columnHelper.display({
        id: 'cwActions',
        header: 'Auditoría',
        cell: (info) =>
          onInspectObligation ? (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => onInspectObligation(info.row.original.obligationId)}
            >
              Auditar
            </button>
          ) : null,
      }),
    ],
    [onInspectObligation, urgentThresholdDays],
  );

  const table = useReactTable({
    data: items,
    columns,
    getCoreRowModel: getCoreRowModel(),
  });

  return (
    <div className="cw-view">
      {/* SII RCV Coverage & Ley 19.983 Art. 3 & 9 Header */}
      <section
        className={`alert ${
          rcvCoverage.coverageOk ? 'alert-success' : 'alert-draft'
        } recon-coverage-banner`}
        aria-label="Cobertura SII RCV y Guardrail Ley 19.983"
      >
        <div className="alert-head">
          <div className="form-row">
            <h2 className="alert-title">
              Control #4 — Plazo de Reclamo SII 8 días y Ley 19.983 Art. 3 &amp; 9 (
              <code className="mono">cl.sii_8day_claim_window</code>)
            </h2>
            <span
              className={`pill ${
                rcvCoverage.coverageOk
                  ? 'pill-clean'
                  : latestRcvSnapshot?.status === 'failed'
                    ? 'pill-exception'
                    : 'pill-missing'
              }`}
            >
              {rcvCoverage.label}
            </span>
          </div>
          {onBackToInbox && (
            <button type="button" className="btn btn-sm" onClick={onBackToInbox}>
              Volver a Bandeja
            </button>
          )}
        </div>

        {latestRcvSnapshot ? (
          <div className="recon-snapshot-meta">
            <span>
              Último snapshot <code className="mono">sii_rcv</code>:{' '}
              <strong className="mono">{latestRcvSnapshot.status.toUpperCase()}</strong> (
              <code className="mono">{latestRcvSnapshot.id.slice(0, 12)}…</code>)
            </span>
            <span className="mono">
              Válido hasta (TTL): {formatShortTimestamp(latestRcvSnapshot.validUntil)}
            </span>
            <span className="muted-text mono">
              Registrado: {formatShortTimestamp(latestRcvSnapshot.recordedAt)}
            </span>
          </div>
        ) : (
          <p className="guardrail-copy">
            <strong>Nunca falso clean:</strong> no existe un snapshot{' '}
            <code className="mono">sii_rcv</code> registrado para esta entidad legal. Ingesta un
            RCV <code className="mono">complete</code> vigente para emitir veredictos{' '}
            <code className="mono">clean</code> con TTL.
          </p>
        )}

        <p className="guardrail-copy" style={{ marginTop: 6 }}>
          <strong>Guardrail Ley 19.983 Art. 3 &amp; 9:</strong> transcurridos{' '}
          <strong>8 días corridos</strong> desde la recepción en SII sin reclamo oportuno, toda
          factura afecta (<code className="mono">DTE 33</code>) queda{' '}
          <strong>aceptada irrevocablemente</strong>. Si además registra cesión en RPETC, una
          Nota de Crédito (<code className="mono">DTE 61</code>) posterior puede ser{' '}
          <strong>inoponible al cesionario</strong> y bloquea en excepción aunque el snapshot RCV
          esté vencido.
        </p>

        {latestRcvSnapshot && !rcvCoverage.coverageOk && (
          <p className="guardrail-copy" style={{ marginTop: 6 }}>
            <strong>Atención — Nunca falso clean:</strong> el snapshot{' '}
            <code className="mono">sii_rcv</code> actual es{' '}
            <code className="mono">{latestRcvSnapshot.status}</code>
            {rcvCoverage.expired ? ' o su ventana TTL expiró' : ''}. Las obligaciones sin
            excepción legal permanecerán en <code className="mono">missing_evidence</code> hasta
            contar con un RCV <code className="mono">complete</code> vigente.
          </p>
        )}
      </section>

      {/* Summary KPI Strip */}
      <section className="kpi-strip cw-kpi-strip" aria-label="Resumen de Control #4 Plazo 8 días">
        <div className="kpi-card">
          <span className="kpi-label">NC Inoponibles (Art. 9)</span>
          <span className="kpi-value danger">{metrics.inoponibleCreditNotes}</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">Plazo Urgente (≤ {urgentThresholdDays}d)</span>
          <span className="kpi-value danger">{metrics.expiringUrgent}</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">Aceptadas Irrevocables</span>
          <span className="kpi-value success">{metrics.irrevocablyAccepted}</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">En Plazo Seguro</span>
          <span className="kpi-value success">{metrics.withinWindow}</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">No Aplicables (DTE 61/34)</span>
          <span className="kpi-value">{metrics.notApplicable}</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">Sin Evidencia RCV</span>
          <span className="kpi-value warning">{metrics.missingEvidence}</span>
        </div>
      </section>

      {/* Scan Control Bar */}
      <section className="panel" aria-label="Controles de evaluación de plazo 8 días">
        <div className="dup-control-bar">
          <div className="form-row">
            <label className="dup-window-field">
              <span className="field-label">Alerta urgente</span>
              <select
                className="select select-compact mono"
                value={urgentThresholdDays}
                aria-label="Umbral de días restantes para alerta urgente de plazo 8 días"
                onChange={(e) => {
                  const parsed = Number(e.target.value);
                  if (Number.isFinite(parsed) && parsed > 0) {
                    setUrgentThresholdDays(parsed);
                  }
                }}
              >
                {URGENT_THRESHOLD_OPTIONS.map((days) => (
                  <option key={days} value={days}>
                    ≤ {days} {days === 1 ? 'día' : 'días'}
                  </option>
                ))}
              </select>
            </label>

            <button
              type="button"
              className="btn btn-primary"
              disabled={scanMutation.isPending}
              onClick={() => scanMutation.mutate(urgentThresholdDays)}
            >
              {scanMutation.isPending ? 'Re-evaluando plazo 8d…' : 'Re-evaluar plazo 8d'}
            </button>
          </div>

          <div className="segmented" role="group" aria-label="Filtro de plazo 8 días">
            <button
              type="button"
              className={`btn btn-seg ${filter === 'exceptions' ? 'active' : ''}`}
              onClick={() => setFilter('exceptions')}
            >
              Excepciones
            </button>
            <button
              type="button"
              className={`btn btn-seg ${filter === 'all' ? 'active' : ''}`}
              onClick={() => setFilter('all')}
            >
              Todas ({allItems.length})
            </button>
          </div>
        </div>

        {scanMutation.isError && (
          <div className="dup-scan-feedback">
            <p className="error-text" role="alert" style={{ margin: 0 }}>
              Error re-evaluando plazo 8 días: {(scanMutation.error as Error).message}
            </p>
          </div>
        )}

        {scanResult && (
          <div className="dup-scan-feedback">
            <div
              className={`ingest-summary ${
                scanResult.exceptionCount > 0 || scanResult.missingEvidenceCount > 0
                  ? 'warning'
                  : 'success'
              }`}
              role="status"
            >
              <div className="alert-head" style={{ marginBottom: 2 }}>
                <div>
                  <strong>Evaluación Ley 19.983 completada (umbral ≤ {urgentThresholdDays}d):</strong>{' '}
                  {scanResult.scannedCount} obligaciones evaluadas ·{' '}
                  <strong className="mono">{scanResult.exceptionCount} excepciones</strong> ·{' '}
                  <span className="mono">{scanResult.cleanCount} clean</span> ·{' '}
                  <span className="mono">{scanResult.missingEvidenceCount} sin evidencia</span> ·{' '}
                  <span className="mono">{scanResult.notApplicableCount} N/A</span>
                </div>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => setScanResult(null)}
                >
                  Cerrar
                </button>
              </div>
              {scanResult.results.length > 0 && (
                <div className="mono muted-text">
                  {scanResult.results
                    .slice(0, 6)
                    .map((r) => `Folio ${r.folio} → ${r.result} (${r.reasonCode})`)
                    .join(' · ')}
                  {scanResult.results.length > 6
                    ? ` · (+${scanResult.results.length - 6} más)`
                    : ''}
                </div>
              )}
            </div>
          </div>
        )}
      </section>

      {/* Claim Window Table */}
      <div className="policy-list-bar">
        <h2 className="policy-section-heading">
          Cola Control #4 — Plazo 8 días SII ({items.length})
        </h2>
        <span className="muted-text mono">
          Ley 19.983 Art. 3 &amp; 9 · DTE 33 sujeto a 8 días corridos · DTE 61/34 no aplicables
        </span>
      </div>

      {claimWindowQuery.isLoading && (
        <p className="muted-text">Cargando evaluaciones de Control #4 (Plazo 8d)…</p>
      )}
      {claimWindowQuery.isError && (
        <div className="alert alert-danger" role="alert">
          <div className="alert-head">
            <h3 className="alert-title">Error cargando Control #4 (Plazo 8d)</h3>
          </div>
          <p style={{ margin: 0 }}>{(claimWindowQuery.error as Error).message}</p>
        </div>
      )}

      <div className="table-wrap">
        <table className="cotejo-table">
          <thead>
            {table.getHeaderGroups().map((hg) => (
              <tr key={hg.id}>
                {hg.headers.map((header) => (
                  <th key={header.id}>
                    {flexRender(header.column.columnDef.header, header.getContext())}
                  </th>
                ))}
              </tr>
            ))}
          </thead>
          <tbody>
            {table.getRowModel().rows.length === 0 && !claimWindowQuery.isLoading ? (
              <tr>
                <td colSpan={columns.length} className="empty-state">
                  No hay obligaciones en esta vista de plazo 8 días. Ejecuta{' '}
                  <strong>Re-evaluar plazo 8d</strong> o cambia el filtro a{' '}
                  <strong>Todas</strong>.
                </td>
              </tr>
            ) : (
              table.getRowModel().rows.map((row) => (
                <tr key={row.id}>
                  {row.getVisibleCells().map((cell) => (
                    <td key={cell.id}>
                      {flexRender(cell.column.columnDef.cell, cell.getContext())}
                    </td>
                  ))}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
