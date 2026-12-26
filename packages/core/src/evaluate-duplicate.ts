import { z } from 'zod';
import {
  ControlResultSchema,
  DocumentTypeSchema,
  ObligationSchema,
  PriorDecisionSchema,
  SourceSnapshotSchema,
  type DocumentType,
  type Obligation,
  type PriorDecision,
  type SourceSnapshot,
} from './types.js';
import {
  CreditNoteAdjustmentSchema,
  type CreditNoteAdjustment,
} from './reconcile-payments.js';

export const DEFAULT_RCV_SNAPSHOT_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24h
export const DEFAULT_ECONOMIC_DUPLICATE_WINDOW_DAYS = 7;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Credit notes (`dte_61`) are adjustment/annulment documents rather than supplier
 * invoices and are excluded from supplier invoice duplicate control by default.
 */
const NON_INVOICE_DOCUMENT_TYPES: ReadonlySet<DocumentType> = new Set(['dte_61']);

export const DuplicateReasonCodeSchema = z.enum([
  'NON_INVOICE_DOCUMENT_TYPE',
  'RCV_SNAPSHOT_MISSING',
  'RCV_SNAPSHOT_INCOMPLETE',
  'RCV_SNAPSHOT_EXPIRED',
  'DOCUMENTARY_AMOUNT_MISMATCH',
  'ECONOMIC_DUPLICATE_CANDIDATE',
  'IDEMPOTENT_REINGESTION_CLEAN',
  'REINVOICED_AFTER_CREDIT_NOTE_ANNULMENT',
  'NO_DUPLICATE_DETECTED',
]);
export type DuplicateReasonCode = z.infer<typeof DuplicateReasonCodeSchema>;

export const PeerObligationSummarySchema = z.object({
  id: z.string().min(1),
  issuerRut: z.string().min(1),
  documentType: DocumentTypeSchema,
  folio: z.string().min(1),
  amountClp: z.number().int().nonnegative(),
  issuedAt: z.date(),
  effectiveAt: z.date().optional(),
  recordedAt: z.date(),
  /** Optional explicit full-annulment metadata when pre-resolved on the peer summary. */
  annulledByCreditNoteId: z.string().min(1).nullable().optional(),
  annulledAt: z.date().nullable().optional(),
  annulledRecordedAt: z.date().nullable().optional(),
  sourceSnapshotId: z.string().min(1).optional(),
});
export type PeerObligationSummary = z.infer<typeof PeerObligationSummarySchema>;

export const IngestionOccurrenceSchema = z.object({
  id: z.string().min(1),
  obligationId: z.string().min(1).optional(),
  issuerRut: z.string().min(1),
  documentType: DocumentTypeSchema,
  folio: z.string().min(1),
  amountClp: z.number().int().nonnegative(),
  sourceSnapshotId: z.string().min(1).optional(),
  contentDigest: z.string().min(1).optional(),
  recordedAt: z.date(),
});
export type IngestionOccurrence = z.infer<typeof IngestionOccurrenceSchema>;

export const DuplicateControlInputSchema = z.object({
  obligation: ObligationSchema,
  /** Bitemporal cut-off: only facts with recordedAt <= asOfRecordedAt are visible. */
  asOfRecordedAt: z.date(),
  /** Reference time for checking sii_rcv snapshot freshness (defaults to asOfRecordedAt). */
  evaluatedAt: z.date().optional(),
  snapshots: z.array(SourceSnapshotSchema),
  peerObligations: z.array(PeerObligationSummarySchema).optional(),
  ingestions: z.array(IngestionOccurrenceSchema).optional(),
  creditNotes: z.array(CreditNoteAdjustmentSchema).optional(),
  priorDecisions: z.array(PriorDecisionSchema).optional(),
  windowDays: z.number().int().nonnegative().optional(),
  maxSnapshotAgeMs: z.number().int().positive().optional(),
  includeNonInvoiceDocuments: z.boolean().optional(),
});

export interface DuplicateControlInput {
  obligation: Obligation;
  /** Bitemporal cut-off: only facts with recordedAt <= asOfRecordedAt are visible. */
  asOfRecordedAt: Date;
  /** Reference time for checking sii_rcv snapshot freshness (defaults to asOfRecordedAt). */
  evaluatedAt?: Date;
  snapshots: readonly SourceSnapshot[];
  peerObligations?: readonly PeerObligationSummary[];
  ingestions?: readonly IngestionOccurrence[];
  creditNotes?: readonly CreditNoteAdjustment[];
  priorDecisions?: readonly PriorDecision[];
  windowDays?: number;
  maxSnapshotAgeMs?: number;
  includeNonInvoiceDocuments?: boolean;
}

