import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { readFileAsBase64 } from '../browser';
import { commitUpload, previewUpload } from '../cockpit-api';
import { FILE_KIND_COPY, describeError, formatWhen } from '../copy-es';

const MAX_FILE_BYTES = 5 * 1024 * 1024;

/** `datetime-local` wants local wall-clock time without a zone. */
function toLocalInput(epochMs: number): string {
  const date = new Date(epochMs);
  return new Date(epochMs - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

export interface FileCardProps {
  id: string;
  file: File;
  onRemove: () => void;
}

/** One dropped file: detect, show what it is, and write only after the user confirms. */
export function FileCard({ id, file, onRemove }: FileCardProps) {
  const queryClient = useQueryClient();
  const tooLarge = file.size > MAX_FILE_BYTES;
  const [downloadedAt, setDownloadedAt] = useState(() => toLocalInput(file.lastModified));
  const [attested, setAttested] = useState(false);

  const previewQuery = useQuery({
    queryKey: ['uploadPreview', id],
    queryFn: async () => {
      const contentBase64 = await readFileAsBase64(file);
      const preview = await previewUpload({ filename: file.name, contentBase64 });
      return { contentBase64, preview };
    },
    enabled: !tooLarge,
    retry: false,
    staleTime: Infinity,
  });

  const commitMutation = useMutation({
    mutationFn: async () => {
      if (!previewQuery.data) throw new Error('PREVIEW_MISSING');
      const { contentBase64, preview } = previewQuery.data;
      return commitUpload({
        filename: file.name,
        contentBase64,
        expectedSha256: preview.file.payloadSha256,
        expectedKind: preview.file.kind,
        ...(preview.requiresAttestation
          ? { downloadedAt: new Date(downloadedAt).toISOString(), attestComplete: attested }
          : {}),
      });
    },
    onSuccess: () =>
      queryClient.invalidateQueries({ predicate: (q) => q.queryKey[0] !== 'uploadPreview' }),
  });

  const preview = previewQuery.data?.preview;
  const committed = commitMutation.data;

  return (
    <article className="card file-card" aria-label={`Archivo ${file.name}`}>
      <div className="card-head">
        <div>
          <h3 className="card-title">
            {preview ? (FILE_KIND_COPY[preview.file.kind] ?? FILE_KIND_COPY['unknown']) : file.name}
          </h3>
          <p className="muted-text break-word">{file.name}</p>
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
                <div className="attestation">
                  <label className="field">
                    <span className="field-label">¿Cuándo lo descargaste del SII?</span>
                    <input
                      type="datetime-local"
                      className="input"
                      value={downloadedAt}
                      onChange={(e) => setDownloadedAt(e.target.value)}
                      required
                    />
                  </label>
                  <label className="check-row">
                    <input
                      type="checkbox"
                      className="checkbox"
                      checked={attested}
                      onChange={(e) => setAttested(e.target.checked)}
                    />
                    <span>
                      Confirmo que incluye todas las cesiones informadas a esta empresa hasta la
                      fecha indicada
                    </span>
                  </label>
                  {!attested && (
                    <p className="muted-text">
                      Sin esta confirmación, el archivo se guarda pero ninguna factura pasa a verde.
                    </p>
                  )}
                </div>
              )}

              <button
                type="button"
                className="btn btn-primary btn-lg"
                disabled={
                  commitMutation.isPending || (preview.requiresAttestation && !downloadedAt)
                }
                onClick={() => commitMutation.mutate()}
              >
                {commitMutation.isPending ? 'Cargando…' : 'Cargar archivo'}
              </button>
            </>
          )}

          {commitMutation.isError && (
            <p className="error-text" role="alert">
              {describeError(commitMutation.error)}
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
