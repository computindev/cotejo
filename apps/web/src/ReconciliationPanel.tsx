import React, { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  createColumnHelper,
  flexRender,
  getCoreRowModel,
  useReactTable,
} from '@tanstack/react-table';
import {
  assignPendingBankOutflow,
  describeReconciliationReason,
  fetchPendingBankOutflows,
  fetchReconciliation,
  ingestBankStatement,
  isBankSnapshotFresh,
  isExceptionOrMissingEvidence,
  linkCreditNote,
  summarizeReconciliationItems,
  type BankStatementFormat,
  type IngestBankStatementResponse,
  type ReconciliationItem,
  type SnapshotStatus,
} from './api';
import { CoveragePill, formatShortTimestamp } from './CoveragePill';

const columnHelper = createColumnHelper<ReconciliationItem>();

// Stable reference: a new [] per render makes useReactTable re-render forever while loading.
const NO_ITEMS: ReconciliationItem[] = [];

const SAMPLE_BANK_CSV = `Fecha;Descripcion;Cargo;Abono;RUT;Folio;ID Operacion
05/11/2026;TEF Pago Factura 4001 Proveedor Industrial;14.850.000;;76.086.428-5;4001;OP-DEMO-4001
06/11/2026;TEF Pago Factura 4003 Cordillera;6.450.000;;77.234.567-4;4003;OP-DEMO-4003-A
06/11/2026;TEF Pago Factura 4003 Cordillera duplicado;6.450.000;;77.234.567-4;4003;OP-DEMO-4003-B`;

const SAMPLE_BANK_OFX = `OFXHEADER:100
DATA:OFXSGML
VERSION:102
<OFX>
  <BANKMSGSRSV1>
    <STMTTRNRS>
      <STMTRS>
        <BANKTRANLIST>
          <STMTTRN>
            <TRNTYPE>DEBIT
            <DTPOSTED>20261105120000[-3:CLT]
            <TRNAMT>-14850000
            <FITID>OFX-DEMO-4001
            <NAME>PROVEEDOR INDUSTRIAL 76.086.428-5
            <MEMO>Pago Factura Folio 4001
          </STMTTRN>
        </BANKTRANLIST>
      </STMTRS>
    </STMTTRNRS>
  </BANKMSGSRSV1>
</OFX>`;

function countCollection(val: unknown[] | number): number {
  return Array.isArray(val) ? val.length : val;
}

function formatCollectionPreview(val: unknown[] | number): string | null {
  if (!Array.isArray(val) || val.length === 0) return null;
  const labels = val.slice(0, 5).map((entry) => {
    if (typeof entry === 'string') return entry;
    if (entry && typeof entry === 'object') {
      const obj = entry as Record<string, unknown>;
      const id = obj.transactionId ?? obj.txId ?? obj.id;
      const reason = obj.reason;
      if (typeof id === 'string' && typeof reason === 'string') {
        return `${id} (${reason})`;
      }
      if (typeof id === 'string') return id;
    }
    return JSON.stringify(entry);
  });
  return val.length > 5 ? `${labels.join(', ')} (+${val.length - 5} más)` : labels.join(', ');
}

export interface ReconciliationPanelProps {
  onBackToInbox?: () => void;
  onInspectObligation?: (obligationId: string) => void;
}