export const DuplicateAssessmentSchema = z.object({
  controlKey: z.literal('cl.duplicate_obligation'),
  result: ControlResultSchema,
  reasonCode: DuplicateReasonCodeSchema,
  summary: z.string().min(1),
  cleanValidUntil: z.date().nullable(),
  matchedPeerObligationIds: z.array(z.string()),
  dayDelta: z.number().nonnegative().nullable(),
  annulledPeerObligationIds: z.array(z.string()),
  annullingCreditNoteIds: z.array(z.string()),
  ingestionOccurrenceIds: z.array(z.string()),
  conflictingIngestionIds: z.array(z.string()),
  snapshotIds: z.array(z.string()),
  evidenceIds: z.array(z.string()),
  invalidatesPriorDecisionIds: z.array(z.string()),
  evaluatedAt: z.date(),
});
export type DuplicateAssessment = z.infer<typeof DuplicateAssessmentSchema>;

export const EconomicDuplicatePairSchema = z.object({
  obligationIdA: z.string().min(1),
  obligationIdB: z.string().min(1),
  normalizedIssuerRut: z.string().min(1),
  amountClp: z.number().int().nonnegative(),
  folioA: z.string().min(1),
  folioB: z.string().min(1),
  dayDelta: z.number().nonnegative(),
  reasonCode: z.literal('ECONOMIC_DUPLICATE_CANDIDATE'),
});
export type EconomicDuplicatePair = z.infer<typeof EconomicDuplicatePairSchema>;

export const DocumentaryConflictPairSchema = z.object({
  obligationIdA: z.string().min(1),
  obligationIdB: z.string().min(1),
  normalizedIssuerRut: z.string().min(1),
  documentType: DocumentTypeSchema,
  normalizedFolio: z.string().min(1),
  amountClpA: z.number().int().nonnegative(),
  amountClpB: z.number().int().nonnegative(),
  reasonCode: z.literal('DOCUMENTARY_AMOUNT_MISMATCH'),
});
export type DocumentaryConflictPair = z.infer<typeof DocumentaryConflictPairSchema>;

export const AnnulledReinvoicePairSchema = z.object({
  earlierObligationId: z.string().min(1),
  reissuedObligationId: z.string().min(1),
  normalizedIssuerRut: z.string().min(1),
  amountClp: z.number().int().nonnegative(),
  dayDelta: z.number().nonnegative(),
  annullingCreditNoteIds: z.array(z.string().min(1)),
  reasonCode: z.literal('REINVOICED_AFTER_CREDIT_NOTE_ANNULMENT'),
});
export type AnnulledReinvoicePair = z.infer<typeof AnnulledReinvoicePairSchema>;

export const ScanEconomicDuplicatesOptionsSchema = z.object({
  asOfRecordedAt: z.date(),
  evaluatedAt: z.date().optional(),
  windowDays: z.number().int().nonnegative().optional(),
  creditNotes: z.array(CreditNoteAdjustmentSchema).optional(),
  includeNonInvoiceDocuments: z.boolean().optional(),
});

export interface ScanEconomicDuplicatesOptions {
  asOfRecordedAt: Date;
  evaluatedAt?: Date;
  windowDays?: number;
  creditNotes?: readonly CreditNoteAdjustment[];
  includeNonInvoiceDocuments?: boolean;
}

export const EconomicDuplicateScanResultSchema = z.object({
  scannedCount: z.number().int().nonnegative(),
  windowDays: z.number().int().nonnegative(),
  economicDuplicates: z.array(EconomicDuplicatePairSchema),
  documentaryConflicts: z.array(DocumentaryConflictPairSchema),
  annulledReinvoices: z.array(AnnulledReinvoicePairSchema),
  flaggedObligationIds: z.array(z.string()),
  evaluatedAt: z.date(),
});
export type EconomicDuplicateScanResult = z.infer<typeof EconomicDuplicateScanResultSchema>;

// --- Pure internal normalization & deterministic ordering helpers ---

/**
 * Normalizes a Chilean RUT (`76.086.428-5`, `76086428-5`, `0760864285`) to canonical
 * `<digits>-<DV>` form. Falls back to trimmed uppercase identifier for non-RUT test or
 * foreign issuer codes (e.g. `E1`).
 */
function normalizeIssuerRut(raw: string): string {
  const trimmed = raw.trim().toUpperCase();
  if (/^\d[\d.\s]*-?[\dK]$/.test(trimmed)) {
    const cleaned = trimmed.replace(/[^0-9K]/g, '');
    if (cleaned.length >= 2) {
      const body = cleaned.slice(0, -1).replace(/^0+/, '') || '0';
      const dv = cleaned.slice(-1);
      if (/^\d{1,9}$/.test(body) && /^[0-9K]$/.test(dv)) {
        return `${body}-${dv}`;
      }
    }
  }
  return trimmed.replace(/\s+/g, '');
}

function normalizeFolio(raw: string): string {
  const trimmed = raw.trim().replace(/^0+/, '');
  return (trimmed.length > 0 ? trimmed : '0').toUpperCase();
}

function uniqueSorted(values: readonly string[]): string[] {
  return Array.from(new Set(values)).sort((a, b) => a.localeCompare(b));
}

