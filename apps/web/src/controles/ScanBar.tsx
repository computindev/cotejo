import { useMutation, useQueryClient } from '@tanstack/react-query';
import { describeError } from '../copy-es';

/** Runs one control again and says what it found. */
export function ScanBar({ label, options, value, onChange, unit, scan }: {
  label: string;
  options: readonly number[];
  value: number;
  onChange: (days: number) => void;
  unit: (days: number) => string;
  scan: (days: number) => Promise<{ scannedCount: number; exceptionCount: number }>;
}) {
  const queryClient = useQueryClient();
  const run = useMutation({ mutationFn: scan, onSuccess: () => queryClient.invalidateQueries() });
  return (
    <div className="scan-bar">
      <label>
        {label}
        <select className="select" value={value} onChange={(e) => onChange(Number(e.target.value))}>
          {options.map((days) => <option key={days} value={days}>{unit(days)}</option>)}
        </select>
      </label>
      <button type="button" className="btn" disabled={run.isPending} onClick={() => run.mutate(value)}>
        {run.isPending ? 'Revisando…' : 'Revisar de nuevo'}
      </button>
      {run.data && (
        <span role="status">
          Revisados {run.data.scannedCount} documentos. {run.data.exceptionCount === 0 ? 'Ninguno necesita atención.' : `Necesitan atención: ${run.data.exceptionCount}.`}
        </span>
      )}
      {run.isError && <span className="error-text" role="alert">{describeError(run.error)}</span>}
    </div>
  );
}
