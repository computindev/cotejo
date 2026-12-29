import { useEffect, type CSSProperties, type ReactNode } from 'react';
import { Loading } from '../Loading';
import { useOverview } from '../SideStatus';
import { SOURCE_COPY, describeError, describeSource, formatClp, formatDay, invoiceCount } from '../copy-es';
import { TONES, describeReason, type Reason, type Tone } from './reasons';

export const TONE_COPY: Record<Tone, { label: string; block: string; mark: string }> = {
  conflict: { label: 'Con problema', block: 'money-rojo', mark: 'mark mark-stop' },
  review: { label: 'Por revisar', block: 'money-amarillo', mark: 'mark mark-hold' },
  missing: { label: 'Sin revisar', block: 'money-falta', mark: 'mark mark-missing' },
  ok: { label: 'Sin problema', block: 'money-verde', mark: 'mark' },
  none: { label: 'Nada que revisar', block: 'money-gris', mark: 'mark mark-done' },
};

const DOCUMENT_COPY: Record<string, string> = {
  dte_33: 'Factura',
  dte_34: 'Factura exenta',
  dte_39: 'Boleta',
  dte_56: 'Nota de débito',
  dte_61: 'Nota de crédito',
};
export const documentName = (type: string) => DOCUMENT_COPY[type.toLowerCase()] ?? 'Documento';

export interface ControlItem {
  obligationId: string;
  issuerRut: string;
  folio: string;
  documentType: string;
  amountClp: number;
  issuedAt: string;
}

export interface ControlViewProps<T extends ControlItem> {
  title: string;
  lead: string;
  /** The file this control reads. */
  source: keyof typeof SOURCE_COPY;
  query: { data?: { items: T[] } | undefined; error: unknown; refetch: () => unknown };
  reasons: Readonly<Record<string, Reason>>;
  reasonOf: (item: T) => string;
  /** What this control saw in the invoice. */
  drawing: (item: T) => ReactNode;
  actions?: (item: T) => ReactNode;
  /** A form opened from `actions`. */
  below?: (item: T) => ReactNode;
  onInspect: (obligationId: string) => void;
  onUpload: () => void;
  children?: ReactNode;
}

/** J and K walk the invoices; Enter opens the history of the focused one. */
function useRowKeys(onInspect: (obligationId: string) => void) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey || document.querySelector('[role="dialog"]')) return;
      if (event.target instanceof Element && event.target.closest('input, select, textarea, button, a')) return;
      const rows = [...document.querySelectorAll<HTMLElement>('[data-invoice]')];
      const at = rows.findIndex((row) => row === document.activeElement);
      if (event.key === 'j') rows[Math.min(at + 1, rows.length - 1)]?.focus();
      else if (event.key === 'k') rows[Math.max(at - 1, 0)]?.focus();
      else if (event.key === 'Enter' && at >= 0) onInspect(rows[at]!.dataset.invoice!);
      else return;
      event.preventDefault();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onInspect]);
}

