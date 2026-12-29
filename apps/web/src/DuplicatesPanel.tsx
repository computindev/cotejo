import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { fetchDuplicates, scanDuplicates, type DuplicateItem } from './api';
import { ControlView } from './controles/ControlView';
import { DUPLICATE_REASONS, currentReason } from './controles/reasons';
import { ScanBar } from './controles/ScanBar';
import { formatDay } from './copy-es';

const WINDOW_DAYS = [3, 7, 14, 30] as const;

/** A pair found now counts even if the recorded check, with other days, did not see it. */
function reasonOf(item: DuplicateItem): string {
  const recorded = currentReason(item.latestAssessment);
  return item.matchedPeerObligationIds.length > 0 && recorded !== 'DOCUMENTARY_AMOUNT_MISMATCH' ? 'ECONOMIC_DUPLICATE_CANDIDATE' : recorded;
}

function daysApart(days: number): string {
  const rounded = Math.round(days);
  if (rounded === 0) return 'el mismo día';
  return rounded === 1 ? 'a 1 día' : `a ${rounded} días`;
}

export function DuplicatesPanel({ canDecide, onInspectObligation, onUpload }: {
  canDecide: boolean;
  onInspectObligation: (obligationId: string) => void;
  onUpload: () => void;
}) {
  const [windowDays, setWindowDays] = useState(7);
  const query = useQuery({
    queryKey: ['duplicates', windowDays],
    queryFn: () => fetchDuplicates(windowDays),
    placeholderData: (previous) => previous,
  });
  const byId = new Map(query.data?.items.map((item) => [item.obligationId, item]));
  const pair = (item: DuplicateItem, peerId: string, text: string) => {
    const peer = byId.get(peerId);
    return (
      <span key={peerId} className="pair">
        <span className="doc">{item.folio}</span>
        <span className="pair-gap">{text}</span>
        {peer
          ? <button type="button" className="doc" aria-label={`Historial de la factura ${peer.folio}`} onClick={() => onInspectObligation(peerId)}>{peer.folio}<small>{formatDay(peer.issuedAt.slice(0, 10))}</small></button>
          : <span className="doc">Otra</span>}
      </span>
    );
  };

  return (
    <ControlView
      title="Duplicados"
      lead="Facturas del mismo proveedor y por el mismo monto, o cargadas con montos distintos."
      source="sii_rcv"
      query={query}
      reasons={DUPLICATE_REASONS}
      reasonOf={reasonOf}
      onInspect={onInspectObligation}
      onUpload={onUpload}
      drawing={(item) => (
        <>
          {item.matchedPeerObligationIds.map((id) => pair(item, id,
            item.matchedPeerObligationIds.length === 1 && item.minDayDelta !== null ? daysApart(item.minDayDelta) : 'mismo monto'))}
          {item.annulledPeerObligationIds.map((id) => pair(item, id, 'reemplaza a'))}
          {item.ingestionCount > 1 && <span className="muted-text">Está en {item.ingestionCount} archivos</span>}
        </>
      )}
    >
      {canDecide && (
        <ScanBar label="Buscar facturas parecidas con hasta" options={WINDOW_DAYS} value={windowDays} onChange={setWindowDays}
          unit={(days) => `${days} días de diferencia`} scan={scanDuplicates} />
      )}
    </ControlView>
  );
}
