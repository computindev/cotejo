import React, { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import {
  ingestRcv,
  ingestRpetc,
  type IngestRcvResponse,
  type IngestRpetcResponse,
  type SnapshotStatus,
} from './api';

const SAMPLE_RCV_CSV = `Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total
33;76.543.210-K;Servicios Industriales Andes SpA;10421;15/12/2026;1850000
33;77.111.222-3;Transportes Cordillera Ltda;8820;16/12/2026;4200000`;

const SAMPLE_RPETC_CSV = `DATOS_CONSULTA; RUT=76111222-8;TIPO_CONSULTA=DEUDOR;DESDE_DDMMAAAA=01122026;HASTA_DDMMAAAA=31122026
VENDEDOR;ESTADO_CESION;DEUDOR;MAIL_DEUDOR;TIPO_DOC;NOMBRE_DOC;FOLIO_DOC;FCH_EMIS_DTE;MNT_TOTAL;CEDENTE;RZ_CEDENTE;MAIL_CEDENTE;CESIONARIO;RZ_CESIONARIO;MAIL_CESIONARIO;FCH_CESION;MNT_CESION;FCH_VENCIMIENTO
77111222-3;Cesion Vigente;76111222-8;null;33;Factura Electronica;8820;2026-12-16;4200000;77111222-3;Transportes Cordillera Ltda;pagos@cordillera.example;96888777-K;Factoring Pacífico S.A.;pagos@factoring.example;2026-12-17 10:30;4200000;2027-01-15`;

const SAMPLE_RPETC_XML = `<AEC>
  <Cesion>
    <IdDTE>
      <TipoDTE>33</TipoDTE>
      <RUTEmisor>77.111.222-3</RUTEmisor>
      <Folio>8820</Folio>
    </IdDTE>
    <Cesionario>
      <RUT>96.888.777-1</RUT>
      <RazonSocial>Factoring Pacífico S.A.</RazonSocial>
    </Cesionario>
    <FchCesion>2026-12-17</FchCesion>
  </Cesion>
</AEC>`;

export interface SiiIngestPanelProps {
  open: boolean;
  onToggle: () => void;
}

export function SiiIngestPanel({ open, onToggle }: SiiIngestPanelProps) {
  const queryClient = useQueryClient();

  const [rcvCsv, setRcvCsv] = useState('');
  const [rcvFileName, setRcvFileName] = useState<string | null>(null);
  const [rcvResult, setRcvResult] = useState<IngestRcvResponse | null>(null);

  const [rpetcFormat, setRpetcFormat] = useState<'csv' | 'xml'>('csv');
  const [rpetcStatus, setRpetcStatus] = useState<SnapshotStatus>('complete');
  const [validForHours, setValidForHours] = useState<number>(24);
  const [rpetcDownloadedAt, setRpetcDownloadedAt] = useState<string>(() =>
    new Date().toISOString(),
  );
  const [rpetcContent, setRpetcContent] = useState('');
  const [rpetcFileName, setRpetcFileName] = useState<string | null>(null);
  const [rpetcResult, setRpetcResult] = useState<IngestRpetcResponse | null>(null);

  const rcvMutation = useMutation({
    mutationFn: ingestRcv,
    onSuccess: (data) => {
      setRcvResult(data);
      void queryClient.invalidateQueries({ queryKey: ['queue'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });

  const rpetcMutation = useMutation({
    mutationFn: ingestRpetc,
    onSuccess: (data) => {
      setRpetcResult(data);
      void queryClient.invalidateQueries({ queryKey: ['queue'] });
      void queryClient.invalidateQueries({ queryKey: ['audit'] });
    },
  });

  const handleRcvFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    setRcvCsv(text);
    setRcvFileName(file.name);
  };

  const handleRpetcFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const text = await file.text();
    setRpetcContent(text);
    setRpetcFileName(file.name);
    setRpetcDownloadedAt(new Date(file.lastModified).toISOString());
    if (file.name.toLowerCase().endsWith('.xml') || text.trimStart().startsWith('<')) {
      setRpetcFormat('xml');
    } else {
      setRpetcFormat('csv');
    }
  };

  const supersededTotal =
    rpetcResult?.reevaluated.reduce((acc, item) => acc + item.supersededDecisionIds.length, 0) ?? 0;

  return (
    <section className="panel" aria-label="Panel de Ingesta SII">
      <div className="panel-header">
        <h2 className="panel-title">
          Ingesta Interactiva SII (RCV CSV &amp; RPETC CSV/XML)
          {rcvResult && (
            <span className="pill pill-clean">{rcvResult.ingestedCount} RCV</span>
          )}
          {rpetcResult && (
            <span
              className={`pill ${
                rpetcResult.status === 'complete' ? 'pill-clean' : 'pill-missing'
              }`}
            >
              RPETC {rpetcResult.status}
            </span>
          )}
        </h2>
        <button
          type="button"
          className="btn btn-sm"
          onClick={onToggle}
          aria-expanded={open}
        >
          {open ? 'Ocultar ingesta ▲' : 'Abrir ingesta SII ▼'}
        </button>
      </div>

      {open && (
        <div className="ingest-grid">
          {/* SII RCV CSV */}
          <div className="ingest-card">
            <div className="ingest-card-head">
              <h3 className="ingest-card-title">1. SII RCV (Registro de Compras CSV)</h3>
              <div className="form-row">
                <label className="file-label">
                  <input
                    type="file"
                    accept=".csv,.txt,text/csv"
                    className="file-input-hidden"
                    onChange={(e) => void handleRcvFileChange(e)}
                  />
                  Seleccionar CSV
                </label>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => {
                    setRcvCsv(SAMPLE_RCV_CSV);
                    setRcvFileName('ejemplo-rcv.csv');
                  }}
                >
                  Ejemplo
                </button>
              </div>
            </div>

            {rcvFileName && (
              <span className="muted-text mono">Archivo cargado: {rcvFileName}</span>
            )}

            <textarea
              className="textarea"
              value={rcvCsv}
              onChange={(e) => setRcvCsv(e.target.value)}
              placeholder="Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total"
              aria-label="Contenido CSV de SII RCV"
            />

            <div className="form-row">
              <button
                type="button"
                className="btn btn-primary"
                disabled={rcvMutation.isPending || rcvCsv.trim().length === 0}
                onClick={() => rcvMutation.mutate({ csv: rcvCsv })}
              >
                {rcvMutation.isPending ? 'Ingestando RCV…' : 'Ingestar RCV (POST /api/ingest/rcv)'}
              </button>
              {rcvCsv.length > 0 && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => {
                    setRcvCsv('');
                    setRcvFileName(null);
                  }}
                >
                  Limpiar
                </button>
              )}
            </div>

            {rcvMutation.isError && (
              <p className="error-text" role="alert">
                Error RCV: {(rcvMutation.error as Error).message}
              </p>
            )}

            {rcvResult && (
              <div
                className={`ingest-summary ${
                  rcvResult.warnings.length > 0 ? 'warning' : 'success'
                }`}
              >
                <div>
                  <strong>RCV ingestado:</strong> {rcvResult.ingestedCount} obligación(es) ·{' '}
                  {rcvResult.results.filter((r) => r.isDuplicate).length} duplicada(s)
                </div>
                <div className="mono muted-text">
                  SHA-256: {rcvResult.payloadSha256.slice(0, 16)}…
                </div>
                {rcvResult.results.length > 0 && (
                  <div className="mono">
                    {rcvResult.results
                      .slice(0, 6)
                      .map(
                        (r) =>
                          `Folio ${r.folio} → ${r.assessmentResult}${r.isDuplicate ? ' (dup)' : ''}`,
                      )
                      .join(' · ')}
                  </div>
                )}
                {rcvResult.warnings.length > 0 && (
                  <div className="error-text">
                    Advertencias: {rcvResult.warnings.join(' | ')}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* SII RPETC CSV/XML */}
          <div className="ingest-card">
            <div className="ingest-card-head">
              <h3 className="ingest-card-title">2. SII RPETC (Snapshot de Cesiones)</h3>
              <div className="form-row">
                <label className="file-label">
                  <input
                    type="file"
                    accept=".csv,.xml,.txt,text/csv,application/xml,text/xml"
                    className="file-input-hidden"
                    onChange={(e) => void handleRpetcFileChange(e)}
                  />
                  Seleccionar CSV/XML
                </label>
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => {
                    const sample = rpetcFormat === 'xml' ? SAMPLE_RPETC_XML : SAMPLE_RPETC_CSV;
                    setRpetcContent(sample);
                    setRpetcFileName(`ejemplo-rpetc.${rpetcFormat}`);
                  }}
                >
                  Ejemplo {rpetcFormat.toUpperCase()}
                </button>
              </div>
            </div>

            <div className="form-row">
              <label className="field">
                <span className="field-label">Formato</span>
                <select
                  className="select"
                  value={rpetcFormat}
                  onChange={(e) => setRpetcFormat(e.target.value as 'csv' | 'xml')}
                >
                  <option value="csv">CSV</option>
                  <option value="xml">XML (AEC)</option>
                </select>
              </label>

              <label className="field">
                <span className="field-label">Estado Snapshot</span>
                <select
                  className="select"
                  value={rpetcStatus}
                  onChange={(e) => setRpetcStatus(e.target.value as SnapshotStatus)}
                >
                  <option value="complete">complete (habilita CLEAN + TTL)</option>
                  <option value="partial">partial (sin falso clean)</option>
                  <option value="failed">failed (sin cobertura)</option>
                </select>
              </label>

              <label className="field" style={{ maxWidth: 110 }}>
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

            {rpetcFileName && (
              <span className="muted-text mono">Archivo cargado: {rpetcFileName}</span>
            )}

            <textarea
              className="textarea"
              value={rpetcContent}
              onChange={(e) => setRpetcContent(e.target.value)}
              placeholder={
                rpetcFormat === 'xml'
                  ? '<AEC><Cesion><IdDTE>...</IdDTE><Cesionario>...</Cesionario></Cesion></AEC>'
                  : 'DATOS_CONSULTA; RUT=…;TIPO_CONSULTA=DEUDOR;DESDE_DDMMAAAA=…;HASTA_DDMMAAAA=…'
              }
              aria-label="Contenido CSV o XML de SII RPETC"
            />

            <div className="form-row">
              <button
                type="button"
                className="btn btn-primary"
                disabled={rpetcMutation.isPending || rpetcContent.trim().length === 0}
                onClick={() =>
                  rpetcMutation.mutate({
                    format: rpetcFormat,
                    content: rpetcContent,
                    status: rpetcStatus,
                    validForHours,
                    downloadedAt: rpetcDownloadedAt,
                  })
                }
              >
                {rpetcMutation.isPending
                  ? 'Ingestando RPETC…'
                  : 'Ingestar RPETC (POST /api/ingest/rpetc)'}
              </button>
              {rpetcContent.length > 0 && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => {
                    setRpetcContent('');
                    setRpetcFileName(null);
                  }}
                >
                  Limpiar
                </button>
              )}
            </div>

            {rpetcMutation.isError && (
              <p className="error-text" role="alert">
                Error RPETC: {(rpetcMutation.error as Error).message}
              </p>
            )}

            {rpetcResult && (
              <div
                className={`ingest-summary ${
                  supersededTotal > 0 || rpetcResult.status !== 'complete' ? 'warning' : 'success'
                }`}
              >
                <div>
                  <strong>Snapshot {rpetcResult.status}:</strong> {rpetcResult.parsedCessions}{' '}
                  cesiones leídas · {rpetcResult.matchedCessions} cruzadas ·{' '}
                  {rpetcResult.reevaluated.length} reevaluadas
                </div>
                <div className="mono muted-text">
                  ID: {rpetcResult.snapshotId.slice(0, 12)}… · Válido hasta:{' '}
                  {rpetcResult.validUntil}
                </div>
                {supersededTotal > 0 && (
                  <div className="error-text">
                    Atención: {supersededTotal} decisión(es) previa(s) marcada(s) como{' '}
                    <code className="mono">superseded_by_recheck</code>.
                  </div>
                )}
                {rpetcResult.warnings.length > 0 && (
                  <div className="error-text">
                    Advertencias: {rpetcResult.warnings.join(' | ')}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
