import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { exportPaymentBatch } from '../api';
import { downloadText } from '../browser';
import { fetchApprovedIds, previewBatch } from '../cockpit-api';
import { describeBlockReason, describeError, formatClp, invoiceCount } from '../copy-es';
import { Loading } from '../Loading';

/** The server accepts at most this many invoices per batch. */
const MAX_BATCH_ITEMS = 500;

function newBatchKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `web-${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

export function BatchReview({ onClose, onHistory }: { onClose: () => void; onHistory: () => void }) {
  const queryClient = useQueryClient();
  // One key per review, so retrying after a dropped connection returns the same batch.
  const [idempotencyKey] = useState(newBatchKey);

  const reviewQuery = useQuery({
    queryKey: ['batchReview', idempotencyKey],
    queryFn: async () => {
      const ids = await fetchApprovedIds();
      const batchIds = ids.slice(0, MAX_BATCH_ITEMS);
      return {
        remaining: ids.length - batchIds.length,
        preview: batchIds.length > 0 ? await previewBatch(batchIds) : null,
      };
    },
    staleTime: Infinity,
  });
  const preview = reviewQuery.data?.preview ?? null;

  const exportMutation = useMutation({
    mutationFn: (ids: string[]) => exportPaymentBatch(ids, idempotencyKey),
    onSuccess: (outcome) => {
      if (outcome.ok) downloadText(outcome.csv, outcome.filename);
      // This review stays as shown; everything else changed.
      return queryClient.invalidateQueries({ predicate: (q) => q.queryKey[0] !== 'batchReview' });
    },
  });
  const outcome = exportMutation.data;
  const blocked =
    outcome && !outcome.ok ? outcome.blockedItems : (preview?.blockedItems ?? []);

  return (
    <section className="card batch-review" aria-label="Revisar nómina">
      <div className="card-head">
        <h2 className="section-title">Revisar nómina</h2>
        <button type="button" className="btn btn-sm btn-ghost" onClick={onClose}>
          Cerrar
        </button>
      </div>

      {reviewQuery.isLoading && <Loading label="Verificando cada factura…" />}
      {reviewQuery.isError && (
        <p className="error-text" role="alert">
          {describeError(reviewQuery.error)}
        </p>
      )}
      {reviewQuery.data && !preview && <p>No hay facturas aprobadas para pagar.</p>}

      {outcome?.ok ? (
        <div role="status">
          <p>
            <strong>Nómina descargada:</strong> {invoiceCount(outcome.exportedCount)} por{' '}
            {formatClp(outcome.totalAmountClp)}.
          </p>
          <button type="button" className="btn" onClick={onHistory}>
            Ver nóminas
          </button>
        </div>
      ) : (
        preview && (
          <>
            <p className="batch-total">
              {invoiceCount(preview.readyCount)} · <strong>{formatClp(preview.readyTotalClp)}</strong>
            </p>
            <ul className="plain-list compact-list">
              {preview.items
                .filter((item) => item.readiness.exportable)
                .map((item) => (
                  <li key={item.obligationId}>
                    <span className="break-word">
                      {item.issuerName ?? item.issuerRut} · Factura {item.folio}
                    </span>
                    <span className="amount">{formatClp(item.readiness.outstandingClp)}</span>
                  </li>
                ))}
            </ul>

            {blocked.length > 0 && (
              <div className="alert alert-danger" role="alert">
                <strong>No se descargó nada. Hay facturas que no se pueden pagar:</strong>
                <ul>
                  {blocked.map((item) => (
                    <li key={`${item.obligationId}-${item.reason}`}>
                      Factura {item.folio}: {describeBlockReason(item.reason)}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {exportMutation.isError && (
              <p className="error-text" role="alert">
                {describeError(exportMutation.error)}
              </p>
            )}
            {(reviewQuery.data?.remaining ?? 0) > 0 && (
              <p className="warning-text">
                Una nómina lleva hasta {MAX_BATCH_ITEMS} facturas. Quedarán{' '}
                {reviewQuery.data?.remaining} para la siguiente.
              </p>
            )}

            <button
              type="button"
              className="btn btn-success btn-lg"
              disabled={!preview.exportable || exportMutation.isPending}
              onClick={() => exportMutation.mutate(preview.items.map((i) => i.obligationId))}
            >
              {exportMutation.isPending ? 'Verificando…' : 'Descargar nómina'}
            </button>
            <p className="muted-text">
              El archivo no incluye las cuentas bancarias de destino. Agrégalas en tu banco. Cotejo
              no paga por ti.
            </p>
          </>
        )
      )}
    </section>
  );
}
