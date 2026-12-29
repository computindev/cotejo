import { useState, type CSSProperties } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Progress, ProgressIndicator, ProgressTrack } from '@ui-sdk/react/progress';
import {
  assignPendingBankOutflow,
  fetchPendingBankOutflows,
  fetchReconciliation,
  linkCreditNote,
  type PendingBankOutflowItem,
  type ReconciliationItem,
} from './api';
import { ControlView } from './controles/ControlView';
import { RECONCILIATION_REASONS, currentReason } from './controles/reasons';
import { describeError, formatClp, formatDay, formatWhen } from './copy-es';
import { UiSelect } from './ui/controls';

const isNote = (item: ReconciliationItem) => item.documentType === 'dte_61';

/** What the bank shows against what had to be paid. */
function PaidBar({ item }: { item: ReconciliationItem }) {
  if (isNote(item)) return null;
  const paid = item.matchedPayments.reduce((sum, p) => sum + p.amountClp, 0);
  const full = Math.max(paid, item.netPayableClp, 1);
  const statusText =
    paid === 0
      ? `Sin pagos de ${formatClp(item.netPayableClp)}`
      : `Pagado ${formatClp(paid)} de ${formatClp(item.netPayableClp)}`;
  return (
    <div className="paid">
      <Progress
        className="paid-progress"
        min={0}
        max={full}
        value={paid}
        aria-label={`Avance de pago factura ${item.folio}`}
        getValueLabel={() => statusText}
      >
        <ProgressTrack
          className="paid-bar"
          style={{ '--due': item.netPayableClp / full } as CSSProperties}
        >
          <ProgressIndicator className="paid-bar-indicator" />
        </ProgressTrack>
      </Progress>
      <span>{statusText}</span>
      {item.linkedCreditNotes.map((note) => (
        <span key={note.obligationId} className="muted-text">Nota de crédito {note.folio}: −{formatClp(note.amountClp)}</span>
      ))}
      {item.matchedPayments.map((p) => (
        <span key={p.evidenceId} className="muted-text break-word">
          {formatWhen(p.bookedAt).split(',')[0]} · {formatClp(p.amountClp)}{p.reference ? ` · ${p.reference}` : ''}
        </span>
      ))}
    </div>
  );
}

function LinkCreditNote({ note, invoices }: { note: ReconciliationItem; invoices: readonly ReconciliationItem[] }) {
  const queryClient = useQueryClient();
  const [target, setTarget] = useState('');
  const link = useMutation({ mutationFn: linkCreditNote, onSuccess: () => queryClient.invalidateQueries() });
  return (
    <li className="note-row">
      <div>
        <b>Nota de crédito {note.folio}</b>
        <p className="muted-text">{note.issuerRut} · {formatDay(note.issuedAt.slice(0, 10))} · −{formatClp(note.amountClp)}</p>
      </div>
      {invoices.length === 0 ? <p>No hay facturas de este proveedor. Carga las compras del mes en que se emitió.</p> : (
        <form className="note-form" onSubmit={(event) => {
          event.preventDefault();
          if (!target) return;
          link.mutate({ targetObligationId: target, creditNoteObligationId: note.obligationId });
        }}>
          <UiSelect
            ariaLabel={`Factura que corrige la nota ${note.folio}`}
            placeholder="¿Qué factura corrige?"
            required
            value={target || null}
            onValueChange={setTarget}
            options={invoices.map((item) => ({
              value: item.obligationId,
              label: `Factura ${item.folio} · ${formatDay(item.issuedAt.slice(0, 10))} · ${formatClp(item.netPayableClp)}`,
            }))}
          />
          <button type="submit" className="btn btn-primary" disabled={!target || link.isPending}>
            {link.isPending ? 'Vinculando…' : 'Vincular'}
          </button>
        </form>
      )}
      {link.isError && <p className="error-text" role="alert">{describeError(link.error)}</p>}
    </li>
  );
}

