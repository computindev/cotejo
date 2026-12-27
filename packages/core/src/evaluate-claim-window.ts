import { z } from 'zod';
import {
  CessionEvidenceSchema,
  ControlResultSchema,
  ObligationSchema,
  PriorDecisionSchema,
  SourceSnapshotSchema,
  type CessionEvidence,
  type DocumentType,
  type Obligation,
  type PriorDecision,
  type SourceSnapshot,
} from './types.js';
import {
  CreditNoteAdjustmentSchema,
  type CreditNoteAdjustment,
} from './reconcile-payments.js';

export const DEFAULT_CLAIM_WINDOW_DAYS = 8;
export const DEFAULT_CLAIM_URGENT_THRESHOLD_DAYS = 2;
export const DEFAULT_CLAIM_WINDOW_SNAPSHOT_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24h

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Only Factura Electrónica Afecta (`dte_33`) is subject to the Chilean Ley 19.983 Art. 3
 * 8-day SII claim window. Credit notes (`dte_61`), exempt invoices (`dte_34`), debit notes
 * (`dte_56`), boletas (`dte_39`), and `other` always return `not_applicable`.
 */
const APPLICABLE_CLAIM_WINDOW_DOCUMENT_TYPES: ReadonlySet<DocumentType> = new Set([
  'dte_33',
]);

export const SiiClaimActionTypeSchema = z.enum([
  'claim_content', // RCD — Reclamo al Contenido del Documento
  'claim_partial_delivery', // RFP — Reclamo por Falta Parcial de Mercaderías
  'claim_total_delivery', // RFT — Reclamo por Falta Total de Mercaderías
  'accept_content', // ACD — Aceptación expresa del contenido
  'accept_delivery', // ERM — Otorgamiento de recibo de mercaderías o servicios
]);
export type SiiClaimActionType = z.infer<typeof SiiClaimActionTypeSchema>;

const CLAIM_ACTIONS: ReadonlySet<SiiClaimActionType> = new Set([
  'claim_content',
  'claim_partial_delivery',
  'claim_total_delivery',
]);

const ACCEPTANCE_ACTIONS: ReadonlySet<SiiClaimActionType> = new Set([
  'accept_content',
  'accept_delivery',
]);

export const SiiClaimEventSchema = z.object({
  id: z.string().min(1),
  obligationId: z.string().min(1),
  action: SiiClaimActionTypeSchema,
  /** When the SII claim or acceptance took effect in SII. */
  effectiveAt: z.date(),
  /** When Cotejo recorded this event (bitemporal visibility cut-off). */
  recordedAt: z.date(),
  sourceSnapshotId: z.string().min(1).optional(),
  reason: z.string().optional(),
});
export type SiiClaimEvent = z.infer<typeof SiiClaimEventSchema>;

export const ClaimWindowReasonCodeSchema = z.enum([
  'NON_APPLICABLE_DOCUMENT_TYPE',
  'RCV_SNAPSHOT_MISSING',
  'RCV_SNAPSHOT_INCOMPLETE',
  'RCV_SNAPSHOT_EXPIRED',
  'SII_RECEIPT_TIMESTAMP_MISSING',
  'CREDIT_NOTE_INOPONIBLE_LEY_19983',
  'CLAIM_WINDOW_EXPIRING_URGENT',
  'CLAIMED_WITHIN_8_DAYS',
  'WITHIN_8_DAY_CLAIM_WINDOW',
  'IRREVOCABLY_ACCEPTED_NO_CONFLICT',
]);
export type ClaimWindowReasonCode = z.infer<typeof ClaimWindowReasonCodeSchema>;

export const ClaimWindowControlInputSchema = z.object({
  obligation: ObligationSchema,
  /** Bitemporal cut-off: only facts with recordedAt <= asOfRecordedAt are visible. */
  asOfRecordedAt: z.date(),
  /** Reference time for checking elapsed days and sii_rcv freshness (defaults to asOfRecordedAt). */
  evaluatedAt: z.date().optional(),
  /** SII receipt timestamp ("Fecha Recepción SII" from RCV). */
  siiReceivedAt: z.date().nullable().optional(),
  snapshots: z.array(SourceSnapshotSchema),
  claimEvents: z.array(SiiClaimEventSchema).optional(),
  cessions: z.array(CessionEvidenceSchema).optional(),
  creditNotes: z.array(CreditNoteAdjustmentSchema).optional(),
  priorDecisions: z.array(PriorDecisionSchema).optional(),
  claimWindowDays: z.number().int().positive().optional(),
  urgentThresholdDays: z.number().int().nonnegative().optional(),
  maxSnapshotAgeMs: z.number().int().positive().optional(),
});

