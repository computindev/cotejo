import { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { fetchConnections, type Coverage } from '../cockpit-api';
import { SOURCE_COPY, describeError, formatWhen } from '../copy-es';
import { FileCard } from './FileCard';

const STEPS: ReadonlyArray<{
  source: keyof Coverage;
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
    why: 'Las facturas que tus proveedores cedieron a un factoring. Se vence a las 24 horas.',
    where: [
      'Entra a sii.cl con la clave de la empresa.',
      'Abre Factura electrónica → Registro de cesiones (RPETC).',
      'Consulta las cesiones donde tu empresa es la deudora y descarga el archivo.',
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

function stepStatus(snapshot: Coverage[keyof Coverage]): { icon: string; text: string } {
  if (!snapshot) return { icon: '○', text: 'Falta subirlo' };
  if (!snapshot.fresh) return { icon: '!', text: `Venció el ${formatWhen(snapshot.validUntil)}` };
  if (snapshot.status !== 'complete') return { icon: '!', text: 'Cargado incompleto' };
  return { icon: '✓', text: `Al día hasta ${formatWhen(snapshot.validUntil)}` };
}

export function CargaPage({ onDone }: { onDone: () => void }) {
  const inputRef = useRef<HTMLInputElement>(null);
  const nextId = useRef(0);
  const [files, setFiles] = useState<Array<{ id: string; file: File }>>([]);
  const [dragging, setDragging] = useState(false);

  const connectionsQuery = useQuery({ queryKey: ['connections'], queryFn: fetchConnections });
  const coverage = connectionsQuery.data?.coverage;

  const addFiles = (list: FileList | null) => {
    if (!list) return;
    const added = Array.from(list, (file) => {
      nextId.current += 1;
      return { id: `${Date.now()}-${nextId.current}`, file };
    });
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
        <p className="muted-text">Reconocemos el tipo automáticamente. CSV, Excel, XML u OFX, hasta 5 MB.</p>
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

      {files.map(({ id, file }) => (
        <FileCard
          key={id}
          id={id}
          file={file}
          onRemove={() => setFiles((prev) => prev.filter((f) => f.id !== id))}
        />
      ))}

      <section aria-label="Pasos para conectar tus datos">
        <h2 className="section-title">Qué archivos necesitas</h2>
        {connectionsQuery.isError && (
          <p className="error-text" role="alert">
            {describeError(connectionsQuery.error)}
          </p>
        )}
        <ol className="step-list">
          {STEPS.map((step) => {
            const status = coverage ? stepStatus(coverage[step.source]) : null;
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
                      <span aria-hidden="true">{status.icon}</span> {status.text}
                    </span>
                  )}
                </div>
                <details>
                  <summary>Dónde descargarlo</summary>
                  <ol>
                    {step.where.map((line) => (
                      <li key={line}>{line}</li>
                    ))}
                  </ol>
                </details>
              </li>
            );
          })}
        </ol>
      </section>

      {connectionsQuery.data && (
        <section aria-label="Conexión automática">
          <h2 className="section-title">Conexión automática</h2>
          <ul className="plain-list">
            {connectionsQuery.data.connectors
              .filter((c) => c.availability === 'coming_soon')
              .map((c) => (
                <li key={c.id} className="card card-row">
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