function AssignPendingOutflowRow({
  outflow,
  invoices,
}: {
  outflow: PendingBankOutflowItem;
  invoices: readonly ReconciliationItem[];
}) {
  const queryClient = useQueryClient();
  const [target, setTarget] = useState(
    outflow.candidateObligationIds.length === 1 ? (outflow.candidateObligationIds[0] ?? '') : '',
  );
  const assign = useMutation({
    mutationFn: assignPendingBankOutflow,
    onSuccess: () => {
      setTarget('');
      return queryClient.invalidateQueries();
    },
  });
  const candidates =
    outflow.candidateObligationIds.length > 0
      ? invoices.filter((item) => outflow.candidateObligationIds.includes(item.obligationId))
      : invoices;
  const selectable = candidates.length > 0 ? candidates : invoices;

  return (
    <li className="note-row">
      <div>
        <b className="break-word">
          {formatClp(outflow.amountClp)} · {outflow.counterpartyName || outflow.counterpartyRut || 'Pago sin contraparte'}
        </b>
        <p className="muted-text break-word">
          {formatDay(outflow.postedAt.slice(0, 10))}
          {outflow.counterpartyRut ? ` · ${outflow.counterpartyRut}` : ''}
          {outflow.description ? ` · ${outflow.description}` : ` · ${outflow.fitId}`}
          {outflow.candidateObligationIds.length > 1
            ? ` · ${outflow.candidateObligationIds.length} candidatas`
            : ''}
        </p>
      </div>
      {selectable.length === 0 ? (
        <p>No hay facturas abiertas para asignar este pago.</p>
      ) : (
        <form
          className="note-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (!target) return;
            assign.mutate({ unmatchedOutflowId: outflow.id, obligationId: target });
          }}
        >
          <UiSelect
            ariaLabel={`Factura para el pago ${outflow.fitId}`}
            placeholder="¿A qué factura corresponde?"
            required
            value={target || null}
            onValueChange={setTarget}
            options={selectable.map((item) => ({
              value: item.obligationId,
              label: `Factura ${item.folio} · ${item.issuerRut} · Neto ${formatClp(item.netPayableClp)}`,
            }))}
          />
          <button type="submit" className="btn btn-primary" disabled={!target || assign.isPending}>
            {assign.isPending ? 'Asignando…' : 'Asignar pago'}
          </button>
        </form>
      )}
      {assign.isError && <p className="error-text" role="alert">{describeError(assign.error)}</p>}
    </li>
  );
}

export function ReconciliationPanel({ canDecide, onInspectObligation, onUpload }: {
  canDecide: boolean;
  onInspectObligation: (obligationId: string) => void;
  onUpload: () => void;
}) {
  const query = useQuery({ queryKey: ['reconciliation'], queryFn: fetchReconciliation });
  const pendingOutflowsQuery = useQuery({
    queryKey: ['reconciliation', 'pendingOutflows'],
    queryFn: fetchPendingBankOutflows,
    retry: false,
  });
  const items = query.data?.items ?? [];
  const payableInvoices = items.filter((item) => !isNote(item));
  const linked = new Set(items.flatMap((item) => item.linkedCreditNotes.map((note) => note.obligationId)));
  const loose = items.filter((item) => isNote(item) && !linked.has(item.obligationId));
  const pendingOutflows = pendingOutflowsQuery.data?.items ?? [];

  return (
    <ControlView
      title="Conciliación"
      lead="Cada factura frente a los pagos de tu cartola y sus notas de crédito."
      source="bank_feed"
      query={query}
      reasons={RECONCILIATION_REASONS}
      // A payment the bank already showed stays a fact after that statement expires.
      reasonOf={({ latestAssessment: a }) => (a?.reasonCode.startsWith('RECONCILED_') ? a.reasonCode : currentReason(a))}
      drawing={(item) => <PaidBar item={item} />}
      onInspect={onInspectObligation}
      onUpload={onUpload}
    >
      {canDecide && loose.length > 0 && (
        <section className="answer-form" aria-label="Notas de crédito sin vincular">
          <div>
            <h2 className="section-title">Notas de crédito sin vincular</h2>
            <p>Retienen las facturas abiertas de su proveedor. <b>El vínculo no se puede deshacer:</b> comprueba en la nota qué factura corrige.</p>
          </div>
          <ul className="plain-list">
            {loose.map((note) => (
              <LinkCreditNote key={note.obligationId} note={note}
                invoices={payableInvoices.filter((item) => item.issuerRut === note.issuerRut)} />
            ))}
          </ul>
        </section>
      )}
      {canDecide && pendingOutflows.length > 0 && (
        <section className="answer-form" aria-label="Asignar Pago Bancario Pendiente">
          <div>
            <h2 className="section-title">
              Pagos bancarios pendientes o ambiguos ({pendingOutflows.length})
            </h2>
            <p>
              Estos pagos de la cartola no se asociaron automáticamente a una factura. Asigna cada
              pago a la factura correcta para reevaluar la conciliación.
            </p>
          </div>
          <ul className="plain-list">
            {pendingOutflows.map((outflow) => (
              <AssignPendingOutflowRow
                key={outflow.id}
                outflow={outflow}
                invoices={payableInvoices}
              />
            ))}
          </ul>
        </section>
      )}
    </ControlView>
  );
}
