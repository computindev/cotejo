import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { downloadText } from '../browser';
import { downloadBatchCsv, fetchBatch, fetchBatches } from '../cockpit-api';
import { describeError, formatClp, formatWhen, invoiceCount } from '../copy-es';

function BatchItems({ batchId }: { batchId: string }) {
  const batchQuery = useQuery({ queryKey: ['batch', batchId], queryFn: () => fetchBatch(batchId) });
  if (batchQuery.isLoading) return <p className="muted-text">Cargando…</p>;
  if (batchQuery.isError) {
    return (
      <p className="error-text" role="alert">
        {describeError(batchQuery.error)}
      </p>
    );
  }
  return (
    <ul className="plain-list compact-list">
      {batchQuery.data?.items.map((item) => (
        <li key={item.obligationId}>
          <span className="break-word">
            {item.issuerName ?? item.issuerRut} · Factura {item.folio}
          </span>
          <span className="amount">{formatClp(item.netAmountClp)}</span>
        </li>
      ))}
    </ul>
  );
}

export function BatchHistory() {
  const [openId, setOpenId] = useState<string | null>(null);
  const batchesQuery = useQuery({ queryKey: ['batches'], queryFn: fetchBatches });
  const download = useMutation({
    mutationFn: async (batch: { id: string; recordedAt: string }) => {
      const csv = await downloadBatchCsv(batch.id);
      downloadText(csv, `cotejo-nomina-${batch.recordedAt.slice(0, 10)}.csv`);
    },
  });
  const batches = batchesQuery.data?.batches ?? [];

  return (
    <div className="page">
      <h1 className="page-title">Nóminas</h1>
      <p className="muted-text">Las nóminas que ya descargaste. No se pueden modificar.</p>

      {batchesQuery.isLoading && <p className="muted-text">Cargando…</p>}
      {batchesQuery.isError && (
        <p className="error-text" role="alert">
          {describeError(batchesQuery.error)}
        </p>
      )}
      {batchesQuery.data && batches.length === 0 && (
        <p className="card">Todavía no hay nóminas. Prepara la primera desde Pagos.</p>
      )}
      {download.isError && (
        <p className="error-text" role="alert">
          {describeError(download.error)}
        </p>
      )}

      <ul className="plain-list">
        {batches.map((batch) => (
          <li key={batch.id} className="card">
            <div className="card-head">
              <div>
                <h2 className="card-title">{formatWhen(batch.recordedAt)}</h2>
                <p className="muted-text break-word">
                  {invoiceCount(batch.rowCount)} · {batch.exportedByEmail}
                </p>
              </div>
              <strong className="amount">{formatClp(batch.totalAmountClp)}</strong>
            </div>
            <div className="button-row">
              <button
                type="button"
                className="btn"
                disabled={download.isPending}
                onClick={() => download.mutate(batch)}
              >
                Descargar de nuevo
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                aria-expanded={openId === batch.id}
                onClick={() => setOpenId(openId === batch.id ? null : batch.id)}
              >
                {openId === batch.id ? 'Ocultar facturas' : 'Ver facturas'}
              </button>
            </div>
            {openId === batch.id && <BatchItems batchId={batch.id} />}
            <details className="tech-details">
              <summary>Detalle técnico</summary>
              <p className="mono break-word">SHA-256 {batch.csvSha256}</p>
            </details>
          </li>
        ))}
      </ul>
    </div>
  );
}
