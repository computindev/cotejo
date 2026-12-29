import { useQuery } from '@tanstack/react-query';
import { fetchSemaforo } from './cockpit-api';
import { SOURCE_COPY, describeError, describeSource } from './copy-es';

const SOURCES = ['sii_rcv', 'sii_rpetc', 'bank_feed'] as const;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Totals and file freshness for the menu; one row is enough because the summary covers the company. */
export function useOverview(enabled = true) {
  return useQuery({
    queryKey: ['semaforo', 'overview'],
    queryFn: () => fetchSemaforo({ limit: 1 }),
    refetchInterval: 60_000,
    enabled,
  });
}

export function FileFreshness() {
  const { data, error } = useOverview();
  if (!data) return error ? <p className="error-text">{describeError(error)}</p> : null;
  return (
    <section className="files" aria-label="Archivos cargados">
      <b>Archivos cargados</b>
      {SOURCES.map((source) => {
        const status = describeSource(source, data.coverage, data.rpetcPeriods);
        const left = status.validUntil ? Math.max(0, Date.parse(status.validUntil) - Date.now()) : 0;
        const hours = Math.floor(left / 3_600_000);
        const freshText = hours >= 1 ? `quedan ${hours} h` : 'vence pronto';
        return (
          <div key={source} className="file-row">
            <span>{SOURCE_COPY[source]}</span>
            <span className={status.ok ? undefined : 'mark mark-hold'}>
              {status.ok ? freshText : status.text}
            </span>
            <i aria-hidden="true">
              <i style={{ width: `${status.ok ? Math.min(100, (left / DAY_MS) * 100) : 0}%` }} />
            </i>
          </div>
        );
      })}
    </section>
  );
}