function computeDayDelta(dateA: Date, dateB: Date): number {
  const deltaMs = Math.abs(dateA.getTime() - dateB.getTime());
  return Math.round((deltaMs / MS_PER_DAY) * 1e6) / 1e6;
}

interface AnnulmentCheckResult {
  isFullyAnnulledPrior: boolean;
  creditNoteIds: string[];
}

/**
 * Checks whether `earlier` was fully reversed by linked Credit Note(s) (`dte_61`)
 * on or before `later.issuedAt`, considering only facts visible at `asOfMs`.
 */
function checkFullAnnulmentBeforeReissue(
  earlier: Pick<
    PeerObligationSummary,
    'id' | 'amountClp' | 'issuedAt' | 'annulledByCreditNoteId' | 'annulledAt' | 'annulledRecordedAt'
  >,
  laterIssuedAtMs: number,
  asOfMs: number,
  visibleCreditNotesByObligation: ReadonlyMap<string, readonly CreditNoteAdjustment[]>,
): AnnulmentCheckResult {
  // Path A: Pre-resolved full annulment metadata on the peer summary
  if (earlier.annulledByCreditNoteId && earlier.annulledAt) {
    const annulledRecordedMs = (
      earlier.annulledRecordedAt ?? earlier.annulledAt
    ).getTime();
    if (
      annulledRecordedMs <= asOfMs &&
      earlier.annulledAt.getTime() <= laterIssuedAtMs
    ) {
      return {
        isFullyAnnulledPrior: true,
        creditNoteIds: [earlier.annulledByCreditNoteId],
      };
    }
  }

  // Path B: Linked Credit Note adjustments recorded as of `asOfMs`
  const linkedCreditNotes = visibleCreditNotesByObligation.get(earlier.id) ?? [];
  if (linkedCreditNotes.length === 0) {
    return { isFullyAnnulledPrior: false, creditNoteIds: [] };
  }

  const priorCreditNotes = linkedCreditNotes.filter(
    (cn) =>
      cn.issuedAt.getTime() <= laterIssuedAtMs &&
      cn.effectiveAt.getTime() <= laterIssuedAtMs,
  );
  if (priorCreditNotes.length === 0) {
    return { isFullyAnnulledPrior: false, creditNoteIds: [] };
  }

  const totalAnnulledClp = priorCreditNotes.reduce((sum, cn) => sum + cn.amountClp, 0);
  if (totalAnnulledClp > 0 && totalAnnulledClp >= earlier.amountClp) {
    return {
      isFullyAnnulledPrior: true,
      creditNoteIds: uniqueSorted(priorCreditNotes.map((cn) => cn.id)),
    };
  }

  return { isFullyAnnulledPrior: false, creditNoteIds: [] };
}

/**
 * Pure deterministic bitemporal evaluator for Control #3 (`cl.duplicate_obligation`):
 * Documentary vs. Economic Duplicate Detection, Idempotent Re-ingestion, and
 * Credit Note Offset Guard.
 *
 * Formal invariants (mirrored in models/economic_duplicate.tla.ts):
 * 1. NoFalseClean: result === 'clean' implies a visible 'complete' sii_rcv snapshot
 *    with validUntil >= evaluatedAt, age <= maxSnapshotAgeMs, and cleanValidUntil !== null.
 * 2. IdempotentReingestionIsClean: Re-ingesting the exact same documentary key
 *    (issuerRut, documentType, folio) with the same amount records occurrences without
 *    raising a false duplicate exception ('clean' when sii_rcv coverage is complete & fresh).
 * 3. DocumentaryAmountConflictIsException: Same documentary key ingested with a different
 *    amount ALWAYS raises 'exception' (DOCUMENTARY_AMOUNT_MISMATCH).
 * 4. EconomicDuplicateNeverClean: A distinct folio from the same normalized issuerRut with
 *    identical amount within windowDays ALWAYS raises 'exception'
 *    (ECONOMIC_DUPLICATE_CANDIDATE) unless the earlier invoice was fully reversed by a
 *    linked dte_61 credit note prior to re-issuance.
 * 5. Order-Independence: Output is strictly deterministic under arbitrary permutations of
 *    peer obligations, ingestion occurrences, credit notes, and snapshots.
 */