export interface ClaimWindowControlInput {
  obligation: Obligation;
  /** Bitemporal cut-off: only facts with recordedAt <= asOfRecordedAt are visible. */
  asOfRecordedAt: Date;
  /** Reference time for checking elapsed days and sii_rcv freshness (defaults to asOfRecordedAt). */
  evaluatedAt?: Date;
  /** SII receipt timestamp ("Fecha Recepción SII" from RCV). */
  siiReceivedAt?: Date | null;
  snapshots: readonly SourceSnapshot[];
  claimEvents?: readonly SiiClaimEvent[];
  cessions?: readonly CessionEvidence[];
  creditNotes?: readonly CreditNoteAdjustment[];
  priorDecisions?: readonly PriorDecision[];
  claimWindowDays?: number;
  urgentThresholdDays?: number;
  maxSnapshotAgeMs?: number;
}

export const ClaimWindowAssessmentSchema = z.object({
  controlKey: z.literal('cl.sii_8day_claim_window'),
  result: ControlResultSchema,
  reasonCode: ClaimWindowReasonCodeSchema,
  summary: z.string().min(1),
  cleanValidUntil: z.date().nullable(),
  siiReceivedAt: z.date().nullable(),
  claimDeadlineAt: z.date().nullable(),
  daysElapsed: z.number().nonnegative().nullable(),
  daysRemaining: z.number().nonnegative().nullable(),
  irrevocablyAccepted: z.boolean(),
  claimedInWindow: z.boolean(),
  isCeded: z.boolean(),
  linkedCreditNoteIds: z.array(z.string()),
  cessionIds: z.array(z.string()),
  claimEventIds: z.array(z.string()),
  snapshotIds: z.array(z.string()),
  evidenceIds: z.array(z.string()),
  invalidatesPriorDecisionIds: z.array(z.string()),
  evaluatedAt: z.date(),
});
export type ClaimWindowAssessment = z.infer<typeof ClaimWindowAssessmentSchema>;

// --- Pure deterministic helpers ---

function uniqueSorted(values: readonly string[]): string[] {
  return Array.from(new Set(values)).sort((a, b) => a.localeCompare(b));
}

function roundDays(ms: number): number {
  return Math.max(0, Math.round((ms / MS_PER_DAY) * 1e6) / 1e6);
}

/**
 * Pure deterministic bitemporal evaluator for Control #4 (`cl.sii_8day_claim_window`):
 * Chilean Ley 19.983 Art. 3 & 9 — 8-Day SII Claim Window, Irrevocable Acceptance,
 * Urgent Expiry Alert, and Post-Cession Credit Note Inoponibilidad Guard.
 *
 * Formal invariants (mirrored in models/claim_window.tla.ts):
 * 1. NoFalseClean: result === 'clean' implies a visible 'complete' sii_rcv snapshot
 *    with validUntil >= evaluatedAt, age <= maxSnapshotAgeMs, non-null siiReceivedAt,
 *    and cleanValidUntil !== null && cleanValidUntil <= snapshot.validUntil.
 * 2. NonApplicableDocumentGuard (BDD Scenario 1.3): dte_61, dte_34, dte_56, dte_39,
 *    and other ALWAYS return 'not_applicable' (never polluting missing_evidence or exception).
 * 3. IrrevocableAcceptanceAfter8Days: Once > 8 calendar days elapse from siiReceivedAt
 *    without a timely SII claim, irrevocablyAccepted === true under Ley 19.983 Art. 3.
 * 4. CreditNoteInoponibleLey19983 (BDD Scenario 2.2): An irrevocably accepted + ceded
 *    dte_33 with any visible linked dte_61 credit note ALWAYS returns 'exception'
 *    (CREDIT_NOTE_INOPONIBLE_LEY_19983) — NEVER 'clean'.
 * 5. UrgentWindowAlert: When 0 <= daysRemaining <= urgentThresholdDays (default 2) and
 *    no timely claim or irrevocable acceptance is recorded, ALWAYS returns 'exception'
 *    (CLAIM_WINDOW_EXPIRING_URGENT).
 * 6. Order-Independence: Output is strictly deterministic under arbitrary permutations of
 *    snapshots, claim events, cessions, credit notes, and prior decisions.
 */
