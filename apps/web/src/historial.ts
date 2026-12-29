import { z } from 'zod';
import type { AuditPack, DecisionAction } from './api';
import { ACTION_COPY, formatClp, formatDay } from './copy-es';
import {
  CESSION_REASONS, CLAIM_REASONS, DUPLICATE_REASONS, RECONCILIATION_REASONS,
  currentReason, describeReason, type Reason, type Tone,
} from './controles/reasons';

const CONTROLS = [
  { key: 'cl.sii.rpetc_cession', label: 'Cesiones', reasons: CESSION_REASONS },
  { key: 'cl.bank.reconciliation', label: 'Conciliación', reasons: RECONCILIATION_REASONS },
  { key: 'cl.duplicate_obligation', label: 'Duplicados', reasons: DUPLICATE_REASONS },
  { key: 'cl.sii_8day_claim_window', label: 'Plazo de reclamo', reasons: CLAIM_REASONS },
] as const;
const CESSION = CONTROLS[0].key;

const CessionPayload = z.object({ cessionaireName: z.string().nullish(), cessionaireRut: z.string().nullish() });
const PaymentPayload = z.object({ amountClp: z.number(), postedAt: z.string(), description: z.string().nullish(), txId: z.string().nullish() });

export interface HistoryEntry {
  id: string;
  at: string;
  tone: Tone | 'person';
  title: string;
  detail: string;
  /** The same answer again, without anything changing in between. */
  repeats: number;
}

export interface ControlState {
  key: string;
  label: string;
  reason: Reason;
}

/** The last recorded answer of each control. A clean one stops counting once its files expire. */
export function recordedState(pack: AuditPack, now: number): ControlState[] {
  return CONTROLS.map(({ key, label, reasons }) => {
    const last = pack.assessments.filter((a) => a.controlKey === key).at(-1) ?? null;
    // A cession on file outweighs an earlier answer that had not seen it.
    const ceded = key === CESSION && last?.result !== 'exception' && pack.evidence.some((e) => e.kind === 'sii_rpetc_cession');
    return { key, label, reason: describeReason(reasons, ceded ? 'CESSION_EVIDENCE_UNASSESSED' : currentReason(last, now)) };
  });
}

function describeCheck(assessment: AuditPack['assessments'][number]) {
  const control = CONTROLS.find(({ key }) => key === assessment.controlKey);
  return { label: control?.label ?? 'Otra revisión', reason: describeReason(control?.reasons ?? {}, assessment.reasonCode) };
}

function describeEvidence(evidence: AuditPack['evidence'][number]): Pick<HistoryEntry, 'tone' | 'title' | 'detail'> {
  if (evidence.kind === 'sii_rpetc_cession') {
    const { data } = CessionPayload.safeParse(evidence.payload);
    const to = [data?.cessionaireName, data?.cessionaireRut].filter(Boolean).join(' · ');
    return { tone: 'conflict', title: 'El SII muestra una cesión', detail: to ? `La recibió ${to}.` : 'El archivo no dice quién la recibió.' };
  }
  const { data } = PaymentPayload.safeParse(evidence.payload);
  if (evidence.kind !== 'bank_tx' || !data) return { tone: 'none', title: 'Se guardó otro antecedente', detail: 'Está completo en la copia firmada.' };
  return {
    tone: 'none',
    title: `La cartola muestra un pago de ${formatClp(data.amountClp)}`,
    detail: `${formatDay(data.postedAt.slice(0, 10))}${data.description ? ` · ${data.description}` : ''}`,
  };
}

/** Everything recorded about one invoice, newest first. */
export function buildHistory(pack: AuditPack): HistoryEntry[] {
  const entries: HistoryEntry[] = [];

  const lastByControl = new Map<string, { code: string; entry: HistoryEntry }>();
  for (const assessment of pack.assessments) {
    const last = lastByControl.get(assessment.controlKey);
    if (last?.code === assessment.reasonCode) {
      last.entry.repeats += 1;
      continue;
    }
    const { label, reason } = describeCheck(assessment);
    const entry = { id: assessment.id, at: assessment.recordedAt, tone: reason.tone, title: `${label}: ${reason.label}`, detail: reason.explain, repeats: 0 };
    lastByControl.set(assessment.controlKey, { code: assessment.reasonCode, entry });
    entries.push(entry);
  }

  // Every new check saves the payments it read again.
  const seen = new Set<string>();
  for (const evidence of pack.evidence) {
    const text = describeEvidence(evidence);
    const payment = evidence.kind === 'bank_tx' ? PaymentPayload.safeParse(evidence.payload).data?.txId : null;
    const same = payment ?? `${evidence.kind} ${evidence.sourceSnapshotId} ${text.title} ${text.detail}`;
    if (seen.has(same)) continue;
    seen.add(same);
    entries.push({ id: evidence.id, at: evidence.recordedAt, repeats: 0, ...text });
  }

  for (const decision of pack.decisions) {
    const action = ACTION_COPY[decision.action as DecisionAction] ?? 'Otra decisión';
    entries.push({ id: decision.id, at: decision.recordedAt, tone: 'person', title: `${decision.actorId} decidió: ${action.toLowerCase()}`, detail: decision.rationale, repeats: 0 });
    for (const event of decision.events) {
      if (event.status === 'active') continue;
      const cause = pack.assessments.find(({ id }) => id === event.causedByAssessmentId);
      const found = cause && describeCheck(cause);
      entries.push({
        id: event.id,
        at: event.recordedAt,
        tone: 'review',
        title: `Quedó sin efecto: ${action.toLowerCase()}`,
        detail: found ? `Cambió ${found.label}: ${found.reason.label}.` : 'Cambió la información de la factura. Hay que decidir otra vez.',
        repeats: 0,
      });
    }
  }
  return entries.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}