export function evaluateDuplicateControl(
  input: DuplicateControlInput,
): DuplicateAssessment {
  const {
    obligation,
    asOfRecordedAt,
    evaluatedAt = asOfRecordedAt,
    snapshots,
    peerObligations = [],
    ingestions = [],
    creditNotes = [],
    priorDecisions = [],
    windowDays = DEFAULT_ECONOMIC_DUPLICATE_WINDOW_DAYS,
    maxSnapshotAgeMs = DEFAULT_RCV_SNAPSHOT_MAX_AGE_MS,
    includeNonInvoiceDocuments = false,
  } = input;

  // 1. Non-invoice document types (e.g. DTE 61 Credit Note) -> not_applicable
  if (!includeNonInvoiceDocuments && NON_INVOICE_DOCUMENT_TYPES.has(obligation.documentType)) {
    return {
      controlKey: 'cl.duplicate_obligation',
      result: 'not_applicable',
      reasonCode: 'NON_INVOICE_DOCUMENT_TYPE',
      summary: `Document type ${obligation.documentType} is excluded from supplier invoice duplicate control.`,
      cleanValidUntil: null,
      matchedPeerObligationIds: [],
      dayDelta: null,
      annulledPeerObligationIds: [],
      annullingCreditNoteIds: [],
      ingestionOccurrenceIds: [],
      conflictingIngestionIds: [],
      snapshotIds: [],
      evidenceIds: [],
      invalidatesPriorDecisionIds: [],
      evaluatedAt,
    };
  }

  const asOfMs = asOfRecordedAt.getTime();
  const evalMs = evaluatedAt.getTime();
  const obligationRut = normalizeIssuerRut(obligation.issuerRut);
  const obligationFolio = normalizeFolio(obligation.folio);
  const windowMs = windowDays * MS_PER_DAY;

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

  const visibleIngestions = ingestions
    .filter((ing) => ing.recordedAt.getTime() <= asOfMs)
    .filter((ing) => {
      const sameDocKey =
        normalizeIssuerRut(ing.issuerRut) === obligationRut &&
        ing.documentType === obligation.documentType &&
        normalizeFolio(ing.folio) === obligationFolio;
      return sameDocKey || ing.obligationId === obligation.id;
    })
    .sort((a, b) => {
      const recDiff = a.recordedAt.getTime() - b.recordedAt.getTime();
      return recDiff !== 0 ? recDiff : a.id.localeCompare(b.id);
    });

  const visiblePeers = peerObligations
    .filter((p) => p.id !== obligation.id && p.recordedAt.getTime() <= asOfMs)
    .sort((a, b) => a.id.localeCompare(b.id));

  const visibleCreditNotesByObligation = new Map<string, CreditNoteAdjustment[]>();
  for (const cn of creditNotes) {
    if (cn.recordedAt.getTime() > asOfMs) continue;
    const list = visibleCreditNotesByObligation.get(cn.obligationId);
    if (list) {
      list.push(cn);
    } else {
      visibleCreditNotesByObligation.set(cn.obligationId, [cn]);
    }
  }
  for (const list of visibleCreditNotesByObligation.values()) {
    list.sort((a, b) => {
      const recDiff = a.recordedAt.getTime() - b.recordedAt.getTime();
      return recDiff !== 0 ? recDiff : a.id.localeCompare(b.id);
    });
  }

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

  const ingestionOccurrenceIds = uniqueSorted(visibleIngestions.map((ing) => ing.id));

  // 3. Documentary identity check: same (issuerRut, documentType, folio)
  const conflictingIngestions = visibleIngestions.filter(
    (ing) => ing.amountClp !== obligation.amountClp,
  );
  const sameDocPeers = visiblePeers.filter(
    (p) =>
      normalizeIssuerRut(p.issuerRut) === obligationRut &&
      p.documentType === obligation.documentType &&
      normalizeFolio(p.folio) === obligationFolio,
  );
  const conflictingSameDocPeers = sameDocPeers.filter(
    (p) => p.amountClp !== obligation.amountClp,
  );

  if (conflictingIngestions.length > 0 || conflictingSameDocPeers.length > 0) {
    const conflictingIngestionIds = uniqueSorted(
      conflictingIngestions.map((ing) => ing.id),
    );
    const conflictingPeerIds = uniqueSorted(
      conflictingSameDocPeers.map((p) => p.id),
    );
    const snapshotIds = uniqueSorted([
      ...(latestSnapshot ? [latestSnapshot.id] : []),
      ...conflictingIngestions
        .map((ing) => ing.sourceSnapshotId)
        .filter((id): id is string => Boolean(id)),
      ...conflictingSameDocPeers
        .map((p) => p.sourceSnapshotId)
        .filter((id): id is string => Boolean(id)),
    ]);
    const evidenceIds = uniqueSorted([
      ...conflictingIngestionIds,
      ...conflictingPeerIds,
    ]);

    return {
      controlKey: 'cl.duplicate_obligation',
      result: 'exception',
      reasonCode: 'DOCUMENTARY_AMOUNT_MISMATCH',
      summary: `Documentary key (${obligationRut}, ${obligation.documentType}, folio ${obligationFolio}) was ingested with conflicting amount(s) against ${obligation.amountClp} CLP.`,
      cleanValidUntil: null,
      matchedPeerObligationIds: conflictingPeerIds,
      dayDelta: null,
      annulledPeerObligationIds: [],
      annullingCreditNoteIds: [],
      ingestionOccurrenceIds,
      conflictingIngestionIds,
      snapshotIds,
      evidenceIds,
      invalidatesPriorDecisionIds: invalidatableDecisionIds,
      evaluatedAt,
    };
  }

  // 4. Economic duplicate check: distinct folio (or distinct docType), same normalized
  //    issuerRut, identical amountClp, |issuedAt_a - issuedAt_b| <= windowDays
  interface MatchedEconomicPeer {
    peer: PeerObligationSummary;
    dayDelta: number;
  }
  const activeEconomicDuplicates: MatchedEconomicPeer[] = [];
  const annulledPeerIds: string[] = [];
  const annullingCnIds: string[] = [];
  const annulledPeerSnapshots: string[] = [];

  for (const peer of visiblePeers) {
    if (!includeNonInvoiceDocuments && NON_INVOICE_DOCUMENT_TYPES.has(peer.documentType)) {
      continue;
    }
    const peerRut = normalizeIssuerRut(peer.issuerRut);
    if (peerRut !== obligationRut) continue;

    const peerFolio = normalizeFolio(peer.folio);
    const isSameDocKey =
      peer.documentType === obligation.documentType && peerFolio === obligationFolio;
    if (isSameDocKey) continue;

    if (peer.amountClp !== obligation.amountClp) continue;

    const deltaMs = Math.abs(obligation.issuedAt.getTime() - peer.issuedAt.getTime());
    if (deltaMs > windowMs) continue;

    // Credit Note Offset Guard: check if the earlier matching invoice was fully annulled
    // by linked dte_61 Credit Note(s) BEFORE the later invoice was issued.
    const peerIssuedMs = peer.issuedAt.getTime();
    const oblIssuedMs = obligation.issuedAt.getTime();

    let offsetCheck: AnnulmentCheckResult;
    if (peerIssuedMs < oblIssuedMs) {
      offsetCheck = checkFullAnnulmentBeforeReissue(
        peer,
        oblIssuedMs,
        asOfMs,
        visibleCreditNotesByObligation,
      );
    } else if (oblIssuedMs < peerIssuedMs) {
      offsetCheck = checkFullAnnulmentBeforeReissue(
        obligation,
        peerIssuedMs,
        asOfMs,
        visibleCreditNotesByObligation,
      );
    } else {
      // Exact same issuedAt timestamp: check whether either invoice was fully annulled at/before issuance
      const peerCheck = checkFullAnnulmentBeforeReissue(
        peer,
        oblIssuedMs,
        asOfMs,
        visibleCreditNotesByObligation,
      );
      offsetCheck = peerCheck.isFullyAnnulledPrior
        ? peerCheck
        : checkFullAnnulmentBeforeReissue(
            obligation,
            peerIssuedMs,
            asOfMs,
            visibleCreditNotesByObligation,
          );
    }

    if (offsetCheck.isFullyAnnulledPrior) {
      annulledPeerIds.push(peer.id);
      annullingCnIds.push(...offsetCheck.creditNoteIds);
      if (peer.sourceSnapshotId) {
        annulledPeerSnapshots.push(peer.sourceSnapshotId);
      }
    } else {
      activeEconomicDuplicates.push({
        peer,
        dayDelta: computeDayDelta(obligation.issuedAt, peer.issuedAt),
      });
    }
  }

  const sortedAnnulledPeerIds = uniqueSorted(annulledPeerIds);
  const sortedAnnullingCnIds = uniqueSorted(annullingCnIds);

  if (activeEconomicDuplicates.length > 0) {
    const matchedPeerObligationIds = uniqueSorted(
      activeEconomicDuplicates.map((m) => m.peer.id),
    );
    const minDayDelta = Math.min(...activeEconomicDuplicates.map((m) => m.dayDelta));
    const snapshotIds = uniqueSorted([
      ...(latestSnapshot ? [latestSnapshot.id] : []),
      ...activeEconomicDuplicates
        .map((m) => m.peer.sourceSnapshotId)
        .filter((id): id is string => Boolean(id)),
    ]);

    return {
      controlKey: 'cl.duplicate_obligation',
      result: 'exception',
      reasonCode: 'ECONOMIC_DUPLICATE_CANDIDATE',
      summary: `Economic duplicate candidate: ${matchedPeerObligationIds.length} distinct-folio invoice(s) [${matchedPeerObligationIds.join(', ')}] from issuer ${obligationRut} for ${obligation.amountClp} CLP within ${windowDays}d (min delta: ${minDayDelta}d).`,
      cleanValidUntil: null,
      matchedPeerObligationIds,
      dayDelta: minDayDelta,
      annulledPeerObligationIds: sortedAnnulledPeerIds,
      annullingCreditNoteIds: sortedAnnullingCnIds,
      ingestionOccurrenceIds,
      conflictingIngestionIds: [],
      snapshotIds,
      evidenceIds: matchedPeerObligationIds,
      invalidatesPriorDecisionIds: invalidatableDecisionIds,
      evaluatedAt,
    };
  }

  // 5. SII RCV ledger snapshot coverage & freshness checks (No False Clean invariant)
  const baseSnapshotIds = uniqueSorted([
    ...(latestSnapshot ? [latestSnapshot.id] : []),
    ...visibleIngestions
      .map((ing) => ing.sourceSnapshotId)
      .filter((id): id is string => Boolean(id)),
    ...annulledPeerSnapshots,
  ]);

  if (!latestSnapshot) {
    return {
      controlKey: 'cl.duplicate_obligation',
      result: 'missing_evidence',
      reasonCode: 'RCV_SNAPSHOT_MISSING',
      summary: 'No SII RCV snapshot has been recorded as of evaluation time.',
      cleanValidUntil: null,
      matchedPeerObligationIds: [],
      dayDelta: null,
      annulledPeerObligationIds: sortedAnnulledPeerIds,
      annullingCreditNoteIds: sortedAnnullingCnIds,
      ingestionOccurrenceIds,
      conflictingIngestionIds: [],
      snapshotIds: baseSnapshotIds,
      evidenceIds: ingestionOccurrenceIds,
      invalidatesPriorDecisionIds: [],
      evaluatedAt,
    };
  }

  if (latestSnapshot.status !== 'complete') {
    return {
      controlKey: 'cl.duplicate_obligation',
      result: 'missing_evidence',
      reasonCode: 'RCV_SNAPSHOT_INCOMPLETE',
      summary: `Latest SII RCV snapshot (${latestSnapshot.id}) has status '${latestSnapshot.status}'.`,
      cleanValidUntil: null,
      matchedPeerObligationIds: [],
      dayDelta: null,
      annulledPeerObligationIds: sortedAnnulledPeerIds,
      annullingCreditNoteIds: sortedAnnullingCnIds,
      ingestionOccurrenceIds,
      conflictingIngestionIds: [],
      snapshotIds: baseSnapshotIds,
      evidenceIds: ingestionOccurrenceIds,
      invalidatesPriorDecisionIds: [],
      evaluatedAt,
    };
  }

  const snapshotAgeMs = evalMs - latestSnapshot.recordedAt.getTime();
  const isWithinValidityWindow = latestSnapshot.validUntil.getTime() >= evalMs;
  const isWithinMaxAge = snapshotAgeMs >= 0 && snapshotAgeMs <= maxSnapshotAgeMs;

  if (!isWithinValidityWindow || !isWithinMaxAge) {
    return {
      controlKey: 'cl.duplicate_obligation',
      result: 'missing_evidence',
      reasonCode: 'RCV_SNAPSHOT_EXPIRED',
      summary: `Latest SII RCV snapshot (${latestSnapshot.id}) is stale or expired at evaluation time.`,
      cleanValidUntil: null,
      matchedPeerObligationIds: [],
      dayDelta: null,
      annulledPeerObligationIds: sortedAnnulledPeerIds,
      annullingCreditNoteIds: sortedAnnullingCnIds,
      ingestionOccurrenceIds,
      conflictingIngestionIds: [],
      snapshotIds: baseSnapshotIds,
      evidenceIds: ingestionOccurrenceIds,
      invalidatesPriorDecisionIds: [],
      evaluatedAt,
    };
  }

  // 6. Clean verdict backed by complete, fresh sii_rcv snapshot
  const cleanValidUntil = new Date(
    Math.min(
      latestSnapshot.validUntil.getTime(),
      latestSnapshot.recordedAt.getTime() + maxSnapshotAgeMs,
      evalMs + maxSnapshotAgeMs,
    ),
  );

  if (sortedAnnulledPeerIds.length > 0) {
    return {
      controlKey: 'cl.duplicate_obligation',
      result: 'clean',
      reasonCode: 'REINVOICED_AFTER_CREDIT_NOTE_ANNULMENT',
      summary: `Matching earlier invoice(s) [${sortedAnnulledPeerIds.join(', ')}] were fully annulled by credit note(s) [${sortedAnnullingCnIds.join(', ')}] prior to issuance; verified against complete RCV snapshot ${latestSnapshot.id}.`,
      cleanValidUntil,
      matchedPeerObligationIds: [],
      dayDelta: null,
      annulledPeerObligationIds: sortedAnnulledPeerIds,
      annullingCreditNoteIds: sortedAnnullingCnIds,
      ingestionOccurrenceIds,
      conflictingIngestionIds: [],
      snapshotIds: baseSnapshotIds,
      evidenceIds: uniqueSorted([
        ...sortedAnnulledPeerIds,
        ...sortedAnnullingCnIds,
        ...ingestionOccurrenceIds,
      ]),
      invalidatesPriorDecisionIds: [],
      evaluatedAt,
    };
  }

  const isIdempotentReingestion =
    visibleIngestions.length >= 2 || sameDocPeers.length >= 1;

  if (isIdempotentReingestion) {
    return {
      controlKey: 'cl.duplicate_obligation',
      result: 'clean',
      reasonCode: 'IDEMPOTENT_REINGESTION_CLEAN',
      summary: `Idempotent re-ingestion (${visibleIngestions.length} occurrence(s) for (${obligationRut}, ${obligation.documentType}, folio ${obligationFolio}) at ${obligation.amountClp} CLP); no duplicate obligation detected in complete RCV snapshot ${latestSnapshot.id}.`,
      cleanValidUntil,
      matchedPeerObligationIds: [],
      dayDelta: null,
      annulledPeerObligationIds: [],
      annullingCreditNoteIds: [],
      ingestionOccurrenceIds,
      conflictingIngestionIds: [],
      snapshotIds: baseSnapshotIds,
      evidenceIds: ingestionOccurrenceIds,
      invalidatesPriorDecisionIds: [],
      evaluatedAt,
    };
  }

  return {
    controlKey: 'cl.duplicate_obligation',
    result: 'clean',
    reasonCode: 'NO_DUPLICATE_DETECTED',
    summary: `No documentary or economic duplicate detected in complete RCV snapshot ${latestSnapshot.id}.`,
    cleanValidUntil,
    matchedPeerObligationIds: [],
    dayDelta: null,
    annulledPeerObligationIds: [],
    annullingCreditNoteIds: [],
    ingestionOccurrenceIds,
    conflictingIngestionIds: [],
    snapshotIds: baseSnapshotIds,
    evidenceIds: ingestionOccurrenceIds,
    invalidatesPriorDecisionIds: [],
    evaluatedAt,
  };
}

