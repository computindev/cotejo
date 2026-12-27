import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  fetchDigest,
  fetchSemaforo,
  type Coverage,
  type ReadinessLight,
} from '../cockpit-api';
import {
  LIGHT_COPY,
  SOURCE_COPY,
  describeError,
  formatClp,
  formatWhen,
  invoiceCount,
} from '../copy-es';
import { ShareLinks } from '../revisar/ShareApproval';
import { BatchReview } from './BatchReview';
import { InvoiceCard } from './InvoiceCard';

const PAGE_SIZE = 50;
const MAIN_LIGHTS = ['verde', 'amarillo', 'rojo'] as const;

function sourceStatus(snapshot: Coverage[keyof Coverage]): string {
  if (!snapshot) return 'falta subir';
  if (!snapshot.fresh) return 'vencido';
  if (snapshot.status !== 'complete') return 'incompleto';
  return `al día hasta ${formatWhen(snapshot.validUntil)}`;
}

function DigestBox() {
  const digestQuery = useQuery({ queryKey: ['digest'], queryFn: fetchDigest });
  if (digestQuery.isLoading) return <p className="muted-text">Preparando el resumen…</p>;
  if (!digestQuery.data) {
    return (
      <p className="error-text" role="alert">
        {describeError(digestQuery.error)}
      </p>
    );
  }
  return (
    <section className="card" aria-label="Resumen del día">
      <p className="pre-line">{digestQuery.data.plainText}</p>
      <ShareLinks subject={digestQuery.data.emailSubject} text={digestQuery.data.whatsappText} />
    </section>
  );
}

export interface SemaforoHomeProps {
  companyName: string;
  canDecide: boolean;
  onUpload: () => void;
  onHistory: () => void;
  onInspect: (obligationId: string) => void;
  onAsk: (obligationId: string, question: string) => void;
}

export function SemaforoHome({
  companyName,
  canDecide,
  onUpload,
  onHistory,
  onInspect,
  onAsk,
}: SemaforoHomeProps) {
  const [light, setLight] = useState<ReadinessLight>('verde');
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [reviewing, setReviewing] = useState(false);
  const [showDigest, setShowDigest] = useState(false);

  const semaforoQuery = useQuery({
    queryKey: ['semaforo', light, limit],
    queryFn: () => fetchSemaforo({ light, limit }),
    placeholderData: (previous) => previous,
    refetchInterval: 60_000,
  });
  const data = semaforoQuery.data;

  if (semaforoQuery.isError && !data) {
    return (
      <div className="page">
        <p className="error-text" role="alert">
          {describeError(semaforoQuery.error)}
        </p>
        <button type="button" className="btn" onClick={() => void semaforoQuery.refetch()}>
          Reintentar
        </button>
      </div>
    );
  }
  if (!data) return <p className="muted-text">Revisando tus facturas…</p>;

  const { summary, coverage } = data;
  if (summary.totalCount === 0) {
    return (
      <div className="page">
        <section className="card empty-home">
          <h1 className="page-title">Empieza subiendo tus archivos</h1>
          <p>Sube tu Registro de Compras y el archivo de cesiones del SII. No necesitas claves.</p>
          <button type="button" className="btn btn-primary btn-lg" onClick={onUpload}>
            Cargar archivos
          </button>
        </section>
      </div>
    );
  }

  // While a new tab loads, the previous tab's rows are still in `data`.
  const items = data.items.filter((item) => item.readiness.light === light);

  return (
    <div className="page">
      <div className="page-head">
        <h1 className="page-title">¿Qué puedo pagar hoy?</h1>
        <button
          type="button"
          className="btn"
          aria-expanded={showDigest}
          onClick={() => setShowDigest(!showDigest)}
        >
          Resumen del día
        </button>
      </div>
      {showDigest && <DigestBox />}

      <fieldset className="light-grid" aria-label="Semáforo de pagos">
        {MAIN_LIGHTS.map((key) => (
          <button
            key={key}
            type="button"
            className={`light-card light-${key}`}
            aria-pressed={light === key}
            onClick={() => {
              setLight(key);
              setLimit(PAGE_SIZE);
            }}
          >
            <span className="light-label">
              <span aria-hidden="true">{LIGHT_COPY[key].icon}</span> {LIGHT_COPY[key].label}
            </span>
            <strong className="light-amount">
              {formatClp(summary.byLight[key].outstandingClp)}
            </strong>
            <span>{invoiceCount(summary.byLight[key].count)}</span>
            <span className="muted-text">{LIGHT_COPY[key].hint}</span>
          </button>
        ))}
      </fieldset>

      <section className="source-strip" aria-label="Vigencia de tus archivos">
        {(['sii_rcv', 'sii_rpetc', 'bank_feed'] as const).map((source) => (
          <span key={source} className="status-chip">
            <span aria-hidden="true">
              {coverage[source]?.fresh && coverage[source]?.status === 'complete' ? '✓' : '!'}
            </span>{' '}
            {SOURCE_COPY[source]}: {sourceStatus(coverage[source])}
          </span>
        ))}
        <button type="button" className="btn btn-sm" onClick={onUpload}>
          Actualizar
        </button>
      </section>

      {reviewing ? (
        <BatchReview onClose={() => setReviewing(false)} onHistory={onHistory} />
      ) : (
        canDecide && (
          <div className="card card-row">
            <span>
              {summary.approvedReadyCount > 0
                ? `Aprobadas: ${formatClp(summary.approvedReadyClp)}`
                : 'Todavía no hay facturas aprobadas para pagar.'}
              {summary.pendingApprovalCount > 0 &&
                ` · Por aprobar: ${invoiceCount(summary.pendingApprovalCount)}`}
            </span>
            <button
              type="button"
              className="btn btn-success btn-lg"
              disabled={summary.approvedReadyCount === 0}
              onClick={() => setReviewing(true)}
            >
              Preparar nómina con {summary.approvedReadyCount} aprobadas
            </button>
          </div>
        )
      )}

      <div className="page-head">
        <h2 className="section-title">{LIGHT_COPY[light].label}</h2>
        {summary.byLight.gris.count > 0 && (
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            aria-pressed={light === 'gris'}
            onClick={() => setLight('gris')}
          >
            Sin pago pendiente ({summary.byLight.gris.count})
          </button>
        )}
      </div>
      {semaforoQuery.isError && (
        <p className="error-text" role="alert">
          No pudimos actualizar. Estás viendo los datos de {formatWhen(data.evaluatedAt)}.
        </p>
      )}
      {items.length === 0 && !semaforoQuery.isPlaceholderData && (
        <p className="card">No hay facturas en este grupo.</p>
      )}
      <ul className="plain-list" aria-label={`Facturas: ${LIGHT_COPY[light].label}`}>
        {items.map((item) => (
          <InvoiceCard
            key={item.obligationId}
            item={item}
            companyName={companyName}
            canDecide={canDecide}
            onInspect={onInspect}
            onAsk={onAsk}
          />
        ))}
      </ul>
      {data.totalFiltered > limit && limit < 500 && (
        <button
          type="button"
          className="btn"
          onClick={() => setLimit(Math.min(limit + PAGE_SIZE, 500))}
        >
          Ver más
        </button>
      )}
    </div>
  );
}
