import type { Coverage, ReadinessLight, SemaforoItem, SemaforoResponse } from '../cockpit-api';
import {
  CHECK_COPY,
  CONTROL_COPY,
  LIGHT_COPY,
  STATE_COPY,
  explainReadiness,
  formatClp,
  formatDay,
  formatWhen,
  invoiceCount,
} from '../copy-es';
import { CheckMark, CONTROLS, InvoiceCard, type InvoiceCardProps } from './InvoiceCard';

/** Highlighter by light. Approved invoices use blue ink instead: a person decided it. */
const MARK: Record<ReadinessLight, string> = {
  verde: 'mark',
  amarillo: 'mark mark-hold',
  rojo: 'mark mark-stop',
  gris: 'mark mark-done',
};

/** Invoices that need the same answer go together, so it is written once. */
function groupByReason(items: readonly SemaforoItem[]): SemaforoItem[][] {
  const groups = new Map<string, SemaforoItem[]>();
  for (const item of items) {
    const { state, blockers } = item.readiness;
    // The months an old invoice lacks include those of a newer one.
    const reason = state === 'sin_verificar' ? blockers.join() : explainReadiness(item.readiness);
    const key = `${state}|${reason}`;
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }
  return [...groups.values()];
}

function BackingFiles({ items, coverage }: { items: readonly SemaforoItem[]; coverage: Coverage }) {
  const sources = new Map(
    items.flatMap((item) => item.cessionSources).map((source) => [source.snapshotId, source]),
  );
  const bank = items[0]!.readiness.bankCoverage;
  const freshBank =
    !bank && coverage.bank_feed && coverage.bank_feed.status === 'complete' && coverage.bank_feed.fresh
      ? coverage.bank_feed
      : null;

  if (sources.size === 0 && !bank?.covered && !freshBank) return null;

  return (
    <ul className="backing" aria-label="Archivos que las respaldan">
      {[...sources.values()].map((source) => (
        <li key={source.snapshotId}>
          <b>Cesiones</b>
          {source.from && source.to
            ? ` del ${formatDay(source.from)} al ${formatDay(source.to)}`
            : ''}
          , descargadas el {formatWhen(source.downloadedAt)}
          {source.recordedBy ? `, subido por ${source.recordedBy}` : ''}
        </li>
      ))}
      {bank?.covered && (
        <li>
          <b>Cartola</b> con pagos revisados hasta el {formatDay(bank.through)}
        </li>
      )}
      {freshBank && (
        <li>
          <b>Cartola</b> vigente hasta {formatWhen(freshBank.validUntil)}
          {freshBank.recordedBy ? `, subido por ${freshBank.recordedBy}` : ''}
        </li>
      )}
    </ul>
  );
}

export function CheckLegend() {
  return (
    <p className="check-legend">
      {(['ok', 'missing', 'review', 'conflict'] as const).map((check) => (
        <span key={check}>
          <CheckMark check={check} /> {CHECK_COPY[check]}
        </span>
      ))}
    </p>
  );
}

export function InvoiceGroups({
  light,
  items,
  totals,
  coverage,
  ...card
}: {
  light: ReadinessLight;
  items: readonly SemaforoItem[];
  totals: SemaforoResponse['summary']['byLight'][ReadinessLight];
  coverage: Coverage;
} & Omit<InvoiceCardProps, 'item'>) {
  if (totals.count === 0) return null;
  return (
    <section className="light-group" id={`facturas-${light}`} aria-label={LIGHT_COPY[light].label}>
      <div className="page-head">
        <h2 className="section-title">{LIGHT_COPY[light].label}</h2>
        <span className="muted-text">
          {invoiceCount(totals.count)} ·{' '}
          {formatClp(light === 'gris' ? totals.netClp : totals.outstandingClp)}
        </span>
      </div>
      {groupByReason(items).map((group) => {
        const oldest = group.reduce((a, b) => (b.issuedAt < a.issuedAt ? b : a)).readiness;
        const { state } = oldest;
        const validUntil = group.flatMap((item) => item.readiness.validUntil ?? []).sort()[0];
        const explanation = explainReadiness(oldest);
        return (
          <section
            key={group[0]!.obligationId}
            className="reason-group"
            aria-label={`${LIGHT_COPY[light].label}: ${STATE_COPY[state].label}`}
          >
            <div className="reason">
              <h3 className={state === 'lista' ? 'ink' : MARK[light]}>{STATE_COPY[state].label}</h3>
              <p>
                {group.length > 1
                  ? explanation.replace(
                      'corresponder a esta factura',
                      'corresponder a una de estas facturas',
                    )
                  : explanation}
                {validUntil && ` Vigente hasta ${formatWhen(validUntil)}.`}
              </p>
            </div>
            {light !== 'gris' && (
              <div className="invoice-line check-head" aria-hidden="true">
                <span>Factura</span>
                <span className="amount">Por pagar</span>
                <span className="checks">
                  {CONTROLS.map((control) => (
                    <span key={control}>{CONTROL_COPY[control]}</span>
                  ))}
                </span>
              </div>
            )}
            <ul className="plain-list" aria-label={`Facturas: ${STATE_COPY[state].label}`}>
              {group.map((item) => (
                <InvoiceCard key={item.obligationId} item={item} {...card} />
              ))}
            </ul>
          </section>
        );
      })}
      {light === 'verde' && items.length > 0 && <BackingFiles items={items} coverage={coverage} />}
    </section>
  );
}
