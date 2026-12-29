import { useRef, useState } from 'react';
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { readFileAsBase64 } from '../browser';
import {
  commitUpload,
  fetchConnections,
  previewUpload,
  type RpetcPeriod,
  type UploadCommit,
} from '../cockpit-api';
import { SOURCE_COPY, describeError, describeSource, formatDay, invoiceCount } from '../copy-es';
import { Loading } from '../Loading';
import { UiCheckbox } from '../ui/controls';
import { FileCard } from './FileCard';

const STEPS: ReadonlyArray<{
  source: keyof typeof SOURCE_COPY;
  why: string;
  optional?: boolean;
  where: readonly string[];
}> = [
  {
    source: 'sii_rcv',
    why: 'Las facturas que recibiste.',
    where: [
      'Entra a sii.cl con la clave de la empresa.',
      'Abre Factura electrónica → Registro de Compras y Ventas.',
      'Elige el mes, la pestaña Compras y Descargar detalles.',
    ],
  },
  {
    source: 'sii_rpetc',
    why: 'Las facturas que tus proveedores cedieron a un factoring. Un archivo por mes; valen 24 horas.',
    where: [
      'Abre el Registro de cesión de créditos del SII e ingresa con el RUT de la empresa.',
      'Elige Consulta de Cesiones en Período.',
      'Marca "Está obligado a pagar (Consulta para el Deudor)" y el formato TXT.',
      'Repite la consulta con cada par de fechas de la lista: el SII entrega máximo un mes por vez.',
    ],
  },
  {
    source: 'bank_feed',
    why: 'Los pagos que ya hiciste, para no pagar dos veces.',
    optional: true,
    where: [
      'Entra al sitio de tu banco.',
      'Abre la cartola o los movimientos de la cuenta.',
      'Descárgala en Excel, CSV u OFX.',
    ],
  },
];

const CONNECTOR_COPY: Record<string, string> = {
  sii: 'SII automático',
  banco_chile: 'Banco de Chile',
};

const RPETC_URL = 'https://palena.sii.cl/rtc/RTC/RTCMenu.html';
const MAX_FILE_BYTES = 5 * 1024 * 1024;

