import type { UseQueryResult } from '@tanstack/react-query';
import type { UploadCommit, UploadPreview } from '../cockpit-api';
import { FILE_KIND_COPY, describeError, formatDay, formatWhen } from '../copy-es';

export interface FileCardProps {
  name: string;
  tooLarge: boolean;
  previewQuery: UseQueryResult<{ contentBase64: string; preview: UploadPreview }>;
  /** `datetime-local` value: when the user downloaded a cessions file. */
  downloadedAt: string;
  onDownloadedAt: (value: string) => void;
  committed: UploadCommit | undefined;
  commitError: unknown;
  onRemove: () => void;
}

/** One dropped file: what it is, what it covers and, once loaded, what changed. */
export function FileCard({
  name,
  tooLarge,
  previewQuery,
  downloadedAt,
  onDownloadedAt,
  committed,
  commitError,
  onRemove,
}: FileCardProps) {
  const preview = previewQuery.data?.preview;
  const period = preview?.file.coveredPeriod;

  return (
    <article className="card file-card" aria-label={`Archivo ${name}`}>
      <div className="card-head">
        <div>
          <h3 className="card-title">
            {preview ? (FILE_KIND_COPY[preview.file.kind] ?? FILE_KIND_COPY['unknown']) : name}
          </h3>
          <p className="muted-text break-word">{name}</p>
        </div>
        <button type="button" className="btn btn-sm btn-ghost" onClick={onRemove}>
          {committed ? 'Cerrar' : 'Quitar'}
        </button>
      </div>

      {tooLarge && (
        <p className="error-text" role="alert">
          El archivo es muy grande. El máximo es 5 MB.
        </p>
      )}
      {previewQuery.isLoading && <p className="muted-text">Revisando el archivo…</p>}
      {previewQuery.isError && (
        <p className="error-text" role="alert">
          {describeError(previewQuery.error)}
        </p>
      )}

      {preview && !committed && (
        <>
          {preview.file.crossRutMismatch ? (
            <p className="error-text" role="alert">
              Este archivo es de otra empresa (RUT {preview.file.crossRutMismatch.detectedRut}) y la
              empresa activa es {preview.file.crossRutMismatch.expectedRut}. No se cargará nada.
            </p>
          ) : (
            preview.file.guidance && <p role="status">{preview.file.guidance}</p>
          )}

          {preview.canCommit && (
            <>
              <p>
                <strong>{preview.file.recordCount}</strong>{' '}
                {preview.file.recordCount === 1 ? 'registro' : 'registros'}
                {period ? ` · Del ${formatDay(period.from)} al ${formatDay(period.to)}` : ''}
                {preview.file.bankProfileName ? ` · ${preview.file.bankProfileName}` : ''}
                {preview.entity ? (
                  <>
                    {' '}
                    · Se cargará en <strong>{preview.entity.legalName}</strong>
                    {preview.entity.rut ? ` (${preview.entity.rut})` : ''}
                  </>
                ) : null}
              </p>

              {preview.file.willDowngradeToPartial && (
                <p className="warning-text">
                  Hay filas que no pudimos leer. Se cargará como incompleto y no dejará facturas en
                  verde.
                </p>
              )}

              {preview.requiresAttestation && (
                <label className="field">
                  <span className="field-label">¿Cuándo lo descargaste del SII?</span>
                  <input
                    type="datetime-local"
                    className="input"
                    value={downloadedAt}
                    onChange={(e) => onDownloadedAt(e.target.value)}
                    required
                  />
                </label>
              )}
            </>
          )}

          {commitError !== undefined && (
            <p className="error-text" role="alert">
              {describeError(commitError)}
            </p>
          )}

          {(preview.file.warnings.length > 0 || preview.file.sampleRows.length > 0) && (
            <details className="tech-details">
              <summary>Detalle técnico</summary>
              {preview.file.warnings.length > 0 && (
                <ul>
                  {preview.file.warnings.map((warning, i) => (
                    <li key={`${i}-${warning}`}>{warning}</li>
                  ))}
                </ul>
              )}
              {preview.file.sampleRows.length > 0 && (
                <pre className="payload-pre">
                  {JSON.stringify(preview.file.sampleRows, null, 2)}
                </pre>
              )}
            </details>
          )}
        </>
      )}

      {committed && (
        <div role="status" className="commit-result">
          <strong>{committed.status === 'complete' ? 'Archivo cargado' : 'Cargado como incompleto'}</strong>
          <ul>
            {committed.delta.summaryLinesEs.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          <p className="muted-text">Vigente hasta {formatWhen(committed.validUntil)}.</p>
        </div>
      )}
    </article>
  );
}
