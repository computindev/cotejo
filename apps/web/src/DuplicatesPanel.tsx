import React, { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  createColumnHelper,
  flexRender,
  getCoreRowModel,
  useReactTable,
} from '@tanstack/react-table';
import {
  describeDuplicateReason,
  fetchDuplicates,
  isExceptionOrMissingEvidence,
  isRcvSnapshotFresh,
  scanDuplicates,
  summarizeDuplicateItems,
  type DuplicateItem,
  type ScanDuplicatesResponse,
} from './api';
import { CoveragePill, formatShortTimestamp } from './CoveragePill';

const columnHelper = createColumnHelper<DuplicateItem>();

// Stable reference: a new [] per render makes useReactTable re-render forever while loading.
const NO_ITEMS: DuplicateItem[] = [];

const WINDOW_DAY_OPTIONS = [3, 7, 14, 30] as const;

function formatIssuedDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString('es-CL', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  });
}

function formatDayDelta(delta: number): string {
  const rounded = Number.isInteger(delta) ? String(delta) : delta.toFixed(1);
  return `±${rounded} ${delta === 1 ? 'día' : 'días'}`;
}

export interface DuplicatesPanelProps {
  onBackToInbox?: () => void;
  onInspectObligation?: (obligationId: string) => void;
}

export function DuplicatesPanel({
  onBackToInbox,
  onInspectObligation,
}: DuplicatesPanelProps) {
  const queryClient = useQueryClient();

  const [filter, setFilter] = useState<'exceptions' | 'all'>('exceptions');
  const [windowDays, setWindowDays] = useState<number>(7);
  const [scanResult, setScanResult] = useState<ScanDuplicatesResponse | null>(null);

  // Fetch full entity set once and derive exception-first view via useMemo so KPI totals
  // and peer folio labels stay accurate without redundant double-fetching.
  const duplicatesQuery = useQuery({
    queryKey: ['duplicates', 'all', windowDays],
    queryFn: () => fetchDuplicates('all', windowDays),
    staleTime: 20_000,
    retry: false,
  });

  const scanMutation = useMutation({
    mutationFn: (days: number) => scanDuplicates(days),
    onSuccess: (data) => {
      setScanResult(data);
      void queryClient.invalidateQueries({ queryKey: ['duplicates'] });
      void queryClient.invalidateQueries({ queryKey: ['queue'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });

  const allItems = duplicatesQuery.data?.items ?? NO_ITEMS;
  const items = useMemo(
    () =>
      filter === 'exceptions'
        ? allItems.filter(isExceptionOrMissingEvidence)
        : allItems,
    [allItems, filter],
  );
  const effectiveWindowDays = duplicatesQuery.data?.windowDays ?? windowDays;
  const latestRcvSnapshot = duplicatesQuery.data?.latestRcvSnapshot ?? null;
  const rcvCoverage = isRcvSnapshotFresh(latestRcvSnapshot);

  // KPI strip summarizes the active entity view (uses allItems when available so safe
  // idempotent re-ingestions & DTE 61 annulment exemptions remain visible even in Exception-First mode).
  const metrics = useMemo(() => summarizeDuplicateItems(allItems), [allItems]);

  const folioByObligationId = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of allItems) {
      map.set(item.obligationId, item.folio);
    }
    return map;
  }, [allItems]);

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
      columnHelper.accessor('issuedAt', {
        header: 'Emisión',
        cell: (info) => <span className="mono">{formatIssuedDate(info.getValue())}</span>,
      }),
      columnHelper.accessor('ingestionCount', {
        header: 'Ingestas',
        cell: (info) => {
          const count = info.getValue();
          const reason = info.row.original.latestAssessment?.reasonCode;
          const isConflict = reason === 'DOCUMENTARY_AMOUNT_MISMATCH';
          if (count <= 1) {
            return <span className="mono muted-text">×{count}</span>;
          }
          if (isConflict) {
            return (
              <span
                className="pill pill-exception mono"
                title={`Ingestado ${count} veces con montos contradictorios`}
              >
                ×{count} · Conflicto
              </span>
            );
          }
          return (
            <span
              className="pill pill-dup-safe mono"
              title={`Re-ingesta idempotente (${count} veces con igual clave documental y monto)`}
            >
              ×{count} · Idempotente
            </span>
          );
        },
      }),
      columnHelper.display({
        id: 'peerMatch',
        header: 'Pares / Ventana / Guardia NC',
        cell: (info) => {
          const item = info.row.original;
          const peers = item.matchedPeerObligationIds;
          const annulled = item.annulledPeerObligationIds;

          const formatPeerRef = (id: string) => {
            const folio = folioByObligationId.get(id);
            return folio ? `Folio ${folio}` : `${id.slice(0, 8)}…`;
          };

          if (peers.length === 0 && annulled.length === 0) {
            return (
              <span className="muted-text mono">
                Sin pares (±{effectiveWindowDays}d)
              </span>
            );
          }

          return (
            <div className="dup-peer-cell">
              {peers.length > 0 && (
                <div className="dup-peer-row">
                  <span
                    className="criteria-chip mono recon-chip-dup"
                    title={`Pares coincidentes: ${peers.map(formatPeerRef).join(', ')}`}
                  >
                    {peers.length} {peers.length === 1 ? 'par' : 'pares'}:{' '}
                    {peers.slice(0, 2).map(formatPeerRef).join(', ')}
                    {peers.length > 2 ? ` +${peers.length - 2}` : ''}
                  </span>
                  {item.minDayDelta !== null && (
                    <span className="dup-delta-pill mono">
                      {formatDayDelta(item.minDayDelta)}
                    </span>
                  )}
                </div>
              )}

              {annulled.length > 0 && (
                <div className="dup-peer-row">
                  <span
                    className="criteria-chip mono dup-chip-annulled"
                    title={`Anulada por NC DTE 61 antes de refacturar: ${annulled
                      .map(formatPeerRef)
                      .join(', ')}`}
                  >
                    Guardia NC DTE 61 · {annulled.slice(0, 2).map(formatPeerRef).join(', ')}
                    {annulled.length > 2 ? ` +${annulled.length - 2}` : ''}
                  </span>
                </div>
              )}
            </div>
          );
        },
      }),
      columnHelper.accessor((row) => row.latestAssessment?.result ?? 'missing_evidence', {
        id: 'dupVerdict',
        header: 'Veredicto Control #3',
        cell: (info) => (
          <CoveragePill
            result={info.getValue()}
            cleanValidUntil={info.row.original.latestAssessment?.cleanValidUntil ?? null}
          />
        ),
      }),
      columnHelper.accessor((row) => row.latestAssessment?.reasonCode ?? 'NO_ASSESSMENT', {
        id: 'dupReason',
        header: 'Motivo Control #3',
        cell: (info) => {
          const code = info.getValue();
          const desc = describeDuplicateReason(code);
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
        id: 'dupActions',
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
    [effectiveWindowDays, folioByObligationId, onInspectObligation],
  );

  const table = useReactTable({
    data: items,
    columns,
    getCoreRowModel: getCoreRowModel(),
  });

  return (
    <div className="dup-view">
      {/* SII RCV Coverage Header */}
      <section
        className={`alert ${
          rcvCoverage.coverageOk ? 'alert-success' : 'alert-draft'
        } recon-coverage-banner`}
        aria-label="Cobertura de Snapshot SII RCV"
      >
        <div className="alert-head">
          <div className="form-row">
            <h2 className="alert-title">
              Control #3 — Detección de Duplicados Económicos y Documentales (
              <code className="mono">cl.duplicate_obligation</code>)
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
            <strong>Nunca falso clean:</strong> no existe ningún snapshot{' '}
            <code className="mono">sii_rcv</code> registrado para esta entidad legal. Ingesta un
            Registro de Compras SII (RCV) con estado <code className="mono">complete</code> para
            emitir veredictos <code className="mono">clean</code> con TTL vigente; las excepciones
            críticas de duplicidad seguirán bloqueando de forma determinística.
          </p>
        )}

        {latestRcvSnapshot && !rcvCoverage.coverageOk && (
          <p className="guardrail-copy" style={{ marginTop: 6 }}>
            <strong>Atención — Nunca falso clean:</strong> el snapshot{' '}
            <code className="mono">sii_rcv</code> actual es{' '}
            <code className="mono">{latestRcvSnapshot.status}</code>
            {rcvCoverage.expired ? ' o su ventana TTL expiró' : ''}. Cotejo mantendrá en{' '}
            <code className="mono">missing_evidence</code> toda obligación sin excepción crítica
            hasta contar con un RCV <code className="mono">complete</code> vigente.
          </p>
        )}
      </section>

      {/* Summary KPI Strip */}
      <section className="kpi-strip dup-kpi-strip" aria-label="Resumen de Control #3 Duplicados">
        <div className="kpi-card">
          <span className="kpi-label">Duplicados Económicos</span>
          <span className="kpi-value danger">{metrics.economicDuplicates}</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">Conflictos Documentales</span>
          <span className="kpi-value danger">{metrics.documentaryConflicts}</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">Re-ingestas Idempotentes (Seguro)</span>
          <span className="kpi-value success">{metrics.idempotentReingestions}</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">Refacturadas tras NC DTE 61 (Seguro)</span>
          <span className="kpi-value success">{metrics.creditNoteExemptions}</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">Sin Evidencia RCV</span>
          <span className="kpi-value warning">{metrics.missingEvidence}</span>
        </div>
      </section>

      {/* Scan Control Bar */}
      <section className="panel" aria-label="Controles de escaneo de duplicados">
        <div className="dup-control-bar">
          <div className="form-row">
            <label className="dup-window-field">
              <span className="field-label">Ventana económica</span>
              <select
                className="select select-compact mono"
                value={windowDays}
                aria-label="Ventana de días para detección de duplicados económicos"
                onChange={(e) => {
                  const parsed = Number(e.target.value);
                  if (Number.isFinite(parsed) && parsed > 0) {
                    setWindowDays(parsed);
                  }
                }}
              >
                {WINDOW_DAY_OPTIONS.map((days) => (
                  <option key={days} value={days}>
                    ±{days} días
                  </option>
                ))}
              </select>
            </label>

            <button
              type="button"
              className="btn btn-primary"
              disabled={scanMutation.isPending}
              onClick={() => scanMutation.mutate(windowDays)}
            >
              {scanMutation.isPending
                ? 'Escaneando duplicados…'
                : 'Re-escanear duplicados'}
            </button>
          </div>

          <div className="segmented" role="group" aria-label="Filtro de cola de duplicados">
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
              Error ejecutando escaneo de duplicados: {(scanMutation.error as Error).message}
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
                  <strong>
                    Escaneo completado (±{scanResult.windowDays} días):
                  </strong>{' '}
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

      {/* Duplicates Table */}
      <div className="policy-list-bar">
        <h2 className="policy-section-heading">
          Cola Control #3 — Duplicados ({items.length})
        </h2>
        <span className="muted-text mono">
          Ventana activa: ±{effectiveWindowDays} días · Mismo RUT emisor y monto CLP
        </span>
      </div>

      {duplicatesQuery.isLoading && (
        <p className="muted-text">Cargando evaluaciones de Control #3…</p>
      )}
      {duplicatesQuery.isError && (
        <div className="alert alert-danger" role="alert">
          <div className="alert-head">
            <h3 className="alert-title">Error cargando Control #3 (Duplicados)</h3>
          </div>
          <p style={{ margin: 0 }}>{(duplicatesQuery.error as Error).message}</p>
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
            {table.getRowModel().rows.length === 0 && !duplicatesQuery.isLoading ? (
              <tr>
                <td colSpan={columns.length} className="empty-state">
                  No hay obligaciones en esta vista de duplicados. Ejecuta{' '}
                  <strong>Re-escanear duplicados</strong> o cambia el filtro a{' '}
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
