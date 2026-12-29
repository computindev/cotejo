import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { fetchClaimWindow, scanClaimWindow, type ClaimWindowItem } from './api';
import { ControlView } from './controles/ControlView';
import { CLAIM_REASONS, currentReason } from './controles/reasons';
import { ScanBar } from './controles/ScanBar';
import { formatWhen } from './copy-es';

const CLAIM_DAYS = 8;

/** Days pass without a new check, so what is urgent now comes before the recorded answer. */
function reasonOf({ live, latestAssessment }: ClaimWindowItem): string {
  return live?.result === 'exception' ? live.reasonCode : currentReason(latestAssessment);
}

function timeLeft(days: number): string {
  if (days < 1) return 'Queda menos de 1 día';
  const whole = Math.floor(days);
  return whole === 1 ? 'Queda 1 día' : `Quedan ${whole} días`;
}

function Deadline({ item }: { item: ClaimWindowItem }) {
  const { claimDeadlineAt: deadline, daysElapsed, daysRemaining, irrevocablyAccepted } = item;
  if (!deadline || daysElapsed === null) return null;
  return (
    <div className="deadline">
      <span className="days" aria-hidden="true">
        {Array.from({ length: CLAIM_DAYS }, (_, day) => <i key={day} className={day < Math.ceil(daysElapsed) ? 'past' : undefined} />)}
      </span>
      <span>
        {irrevocablyAccepted || daysRemaining === null || daysRemaining <= 0
          ? `El plazo terminó el ${formatWhen(deadline)}`
          : `${timeLeft(daysRemaining)}, hasta el ${formatWhen(deadline)}`}
      </span>
      {item.isCeded && <span className="muted-text">Cedida a factoring</span>}
      {item.linkedCreditNoteCount > 0 && (
        <span className="muted-text">{item.linkedCreditNoteCount === 1 ? '1 nota de crédito' : `${item.linkedCreditNoteCount} notas de crédito`}</span>
      )}
    </div>
  );
}

export function ClaimWindowPanel({ canDecide, onInspectObligation, onUpload }: {
  canDecide: boolean;
  onInspectObligation: (obligationId: string) => void;
  onUpload: () => void;
}) {
  const [warnDays, setWarnDays] = useState(2);
  const query = useQuery({ queryKey: ['claimWindow'], queryFn: fetchClaimWindow });
  return (
    <ControlView
      title="Plazo de reclamo"
      lead="Tienes 8 días corridos desde que el SII recibe una factura para reclamarla. Después queda aceptada."
      source="sii_rcv"
      query={query}
      reasons={CLAIM_REASONS}
      reasonOf={reasonOf}
      drawing={(item) => <Deadline item={item} />}
      onInspect={onInspectObligation}
      onUpload={onUpload}
    >
      {canDecide && (
        <ScanBar label="Avisar cuando falten" options={[1, 2, 3]} value={warnDays} onChange={setWarnDays}
          unit={(days) => (days === 1 ? '1 día' : `${days} días`)} scan={scanClaimWindow} />
      )}
    </ControlView>
  );
}
