import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { mailtoUrl, useCopy, whatsappUrl } from '../browser';
import { createDraft, type DraftCreated, type SemaforoItem } from '../cockpit-api';
import { describeError, formatClp, formatWhen } from '../copy-es';
import { Icon } from '../Icon';

export function ShareLinks({ subject, text }: { subject: string; text: string }) {
  const [copyState, copy] = useCopy();
  return (
    <>
      <div className="button-row">
        <a className="btn btn-success" href={whatsappUrl(text)} target="_blank" rel="noreferrer">
          <Icon name="compartir" />WhatsApp
        </a>
        <a className="btn" href={mailtoUrl(subject, text)}>
          <Icon name="correo" />Correo
        </a>
        <button type="button" className="btn" onClick={() => void copy(text)}>
          <Icon name={copyState === 'copied' ? 'check' : 'duplicates'} />{copyState === 'copied' ? 'Copiado' : 'Copiar'}
        </button>
      </div>
      {copyState === 'failed' && (
        <label className="field">
          <span className="field-label">No pudimos copiar. Selecciona el texto:</span>
          <textarea className="textarea" readOnly value={text} rows={5} />
        </label>
      )}
    </>
  );
}

/** Supplier and amount stay out of the message unless the sender opts in. */
export function buildApprovalMessage(input: {
  item: SemaforoItem;
  draft: DraftCreated;
  companyName: string;
  includeDetails: boolean;
}): string {
  const { item, draft, companyName, includeDetails } = input;
  return [
    'Hola, necesito tu aprobación en Cotejo.',
    `Empresa: ${companyName} · Factura ${item.folio}`,
    ...(includeDetails
      ? [
          `Proveedor: ${item.issuerName ?? item.issuerRut} · Monto: ${formatClp(item.readiness.outstandingClp)}`,
        ]
      : []),
    `Revísala aquí (vence el ${formatWhen(draft.expiresAt)}): ${draft.reviewUrl}`,
  ].join('\n');
}

export interface ShareApprovalProps {
  item: SemaforoItem;
  companyName: string;
  onClose: () => void;
}

export function ShareApproval({ item, companyName, onClose }: ShareApprovalProps) {
  const [note, setNote] = useState('');
  const [includeDetails, setIncludeDetails] = useState(false);
  const draftMutation = useMutation({ mutationFn: createDraft });
  const draft = draftMutation.data;

  return (
    <section className="share-box" aria-label={`Pedir aprobación de la factura ${item.folio}`}>
      {!draft ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (!item.cessionAssessmentId) return;
            draftMutation.mutate({
              obligationId: item.obligationId,
              expectedAssessmentId: item.cessionAssessmentId,
              proposedAction: 'approve_for_payment',
              rationale: note.trim(),
            });
          }}
        >
          <label className="field">
            <span className="field-label">Nota para quien aprueba</span>
            <input
              className="input"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Ej.: servicio recibido conforme"
              minLength={3}
              maxLength={1000}
              required
            />
          </label>
          <div className="button-row">
            <button type="submit" className="btn btn-primary" disabled={draftMutation.isPending}>
              {draftMutation.isPending ? 'Creando enlace…' : 'Crear enlace'}
            </button>
            <button type="button" className="btn btn-ghost" onClick={onClose}>
              Cancelar
            </button>
          </div>
          {draftMutation.isError && (
            <p className="error-text" role="alert">
              {describeError(draftMutation.error)}
            </p>
          )}
        </form>
      ) : (
        <>
          <p role="status">
            Enlace listo. Vence el {formatWhen(draft.expiresAt)} y solo lo puede responder alguien
            de finanzas de tu empresa.
          </p>
          <label className="check-row">
            <input
              type="checkbox"
              className="checkbox"
              checked={includeDetails}
              onChange={(e) => setIncludeDetails(e.target.checked)}
            />
            <span>Incluir proveedor y monto</span>
          </label>
          <ShareLinks
            subject={`Aprobación pendiente: factura ${item.folio}`}
            text={buildApprovalMessage({ item, draft, companyName, includeDetails })}
          />
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            Cerrar
          </button>
        </>
      )}
    </section>
  );
}