export function ReconciliationPanel({
  onBackToInbox,
  onInspectObligation,
}: ReconciliationPanelProps) {
  const queryClient = useQueryClient();

  const [filter, setFilter] = useState<'exceptions' | 'all'>('exceptions');
  const [ingestOpen, setIngestOpen] = useState(true);

  // Bank statement upload/paste state
  const [format, setFormat] = useState<BankStatementFormat>('auto');
  const [status, setStatus] = useState<SnapshotStatus>('complete');
  const [validForHours, setValidForHours] = useState<number>(24);
  const [content, setContent] = useState('');
  const [fileName, setFileName] = useState<string | null>(null);
  const [ingestResult, setIngestResult] = useState<IngestBankStatementResponse | null>(null);

  // Inline credit note linker state
  const [linkTargetId, setLinkTargetId] = useState('');
  const [linkCreditNoteId, setLinkCreditNoteId] = useState('');
  const [linkFeedback, setLinkFeedback] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);

  // Pending / ambiguous bank outflow assignment state
  const [assignOutflowId, setAssignOutflowId] = useState('');
  const [assignObligationId, setAssignObligationId] = useState('');
  const [assignFeedback, setAssignFeedback] = useState<{
    kind: 'success' | 'error';
    message: string;
  } | null>(null);

  // Fetch full entity list once and derive the exception-first view via useMemo so DTE 61
  // credit notes stay available for the inline linker without redundant double-fetching.
  const reconQuery = useQuery({
    queryKey: ['reconciliation', 'all'],
    queryFn: () => fetchReconciliation('all'),
    staleTime: 20_000,
    retry: false,
  });

  const pendingOutflowsQuery = useQuery({
    queryKey: ['reconciliation', 'pendingOutflows'],
    queryFn: fetchPendingBankOutflows,
    staleTime: 20_000,
    retry: false,
  });

  const assignOutflowMutation = useMutation({
    mutationFn: assignPendingBankOutflow,
    onSuccess: (data) => {
      setAssignFeedback({
        kind: 'success',
        message: `Pago asignado correctamente (evidencia ${data.evidenceId.slice(0, 8)}…).`,
      });
      setAssignOutflowId('');
      setAssignObligationId('');
      void queryClient.invalidateQueries({ queryKey: ['reconciliation'] });
      void queryClient.invalidateQueries({ queryKey: ['semaforo'] });
      void queryClient.invalidateQueries({ queryKey: ['queue'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
    onError: (err) => {
      setAssignFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    },
  });

  const ingestMutation = useMutation({
    mutationFn: ingestBankStatement,
    onSuccess: (data) => {
      setIngestResult(data);
      void queryClient.invalidateQueries({ queryKey: ['reconciliation'] });
      void queryClient.invalidateQueries({ queryKey: ['duplicates'] });
      void queryClient.invalidateQueries({ queryKey: ['claimWindow'] });
      void queryClient.invalidateQueries({ queryKey: ['queue'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });

  const linkMutation = useMutation({
    mutationFn: linkCreditNote,
    onSuccess: (data) => {
      const verdictText = data.assessment?.result
        ? ` — Control #2 reevaluado: ${data.assessment.result.toUpperCase()}${
            data.assessment.reasonCode ? ` (${data.assessment.reasonCode})` : ''
          }`
        : '';
      setLinkFeedback({
        kind: 'success',
        message: `Nota de Crédito vinculada correctamente (link ${data.linkId.slice(0, 8)}…)${verdictText}.`,
      });
      setLinkCreditNoteId('');
      void queryClient.invalidateQueries({ queryKey: ['reconciliation'] });
      void queryClient.invalidateQueries({ queryKey: ['duplicates'] });
      void queryClient.invalidateQueries({ queryKey: ['claimWindow'] });
      void queryClient.invalidateQueries({ queryKey: ['queue'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
    onError: (err) => {
      setLinkFeedback({
        kind: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    },
  });

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    setContent(text);
    setFileName(file.name);
    const lower = file.name.toLowerCase();
    if (lower.endsWith('.ofx') || lower.endsWith('.qfx')) {
      setFormat('ofx');
    } else if (lower.endsWith('.csv')) {
      setFormat('csv');
    } else {
      setFormat('auto');
    }
  };

  const allItems = reconQuery.data?.items ?? NO_ITEMS;
  const items = useMemo(
    () =>
      filter === 'exceptions'
        ? allItems.filter(isExceptionOrMissingEvidence)
        : allItems,
    [allItems, filter],
  );
  const latestSnapshot = reconQuery.data?.latestBankSnapshot ?? null;
  const snapshotCoverage = isBankSnapshotFresh(latestSnapshot);

  const metrics = useMemo(() => summarizeReconciliationItems(items), [items]);

  const creditNoteOptions = useMemo(
    () => allItems.filter((item) => item.documentType.toLowerCase() === 'dte_61'),
    [allItems],
  );

  const payableOptions = useMemo(
    () => allItems.filter((item) => item.documentType.toLowerCase() !== 'dte_61'),
    [allItems],
  );

  const columns = useMemo(
    () => [
      columnHelper.accessor('issuerRut', {
        header: 'RUT Emisor',
        cell: (info) => <span className="mono">{info.getValue()}</span>,
      }),
      columnHelper.accessor('folio', {
        header: 'Folio / Tipo',
        cell: (info) => (
          <div className="folio-cell">
            <span className="mono">{info.getValue()}</span>
            <span className="pill pill-version mono">
              {info.row.original.documentType.toUpperCase()}
            </span>
          </div>
        ),
      }),
      columnHelper.accessor('amountClp', {
        header: 'Monto Bruto',
        cell: (info) => (
          <span className="mono">${info.getValue().toLocaleString('es-CL')}</span>
        ),
      }),
      columnHelper.accessor('creditNotesTotalClp', {
        header: 'Notas Crédito (DTE 61)',
        cell: (info) => {
          const total = info.getValue();
          const linked = info.row.original.linkedCreditNotes;
          if (linked.length === 0 && total === 0) {
            return <span className="muted-text">—</span>;
          }
          return (
            <div className="recon-subcell">
              <span className="mono recon-cn-amount">
                -${total.toLocaleString('es-CL')}
              </span>
              {linked.length > 0 && (
                <div className="recon-chip-list">
                  {linked.map((cn) => (
                    <span
                      key={cn.obligationId}
                      className="criteria-chip mono"
                      title={`NC Folio ${cn.folio}: $${cn.amountClp.toLocaleString('es-CL')} CLP`}
                    >
                      NC {cn.folio}
                    </span>
                  ))}
                </div>
              )}
            </div>
          );
        },
      }),
      columnHelper.accessor('netPayableClp', {
        header: 'Neto a Pagar',
        cell: (info) => (
          <strong className="mono">${info.getValue().toLocaleString('es-CL')}</strong>
        ),
      }),
      columnHelper.accessor('matchedPayments', {
        header: 'Pagos Bancarios',
        cell: (info) => {
          const payments = info.getValue();
          if (payments.length === 0) {
            return <span className="muted-text">0 pagos ($0)</span>;
          }
          const sum = payments.reduce((acc, p) => acc + p.amountClp, 0);
          return (
            <div className="recon-subcell">
              <span className="mono">
                {payments.length} pago{payments.length === 1 ? '' : 's'} · $
                {sum.toLocaleString('es-CL')}
              </span>
              <div className="recon-chip-list">
                {payments.slice(0, 3).map((p) => (
                  <span
                    key={p.evidenceId}
                    className={`criteria-chip mono ${p.isDuplicateFlag ? 'recon-chip-dup' : ''}`}
                    title={`${p.txId} · ${formatShortTimestamp(p.bookedAt)}${
                      p.reference ? ` · ${p.reference}` : ''
                    }`}
                  >
                    {p.txId.slice(0, 12)} (${p.amountClp.toLocaleString('es-CL')})
                  </span>
                ))}
                {payments.length > 3 && (
                  <span className="muted-text mono">+{payments.length - 3}</span>
                )}
              </div>
            </div>
          );
        },
      }),
      columnHelper.accessor((row) => row.latestAssessment?.result ?? 'missing_evidence', {
        id: 'reconStatus',
        header: 'Estado Control #2',
        cell: (info) => (
          <CoveragePill
            result={info.getValue()}
            cleanValidUntil={info.row.original.latestAssessment?.cleanValidUntil ?? null}
          />
        ),
      }),
      columnHelper.accessor((row) => row.latestAssessment?.reasonCode ?? 'NO_ASSESSMENT', {
        id: 'reconReason',
        header: 'Motivo Control #2',
        cell: (info) => {
          const code = info.getValue();
          const desc = describeReconciliationReason(code);
          return (
            <div className="recon-reason-cell" title={info.row.original.latestAssessment?.summary ?? desc.detail}>
              <span className="recon-reason-label">{desc.label}</span>
              <code className="mono recon-reason-code">{code}</code>
            </div>
          );
        },
      }),
      columnHelper.display({
        id: 'reconActions',
        header: 'Acciones',
        cell: (info) => {
          const item = info.row.original;
          const isPayable = item.documentType.toLowerCase() !== 'dte_61';
          return (
            <div className="form-row">
              {isPayable && (
                <button
                  type="button"
                  className="btn btn-sm btn-policy-apply"
                  title="Preseleccionar esta factura para vincular una Nota de Crédito DTE 61"
                  onClick={() => {
                    setLinkTargetId(item.obligationId);
                    setLinkFeedback(null);
                  }}
                >
                  + NC
                </button>
              )}
              {onInspectObligation && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => onInspectObligation(item.obligationId)}
                >
                  Auditar
                </button>
              )}
            </div>
          );
        },
      }),
    ],
    [onInspectObligation],
  );

  const table = useReactTable({
    data: items,
    columns,
    getCoreRowModel: getCoreRowModel(),
  });

  const unmatchedCount = ingestResult ? countCollection(ingestResult.unmatchedTransactions) : 0;
  const ambiguousCount = ingestResult ? countCollection(ingestResult.ambiguousTransactions) : 0;
  const unmatchedPreview = ingestResult
    ? formatCollectionPreview(ingestResult.unmatchedTransactions)
    : null;
  const ambiguousPreview = ingestResult
    ? formatCollectionPreview(ingestResult.ambiguousTransactions)
    : null;

  return (
    <div className="recon-view">
      {/* Bank Snapshot Coverage Header */}
      <section
        className={`alert ${
          snapshotCoverage.coverageOk ? 'alert-success' : 'alert-draft'
        } recon-coverage-banner`}
        aria-label="Cobertura de Snapshot Bancario"
      >
        <div className="alert-head">
          <div className="form-row">
            <h2 className="alert-title">
              Control #2 — Conciliación Bancaria &amp; Notas de Crédito (CSV / OFX)
            </h2>
            <span
              className={`pill ${
                snapshotCoverage.coverageOk
                  ? 'pill-clean'
                  : latestSnapshot?.status === 'failed'
                    ? 'pill-exception'
                    : 'pill-missing'
              }`}
            >
              {snapshotCoverage.label}
            </span>
          </div>
          {onBackToInbox && (
            <button type="button" className="btn btn-sm" onClick={onBackToInbox}>
              Volver a Bandeja
            </button>
          )}
        </div>

        {latestSnapshot ? (
          <div className="recon-snapshot-meta">
            <span>
              Último snapshot <code className="mono">bank_feed</code>:{' '}
              <strong className="mono">{latestSnapshot.status.toUpperCase()}</strong> (
              <code className="mono">{latestSnapshot.id.slice(0, 12)}…</code>)
            </span>
            <span className="mono">
              Válido hasta (TTL): {formatShortTimestamp(latestSnapshot.validUntil)}
            </span>
            <span className="muted-text mono">
              Registrado: {formatShortTimestamp(latestSnapshot.recordedAt)}
            </span>
          </div>
        ) : (
          <p className="guardrail-copy">
            <strong>Nunca falso clean:</strong> no existe ningún snapshot{' '}
            <code className="mono">bank_feed</code> registrado para esta entidad legal. Ingesta una
            cartola bancaria en CSV o OFX con estado <code className="mono">complete</code> para
            evaluar conciliación exacta, pagos duplicados y rebajas por Notas de Crédito (DTE 61).
          </p>
        )}

        {latestSnapshot && !snapshotCoverage.coverageOk && (
          <p className="guardrail-copy" style={{ marginTop: 6 }}>
            <strong>Atención — Nunca falso clean:</strong> el snapshot actual es{' '}
            <code className="mono">{latestSnapshot.status}</code>
            {snapshotCoverage.expired ? ' o su TTL expiró' : ''}. Cotejo mantendrá las obligaciones
            sin excepción crítica en <code className="mono">missing_evidence</code> hasta recibir
            una cartola <code className="mono">complete</code> vigente.
          </p>
        )}
      </section>

      {/* KPI Strip */}
      <section className="kpi-strip" aria-label="Resumen de conciliación bancaria">
        <div className="kpi-card">
          <span className="kpi-label">Excepciones Control #2</span>
          <span className="kpi-value danger">{metrics.exceptions}</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">Sin Evidencia Bancaria</span>
          <span className="kpi-value warning">{metrics.missing}</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">Conciliadas (Clean + TTL)</span>
          <span className="kpi-value success">{metrics.clean}</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">Pagos Cruzados / Neto Visible</span>
          <span className="kpi-value mono recon-kpi-money">
            ${metrics.totalMatchedPaidClp.toLocaleString('es-CL')} / $
            {metrics.totalNetPayableClp.toLocaleString('es-CL')}
          </span>
        </div>
      </section>

      {/* Bank Statement Upload / Paste Form */}
      <section className="panel" aria-label="Ingesta de cartola bancaria CSV / OFX">
        <div className="panel-header">
          <h2 className="panel-title">
            Ingestar Cartola Bancaria (CSV Chile / OFX / QFX)
            {ingestResult && (
              <span
                className={`pill ${
                  ingestResult.status === 'complete' ? 'pill-clean' : 'pill-missing'
                }`}
              >
                {ingestResult.detectedFormat.toUpperCase()} · {ingestResult.matchedCount}/
                {ingestResult.totalTransactions} cruzados
              </span>
            )}
          </h2>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setIngestOpen((prev) => !prev)}
            aria-expanded={ingestOpen}
          >
            {ingestOpen ? 'Ocultar formulario ▲' : 'Subir / pegar cartola ▼'}
          </button>
        </div>

        {ingestOpen && (
          <div className="recon-ingest-body">
            <div className="ingest-card-head">
              <div className="form-row">
                <label className="file-label">
                  <input
                    type="file"
                    accept=".csv,.ofx,.qfx,.txt,.xls,text/csv,application/x-ofx"
                    className="file-input-hidden"
                    onChange={(e) => void handleFileChange(e)}
                  />
                  Seleccionar archivo (.csv / .ofx / .qfx / .xls de texto)
                </label>

                <button
                  type="button"
                  className="btn btn-sm btn-policy-apply"
                  onClick={() => {
                    setFormat('csv');
                    setStatus('complete');
                    setValidForHours(24);
                    setContent(SAMPLE_BANK_CSV);
                    setFileName('cartola-demo-andino.csv');
                  }}
                >
                  Cargar cartola demo (CSV)
                </button>

                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => {
                    setFormat('ofx');
                    setStatus('complete');
                    setValidForHours(24);
                    setContent(SAMPLE_BANK_OFX);
                    setFileName('cartola-demo-andino.ofx');
                  }}
                >
                  Ejemplo OFX
                </button>
              </div>

              {fileName && (
                <span className="muted-text mono">Archivo cargado: {fileName}</span>
              )}
            </div>

            <div className="form-row">
              <label className="field">
                <span className="field-label">Formato Cartola</span>
                <select
                  className="select"
                  value={format}
                  onChange={(e) => setFormat(e.target.value as BankStatementFormat)}
                >
                  <option value="auto">Auto-detectar (CSV / OFX)</option>
                  <option value="csv">CSV Bancario Chile</option>
                  <option value="ofx">OFX / QFX</option>
                </select>
              </label>

              <label className="field">
                <span className="field-label">Estado Snapshot bank_feed</span>
                <select
                  className="select"
                  value={status}
                  onChange={(e) => setStatus(e.target.value as SnapshotStatus)}
                >
                  <option value="complete">complete (habilita CLEAN + TTL)</option>
                  <option value="partial">partial (nunca falso clean)</option>
                  <option value="failed">failed (sin cobertura)</option>
                </select>
              </label>

              <label className="field" style={{ maxWidth: 130 }}>
                <span className="field-label">TTL (horas)</span>
                <input
                  type="number"
                  className="input mono"
                  min={1}
                  max={168}
                  value={validForHours}
                  onChange={(e) => {
                    const parsed = Number(e.target.value);
                    setValidForHours(Number.isFinite(parsed) && parsed > 0 ? parsed : 24);
                  }}
                />
              </label>
            </div>

            <textarea
              className="textarea"
              value={content}
              onChange={(e) => setContent(e.target.value)}
              placeholder="Fecha;Descripcion;Cargo;Abono;RUT;Folio;ID Operacion  (o pega contenido OFX/QFX)"
              aria-label="Contenido de cartola bancaria CSV u OFX"
            />

            <div className="form-row">
              <button
                type="button"
                className="btn btn-primary"
                disabled={ingestMutation.isPending || content.trim().length === 0}
                onClick={() =>
                  ingestMutation.mutate({
                    format,
                    content,
                    status,
                    validForHours,
                  })
                }
              >
                {ingestMutation.isPending
                  ? 'Conciliando cartola…'
                  : 'Ingestar y Conciliar (POST /api/ingest/bank-statement)'}
              </button>

              {content.length > 0 && (
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => {
                    setContent('');
                    setFileName(null);
                  }}
                >
                  Limpiar
                </button>
              )}
            </div>

            {ingestMutation.isError && (
              <p className="error-text" role="alert">
                Error ingesta bancaria: {(ingestMutation.error as Error).message}
              </p>
            )}

            {ingestResult && (
              <div
                className={`ingest-summary ${
                  ingestResult.warnings.length > 0 ||
                  ambiguousCount > 0 ||
                  ingestResult.status !== 'complete'
                    ? 'warning'
                    : 'success'
                }`}
                role="status"
              >
                <div>
                  <strong>
                    Cartola {ingestResult.detectedFormat.toUpperCase()} ({ingestResult.status}):
                  </strong>{' '}
                  {ingestResult.totalTransactions} mov. leídos ·{' '}
                  <strong>{ingestResult.matchedCount} cruzados</strong> · {unmatchedCount} sin cruce
                  · {ambiguousCount} ambiguos · {ingestResult.reevaluated.length} obligaciones
                  reevaluadas
                </div>
                <div className="mono muted-text">
                  Snapshot {ingestResult.snapshotId.slice(0, 12)}… · SHA-256:{' '}
                  {ingestResult.payloadSha256.slice(0, 16)}… · TTL:{' '}
                  {formatShortTimestamp(ingestResult.validUntil)}
                </div>
                {unmatchedPreview && (
                  <div className="muted-text mono">Sin cruce: {unmatchedPreview}</div>
                )}
                {ambiguousPreview && (
                  <div className="error-text mono">
                    Ambiguos (fail-closed, sin adivinar): {ambiguousPreview}
                  </div>
                )}
                {ingestResult.reevaluated.length > 0 && (
                  <div className="mono">
                    {ingestResult.reevaluated
                      .slice(0, 6)
                      .map(
                        (r) =>
                          `Folio ${r.folio ?? r.obligationId.slice(0, 6)} → ${r.result}${
                            r.reasonCode ? ` (${r.reasonCode})` : ''
                          }`,
                      )
                      .join(' · ')}
                  </div>
                )}
                {ingestResult.warnings.length > 0 && (
                  <div className="error-text">
                    Advertencias: {ingestResult.warnings.join(' | ')}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </section>

      {/* Inline Link Credit Note (DTE 61) Helper */}
      <section className="panel" aria-label="Vincular Nota de Crédito DTE 61 a Factura">
        <div className="panel-header">
          <h2 className="panel-title">
            Vincular Nota de Crédito (DTE 61) a Obligación Pagable
            <span className="pill pill-version mono">
              {creditNoteOptions.length} NC disponibles
            </span>
          </h2>
          <span className="muted-text">
            Calcula <code className="mono">neto = bruto - Σ(DTE 61)</code> y bloquea NC post-cesión
            (Ley 19.983)
          </span>
        </div>

        <form
          className="recon-cn-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!linkTargetId || !linkCreditNoteId) return;
            setLinkFeedback(null);
            linkMutation.mutate({
              targetObligationId: linkTargetId,
              creditNoteObligationId: linkCreditNoteId,
            });
          }}
        >
          <div className="form-row">
            <label className="field">
              <span className="field-label">Nota de Crédito (DTE 61)</span>
              <select
                className="select mono"
                value={linkCreditNoteId}
                onChange={(e) => setLinkCreditNoteId(e.target.value)}
              >
                <option value="">
                  {creditNoteOptions.length === 0
                    ? 'Sin DTE 61 en esta entidad'
                    : 'Seleccionar DTE 61…'}
                </option>
                {creditNoteOptions.map((cn) => (
                  <option key={cn.obligationId} value={cn.obligationId}>
                    Folio {cn.folio} · {cn.issuerRut} · ${cn.amountClp.toLocaleString('es-CL')} CLP
                  </option>
                ))}
              </select>
            </label>

            <label className="field">
              <span className="field-label">Factura / Obligación Destino</span>
              <select
                className="select mono"
                value={linkTargetId}
                onChange={(e) => setLinkTargetId(e.target.value)}
              >
                <option value="">Seleccionar factura destino…</option>
                {payableOptions.map((obl) => (
                  <option key={obl.obligationId} value={obl.obligationId}>
                    Folio {obl.folio} ({obl.documentType.toUpperCase()}) · {obl.issuerRut} · Neto $
                    {obl.netPayableClp.toLocaleString('es-CL')} CLP
                  </option>
                ))}
              </select>
            </label>

            <button
              type="submit"
              className="btn btn-primary"
              style={{ alignSelf: 'flex-end' }}
              disabled={linkMutation.isPending || !linkTargetId || !linkCreditNoteId}
            >
              {linkMutation.isPending ? 'Vinculando…' : 'Vincular NC y Reevaluar'}
            </button>
          </div>

          {linkFeedback && (
            <div
              className={`alert ${
                linkFeedback.kind === 'error' ? 'alert-danger' : 'alert-success'
              }`}
              role={linkFeedback.kind === 'error' ? 'alert' : 'status'}
              style={{ marginBottom: 0, marginTop: 10 }}
            >
              <div className="alert-head">
                <h4 className="alert-title">
                  {linkFeedback.kind === 'error'
                    ? 'No se pudo vincular Nota de Crédito'
                    : 'Vínculo de Nota de Crédito registrado'}
                </h4>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => setLinkFeedback(null)}
                >
                  Cerrar
                </button>
              </div>
              <p style={{ margin: 0 }}>{linkFeedback.message}</p>
            </div>
          )}
        </form>
      </section>

      {/* Pending / Ambiguous Bank Outflow Assignment */}
      {(pendingOutflowsQuery.data?.items.length ?? 0) > 0 && (
        <section className="panel" aria-label="Asignar Pago Bancario Pendiente">
          <div className="panel-header">
            <h2 className="panel-title">
              Pagos Bancarios Pendientes o Ambiguos ({pendingOutflowsQuery.data!.items.length})
            </h2>
          </div>
          <form
            className="policy-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (!assignOutflowId || !assignObligationId) return;
              assignOutflowMutation.mutate({
                unmatchedOutflowId: assignOutflowId,
                obligationId: assignObligationId,
              });
            }}
          >
            <div className="form-row">
              <label className="field">
                <span className="field-label">Pago Bancario Pendiente</span>
                <select
                  className="select mono"
                  value={assignOutflowId}
                  onChange={(e) => setAssignOutflowId(e.target.value)}
                >
                  <option value="">Seleccionar pago bancario…</option>
                  {pendingOutflowsQuery.data!.items.map((tx) => (
                    <option key={tx.id} value={tx.id}>
                      ${tx.amountClp.toLocaleString('es-CL')} CLP ·{' '}
                      {tx.counterpartyRut ?? 'Sin RUT'} · {tx.description || tx.fitId}
                      {tx.candidateObligationIds.length > 1
                        ? ` (${tx.candidateObligationIds.length} candidatas)`
                        : ''}
                    </option>
                  ))}
                </select>
              </label>

              <label className="field">
                <span className="field-label">Factura / Obligación Destino</span>
                <select
                  className="select mono"
                  value={assignObligationId}
                  onChange={(e) => setAssignObligationId(e.target.value)}
                >
                  <option value="">Seleccionar factura destino…</option>
                  {payableOptions.map((obl) => (
                    <option key={obl.obligationId} value={obl.obligationId}>
                      Folio {obl.folio} ({obl.documentType.toUpperCase()}) · {obl.issuerRut} · Neto
                      ${obl.netPayableClp.toLocaleString('es-CL')} CLP
                    </option>
                  ))}
                </select>
              </label>

              <button
                type="submit"
                className="btn btn-primary"
                style={{ alignSelf: 'flex-end' }}
                disabled={
                  assignOutflowMutation.isPending || !assignOutflowId || !assignObligationId
                }
              >
                {assignOutflowMutation.isPending ? 'Asignando…' : 'Asignar Pago y Reevaluar'}
              </button>
            </div>

            {assignFeedback && (
              <div
                className={`alert ${
                  assignFeedback.kind === 'error' ? 'alert-danger' : 'alert-success'
                }`}
                role={assignFeedback.kind === 'error' ? 'alert' : 'status'}
                style={{ marginBottom: 0, marginTop: 10 }}
              >
                <div className="alert-head">
                  <h4 className="alert-title">
                    {assignFeedback.kind === 'error'
                      ? 'No se pudo asignar el pago'
                      : 'Pago bancario asignado'}
                  </h4>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => setAssignFeedback(null)}
                  >
                    Cerrar
                  </button>
                </div>
                <p style={{ margin: 0 }}>{assignFeedback.message}</p>
              </div>
            )}
          </form>
        </section>
      )}

      {/* Filter Header + Reconciliation Table */}
      <div className="policy-list-bar">
        <div className="form-row">
          <h2 className="policy-section-heading">
            Cola de Conciliación Bancaria ({items.length})
          </h2>
        </div>

        <div className="segmented" role="group" aria-label="Filtro de conciliación">
          <button
            type="button"
            className={`btn btn-seg ${filter === 'exceptions' ? 'active' : ''}`}
            onClick={() => setFilter('exceptions')}
          >
            Solo Excepciones y Sin Evidencia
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

      {reconQuery.isLoading && <p className="muted-text">Cargando conciliación Control #2…</p>}
      {reconQuery.isError && (
        <div className="alert alert-danger" role="alert">
          <div className="alert-head">
            <h3 className="alert-title">Error cargando conciliación</h3>
          </div>
          <p style={{ margin: 0 }}>{(reconQuery.error as Error).message}</p>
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
            {table.getRowModel().rows.length === 0 && !reconQuery.isLoading ? (
              <tr>
                <td colSpan={columns.length} className="empty-state">
                  No hay obligaciones en este filtro de conciliación. Ingesta una cartola bancaria o
                  cambia a <strong>Todas</strong>.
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
