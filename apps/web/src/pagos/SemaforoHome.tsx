import { useState, type CSSProperties, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { fetchInvoices, type ReadinessLight, type SemaforoResponse } from '../cockpit-api';
import {
  LIGHT_COPY,
  describeError,
  describeSource,
  formatClp,
  formatWhen,
  invoiceCount,
} from '../copy-es';
import { Loading } from '../Loading';
import { BatchReview } from './BatchReview';
import { DigestSheet } from './DigestSheet';
import { FileMonths } from './FileMonths';
import { CheckLegend, InvoiceGroups } from './InvoiceGroups';

/** Settled invoices only pile up, so the newest come first and the rest on request. */
const SETTLED_ROWS = 20;
const MAIN_LIGHTS = ['verde', 'amarillo', 'rojo'] as const;

function headline({ summary, blockingPaymentCount = 0 }: SemaforoResponse): ReactNode {
  const { pendingApprovalCount, pendingApprovalClp, approvedReadyCount, approvedReadyClp } = summary;
  if (pendingApprovalCount > 0) {
    return (
      <>
        {formatClp(pendingApprovalClp)} <span className="mark">por aprobar</span>
      </>
    );
  }
  if (approvedReadyCount > 0) {
    return (
      <>
        {formatClp(approvedReadyClp)} <span className="mark">para la nómina</span>
      </>
    );
  }
  if (blockingPaymentCount > 0) {
    return (
      <>
        {blockingPaymentCount === 1 ? '1 pago' : `${blockingPaymentCount} pagos`}{' '}
        <span className="mark mark-hold">por revisar</span>
      </>
    );
  }
  return 'No hay facturas listas para pagar';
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
  const [settledRows, setSettledRows] = useState(SETTLED_ROWS);
  const [reviewing, setReviewing] = useState(false);
  const [showDigest, setShowDigest] = useState(false);

  const semaforoQuery = useQuery({
    queryKey: ['semaforo', 'invoices', settledRows],
    queryFn: () => fetchInvoices(settledRows),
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
  if (!data) return <Loading label="Revisando tus facturas…" blocks={3} />;

  const { summary, coverage } = data;
  if (summary.totalCount === 0) {
    return (
      <div className="page">
        <section className="card empty-home">
          <h1 className="page-title">Empieza subiendo tus archivos</h1>
          <p>
            Sube primero tu Registro de Compras. Con esas facturas te diremos qué meses de cesiones
            pedir al SII. No necesitas claves.
          </p>
          <button type="button" className="btn btn-primary btn-lg" onClick={onUpload}>
            Cargar archivos
          </button>
        </section>
      </div>
    );
  }

  const goTo = (id: string) => document.getElementById(id)?.scrollIntoView({ block: 'start' });
  // Settled invoices have no balance left, so their block shows what they were worth.
  const totals: Record<ReadinessLight, number> = {
    verde: summary.byLight.verde.outstandingClp,
    amarillo: summary.byLight.amarillo.outstandingClp,
    rojo: summary.byLight.rojo.outstandingClp,
    gris: summary.byLight.gris.netClp,
  };
  const lights: ReadinessLight[] =
    summary.byLight.gris.count > 0 ? [...MAIN_LIGHTS, 'gris'] : [...MAIN_LIGHTS];
  const total = lights.reduce((sum, key) => sum + totals[key], 0);
  const requiredSources = data.bankCoverage
    ? (['sii_rcv', 'sii_rpetc', 'bank_feed'] as const)
    : (['sii_rcv', 'sii_rpetc'] as const);
  const isStale = requiredSources.some(
    (source) =>
      !describeSource(source, coverage, data.rpetcPeriods, data.bankCoverage, data.purchasesHold)
        .ok,
  );
  const nextStep = () => {
    if (canDecide && summary.approvedReadyCount > 0) {
      return { label: 'Preparar la nómina', run: () => setReviewing(true) };
    }
    if (summary.pendingApprovalCount > 0) {
      return { label: 'Ver las que faltan por aprobar', run: () => goTo('facturas-verde') };
    }
    if (isStale) return { label: 'Actualizar archivos', run: onUpload };
    return null;
  };

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <h1 className="page-title">{headline(data)}</h1>
          <p className="muted-text">
            Revisado el {formatWhen(data.evaluatedAt)} con los archivos que cargaste.
          </p>
        </div>
        <div className="button-row">
          <button
            type="button"
            className="btn"
            aria-haspopup="dialog"
            onClick={() => setShowDigest(true)}
          >
            Compartir resumen
          </button>
          <button type="button" className="btn" onClick={onUpload}>
            Actualizar archivos
          </button>
        </div>
      </div>
      <DigestSheet
        data={data}
        companyName={companyName}
        open={showDigest}
        onOpenChange={setShowDigest}
        next={nextStep()}
      />

      <fieldset className="money-strip" aria-label="Semáforo de pagos">
        {lights.map((key) => (
          <button
            key={key}
            type="button"
            className={`money-block money-${key}`}
            disabled={summary.byLight[key].count === 0}
            style={{ '--share': totals[key] / (total || 1) } as CSSProperties}
            onClick={() => goTo(`facturas-${key}`)}
          >
            <span>
              <b>{LIGHT_COPY[key].label}</b>
              <span className="money-count">{invoiceCount(summary.byLight[key].count)}</span>
            </span>
            <strong className="money-amount">{formatClp(totals[key])}</strong>
          </button>
        ))}
      </fieldset>

      <CheckLegend />
      <FileMonths data={data} />
      {reviewing && <BatchReview onClose={() => setReviewing(false)} onHistory={onHistory} />}
      {!reviewing && canDecide && summary.approvedReadyCount > 0 && (
        <div className="card card-row">
          <span className="ink">
            <b>{formatClp(summary.approvedReadyClp)}</b> con aprobación de una persona
          </span>
          <button
            type="button"
            className="btn btn-success btn-lg"
            onClick={() => setReviewing(true)}
          >
            Preparar nómina con {summary.approvedReadyCount}{' '}
            {summary.approvedReadyCount === 1 ? 'aprobada' : 'aprobadas'}
          </button>
        </div>
      )}

      {semaforoQuery.isError && (
        <p className="error-text" role="alert">
          No pudimos actualizar. Estás viendo los datos de {formatWhen(data.evaluatedAt)}.
        </p>
      )}
      {lights.map((key) => (
        <InvoiceGroups
          key={key}
          light={key}
          items={data.items.filter((item) => item.readiness.light === key)}
          totals={summary.byLight[key]}
          coverage={coverage}
          companyName={companyName}
          canDecide={canDecide}
          onInspect={onInspect}
          onAsk={onAsk}
        />
      ))}
      {summary.byLight.gris.count > settledRows && (
        <button type="button" className="btn fit" onClick={() => setSettledRows(settledRows + 100)}>
          Cargar facturas más antiguas
        </button>
      )}
    </div>
  );
}
