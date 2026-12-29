import { useEffect, useId, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { ApiError, fetchObligationAudit, fetchSignedAuditBundle, type SignedAuditBundle } from './api';
import { useWide } from './browser';
import { Loading } from './Loading';
import { useOverview } from './SideStatus';
import { TONE_COPY, documentName } from './controles/ControlView';
import { describeError, formatClp, formatDay, formatWhen } from './copy-es';
import { buildHistory, recordedState } from './historial';

function download(bundle: SignedAuditBundle) {
  const url = URL.createObjectURL(new Blob([`${JSON.stringify(bundle, null, 2)}\n`], { type: 'application/json;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `cotejo-audit-${bundle.payload.obligation.folio.replace(/[^a-zA-Z0-9_-]/g, '_') || 'factura'}.json`;
  link.click();
  URL.revokeObjectURL(url);
}

function SignedCopy({ obligationId, asOf }: { obligationId: string; asOf: string }) {
  const copy = useMutation({ mutationFn: () => fetchSignedAuditBundle(obligationId, asOf || undefined), onSuccess: download });
  return (
    <section className="share-box" aria-label="Copia firmada">
      <div>
        <b>Copia firmada</b>
        <p className="muted-text">Todo lo registrado de esta factura{asOf ? ` hasta el ${formatWhen(asOf)}` : ''}, para tu auditor. La firma permite comprobar que nadie la cambió.</p>
      </div>
      <button type="button" className="btn fit" disabled={copy.isPending} onClick={() => copy.mutate()}>
        {copy.isPending ? 'Preparando…' : 'Descargar copia firmada'}
      </button>
      {copy.data && (
        <p role="status" className="muted-text break-word">
          Descargada. Firma {copy.data.integrity.algorithm}, llave <span className="mono">{copy.data.integrity.keyFingerprint}</span>.
        </p>
      )}
      {copy.isError && <p className="error-text" role="alert">{describeError(copy.error)}</p>}
    </section>
  );
}

export function AuditDrawer({ obligationId, initialAsOf = '', onClose }: { obligationId: string; initialAsOf?: string; onClose: () => void }) {
  const wide = useWide();
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const [asOf, setAsOf] = useState(initialAsOf.trim());
  const suppliers = useOverview().data?.suppliers;
  const now = useQuery({ queryKey: ['audit', obligationId, 'current'], queryFn: () => fetchObligationAudit(obligationId) });
  const then = useQuery({ queryKey: ['audit', obligationId, asOf], queryFn: () => fetchObligationAudit(obligationId, asOf), enabled: asOf !== '' });
  const invoice = now.data?.obligation;
  const shown = asOf ? then : now;
  const before = asOf && then.data ? recordedState(then.data, Date.parse(asOf)) : null;

  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panelRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      previous?.focus();
    };
  }, [onClose]);

  return (
    <div
      className="sheet-back"
      data-side={wide ? 'right' : 'bottom'}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className="sheet digest history"
      >
        <header>
          <h2 id={titleId} className="section-title">
            Historial{invoice ? ` de ${documentName(invoice.documentType).toLowerCase()} ${invoice.folio}` : ''}
          </h2>
          <button type="button" className="text-btn" onClick={onClose}>Cerrar</button>
        </header>
        <div className="sheet-body">
          {now.isPending && <Loading label="Cargando el historial…" />}
          {now.isError && (
            <>
              <p className="error-text" role="alert">{describeError(now.error)}</p>
              <button type="button" className="btn fit" onClick={() => void now.refetch()}>Reintentar</button>
            </>
          )}
          {invoice && now.data && (
            <>
              <p>
                <b className="break-word">{suppliers?.find(({ rut }) => rut === invoice.issuerRut)?.name ?? invoice.issuerRut}</b>
                {' · '}{formatClp(invoice.amountClp)} · emitida el {formatDay(invoice.issuedAt.slice(0, 10))}
              </p>
              {asOf && (
                <div className="share-box" role="status">
                  <b>Así estaba el {formatWhen(asOf)}</b>
                  <button type="button" className="btn btn-sm fit" onClick={() => setAsOf('')}>Volver a hoy</button>
                </div>
              )}
              <dl className="states" aria-label="Última revisión registrada">
                {recordedState(now.data, Date.now()).map(({ key, label, reason }) => {
                  const old = before?.find((state) => state.key === key)?.reason;
                  return (
                    <div key={key}>
                      <dt>{label}</dt>
                      <dd>
                        {old && old.label !== reason.label && <><span className={TONE_COPY[old.tone].mark}>{old.label}</span><span className="muted-text then-now">y hoy</span></>}
                        <span className={TONE_COPY[reason.tone].mark}>{reason.label}</span>
                      </dd>
                    </div>
                  );
                })}
              </dl>
              {shown.isPending && <Loading label="Cargando ese momento…" />}
              {shown.isError && (
                <p className="error-text" role="alert">
                  {shown.error instanceof ApiError && shown.error.status === 404 ? 'En ese momento la factura todavía no estaba en Cotejo.' : describeError(shown.error)}
                </p>
              )}
              {shown.data && (
                <ol className="plain-list history-list" aria-label="Qué pasó">
                  {buildHistory(shown.data).map(({ id, at, tone, title, detail, repeats }) => (
                    <li key={id} data-tone={tone}>
                      {/* One millisecond later, so what happened then is included. */}
                      <button type="button" className="text-btn muted-text" aria-label={`Ver cómo estaba el ${formatWhen(at)}`}
                        onClick={() => setAsOf(new Date(Date.parse(at) + 1).toISOString())}>{formatWhen(at)}</button>
                      <b className={tone === 'person' ? 'ink break-word' : 'break-word'}>{title}</b>
                      <span className="break-word">{detail}</span>
                      {repeats > 0 && <span className="muted-text">Se revisó {repeats === 1 ? 'otra vez' : `${repeats} veces más`} con el mismo resultado.</span>}
                    </li>
                  ))}
                  <li data-tone="none">
                    <span className="muted-text">{formatWhen(shown.data.obligation.recordedAt)}</span>
                    <b>La factura entró a Cotejo</b>
                  </li>
                </ol>
              )}
              <p className="muted-text">Toca una fecha para ver cómo estaba la factura en ese momento.</p>
              <SignedCopy key={asOf} obligationId={obligationId} asOf={asOf} />
            </>
          )}
        </div>
      </div>
    </div>
  );
}