/** One screen for every control: the totals, then the invoices grouped by what was found. */
export function ControlView<T extends ControlItem>({
  title, lead, source, query, reasons, reasonOf, drawing, actions, below, onInspect, onUpload, children,
}: ControlViewProps<T>) {
  const overview = useOverview().data;
  useRowKeys(onInspect);
  const names = new Map(overview?.suppliers?.map(({ rut, name }) => [rut, name]) ?? []);
  const file = overview && describeSource(source, overview.coverage, overview.rpetcPeriods);

  const head = (
    <div className="page-head">
      <div>
        <h1 className="page-title">{title}</h1>
        <p className="muted-text lead">{lead}</p>
        {file && (
          <p className="source-line">
            <b>{SOURCE_COPY[source]}</b> <span className={file.ok ? undefined : 'mark mark-hold'}>{file.text}</span>
          </p>
        )}
      </div>
      <button type="button" className="btn" onClick={onUpload}>Cargar archivos</button>
    </div>
  );
  if (!query.data) {
    return (
      <div className="page">
        {head}
        {query.error ? (
          <>
            <p className="error-text" role="alert">{describeError(query.error)}</p>
            <button type="button" className="btn fit" onClick={() => void query.refetch()}>Reintentar</button>
          </>
        ) : <Loading label="Cargando las facturas…" blocks={3} />}
      </div>
    );
  }

  const groups = new Map<string, T[]>();
  for (const item of query.data.items) {
    const code = reasonOf(item);
    groups.set(code, [...(groups.get(code) ?? []), item]);
  }
  const tones = TONES.flatMap((tone) => {
    const found = [...groups].filter(([code]) => describeReason(reasons, code).tone === tone);
    const items = found.flatMap(([, group]) => group);
    return items.length ? [{ tone, found, items, amount: items.reduce((sum, item) => sum + item.amountClp, 0) }] : [];
  });
  const total = tones.reduce((sum, { tone, amount }) => sum + (tone === 'none' ? 0 : amount), 0);

  return (
    <div className="page">
      {head}
      {query.error ? <p className="error-text" role="alert">No pudimos actualizar. {describeError(query.error)}</p> : null}
      {tones.length > 0 && (
        <fieldset className="money-strip" aria-label="Resumen del control">
          {tones.map(({ tone, items, amount }) => (
            <button
              key={tone}
              type="button"
              className={`money-block ${TONE_COPY[tone].block}`}
              style={{ '--share': tone === 'none' ? 0 : amount / (total || 1) } as CSSProperties}
              onClick={() => document.getElementById(`control-${tone}`)?.scrollIntoView({ block: 'start' })}
            >
              <span>
                <b>{TONE_COPY[tone].label}</b>
                <span className="money-count">{tone === 'none' ? `${items.length} ${items.length === 1 ? 'documento' : 'documentos'}` : invoiceCount(items.length)}</span>
              </span>
              {/* Credit notes and invoices do not add up to anything a person can use. */}
              {tone !== 'none' && <strong className="money-amount">{formatClp(amount)}</strong>}
            </button>
          ))}
        </fieldset>
      )}
      {children}
      {tones.length === 0 && (
        <section className="card empty-home">
          <h2 className="section-title">Todavía no hay facturas</h2>
          <p>Carga el Registro de Compras del SII y aparecerán aquí.</p>
        </section>
      )}
      {tones.map(({ tone, found }) => (
        <section key={tone} id={`control-${tone}`} className="light-group" aria-label={TONE_COPY[tone].label}>
          {found.map(([code, items]) => {
            const { label, explain } = describeReason(reasons, code);
            return (
              <section key={code} className="reason-group" aria-label={label}>
                <div className="reason">
                  <h2 className={TONE_COPY[tone].mark}>{label}</h2>
                  <p>{explain}</p>
                </div>
                <ul className="plain-list ledger">
                  {items.map((item) => (
                    <li key={item.obligationId} className="invoice-row" data-invoice={item.obligationId} tabIndex={-1}
                      aria-label={`${documentName(item.documentType)} ${item.folio}`}>
                      <div className="invoice-line control-line">
                        <div>
                          <h3 className="card-title break-word">{names.get(item.issuerRut) ?? item.issuerRut}</h3>
                          <p className="muted-text">
                            {documentName(item.documentType)} {item.folio} · {formatDay(item.issuedAt.slice(0, 10))}
                            {names.get(item.issuerRut) && <> · <span className="nowrap">{item.issuerRut}</span></>}
                          </p>
                        </div>
                        <strong className="amount">{formatClp(item.amountClp)}</strong>
                        <div className="drawing">{drawing(item)}</div>
                        <div className="invoice-actions">
                          {actions?.(item)}
                          <button type="button" className="btn btn-sm btn-ghost" aria-label={`Historial de ${item.folio}`} onClick={() => onInspect(item.obligationId)}>
                            Historial
                          </button>
                        </div>
                      </div>
                      {below?.(item)}
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}
        </section>
      ))}
    </div>
  );
}
