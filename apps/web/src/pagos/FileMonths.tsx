import type { SemaforoResponse } from '../cockpit-api';
import { SOURCE_COPY, describeSource, formatWhen } from '../copy-es';
import { CheckMark } from './InvoiceCard';

const monthFormat = new Intl.DateTimeFormat('es-CL', { timeZone: 'UTC', month: 'short' });
const nameMonth = (month: string) => {
  const name = monthFormat
    .format(new Date(`${month.slice(0, 4)}-${month.slice(4)}-01T00:00:00Z`))
    .replace('.', '');
  return month.endsWith('01') ? `${name} ${month.slice(2, 4)}` : name;
};

/** Which files are in place for each month since the oldest open invoice. */
export function FileMonths({ data }: { data: SemaforoResponse }) {
  const { coverage, rpetcPeriods, bankCoverage, purchasesHold } = data;
  const missing = new Set(
    coverage.purchases && !coverage.purchases.covered ? coverage.purchases.months : [],
  );
  const periods = new Map(
    rpetcPeriods.map((period) => [period.from.slice(0, 7).replace('-', ''), period]),
  );
  const months = [...new Set([...periods.keys(), ...missing])].sort();
  if (months.length === 0) return null;

  const rcvStatus = describeSource('sii_rcv', coverage, rpetcPeriods, bankCoverage, purchasesHold);
  const bankStatus = describeSource('bank_feed', coverage, rpetcPeriods, bankCoverage, purchasesHold);

  const rows = (['sii_rcv', 'sii_rpetc'] as const).map((source) => ({
    source,
    has: (month: string) =>
      source === 'sii_rcv'
        ? coverage.purchases
          ? !missing.has(month)
          : rcvStatus.ok
        : (periods.get(month)?.covered ?? null),
  }));

  const heading = (source: keyof typeof SOURCE_COPY) => {
    const { ok, text, validUntil } = describeSource(
      source,
      coverage,
      rpetcPeriods,
      bankCoverage,
      purchasesHold,
    );
    return (
      <th scope="row">
        <b>{SOURCE_COPY[source]}</b>
        <span className={ok ? 'muted-text' : 'mark mark-hold'}>
          {ok && validUntil ? `vence ${formatWhen(validUntil)}` : text}
        </span>
      </th>
    );
  };

  return (
    <section aria-label="Archivos por mes">
      <h2 className="section-title">Archivos por mes</h2>
      <div className="months">
        {/* Every month fits on a phone up to a little over a year; beyond that the table scrolls. */}
        <table style={{ minWidth: 112 + months.length * 18 }}>
          <thead>
            <tr>
              <td className="months-source" />
              {months.map((month) => (
                <th key={month} scope="col">
                  {nameMonth(month)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map(({ source, has }) => (
              <tr key={source}>
                {heading(source)}
                {months.map((month) => {
                  const covered = has(month);
                  return (
                    <td key={month}>
                      {covered !== null && (
                        <CheckMark
                          check={covered ? 'ok' : 'missing'}
                          label={covered ? 'Listo' : 'Falta'}
                        />
                      )}
                    </td>
                  );
                })}
              </tr>
            ))}
            <tr>
              {heading('bank_feed')}
              {/* Statements are checked as a whole, day by day and account by account. */}
              <td colSpan={months.length}>
                <CheckMark
                  check={bankStatus.ok ? 'ok' : 'missing'}
                  label={bankStatus.ok ? 'Lista' : 'Falta'}
                  wide
                />
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  );
}