/** `datetime-local` wants local wall-clock time without a zone. */
function toLocalInput(epochMs: number): string {
  const date = new Date(epochMs);
  return new Date(epochMs - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

interface UploadEntry {
  id: string;
  file: File;
  downloadedAt: string;
  committed?: UploadCommit;
  error?: unknown;
}

/** The exact date ranges to ask the SII for. */
function PeriodList({ periods }: { periods: readonly RpetcPeriod[] }) {
  if (periods.length === 0) {
    return (
      <p className="muted-text">
        Sube primero las compras: con esas facturas te diremos qué fechas pedir.
      </p>
    );
  }
  const rows = periods.map((p) => {
    const partialSubranges =
      !p.covered &&
      p.missingRanges &&
      p.missingRanges.length > 0 &&
      !(
        p.missingRanges.length === 1 &&
        p.missingRanges[0]!.from === p.from &&
        p.missingRanges[0]!.to === p.to
      )
        ? p.missingRanges
        : null;
    return (
      <li key={p.from}>
        <span>
          Del <strong>{formatDay(p.from)}</strong> al <strong>{formatDay(p.to)}</strong>
          {p.invoiceCount > 0 ? ` · ${invoiceCount(p.invoiceCount)}` : ''}
          {partialSubranges && (
            <span className="muted-text">
              {' '}
              (falta{' '}
              {partialSubranges
                .map((r) => `${formatDay(r.from)} al ${formatDay(r.to)}`)
                .join(', ')}
              )
            </span>
          )}
        </span>
        <span>
          <span aria-hidden="true">{p.covered ? '✓' : '○'}</span> {p.covered ? 'Listo' : 'Falta'}
        </span>
      </li>
    );
  });
  return (
    <>
      <ul className="plain-list compact-list" aria-label="Meses de cesiones que necesitas">
        {rows}
      </ul>
      <p className="muted-text">
        Una factura pasa a verde cuando están todos los meses desde su emisión hasta hoy. Empieza
        por el más reciente.
      </p>
    </>
  );
}

export function buildUploadCommitPayload(input: {
  filename: string;
  contentBase64: string;
  preview: {
    tenantId: string;
    legalEntityId: string;
    requiresAttestation: boolean;
    file: { payloadSha256: string; kind: string };
  };
  downloadedAt: string;
  attestComplete: boolean;
  attestFreshOther: boolean;
}): Parameters<typeof commitUpload>[0] {
  return {
    filename: input.filename,
    contentBase64: input.contentBase64,
    expectedSha256: input.preview.file.payloadSha256,
    expectedKind: input.preview.file.kind,
    expectedTenantId: input.preview.tenantId,
    expectedLegalEntityId: input.preview.legalEntityId,
    ...(input.preview.requiresAttestation
      ? {
          downloadedAt: new Date(input.downloadedAt).toISOString(),
          attestComplete: input.attestComplete,
        }
      : input.attestFreshOther
        ? { attestFreshDownload: true }
        : {}),
  };
}

export function CargaPage({ onDone }: { onDone: () => void }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const nextId = useRef(0);
  const queryClient = useQueryClient();
  const [files, setFiles] = useState<UploadEntry[]>([]);
  const [dragging, setDragging] = useState(false);
  const [attested, setAttested] = useState(false);
  const [attestFreshOther, setAttestFreshOther] = useState(false);

  const patchFile = (id: string, patch: Partial<UploadEntry>) =>
    setFiles((prev) => prev.map((f) => (f.id === id ? { ...f, ...patch } : f)));

  const previews = useQueries({
    queries: files.map(({ id, file }) => ({
      queryKey: ['uploadPreview', id],
      queryFn: async () => {
        const contentBase64 = await readFileAsBase64(file);
        const preview = await previewUpload({ filename: file.name, contentBase64 });
        return { contentBase64, preview };
      },
      enabled: file.size <= MAX_FILE_BYTES,
      retry: false,
      staleTime: Infinity,
    })),
  });
  const ready = files.flatMap((entry, i) => {
    const data = previews[i]?.data;
    return data?.preview.canCommit && !entry.committed ? [{ entry, ...data }] : [];
  });
  // Load purchases first so cessions and statements can evaluate against the new invoices.
  ready.sort(
    (a, b) =>
      Number(b.preview.file.kind === 'sii_rcv_csv') - Number(a.preview.file.kind === 'sii_rcv_csv'),
  );
  const readyCessions = ready.filter(({ preview }) => preview.requiresAttestation);
  const readyNonCessions = ready.filter(({ preview }) => !preview.requiresAttestation);
  const checking = previews.some((p) => p.isLoading);

  const loadAll = useMutation({
    mutationFn: async () => {
      // One at a time, and one bad file does not stop the others.
      for (const { entry, contentBase64, preview } of ready) {
        try {
          const committed = await commitUpload(
            buildUploadCommitPayload({
              filename: entry.file.name,
              contentBase64,
              preview,
              downloadedAt: entry.downloadedAt,
              attestComplete: attested,
              attestFreshOther,
            }),
          );
          patchFile(entry.id, { committed, error: undefined });
        } catch (error) {
          patchFile(entry.id, { error });
        }
      }
    },
    onSettled: () => {
      setAttested(false);
      setAttestFreshOther(false);
      return queryClient.invalidateQueries({ predicate: (q) => q.queryKey[0] !== 'uploadPreview' });
    },
  });

  const connectionsQuery = useQuery({ queryKey: ['connections'], queryFn: fetchConnections });
  const connections = connectionsQuery.data;
  const coverage = connections?.coverage;
  const periods = connections?.rpetcPeriods ?? [];

  const addFiles = (list: FileList | null) => {
    if (!list) return;
    const added = Array.from(list, (file) => {
      nextId.current += 1;
      return {
        id: `${Date.now()}-${nextId.current}`,
        file,
        downloadedAt: toLocalInput(file.lastModified),
      };
    });
    // The confirmation covers the files on screen, not the ones added later.
    setAttested(false);
    setAttestFreshOther(false);
    setFiles((prev) => [...added, ...prev]);
  };

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1 className="page-title">Cargar archivos</h1>
          <p className="muted-text">No necesitas claves. Descarga los archivos y suéltalos aquí.</p>
        </div>
        <button type="button" className="btn" onClick={onDone}>
          Ver mis pagos
        </button>
      </div>

      <section
        className={`dropzone ${dragging ? 'dragging' : ''}`}
        aria-label="Zona para soltar archivos"
        onDragOver={(e) => {
          e.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          addFiles(e.dataTransfer.files);
        }}
      >
        <p className="dropzone-title">Suelta aquí tus archivos del SII o del banco</p>
        <p className="muted-text">
          Puedes soltarlos todos juntos. TXT, CSV, Excel u OFX, hasta 5 MB cada uno.
        </p>
        <button
          type="button"
          className="btn btn-primary btn-lg"
          onClick={() => inputRef.current?.click()}
        >
          Elegir archivos
        </button>
        <input
          ref={inputRef}
          type="file"
          multiple
          hidden
          aria-label="Elegir archivos para cargar"
          accept=".csv,.txt,.xml,.ofx,.xlsx,.xls,.pdf"
          onChange={(e) => {
            addFiles(e.target.files);
            e.target.value = '';
          }}
        />
      </section>

      {files.map((entry, i) => (
        <FileCard
          key={entry.id}
          name={entry.file.name}
          tooLarge={entry.file.size > MAX_FILE_BYTES}
          previewQuery={previews[i]!}
          downloadedAt={entry.downloadedAt}
          onDownloadedAt={(downloadedAt) => patchFile(entry.id, { downloadedAt })}
          committed={entry.committed}
          commitError={entry.error}
          onRemove={() => setFiles((prev) => prev.filter((f) => f.id !== entry.id))}
        />
      ))}

      {ready.length > 0 && (
        <section className="card" aria-label="Confirmar la carga">
          {readyCessions.length > 0 && (
            <>
              <UiCheckbox
                checked={attested}
                onCheckedChange={setAttested}
                label="Confirmo que los archivos de cesiones se descargaron del SII en la fecha indicada y que nadie los modificó"
              />
              {!attested && (
                <p className="muted-text">
                  Sin esta confirmación se guardan, pero ninguna factura pasa a verde.
                </p>
              )}
            </>
          )}
          {readyNonCessions.length > 0 && (
            <UiCheckbox
              checked={attestFreshOther}
              onCheckedChange={setAttestFreshOther}
              label="Confirmo que descargué recientemente estos archivos de compras o cartolas desde el SII o el banco (necesario solo para renovar un archivo idéntico ya vencido)"
            />
          )}
          <button
            type="button"
            className="btn btn-primary btn-lg"
            disabled={
              loadAll.isPending ||
              checking ||
              readyCessions.some(({ entry }) => !entry.downloadedAt)
            }
            onClick={() => loadAll.mutate()}
          >
            {loadAll.isPending
              ? 'Cargando…'
              : ready.length === 1
                ? 'Cargar archivo'
                : `Cargar ${ready.length} archivos`}
          </button>
        </section>
      )}

      <section aria-label="Pasos para conectar tus datos">
        <h2 className="section-title">Qué archivos necesitas</h2>
        {connectionsQuery.isPending && <Loading label="Revisando tus archivos…" rows={3} />}
        {connectionsQuery.isError && (
          <p className="error-text" role="alert">
            {describeError(connectionsQuery.error)}
          </p>
        )}
        <ol className="step-list">
          {STEPS.map((step) => {
            const status =
              connections && coverage
                ? describeSource(
                    step.source,
                    coverage,
                    periods,
                    connections.bankCoverage,
                    connections.purchasesHold,
                  )
                : null;
            return (
              <li key={step.source} className="card">
                <div className="card-head">
                  <div>
                    <h3 className="card-title">
                      {SOURCE_COPY[step.source]}
                      {step.optional ? ' (opcional)' : ''}
                    </h3>
                    <p className="muted-text">{step.why}</p>
                  </div>
                  {status && (
                    <span className="status-chip">
                      <span aria-hidden="true">{status.ok ? '✓' : '!'}</span> {status.text}
                    </span>
                  )}
                </div>
                {step.source === 'sii_rpetc' && coverage && <PeriodList periods={periods} />}
                <div className="where">
                  <h4>Dónde descargarlo</h4>
                  <ol>
                    {step.where.map((line) => (
                      <li key={line}>{line}</li>
                    ))}
                  </ol>
                  {step.source === 'sii_rpetc' && (
                    <a href={RPETC_URL} target="_blank" rel="noreferrer">
                      Abrir el registro en sii.cl
                    </a>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      </section>

      {connectionsQuery.data && (
        <section aria-label="Conexión automática">
          <h2 className="section-title">Conexión automática</h2>
          <ul className="plain-list compact-list">
            {connectionsQuery.data.connectors
              .filter((c) => c.availability === 'coming_soon')
              .map((c) => (
                <li key={c.id}>
                  <span>{CONNECTOR_COPY[c.id] ?? c.id}</span>
                  <span className="status-chip">Próximamente</span>
                </li>
              ))}
          </ul>
          <p className="muted-text">Todavía no está disponible. No te pediremos claves.</p>
        </section>
      )}
    </div>
  );
}