/**
 * Pure deterministic batch scanner for pairwise duplicate flagging across an entity's queue.
 *
 * Scans visible obligations as of `options.asOfRecordedAt` and deterministically identifies:
 * - `documentaryConflicts`: same `(normalizedIssuerRut, documentType, normalizedFolio)` with different `amountClp`
 * - `economicDuplicates`: distinct folio, same `normalizedIssuerRut`, same `amountClp`, within `windowDays`,
 *   NOT offset by full prior Credit Note (`dte_61`) annulment
 * - `annulledReinvoices`: pairs cleared by the Credit Note Offset Guard
 *
 * Output is 100% invariant to input array ordering.
 */
export function scanEconomicDuplicates(
  obligations: readonly PeerObligationSummary[],
  options: ScanEconomicDuplicatesOptions,
): EconomicDuplicateScanResult {
  const {
    asOfRecordedAt,
    evaluatedAt = asOfRecordedAt,
    windowDays = DEFAULT_ECONOMIC_DUPLICATE_WINDOW_DAYS,
    creditNotes = [],
    includeNonInvoiceDocuments = false,
  } = options;

  const asOfMs = asOfRecordedAt.getTime();
  const windowMs = windowDays * MS_PER_DAY;

  // Deterministic deduplication by id (if caller accidentally passes same obligation twice)
  // and bitemporal + document-type filtering
  const visibleById = new Map<string, PeerObligationSummary>();
  for (const obl of obligations) {
    if (obl.recordedAt.getTime() > asOfMs) continue;
    if (!includeNonInvoiceDocuments && NON_INVOICE_DOCUMENT_TYPES.has(obl.documentType)) {
      continue;
    }
    if (!visibleById.has(obl.id)) {
      visibleById.set(obl.id, obl);
    }
  }

  const visibleObligations = Array.from(visibleById.values()).sort((a, b) => {
    const issuedDiff = a.issuedAt.getTime() - b.issuedAt.getTime();
    return issuedDiff !== 0 ? issuedDiff : a.id.localeCompare(b.id);
  });

  const visibleCreditNotesByObligation = new Map<string, CreditNoteAdjustment[]>();
  for (const cn of creditNotes) {
    if (cn.recordedAt.getTime() > asOfMs) continue;
    const list = visibleCreditNotesByObligation.get(cn.obligationId);
    if (list) {
      list.push(cn);
    } else {
      visibleCreditNotesByObligation.set(cn.obligationId, [cn]);
    }
  }
  for (const list of visibleCreditNotesByObligation.values()) {
    list.sort((a, b) => {
      const recDiff = a.recordedAt.getTime() - b.recordedAt.getTime();
      return recDiff !== 0 ? recDiff : a.id.localeCompare(b.id);
    });
  }

  interface IndexedItem {
    obl: PeerObligationSummary;
    normRut: string;
    normFolio: string;
  }

  const indexed: IndexedItem[] = visibleObligations.map((obl) => ({
    obl,
    normRut: normalizeIssuerRut(obl.issuerRut),
    normFolio: normalizeFolio(obl.folio),
  }));

  const economicDuplicates: EconomicDuplicatePair[] = [];
  const documentaryConflicts: DocumentaryConflictPair[] = [];
  const annulledReinvoices: AnnulledReinvoicePair[] = [];
  const flaggedIds = new Set<string>();

  // 1. Bucket by documentary key `(normRut, documentType, normFolio)` for documentary conflicts
  const docBuckets = new Map<string, IndexedItem[]>();
  for (const item of indexed) {
    const key = `${item.normRut}|${item.obl.documentType}|${item.normFolio}`;
    const bucket = docBuckets.get(key);
    if (bucket) {
      bucket.push(item);
    } else {
      docBuckets.set(key, [item]);
    }
  }

  for (const bucket of docBuckets.values()) {
    if (bucket.length < 2) continue;
    for (let i = 0; i < bucket.length; i += 1) {
      const a = bucket[i]!;
      for (let j = i + 1; j < bucket.length; j += 1) {
        const b = bucket[j]!;
        if (a.obl.amountClp !== b.obl.amountClp) {
          const [first, second] =
            a.obl.id.localeCompare(b.obl.id) <= 0 ? [a, b] : [b, a];
          documentaryConflicts.push({
            obligationIdA: first.obl.id,
            obligationIdB: second.obl.id,
            normalizedIssuerRut: first.normRut,
            documentType: first.obl.documentType,
            normalizedFolio: first.normFolio,
            amountClpA: first.obl.amountClp,
            amountClpB: second.obl.amountClp,
            reasonCode: 'DOCUMENTARY_AMOUNT_MISMATCH',
          });
          flaggedIds.add(first.obl.id);
          flaggedIds.add(second.obl.id);
        }
      }
    }
  }

  // 2. Bucket by `(normRut, amountClp)` for economic duplicates within windowDays
  const economicBuckets = new Map<string, IndexedItem[]>();
  for (const item of indexed) {
    const key = `${item.normRut}|${item.obl.amountClp}`;
    const bucket = economicBuckets.get(key);
    if (bucket) {
      bucket.push(item);
    } else {
      economicBuckets.set(key, [item]);
    }
  }

  for (const bucket of economicBuckets.values()) {
    if (bucket.length < 2) continue;
    // Bucket items are already sorted by (issuedAt ASC, id ASC)
    for (let i = 0; i < bucket.length; i += 1) {
      const earlier = bucket[i]!;
      for (let j = i + 1; j < bucket.length; j += 1) {
        const later = bucket[j]!;
        const deltaMs = later.obl.issuedAt.getTime() - earlier.obl.issuedAt.getTime();
        if (deltaMs > windowMs) {
          // Because bucket is sorted by issuedAt ASC, all subsequent items are also outside window
          break;
        }

        const isSameDocKey =
          earlier.obl.documentType === later.obl.documentType &&
          earlier.normFolio === later.normFolio;
        if (isSameDocKey) continue;

        const dayDelta = computeDayDelta(earlier.obl.issuedAt, later.obl.issuedAt);
        const earlierCheck = checkFullAnnulmentBeforeReissue(
          earlier.obl,
          later.obl.issuedAt.getTime(),
          asOfMs,
          visibleCreditNotesByObligation,
        );

        let offsetCheck = earlierCheck;
        if (
          !offsetCheck.isFullyAnnulledPrior &&
          earlier.obl.issuedAt.getTime() === later.obl.issuedAt.getTime()
        ) {
          offsetCheck = checkFullAnnulmentBeforeReissue(
            later.obl,
            earlier.obl.issuedAt.getTime(),
            asOfMs,
            visibleCreditNotesByObligation,
          );
        }

        if (offsetCheck.isFullyAnnulledPrior) {
          annulledReinvoices.push({
            earlierObligationId: earlier.obl.id,
            reissuedObligationId: later.obl.id,
            normalizedIssuerRut: earlier.normRut,
            amountClp: earlier.obl.amountClp,
            dayDelta,
            annullingCreditNoteIds: offsetCheck.creditNoteIds,
            reasonCode: 'REINVOICED_AFTER_CREDIT_NOTE_ANNULMENT',
          });
        } else {
          economicDuplicates.push({
            obligationIdA: earlier.obl.id,
            obligationIdB: later.obl.id,
            normalizedIssuerRut: earlier.normRut,
            amountClp: earlier.obl.amountClp,
            folioA: earlier.obl.folio,
            folioB: later.obl.folio,
            dayDelta,
            reasonCode: 'ECONOMIC_DUPLICATE_CANDIDATE',
          });
          flaggedIds.add(earlier.obl.id);
          flaggedIds.add(later.obl.id);
        }
      }
    }
  }

  economicDuplicates.sort(
    (a, b) =>
      a.obligationIdA.localeCompare(b.obligationIdA) ||
      a.obligationIdB.localeCompare(b.obligationIdB),
  );
  documentaryConflicts.sort(
    (a, b) =>
      a.obligationIdA.localeCompare(b.obligationIdA) ||
      a.obligationIdB.localeCompare(b.obligationIdB),
  );
  annulledReinvoices.sort(
    (a, b) =>
      a.earlierObligationId.localeCompare(b.earlierObligationId) ||
      a.reissuedObligationId.localeCompare(b.reissuedObligationId),
  );

  return {
    scannedCount: visibleObligations.length,
    windowDays,
    economicDuplicates,
    documentaryConflicts,
    annulledReinvoices,
    flaggedObligationIds: uniqueSorted(Array.from(flaggedIds)),
    evaluatedAt,
  };
}