export function evaluateClaimWindowControl(
  input: ClaimWindowControlInput,
): ClaimWindowAssessment {
  const {
    obligation,
    asOfRecordedAt,
    evaluatedAt = asOfRecordedAt,
    siiReceivedAt = null,
    snapshots,
    claimEvents = [],
    cessions = [],
    creditNotes = [],
    priorDecisions = [],
    claimWindowDays = DEFAULT_CLAIM_WINDOW_DAYS,
    urgentThresholdDays = DEFAULT_CLAIM_URGENT_THRESHOLD_DAYS,
    maxSnapshotAgeMs = DEFAULT_CLAIM_WINDOW_SNAPSHOT_MAX_AGE_MS,
  } = input;

  // 1. Non-applicable document guard (BDD Scenario 1.3)
  if (!APPLICABLE_CLAIM_WINDOW_DOCUMENT_TYPES.has(obligation.documentType)) {
    return {
      controlKey: 'cl.sii_8day_claim_window',
      result: 'not_applicable',
      reasonCode: 'NON_APPLICABLE_DOCUMENT_TYPE',
      summary: `Document type ${obligation.documentType} is not subject to the Ley 19.983 8-day SII claim window.`,
      cleanValidUntil: null,
      siiReceivedAt: null,
      claimDeadlineAt: null,
      daysElapsed: null,
      daysRemaining: null,
      irrevocablyAccepted: false,
      claimedInWindow: false,
      isCeded: false,
      linkedCreditNoteIds: [],
      cessionIds: [],
      claimEventIds: [],
      snapshotIds: [],
      evidenceIds: [],
      invalidatesPriorDecisionIds: [],
      evaluatedAt,
    };
  }

  const asOfMs = asOfRecordedAt.getTime();
  const evalMs = evaluatedAt.getTime();

  // 2. Bitemporal filtering + deterministic ordering
  const visibleRcvSnapshots = snapshots
    .filter((s) => s.source === 'sii_rcv' && s.recordedAt.getTime() <= asOfMs)
    .sort((a, b) => {
      const recDiff = b.recordedAt.getTime() - a.recordedAt.getTime();
      if (recDiff !== 0) return recDiff;
      const validDiff = b.validUntil.getTime() - a.validUntil.getTime();
      if (validDiff !== 0) return validDiff;
      return a.id.localeCompare(b.id);
    });

  const latestSnapshot = visibleRcvSnapshots[0];

  const visibleClaimEvents = claimEvents
    .filter(
      (ev) =>
        ev.obligationId === obligation.id && ev.recordedAt.getTime() <= asOfMs,
    )
    .sort((a, b) => {
      const effDiff = a.effectiveAt.getTime() - b.effectiveAt.getTime();
      if (effDiff !== 0) return effDiff;
      const recDiff = a.recordedAt.getTime() - b.recordedAt.getTime();
      if (recDiff !== 0) return recDiff;
      return a.id.localeCompare(b.id);
    });

  const visibleCessions = cessions
    .filter(
      (c) =>
        c.obligationId === obligation.id && c.recordedAt.getTime() <= asOfMs,
    )
    .sort((a, b) => {
      const recDiff = a.recordedAt.getTime() - b.recordedAt.getTime();
      return recDiff !== 0 ? recDiff : a.id.localeCompare(b.id);
    });

  const visibleCreditNotes = creditNotes
    .filter(
      (cn) =>
        cn.obligationId === obligation.id && cn.recordedAt.getTime() <= asOfMs,
    )
    .sort((a, b) => {
      const recDiff = a.recordedAt.getTime() - b.recordedAt.getTime();
      return recDiff !== 0 ? recDiff : a.id.localeCompare(b.id);
    });

  const invalidatableDecisionIds = uniqueSorted(
    priorDecisions
      .filter(
        (d) =>
          d.status === 'active' &&
          d.action === 'approve_for_payment' &&
          d.recordedAt.getTime() <= asOfMs,
      )
      .map((d) => d.id),
  );

  const cessionIds = uniqueSorted(visibleCessions.map((c) => c.id));
  const linkedCreditNoteIds = uniqueSorted(visibleCreditNotes.map((cn) => cn.id));
  const claimEventIds = uniqueSorted(visibleClaimEvents.map((ev) => ev.id));
  const isCeded = visibleCessions.length > 0;

  // 3. Statutory 8-day window calculation & SII claim/acceptance resolution
  const claimDeadlineAt = siiReceivedAt
    ? new Date(siiReceivedAt.getTime() + claimWindowDays * MS_PER_DAY)
    : null;
  const claimDeadlineMs = claimDeadlineAt ? claimDeadlineAt.getTime() : null;

  const daysElapsed = siiReceivedAt
    ? roundDays(evalMs - siiReceivedAt.getTime())
    : null;
  const daysRemaining =
    claimDeadlineMs !== null ? roundDays(claimDeadlineMs - evalMs) : null;

  // Resolve chronological SII claim vs explicit acceptance (effective on or before evalMs)
  const effectiveEvents = visibleClaimEvents.filter(
    (ev) => ev.effectiveAt.getTime() <= evalMs,
  );

  const firstExplicitAcceptance = effectiveEvents.find((ev) =>
    ACCEPTANCE_ACTIONS.has(ev.action),
  );
  const firstTimelyClaim =
    claimDeadlineMs !== null
      ? effectiveEvents.find(
          (ev) =>
            CLAIM_ACTIONS.has(ev.action) &&
            ev.effectiveAt.getTime() <= claimDeadlineMs,
        )
      : undefined;

  let claimedInWindow = false;
  let explicitlyAccepted = false;

  if (firstTimelyClaim && firstExplicitAcceptance) {
    if (
      firstTimelyClaim.effectiveAt.getTime() <=
      firstExplicitAcceptance.effectiveAt.getTime()
    ) {
      claimedInWindow = true;
    } else {
      explicitlyAccepted = true;
    }
  } else if (firstTimelyClaim) {
    claimedInWindow = true;
  } else if (firstExplicitAcceptance) {
    explicitlyAccepted = true;
  }

  const deadlineElapsedWithoutClaim =
    claimDeadlineMs !== null && evalMs > claimDeadlineMs && !claimedInWindow;

  const irrevocablyAccepted =
    !claimedInWindow && (explicitlyAccepted || deadlineElapsedWithoutClaim);

  const baseSnapshotIds = uniqueSorted([
    ...(latestSnapshot ? [latestSnapshot.id] : []),
    ...visibleClaimEvents
      .map((ev) => ev.sourceSnapshotId)
      .filter((id): id is string => Boolean(id)),
    ...visibleCessions.map((c) => c.sourceSnapshotId),
    ...visibleCreditNotes
      .map((cn) => cn.sourceSnapshotId)
      .filter((id): id is string => Boolean(id)),
  ]);

  // 4. Ley 19.983 Art. 3 & 9 guard: Irrevocable acceptance + RPETC cession + linked DTE 61
  //    ALWAYS raises 'exception' (never masked by a stale snapshot, never 'clean').
  if (irrevocablyAccepted && isCeded && linkedCreditNoteIds.length > 0) {
    const evidenceIds = uniqueSorted([
      ...cessionIds,
      ...linkedCreditNoteIds,
      ...(firstExplicitAcceptance ? [firstExplicitAcceptance.id] : []),
    ]);
    return {
      controlKey: 'cl.sii_8day_claim_window',
      result: 'exception',
      reasonCode: 'CREDIT_NOTE_INOPONIBLE_LEY_19983',
      summary: `Invoice folio ${obligation.folio} is irrevocably accepted and ceded in RPETC [${cessionIds.join(', ')}] with linked DTE 61 credit note(s) [${linkedCreditNoteIds.join(', ')}]; credit note may be inoponible to the cessionaire under Ley 19.983 Art. 3 & 9.`,
      cleanValidUntil: null,
      siiReceivedAt,
      claimDeadlineAt,
      daysElapsed,
      daysRemaining,
      irrevocablyAccepted: true,
      claimedInWindow: false,
      isCeded: true,
      linkedCreditNoteIds,
      cessionIds,
      claimEventIds,
      snapshotIds: baseSnapshotIds,
      evidenceIds,
      invalidatesPriorDecisionIds: invalidatableDecisionIds,
      evaluatedAt,
    };
  }

  // 5. Urgent window alert: 0 <= daysRemaining <= urgentThresholdDays (default 2)
  //    without timely claim or acceptance recorded yet -> exception so finance teams act
  //    before statutory objection rights expire.
  if (
    siiReceivedAt !== null &&
    daysRemaining !== null &&
    !claimedInWindow &&
    !irrevocablyAccepted &&
    daysRemaining >= 0 &&
    daysRemaining <= urgentThresholdDays
  ) {
    return {
      controlKey: 'cl.sii_8day_claim_window',
      result: 'exception',
      reasonCode: 'CLAIM_WINDOW_EXPIRING_URGENT',
      summary: `SII 8-day claim window for invoice folio ${obligation.folio} expires in ${daysRemaining} day(s) (deadline ${claimDeadlineAt!.toISOString()}) with no SII claim or acceptance recorded.`,
      cleanValidUntil: null,
      siiReceivedAt,
      claimDeadlineAt,
      daysElapsed,
      daysRemaining,
      irrevocablyAccepted: false,
      claimedInWindow: false,
      isCeded,
      linkedCreditNoteIds,
      cessionIds,
      claimEventIds,
      snapshotIds: baseSnapshotIds,
      evidenceIds: uniqueSorted([...claimEventIds, ...cessionIds, ...linkedCreditNoteIds]),
      invalidatesPriorDecisionIds: invalidatableDecisionIds,
      evaluatedAt,
    };
  }

  // 6. SII RCV snapshot coverage & freshness checks (No False Clean invariant)
  if (!latestSnapshot) {
    return {
      controlKey: 'cl.sii_8day_claim_window',
      result: 'missing_evidence',
      reasonCode: 'RCV_SNAPSHOT_MISSING',
      summary: 'No SII RCV snapshot has been recorded as of evaluation time.',
      cleanValidUntil: null,
      siiReceivedAt,
      claimDeadlineAt,
      daysElapsed,
      daysRemaining,
      irrevocablyAccepted,
      claimedInWindow,
      isCeded,
      linkedCreditNoteIds,
      cessionIds,
      claimEventIds,
      snapshotIds: baseSnapshotIds,
      evidenceIds: claimEventIds,
      invalidatesPriorDecisionIds: [],
      evaluatedAt,
    };
  }

  if (latestSnapshot.status !== 'complete') {
    return {
      controlKey: 'cl.sii_8day_claim_window',
      result: 'missing_evidence',
      reasonCode: 'RCV_SNAPSHOT_INCOMPLETE',
      summary: `Latest SII RCV snapshot (${latestSnapshot.id}) has status '${latestSnapshot.status}'.`,
      cleanValidUntil: null,
      siiReceivedAt,
      claimDeadlineAt,
      daysElapsed,
      daysRemaining,
      irrevocablyAccepted,
      claimedInWindow,
      isCeded,
      linkedCreditNoteIds,
      cessionIds,
      claimEventIds,
      snapshotIds: baseSnapshotIds,
      evidenceIds: claimEventIds,
      invalidatesPriorDecisionIds: [],
      evaluatedAt,
    };
  }

  const snapshotAgeMs = evalMs - latestSnapshot.recordedAt.getTime();
  const isWithinValidityWindow = latestSnapshot.validUntil.getTime() >= evalMs;
  const isWithinMaxAge = snapshotAgeMs >= 0 && snapshotAgeMs <= maxSnapshotAgeMs;

  if (!isWithinValidityWindow || !isWithinMaxAge) {
    return {
      controlKey: 'cl.sii_8day_claim_window',
      result: 'missing_evidence',
      reasonCode: 'RCV_SNAPSHOT_EXPIRED',
      summary: `Latest SII RCV snapshot (${latestSnapshot.id}) is stale or expired at evaluation time.`,
      cleanValidUntil: null,
      siiReceivedAt,
      claimDeadlineAt,
      daysElapsed,
      daysRemaining,
      irrevocablyAccepted,
      claimedInWindow,
      isCeded,
      linkedCreditNoteIds,
      cessionIds,
      claimEventIds,
      snapshotIds: baseSnapshotIds,
      evidenceIds: claimEventIds,
      invalidatesPriorDecisionIds: [],
      evaluatedAt,
    };
  }

  if (!siiReceivedAt || !claimDeadlineAt) {
    return {
      controlKey: 'cl.sii_8day_claim_window',
      result: 'missing_evidence',
      reasonCode: 'SII_RECEIPT_TIMESTAMP_MISSING',
      summary: `SII receipt timestamp (siiReceivedAt) is missing for invoice folio ${obligation.folio}; cannot compute 8-day Ley 19.983 claim window.`,
      cleanValidUntil: null,
      siiReceivedAt: null,
      claimDeadlineAt: null,
      daysElapsed: null,
      daysRemaining: null,
      irrevocablyAccepted,
      claimedInWindow: false,
      isCeded,
      linkedCreditNoteIds,
      cessionIds,
      claimEventIds,
      snapshotIds: baseSnapshotIds,
      evidenceIds: claimEventIds,
      invalidatesPriorDecisionIds: [],
      evaluatedAt,
    };
  }

  // 7. Clean verdicts backed by complete, fresh sii_rcv snapshot + known siiReceivedAt
  const snapshotCeilingMs = Math.min(
    latestSnapshot.validUntil.getTime(),
    latestSnapshot.recordedAt.getTime() + maxSnapshotAgeMs,
    evalMs + maxSnapshotAgeMs,
  );

  if (claimedInWindow) {
    const cleanValidUntil = new Date(snapshotCeilingMs);
    return {
      controlKey: 'cl.sii_8day_claim_window',
      result: 'clean',
      reasonCode: 'CLAIMED_WITHIN_8_DAYS',
      summary: `Timely SII claim (${firstTimelyClaim!.action}, event ${firstTimelyClaim!.id}) filed within the ${claimWindowDays}-day statutory window; verified against complete RCV snapshot ${latestSnapshot.id}.`,
      cleanValidUntil,
      siiReceivedAt,
      claimDeadlineAt,
      daysElapsed,
      daysRemaining,
      irrevocablyAccepted: false,
      claimedInWindow: true,
      isCeded,
      linkedCreditNoteIds,
      cessionIds,
      claimEventIds,
      snapshotIds: baseSnapshotIds,
      evidenceIds: uniqueSorted([firstTimelyClaim!.id, ...claimEventIds]),
      invalidatesPriorDecisionIds: [],
      evaluatedAt,
    };
  }

  if (irrevocablyAccepted) {
    const cleanValidUntil = new Date(snapshotCeilingMs);
    const acceptanceCause = explicitlyAccepted
      ? `explicit acceptance (${firstExplicitAcceptance!.action})`
      : `elapsed > ${claimWindowDays} calendar days without SII claim`;
    return {
      controlKey: 'cl.sii_8day_claim_window',
      result: 'clean',
      reasonCode: 'IRREVOCABLY_ACCEPTED_NO_CONFLICT',
      summary: `Invoice folio ${obligation.folio} is irrevocably accepted (${acceptanceCause}) with no post-cession credit note conflict; verified against complete RCV snapshot ${latestSnapshot.id}.`,
      cleanValidUntil,
      siiReceivedAt,
      claimDeadlineAt,
      daysElapsed,
      daysRemaining,
      irrevocablyAccepted: true,
      claimedInWindow: false,
      isCeded,
      linkedCreditNoteIds,
      cessionIds,
      claimEventIds,
      snapshotIds: baseSnapshotIds,
      evidenceIds: uniqueSorted([...claimEventIds, ...cessionIds, ...linkedCreditNoteIds]),
      invalidatesPriorDecisionIds: [],
      evaluatedAt,
    };
  }

  // Safe within 8-day window (daysRemaining > urgentThresholdDays)
  // Cap cleanValidUntil at urgent-window entry so a clean assessment NEVER
  // remains valid once the obligation enters the urgent threshold window.
  const urgentWindowEntryMs =
    claimDeadlineAt.getTime() - urgentThresholdDays * MS_PER_DAY;
  const cleanValidUntil = new Date(
    Math.min(snapshotCeilingMs, claimDeadlineAt.getTime(), urgentWindowEntryMs),
  );
  return {
    controlKey: 'cl.sii_8day_claim_window',
    result: 'clean',
    reasonCode: 'WITHIN_8_DAY_CLAIM_WINDOW',
    summary: `Invoice folio ${obligation.folio} is within the safe SII ${claimWindowDays}-day claim window (${daysRemaining} day(s) remaining until ${claimDeadlineAt.toISOString()}); verified against complete RCV snapshot ${latestSnapshot.id}.`,
    cleanValidUntil,
    siiReceivedAt,
    claimDeadlineAt,
    daysElapsed,
    daysRemaining,
    irrevocablyAccepted: false,
    claimedInWindow: false,
    isCeded,
    linkedCreditNoteIds,
    cessionIds,
    claimEventIds,
    snapshotIds: baseSnapshotIds,
    evidenceIds: uniqueSorted([...claimEventIds, ...cessionIds, ...linkedCreditNoteIds]),
    invalidatesPriorDecisionIds: [],
    evaluatedAt,
  };
}
