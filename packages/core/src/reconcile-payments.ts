import { z } from 'zod';
import { chileDayMs, DEFAULT_PREPAYMENT_WINDOW_DAYS } from './rpetc-coverage.js';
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

export const DEFAULT_BANK_SNAPSHOT_MAX_AGE_MS = 24 * 60 * 60 * 1000; // 24h
export const DEFAULT_DUPLICATE_WINDOW_DAYS = 7;
export const DEFAULT_MATCH_WINDOW_DAYS = 90;
export const DEFAULT_RECONCILIATION_TOLERANCE_CLP = 0;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

const NON_PAYABLE_DOCUMENT_TYPES: ReadonlySet<DocumentType> = new Set(['dte_61']);

export const BankTransactionDirectionSchema = z.enum(['outflow', 'inflow']);
export type BankTransactionDirection = z.infer<typeof BankTransactionDirectionSchema>;

export const BankTransactionInputSchema = z.object({
  id: z.string().min(1),
  sourceSnapshotId: z.string().min(1).optional(),
  fitId: z.string().min(1).optional(),
  direction: BankTransactionDirectionSchema,
  amountClp: z.number().int().nonnegative(),
  postedAt: z.date(),
  recordedAt: z.date(),
  counterpartyRut: z.string().min(1).nullable().optional(),
  /** Every RUT the bank row names, and where. With several, `counterpartyRut` is null: nobody has said whose they are. */
  ruts: z.array(z.object({ rut: z.string(), source: z.string() })).optional(),
  counterpartyName: z.string().optional(),
  description: z.string().optional(),
  referenceFolio: z.string().min(1).nullable().optional(),
  folios: z.array(z.string()).optional(),
  invoiceFolios: z.array(z.string()).optional(),
  confirmedAllocation: z.boolean().optional(),
  matchedObligationId: z.string().min(1).nullable().optional(),
  reversed: z.boolean().optional(),
});
export type BankTransactionInput = z.infer<typeof BankTransactionInputSchema>;

export const BankPaymentSummarySchema = BankTransactionInputSchema.pick({ id: true, postedAt: true, amountClp: true })
  .extend({ description: z.string() });
export type BankPaymentSummary = z.infer<typeof BankPaymentSummarySchema>;

export const CreditNoteAdjustmentSchema = z.object({
  id: z.string().min(1),
  obligationId: z.string().min(1),
  folio: z.string().min(1),
  issuerRut: z.string().min(1),
  amountClp: z.number().int().nonnegative(),
  issuedAt: z.date(),
  effectiveAt: z.date(),
  recordedAt: z.date(),
  sourceSnapshotId: z.string().min(1).optional(),
});
export type CreditNoteAdjustment = z.infer<typeof CreditNoteAdjustmentSchema>;

export const ReconciliationReasonCodeSchema = z.enum([
  'NON_PAYABLE_DOCUMENT_TYPE',
  'BANK_SNAPSHOT_MISSING',
  'BANK_SNAPSHOT_INCOMPLETE',
  'BANK_SNAPSHOT_EXPIRED',
  'CREDIT_NOTE_INOPONIBLE_POST_CESSION',
  'CREDIT_NOTE_EXCEEDS_OBLIGATION',
  'DUPLICATE_PAYMENT_DETECTED',
  'OVERPAYMENT_IGNORING_CREDIT_NOTE',
  'OVERPAYMENT_DETECTED',
  'UNDERPAYMENT_OR_PARTIAL_PAYMENT',
  'PAYMENT_NOT_FOUND_IN_STATEMENT',
  'RECONCILED_EXACT',
  'RECONCILED_WITH_PARTIAL_CREDIT_NOTE',
]);
export type ReconciliationReasonCode = z.infer<typeof ReconciliationReasonCodeSchema>;

export const ReconciliationControlInputSchema = z.object({
  companyRut: z.string().nullable().optional(),
  obligation: ObligationSchema,
  /** Bitemporal cut-off: only facts with recordedAt <= asOfRecordedAt are visible. */
  asOfRecordedAt: z.date(),
  /** Reference time for checking bank snapshot freshness (defaults to asOfRecordedAt). */
  evaluatedAt: z.date().optional(),
  snapshots: z.array(SourceSnapshotSchema),
  bankTransactions: z.array(BankTransactionInputSchema),
  creditNotes: z.array(CreditNoteAdjustmentSchema).optional(),
  cessions: z.array(CessionEvidenceSchema).optional(),
  priorDecisions: z.array(PriorDecisionSchema).optional(),
  maxSnapshotAgeMs: z.number().int().positive().optional(),
  toleranceClp: z.number().int().nonnegative().optional(),
  duplicateWindowDays: z.number().int().nonnegative().optional(),
});

export interface ReconciliationControlInput {
  companyRut?: string | null;
  obligation: Obligation;
  /** Bitemporal cut-off: only facts with recordedAt <= asOfRecordedAt are visible. */
  asOfRecordedAt: Date;
  /** Reference time for checking bank snapshot freshness (defaults to asOfRecordedAt). */
  evaluatedAt?: Date;
  snapshots: readonly SourceSnapshot[];
  bankTransactions: readonly BankTransactionInput[];
  creditNotes?: readonly CreditNoteAdjustment[];
  cessions?: readonly CessionEvidence[];
  priorDecisions?: readonly PriorDecision[];
  maxSnapshotAgeMs?: number;
  toleranceClp?: number;
  duplicateWindowDays?: number;
}

export const ReconciliationAssessmentSchema = z.object({
  controlKey: z.literal('cl.bank.reconciliation'),
  result: ControlResultSchema,
  reasonCode: ReconciliationReasonCodeSchema,
  summary: z.string().min(1),
  cleanValidUntil: z.date().nullable(),
  grossAmountClp: z.number().int().nonnegative(),
  creditNotesTotalClp: z.number().int().nonnegative(),
  netPayableClp: z.number().int().nonnegative(),
  totalPaidClp: z.number().int().nonnegative(),
  remainingBalanceClp: z.number().int(),
  matchedTransactionIds: z.array(z.string()),
  duplicateTransactionIds: z.array(z.string()),
  appliedCreditNoteIds: z.array(z.string()),
  snapshotIds: z.array(z.string()),
  evidenceIds: z.array(z.string()),
  invalidatesPriorDecisionIds: z.array(z.string()),
  evaluatedAt: z.date(),
});
export type ReconciliationAssessment = z.infer<typeof ReconciliationAssessmentSchema>;

export const BankTransactionMatchStrategySchema = z.enum([
  'explicit_link',
  'folio_and_rut',
  'exact_net_amount_and_rut',
]);
export type BankTransactionMatchStrategy = z.infer<
  typeof BankTransactionMatchStrategySchema
>;

export const BankTransactionMatchSchema = z.object({
  transactionId: z.string().min(1),
  obligationId: z.string().min(1),
  matchStrategy: BankTransactionMatchStrategySchema,
  matchedAmountClp: z.number().int().nonnegative(),
  obligationNetPayableClp: z.number().int().nonnegative(),
});
export type BankTransactionMatch = z.infer<typeof BankTransactionMatchSchema>;

export const AmbiguousMatchReasonSchema = z.enum([
  'MULTIPLE_OBLIGATIONS_MATCH_FOLIO_AND_RUT',
  'MULTIPLE_OBLIGATIONS_MATCH_AMOUNT_AND_RUT',
]);
export type AmbiguousMatchReason = z.infer<typeof AmbiguousMatchReasonSchema>;

export const AmbiguousTransactionMatchSchema = z.object({
  transactionId: z.string().min(1),
  candidateObligationIds: z.array(z.string().min(1)),
  reason: AmbiguousMatchReasonSchema,
});
export type AmbiguousTransactionMatch = z.infer<typeof AmbiguousTransactionMatchSchema>;

export const BatchMatchResultSchema = z.object({
  matches: z.array(BankTransactionMatchSchema),
  ambiguous: z.array(AmbiguousTransactionMatchSchema),
  unmatchedTransactionIds: z.array(z.string()),
  linkedTransactions: z.array(BankTransactionInputSchema),
});
export type BatchMatchResult = z.infer<typeof BatchMatchResultSchema>;

export interface BatchMatchInput {
  companyRut?: string | null;
  obligations: readonly Obligation[];
  bankTransactions: readonly BankTransactionInput[];
  creditNotes?: readonly CreditNoteAdjustment[];
  asOfRecordedAt: Date;
  matchWindowDays?: number;
  prepaymentWindowDays?: number;
  toleranceClp?: number;
}

// --- Pure internal normalization helpers (zero external deps, zero wall clock) ---

function computeRutDv(bodyDigits: string): string {
  let sum = 0;
  let multiplier = 2;
  for (let i = bodyDigits.length - 1; i >= 0; i -= 1) {
    sum += Number(bodyDigits[i]) * multiplier;
    multiplier = multiplier === 7 ? 2 : multiplier + 1;
  }
  const remainder = 11 - (sum % 11);
  if (remainder === 11) return '0';
  if (remainder === 10) return 'K';
  return String(remainder);
}

function normalizeRutCore(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/[^0-9kK]/g, '').toUpperCase();
  if (cleaned.length < 2) return null;
  const body = cleaned.slice(0, -1).replace(/^0+/, '') || '0';
  const dv = cleaned.slice(-1);
  if (!/^\d{1,9}$/.test(body) || !/^[0-9K]$/.test(dv)) return null;
  return `${body}-${dv}`;
}

function isValidRutCore(normalized: string): boolean {
  const [body, dv] = normalized.split('-');
  if (!body || body === '0' || !dv || !/^\d{1,9}$/.test(body)) return false;
  return computeRutDv(body) === dv;
}

const RUT_IN_TEXT = /\b(?:\d{1,2}\.?\d{3}\.?\d{3}-[\dkK]|RUT\s*[:#-]?\s*\d{7,8}[\dkK](?!-))\b/gi;

/** Include legacy text even when a structured column supplied a different RUT. */
export function movementRuts(tx: BankTransactionInput, companyRut?: string | null): string[] {
  const text = `${tx.counterpartyName ?? ''} ${tx.description ?? ''}`;
  const own = normalizeRutCore(companyRut);
  return [...new Set([tx.counterpartyRut, ...tx.ruts?.map((r) => r.rut) ?? [], ...text.match(RUT_IN_TEXT) ?? []]
    .map(normalizeRutCore).filter((r): r is string => !!r && r !== own))];
}

export function movementRut(tx: BankTransactionInput, companyRut?: string | null): string | null {
  const ruts = movementRuts(tx, companyRut);
  if (ruts.length !== 1) return null;
  const [rut] = ruts;
  // Sender columns can contradict a payee but never identify one.
  const sources = tx.ruts?.filter((r) => normalizeRutCore(r.rut) === rut);
  if (sources?.length && sources.every((r) => /origen|emisor|ordenante|remitente|titular/i.test(r.source))) return null;
  return rut!;
}

export function normalizeAdvanceRut(raw: string): string | null {
  if (!/^(?:\d+|\d{1,3}(?:\.\d{3})+)-?[\dkK]$/.test(raw.trim())) return null;
  const rut = normalizeRutCore(raw);
  return rut && isValidRutCore(rut) ? rut : null;
}

/** Keep even bare numbers: 'Factura 101 y 202' must not become a single certain reference. */
export function bankFolioTokens(text: string): string[] {
  return [...new Set((text.replace(RUT_IN_TEXT, ' ').match(/\d+/g) ?? []).map((s) => s.replace(/^0+/, '')).filter(Boolean))];
}

function normalizeFolio(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/^0+/, '');
  return trimmed.length > 0 ? trimmed.toUpperCase() : null;
}

export function extractFolioFromDescription(text: string | undefined): string | null {
  if (!text) return null;
  const patterns = [
    /\b(?:folios?|fact(?:uras?)?)\s*(?:n[°ºo.]?)?\s*[:#-]?\s*0*(\d{1,12})\b/i,
    /\bdte\s*(?:33|34|56|61|39)?\s*(?:folio|n[°ºo.]?)?\s*[:#-]?\s*0*(\d{1,12})\b/i,
    /\bF-0*(\d{1,12})\b/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match?.[1]) {
      return normalizeFolio(match[1]);
    }
  }
  return null;
}

function uniqueSorted(values: readonly string[]): string[] {
  return Array.from(new Set(values)).sort((a, b) => a.localeCompare(b));
}

function compareByTimeThenId<T extends { id: string }>(
  a: T,
  b: T,
  getTime: (item: T) => number,
): number {
  const diff = getTime(a) - getTime(b);
  return diff !== 0 ? diff : a.id.localeCompare(b.id);
}

/**
 * Pure deterministic bitemporal evaluator for Control #2:
 * Bank Statement Reconciliation, Duplicate Payment Detection & Partial Credit Notes.
 *
 * Formal invariants (mirrored in models/reconciliation.tla.ts):
 * 1. NoFalseClean: result === 'clean' implies a visible 'complete' bank_feed snapshot
 *    with validUntil >= evaluatedAt, age <= maxSnapshotAgeMs, and cleanValidUntil !== null.
 * 2. NoUnflaggedDuplicatePayment: >= 2 non-reversed outflows settling the obligation OR
 *    an allocated payment and a duplicate candidate within duplicateWindowDays yield 'exception'.
 * 3. PartialCreditNoteNetPayable: valid linked credit notes deterministically reduce
 *    netPayable = max(0, grossAmount - creditNotesTotal). Paying gross instead of net
 *    raises 'exception' (OVERPAYMENT_IGNORING_CREDIT_NOTE).
 * 4. CreditNoteInoponibleGuard: post-cession credit notes on a ceded obligation (Ley 19.983)
 *    raise 'exception' (CREDIT_NOTE_INOPONIBLE_POST_CESSION) rather than silently netting.
 * 5. Order-Independence: Output is strictly deterministic regardless of input array ordering.
 */
export function evaluateReconciliationControl(
  input: ReconciliationControlInput,
): ReconciliationAssessment {
  const {
    companyRut,
    obligation,
    asOfRecordedAt,
    evaluatedAt = asOfRecordedAt,
    snapshots,
    bankTransactions,
    creditNotes = [],
    cessions = [],
    priorDecisions = [],
    maxSnapshotAgeMs = DEFAULT_BANK_SNAPSHOT_MAX_AGE_MS,
    toleranceClp = DEFAULT_RECONCILIATION_TOLERANCE_CLP,
    duplicateWindowDays = DEFAULT_DUPLICATE_WINDOW_DAYS,
  } = input;

  const grossAmountClp = obligation.amountClp;

  // 1. Standalone non-payable document types (e.g. DTE 61 Credit Note itself)
  if (NON_PAYABLE_DOCUMENT_TYPES.has(obligation.documentType)) {
    return {
      controlKey: 'cl.bank.reconciliation',
      result: 'not_applicable',
      reasonCode: 'NON_PAYABLE_DOCUMENT_TYPE',
      summary: `Document type ${obligation.documentType} is not a standalone payable obligation.`,
      cleanValidUntil: null,
      grossAmountClp,
      creditNotesTotalClp: 0,
      netPayableClp: 0,
      totalPaidClp: 0,
      remainingBalanceClp: 0,
      matchedTransactionIds: [],
      duplicateTransactionIds: [],
      appliedCreditNoteIds: [],
      snapshotIds: [],
      evidenceIds: [],
      invalidatesPriorDecisionIds: [],
      evaluatedAt,
    };
  }

  const asOfMs = asOfRecordedAt.getTime();
  const evalMs = evaluatedAt.getTime();

  // 2. Bitemporal filtering + deterministic ordering
  const visibleBankSnapshots = snapshots
    .filter((s) => s.source === 'bank_feed' && s.recordedAt.getTime() <= asOfMs)
    .sort((a, b) => {
      const recDiff = b.recordedAt.getTime() - a.recordedAt.getTime();
      if (recDiff !== 0) return recDiff;
      const validDiff = b.validUntil.getTime() - a.validUntil.getTime();
      if (validDiff !== 0) return validDiff;
      return a.id.localeCompare(b.id);
    });

  const visibleCreditNotes = creditNotes
    .filter((cn) => cn.obligationId === obligation.id && cn.recordedAt.getTime() <= asOfMs)
    .sort((a, b) => compareByTimeThenId(a, b, (x) => x.recordedAt.getTime()));

  const visibleCessions = cessions
    .filter((c) => c.obligationId === obligation.id && c.recordedAt.getTime() <= asOfMs)
    .sort((a, b) => compareByTimeThenId(a, b, (x) => x.recordedAt.getTime()));

  const visibleOutflows = bankTransactions
    .filter(
      (tx) =>
        tx.direction === 'outflow' &&
        !tx.reversed &&
        tx.recordedAt.getTime() <= asOfMs,
    )
    .sort((a, b) => compareByTimeThenId(a, b, (x) => x.postedAt.getTime()));

  const matchedOutflows = visibleOutflows.filter(
    (tx) => tx.matchedObligationId === obligation.id,
  );

  const visibleActivePriorApprovals = priorDecisions
    .filter(
      (d) =>
        d.status === 'active' &&
        d.action === 'approve_for_payment' &&
        d.recordedAt.getTime() <= asOfMs,
    )
    .sort((a, b) => a.id.localeCompare(b.id));

  const invalidatableDecisionIds = visibleActivePriorApprovals.map((d) => d.id);

  const creditNotesTotalClp = visibleCreditNotes.reduce(
    (sum, cn) => sum + cn.amountClp,
    0,
  );
  const netPayableClp = Math.max(0, grossAmountClp - creditNotesTotalClp);
  const appliedCreditNoteIds = uniqueSorted(visibleCreditNotes.map((cn) => cn.id));
  const matchedTransactionIds = uniqueSorted(matchedOutflows.map((tx) => tx.id));
  const matchedPaidClp = matchedOutflows.reduce((sum, tx) => sum + tx.amountClp, 0);

  const latestSnapshot = visibleBankSnapshots[0];
  const baseSnapshotIds = uniqueSorted([
    ...(latestSnapshot ? [latestSnapshot.id] : []),
    ...matchedOutflows
      .map((tx) => tx.sourceSnapshotId)
      .filter((id): id is string => Boolean(id)),
    ...visibleCreditNotes
      .map((cn) => cn.sourceSnapshotId)
      .filter((id): id is string => Boolean(id)),
  ]);

  // 3. Ley 19.983 Post-Cession Credit Note Guard (never silently net a post-cession NC)
  if (visibleCessions.length > 0 && visibleCreditNotes.length > 0) {
    const earliestCessionEffectiveMs = Math.min(
      ...visibleCessions.map((c) => c.effectiveAt.getTime()),
    );
    const earliestCessionRecordedMs = Math.min(
      ...visibleCessions.map((c) => c.recordedAt.getTime()),
    );

    const postCessionCreditNotes = visibleCreditNotes.filter(
      (cn) =>
        cn.effectiveAt.getTime() >= earliestCessionEffectiveMs ||
        cn.recordedAt.getTime() >= earliestCessionRecordedMs,
    );

    if (postCessionCreditNotes.length > 0) {
      const evidenceIds = uniqueSorted([
        ...visibleCessions.map((c) => c.id),
        ...postCessionCreditNotes.map((cn) => cn.id),
      ]);
      const snapshotIds = uniqueSorted([
        ...baseSnapshotIds,
        ...visibleCessions.map((c) => c.sourceSnapshotId),
      ]);

      return {
        controlKey: 'cl.bank.reconciliation',
        result: 'exception',
        reasonCode: 'CREDIT_NOTE_INOPONIBLE_POST_CESSION',
        summary: `Credit note(s) [${postCessionCreditNotes.map((cn) => cn.folio).join(', ')}] arrived post-cession (Ley 19.983); cannot silently net against ceded obligation.`,
        cleanValidUntil: null,
        grossAmountClp,
        creditNotesTotalClp,
        netPayableClp,
        totalPaidClp: matchedPaidClp,
        remainingBalanceClp: netPayableClp - matchedPaidClp,
        matchedTransactionIds,
        duplicateTransactionIds: [],
        appliedCreditNoteIds,
        snapshotIds,
        evidenceIds,
        invalidatesPriorDecisionIds: invalidatableDecisionIds,
        evaluatedAt,
      };
    }
  }

  // 4. Credit notes exceed gross obligation amount
  if (creditNotesTotalClp > grossAmountClp) {
    return {
      controlKey: 'cl.bank.reconciliation',
      result: 'exception',
      reasonCode: 'CREDIT_NOTE_EXCEEDS_OBLIGATION',
      summary: `Linked credit notes (${creditNotesTotalClp} CLP) exceed gross obligation amount (${grossAmountClp} CLP).`,
      cleanValidUntil: null,
      grossAmountClp,
      creditNotesTotalClp,
      netPayableClp: 0,
      totalPaidClp: matchedPaidClp,
      remainingBalanceClp: -matchedPaidClp,
      matchedTransactionIds,
      duplicateTransactionIds: [],
      appliedCreditNoteIds,
      snapshotIds: baseSnapshotIds,
      evidenceIds: appliedCreditNoteIds,
      invalidatesPriorDecisionIds: invalidatableDecisionIds,
      evaluatedAt,
    };
  }

  // 5. Duplicate Payment Detection
  //    (a) >= 2 distinct non-reversed outflows settling the same obligation
  //    (b) Two distinct non-reversed outflows with identical (normalized counterpartyRut, amountClp)
  //        within duplicateWindowDays matching this obligation
  const duplicateTxById = new Map<string, BankTransactionInput>();

  const instalments = matchedPaidClp <= netPayableClp && matchedOutflows.every((tx) => tx.confirmedAllocation);
  if (matchedOutflows.length >= 2 && !instalments) {
    for (const tx of matchedOutflows) {
      duplicateTxById.set(tx.id, tx);
    }
  }

  // Two unallocated transfers are reviewable holds, not proof of duplicate settlement.
  const candidateOutflowsForDup = matchedOutflows.length === 0 ? [] : visibleOutflows.filter(
    (tx) => (tx.matchedObligationId == null || tx.matchedObligationId === obligation.id) &&
      obligation.issuedAt.getTime() < chileDayMs(tx.postedAt) + (DEFAULT_PREPAYMENT_WINDOW_DAYS + 1) * MS_PER_DAY,
  );
  const windowMs = duplicateWindowDays * MS_PER_DAY;

  for (let i = 0; i < candidateOutflowsForDup.length; i += 1) {
    const a = candidateOutflowsForDup[i]!;
    if (a.amountClp <= 0) continue;
    const rutA = movementRut(a, companyRut);
    if (!rutA) continue;

    for (let j = i + 1; j < candidateOutflowsForDup.length; j += 1) {
      const b = candidateOutflowsForDup[j]!;
      if (b.amountClp !== a.amountClp || (instalments && a.confirmedAllocation && b.confirmedAllocation)) continue;
      const rutB = movementRut(b, companyRut);
      if (rutB !== rutA) continue;

      const timeDiff = Math.abs(b.postedAt.getTime() - a.postedAt.getTime());
      if (timeDiff > windowMs) continue;

      if (a.matchedObligationId === obligation.id || b.matchedObligationId === obligation.id) {
        duplicateTxById.set(a.id, a);
        duplicateTxById.set(b.id, b);
      }
    }
  }

  if (duplicateTxById.size >= 2) {
    const combinedOutflowMap = new Map<string, BankTransactionInput>();
    for (const tx of matchedOutflows) combinedOutflowMap.set(tx.id, tx);
    for (const [id, tx] of duplicateTxById) combinedOutflowMap.set(id, tx);

    const totalOutflowClp = Array.from(combinedOutflowMap.values()).reduce(
      (sum, tx) => sum + tx.amountClp,
      0,
    );
    const duplicateTransactionIds = uniqueSorted(Array.from(duplicateTxById.keys()));
    const snapshotIds = uniqueSorted([
      ...baseSnapshotIds,
      ...Array.from(duplicateTxById.values())
        .map((tx) => tx.sourceSnapshotId)
        .filter((id): id is string => Boolean(id)),
    ]);

    return {
      controlKey: 'cl.bank.reconciliation',
      result: 'exception',
      reasonCode: 'DUPLICATE_PAYMENT_DETECTED',
      summary: `Detected ${duplicateTransactionIds.length} duplicate bank outflows totaling ${totalOutflowClp} CLP against net payable ${netPayableClp} CLP.`,
      cleanValidUntil: null,
      grossAmountClp,
      creditNotesTotalClp,
      netPayableClp,
      totalPaidClp: totalOutflowClp,
      remainingBalanceClp: netPayableClp - totalOutflowClp,
      matchedTransactionIds,
      duplicateTransactionIds,
      appliedCreditNoteIds,
      snapshotIds,
      evidenceIds: duplicateTransactionIds,
      invalidatesPriorDecisionIds: invalidatableDecisionIds,
      evaluatedAt,
    };
  }

  // 6. Overpayment check (including gross payment ignoring partial credit notes)
  if (matchedPaidClp > netPayableClp + toleranceClp) {
    const ignoredCreditNote = creditNotesTotalClp > 0;
    const reasonCode = ignoredCreditNote
      ? 'OVERPAYMENT_IGNORING_CREDIT_NOTE'
      : 'OVERPAYMENT_DETECTED';
    const excessClp = matchedPaidClp - netPayableClp;
    const evidenceIds = uniqueSorted([
      ...matchedTransactionIds,
      ...(ignoredCreditNote ? appliedCreditNoteIds : []),
    ]);

    return {
      controlKey: 'cl.bank.reconciliation',
      result: 'exception',
      reasonCode,
      summary: ignoredCreditNote
        ? `Paid ${matchedPaidClp} CLP ignoring linked credit notes (${creditNotesTotalClp} CLP); net payable is ${netPayableClp} CLP (overpaid by ${excessClp} CLP).`
        : `Paid ${matchedPaidClp} CLP exceeding net payable ${netPayableClp} CLP by ${excessClp} CLP.`,
      cleanValidUntil: null,
      grossAmountClp,
      creditNotesTotalClp,
      netPayableClp,
      totalPaidClp: matchedPaidClp,
      remainingBalanceClp: netPayableClp - matchedPaidClp,
      matchedTransactionIds,
      duplicateTransactionIds: [],
      appliedCreditNoteIds,
      snapshotIds: baseSnapshotIds,
      evidenceIds,
      invalidatesPriorDecisionIds: invalidatableDecisionIds,
      evaluatedAt,
    };
  }

  // 7. Bank feed snapshot coverage & freshness checks (No False Clean invariant)
  if (!latestSnapshot) {
    return {
      controlKey: 'cl.bank.reconciliation',
      result: 'missing_evidence',
      reasonCode: 'BANK_SNAPSHOT_MISSING',
      summary: 'No bank_feed snapshot has been recorded as of evaluation time.',
      cleanValidUntil: null,
      grossAmountClp,
      creditNotesTotalClp,
      netPayableClp,
      totalPaidClp: matchedPaidClp,
      remainingBalanceClp: netPayableClp - matchedPaidClp,
      matchedTransactionIds,
      duplicateTransactionIds: [],
      appliedCreditNoteIds,
      snapshotIds: baseSnapshotIds,
      evidenceIds: matchedTransactionIds,
      invalidatesPriorDecisionIds: [],
      evaluatedAt,
    };
  }

  if (latestSnapshot.status !== 'complete') {
    return {
      controlKey: 'cl.bank.reconciliation',
      result: 'missing_evidence',
      reasonCode: 'BANK_SNAPSHOT_INCOMPLETE',
      summary: `Latest bank_feed snapshot (${latestSnapshot.id}) has status '${latestSnapshot.status}'.`,
      cleanValidUntil: null,
      grossAmountClp,
      creditNotesTotalClp,
      netPayableClp,
      totalPaidClp: matchedPaidClp,
      remainingBalanceClp: netPayableClp - matchedPaidClp,
      matchedTransactionIds,
      duplicateTransactionIds: [],
      appliedCreditNoteIds,
      snapshotIds: baseSnapshotIds,
      evidenceIds: matchedTransactionIds,
      invalidatesPriorDecisionIds: [],
      evaluatedAt,
    };
  }

  const snapshotAgeMs = evalMs - latestSnapshot.recordedAt.getTime();
  const isWithinValidityWindow = latestSnapshot.validUntil.getTime() >= evalMs;
  const isWithinMaxAge = snapshotAgeMs >= 0 && snapshotAgeMs <= maxSnapshotAgeMs;

  if (!isWithinValidityWindow || !isWithinMaxAge) {
    return {
      controlKey: 'cl.bank.reconciliation',
      result: 'missing_evidence',
      reasonCode: 'BANK_SNAPSHOT_EXPIRED',
      summary: `Latest bank_feed snapshot (${latestSnapshot.id}) is stale or expired at evaluation time.`,
      cleanValidUntil: null,
      grossAmountClp,
      creditNotesTotalClp,
      netPayableClp,
      totalPaidClp: matchedPaidClp,
      remainingBalanceClp: netPayableClp - matchedPaidClp,
      matchedTransactionIds,
      duplicateTransactionIds: [],
      appliedCreditNoteIds,
      snapshotIds: baseSnapshotIds,
      evidenceIds: matchedTransactionIds,
      invalidatesPriorDecisionIds: [],
      evaluatedAt,
    };
  }

  // 8. Complete, fresh bank snapshot exists — evaluate settlement status
  if (matchedPaidClp === 0 && netPayableClp > 0) {
    return {
      controlKey: 'cl.bank.reconciliation',
      result: 'exception',
      reasonCode: 'PAYMENT_NOT_FOUND_IN_STATEMENT',
      summary: `No matching bank outflow found for net payable ${netPayableClp} CLP in complete bank snapshot ${latestSnapshot.id}.`,
      cleanValidUntil: null,
      grossAmountClp,
      creditNotesTotalClp,
      netPayableClp,
      totalPaidClp: 0,
      remainingBalanceClp: netPayableClp,
      matchedTransactionIds: [],
      duplicateTransactionIds: [],
      appliedCreditNoteIds,
      snapshotIds: baseSnapshotIds,
      evidenceIds: appliedCreditNoteIds,
      invalidatesPriorDecisionIds: invalidatableDecisionIds,
      evaluatedAt,
    };
  }

  if (matchedPaidClp < netPayableClp - toleranceClp) {
    const remaining = netPayableClp - matchedPaidClp;
    return {
      controlKey: 'cl.bank.reconciliation',
      result: 'exception',
      reasonCode: 'UNDERPAYMENT_OR_PARTIAL_PAYMENT',
      summary: `Partial payment of ${matchedPaidClp} CLP against net payable ${netPayableClp} CLP (remaining balance: ${remaining} CLP).`,
      cleanValidUntil: null,
      grossAmountClp,
      creditNotesTotalClp,
      netPayableClp,
      totalPaidClp: matchedPaidClp,
      remainingBalanceClp: remaining,
      matchedTransactionIds,
      duplicateTransactionIds: [],
      appliedCreditNoteIds,
      snapshotIds: baseSnapshotIds,
      evidenceIds: uniqueSorted([...matchedTransactionIds, ...appliedCreditNoteIds]),
      invalidatesPriorDecisionIds: invalidatableDecisionIds,
      evaluatedAt,
    };
  }

  // 9. Exact settlement (with or without partial credit note) backed by complete fresh snapshot
  const cleanValidUntil = new Date(
    Math.min(
      latestSnapshot.validUntil.getTime(),
      latestSnapshot.recordedAt.getTime() + maxSnapshotAgeMs,
      evalMs + maxSnapshotAgeMs,
    ),
  );
  const hasCreditNotes = creditNotesTotalClp > 0;

  return {
    controlKey: 'cl.bank.reconciliation',
    result: 'clean',
    reasonCode: hasCreditNotes
      ? 'RECONCILED_WITH_PARTIAL_CREDIT_NOTE'
      : 'RECONCILED_EXACT',
    summary: hasCreditNotes
      ? `Reconciled exact net payable ${netPayableClp} CLP (gross ${grossAmountClp} CLP minus ${creditNotesTotalClp} CLP credit notes) against complete bank snapshot ${latestSnapshot.id}.`
      : `Reconciled exact payment ${matchedPaidClp} CLP against complete bank snapshot ${latestSnapshot.id}.`,
    cleanValidUntil,
    grossAmountClp,
    creditNotesTotalClp,
    netPayableClp,
    totalPaidClp: matchedPaidClp,
    remainingBalanceClp: netPayableClp - matchedPaidClp,
    matchedTransactionIds,
    duplicateTransactionIds: [],
    appliedCreditNoteIds,
    snapshotIds: baseSnapshotIds,
    evidenceIds: uniqueSorted([...matchedTransactionIds, ...appliedCreditNoteIds]),
    invalidatesPriorDecisionIds: [],
    evaluatedAt,
  };
}

function indexPayables({ obligations, creditNotes = [], asOfRecordedAt }: Pick<BatchMatchInput, 'obligations' | 'creditNotes' | 'asOfRecordedAt'>) {
  const deductions = new Map<string, number>();
  for (const cn of creditNotes) {
    if (cn.recordedAt > asOfRecordedAt) continue;
    deductions.set(cn.obligationId, (deductions.get(cn.obligationId) ?? 0) + cn.amountClp);
  }
  return obligations
    .filter((o) => !NON_PAYABLE_DOCUMENT_TYPES.has(o.documentType) && o.recordedAt <= asOfRecordedAt)
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((obligation) => ({
      obligation,
      normalizedRut: normalizeRutCore(obligation.issuerRut),
      normalizedFolio: normalizeFolio(obligation.folio),
      netPayableClp: Math.max(0, obligation.amountClp - (deductions.get(obligation.id) ?? 0)),
    }));
}

export const BankAllocationSchema = z.object({
  obligationId: z.string().min(1),
  amountClp: z.number().int().nonnegative(),
});
export type BankAllocation = z.infer<typeof BankAllocationSchema>;

export const BankPaymentReviewSchema = z.object({
  supplierRut: z.string().nullable(),
  recordedAt: z.date(),
  allocations: z.array(BankAllocationSchema).optional(),
  previousTargets: z.array(z.string()).optional(),
  dismissedObligationIds: z.array(z.string()).optional(),
  remainderReason: z.string().nullable().optional(),
  advanceRut: z.string().nullable().optional(),
  unlistedAdvance: z.boolean().optional(),
});
export type BankPaymentReview = z.infer<typeof BankPaymentReviewSchema>;

export interface ReviewablePayment extends BankPaymentSummary {
  bankRuts: string[];
  allocatedFolio: string | null;
  allocations: BankAllocation[];
  proposedObligationId: string | null;
  review: BankPaymentReview | null;
  reopened: boolean;
}

/** A second payable DTE with the same supplier/folio invalidates even a previously unique link. */
export function ambiguousFolioTargets(obligations: readonly Obligation[], asOf: Date) {
  const first = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const o of obligations) {
    if (o.recordedAt > asOf || NON_PAYABLE_DOCUMENT_TYPES.has(o.documentType)) continue;
    const key = `${normalizeRutCore(o.issuerRut)}:${normalizeFolio(o.folio)}`;
    const prior = first.get(key);
    if (prior) { ambiguous.add(prior); ambiguous.add(o.id); }
    else first.set(key, o.id);
  }
  return ambiguous;
}

/** A human answer replaces the whole provisional allocation, including when it assigns nothing. */
export function effectiveBankTransactions(
  movements: readonly BankTransactionInput[], reviews: ReadonlyMap<string, BankPaymentReview>, asOf: Date,
  ambiguous: ReadonlySet<string>,
): BankTransactionInput[] {
  return movements.flatMap((tx) => {
    const answer = reviews.get(tx.id);
    if (!answer || answer.recordedAt > asOf) {
      return tx.matchedObligationId && !tx.confirmedAllocation && ambiguous.has(tx.matchedObligationId)
        ? [{ ...tx, matchedObligationId: null }]
        : [tx];
    }
    return (answer.allocations ?? []).map(({ obligationId, amountClp }) => ({
      ...tx, matchedObligationId: obligationId, amountClp, recordedAt: answer.recordedAt, confirmedAllocation: true,
    }));
  });
}

function invoiceReferences(tx: BankTransactionInput) {
  if (tx.invoiceFolios) return new Set(tx.invoiceFolios);
  const text = `${tx.counterpartyName ?? ''} ${tx.description ?? ''}`;
  // Older parser rows kept bank numbers in referenceFolio without their column provenance.
  const structured = tx.folios ? '' : tx.referenceFolio ?? '';
  return new Set(bankFolioTokens(`${structured} ${extractFolioFromDescription(text) ? text : ''}`));
}

/** Compare with the balance before this movement, not the balance its own provisional link left. */
function supplierExplains(tx: BankTransactionInput, rut: string, cutoff: number, tolerance: number,
  payables: ReturnType<typeof indexPayables>, paid: ReadonlyMap<string, number>, allocationId: string | undefined) {
  const named = invoiceReferences(tx);
  let combined = 0;
  const found = new Set<string>();
  for (const { obligation, normalizedRut, normalizedFolio, netPayableClp } of payables) {
    if (normalizedRut !== rut || obligation.issuedAt.getTime() >= cutoff) continue;
    const prior = (paid.get(obligation.id) ?? 0) - (allocationId === obligation.id ? tx.amountClp : 0);
    const balance = Math.max(0, netPayableClp - prior);
    if (Math.abs(tx.amountClp - netPayableClp) <= tolerance || Math.abs(tx.amountClp - balance) <= tolerance) return true;
    if (normalizedFolio && named.has(normalizedFolio)) {
      found.add(normalizedFolio);
      combined += balance;
    }
  }
  return named.size > 0 && found.size === named.size && tx.amountClp <= combined + tolerance;
}

/** An unexplained transfer holds every open invoice it could cover, even if provisionally allocated. */
export function findBankPaymentHolds(input: Omit<BatchMatchInput, 'bankTransactions' | 'matchWindowDays'> & {
  bankTransactions: readonly (BankTransactionInput & { matchStrategy?: BankTransactionMatchStrategy })[];
  dismissedMovements?: ReadonlyMap<string, ReadonlySet<string>>;
  reviews?: ReadonlyMap<string, BankPaymentReview>;
}) {
  const { prepaymentWindowDays = DEFAULT_PREPAYMENT_WINDOW_DAYS, toleranceClp = DEFAULT_RECONCILIATION_TOLERANCE_CLP } = input;
  const payables = indexPayables(input);
  const byId = new Map(payables.map((item) => [item.obligation.id, item]));
  const payments = input.bankTransactions.filter((tx) =>
    tx.direction === 'outflow' && !tx.reversed && tx.recordedAt <= input.asOfRecordedAt && tx.amountClp > 0);
  const paid = new Map<string, number>();
  const counts = new Map<string, number>();
  const ambiguous = ambiguousFolioTargets(input.obligations, input.asOfRecordedAt);
  const transactions = effectiveBankTransactions(payments, input.reviews ?? new Map(), input.asOfRecordedAt, ambiguous);
  for (const { matchedObligationId: id, amountClp } of transactions) {
    if (!id) continue;
    paid.set(id, (paid.get(id) ?? 0) + amountClp);
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const open = payables.map((item) => ({
    ...item, outstanding: item.netPayableClp - (paid.get(item.obligation.id) ?? 0),
  })).filter((item) => item.outstanding > 0);

  const linkedNotes = new Set(input.creditNotes?.filter((cn) => cn.recordedAt <= input.asOfRecordedAt).map((cn) => cn.id));
  const unlinkedSuppliers = new Set(input.obligations.filter((o) =>
    o.documentType === 'dte_61' && o.recordedAt <= input.asOfRecordedAt && !linkedNotes.has(o.id),
  ).map((o) => normalizeRutCore(o.issuerRut)));
  const unlinkedCreditNotes = new Set(open.filter((o) => unlinkedSuppliers.has(o.normalizedRut)).map((o) => o.obligation.id));
  const suppliers = new Set(payables.map((item) => item.normalizedRut));
  const held = new Map<string, BankPaymentSummary[]>();
  const paymentReviews: ReviewablePayment[] = [];
  const automaticPayments: ReviewablePayment[] = [];
  for (const tx of payments) {
    const allocation =
      tx.matchedObligationId && (tx.confirmedAllocation || !ambiguous.has(tx.matchedObligationId))
        ? byId.get(tx.matchedObligationId)
        : undefined;
    const stated = movementRut(tx, input.companyRut);
    const rut = stated && isValidRutCore(stated) && suppliers.has(stated) ? stated : null;
    const description = tx.description || tx.counterpartyName || '';
    const latest = input.reviews?.get(tx.id);
    const review = latest && latest.recordedAt <= input.asOfRecordedAt ? latest : null;
    const assigned = review
      ? (review.allocations?.reduce((sum, line) => sum + line.amountClp, 0) ?? 0)
      : tx.confirmedAllocation && allocation
        ? tx.amountClp
        : 0;
    const remaining = tx.amountClp - assigned;
    const movement = { id: tx.id, postedAt: tx.postedAt, amountClp: remaining, description };
    const text = `${tx.counterpartyName ?? ''} ${description}`;
    const folios = new Set([...tx.folios ?? [], ...bankFolioTokens(`${tx.referenceFolio ?? ''} ${text}`)]);
    const cutoff = chileDayMs(tx.postedAt) + (prepaymentWindowDays + 1) * MS_PER_DAY;
    const exact = !review && allocation && rut && rut === allocation.normalizedRut &&
      allocation.obligation.issuedAt.getTime() < cutoff && counts.get(allocation.obligation.id) === 1 &&
      tx.amountClp === allocation.netPayableClp;
    const allocations = review ? review.allocations ?? [] : allocation ? [{ obligationId: allocation.obligation.id, amountClp: tx.amountClp }] : [];
    const payment: ReviewablePayment = { ...movement, amountClp: tx.amountClp, bankRuts: movementRuts(tx, input.companyRut).filter(isValidRutCore),
      allocatedFolio: !review && allocation ? allocation.obligation.folio : null, allocations,
      proposedObligationId: exact ? allocation.obligation.id : null, review, reopened: false };
    if (exact && folios.size === 1 && allocation.normalizedFolio && folios.has(allocation.normalizedFolio) &&
        invoiceReferences(tx).has(allocation.normalizedFolio)) {
      automaticPayments.push(payment);
      continue;
    }
    paymentReviews.push(payment);
    if (remaining <= 0) continue;
    const limited = !review && rut && supplierExplains(tx, rut, cutoff, toleranceClp, payables, paid, allocation?.obligation.id);
    const unexplainedRemainder = Boolean(
      review &&
      assigned > 0 &&
      remaining > 0 &&
      !review.remainderReason &&
      !review.advanceRut &&
      !review.unlistedAdvance,
    );
    const reviewedSupplier = (!assigned || unexplainedRemainder) ? normalizeRutCore(review?.supplierRut) : null;
    for (const { obligation, normalizedRut, normalizedFolio, outstanding, netPayableClp } of open) {
      const formerTarget = reviewedSupplier && (obligation.id === tx.matchedObligationId || review?.previousTargets?.includes(obligation.id));
      if (!review?.advanceRut && !formerTarget && obligation.issuedAt.getTime() >= cutoff) continue;
      if (review ? review.dismissedObligationIds?.includes(obligation.id) : input.dismissedMovements?.get(obligation.id)?.has(tx.id)) continue;
      const sameAmount = Math.abs(outstanding - remaining) <= toleranceClp || Math.abs(netPayableClp - remaining) <= toleranceClp;
      const named = normalizedFolio !== null && folios.has(normalizedFolio);
      if (review?.advanceRut) {
        if (normalizedRut !== review.advanceRut) {
          if (stated === review.advanceRut || !(named || sameAmount)) continue;
          payment.reopened = true;
        }
      } else if (reviewedSupplier) {
        if (normalizedRut !== reviewedSupplier && !formerTarget) continue;
      } else if (unexplainedRemainder) {
        if (limited && normalizedRut !== rut && !named && !sameAmount) continue;
      } else if (review) {
        if ((rut && rut !== normalizedRut) || obligation.recordedAt <= review.recordedAt || !(named || sameAmount)) continue;
        payment.reopened = true;
      } else if (limited && normalizedRut !== rut && !named && !sameAmount) continue;
      const causes = held.get(obligation.id) ?? [];
      causes.push(movement);
      held.set(obligation.id, causes);
    }
  }
  return { held, unlinkedCreditNotes, paymentReviews, automaticPayments, paid, transactions, companyRut: input.companyRut ?? null };
}

/**
 * Pure deterministic batch matcher linking bank outflows to payable obligations.
 *
 * Matching precedence (fail-closed — NEVER guesses on ambiguity):
 * 0. Preserves existing `matchedObligationId` if pointing to a visible payable obligation.
 * 1. Explicit folio + normalized counterparty RUT (from structured fields or memo/description).
 * 2. Exact net-payable amount (within tolerance) + normalized counterparty RUT within date window.
 *
 * Multiple candidate obligations for a transaction are explicitly reported in `ambiguous`
 * rather than guessed, and each transaction is evaluated independently so order of input
 * arrays never alters matches or masks duplicate payments.
 */
export function matchBankTransactionsToObligations(
  input: BatchMatchInput,
): BatchMatchResult {
  const {
    bankTransactions,
    asOfRecordedAt,
    matchWindowDays = DEFAULT_MATCH_WINDOW_DAYS,
    prepaymentWindowDays = DEFAULT_PREPAYMENT_WINDOW_DAYS,
    toleranceClp = DEFAULT_RECONCILIATION_TOLERANCE_CLP,
  } = input;

  const asOfMs = asOfRecordedAt.getTime();
  const matchWindowMs = matchWindowDays * MS_PER_DAY;
  const prepaymentWindowMs = prepaymentWindowDays * MS_PER_DAY;

  const indexedObligations = indexPayables(input);
  const collisions = ambiguousFolioTargets(input.obligations, asOfRecordedAt);
  const obligationById = new Map(indexedObligations.map((item) => [item.obligation.id, item]));
  const siblingsByCollisionKey = new Map<string, string[]>();
  for (const item of indexedObligations) {
    if (!collisions.has(item.obligation.id)) continue;
    const key = `${item.normalizedRut}:${item.normalizedFolio}`;
    const list = siblingsByCollisionKey.get(key) ?? [];
    list.push(item.obligation.id);
    siblingsByCollisionKey.set(key, list);
  }
  const collisionGroupOf = (item: (typeof indexedObligations)[number]): string[] => {
    const key = `${item.normalizedRut}:${item.normalizedFolio}`;
    return siblingsByCollisionKey.get(key) ?? [item.obligation.id];
  };

  const sortedTransactions = [...bankTransactions].sort((a, b) =>
    compareByTimeThenId(a, b, (x) => x.postedAt.getTime()),
  );

  const matches: BankTransactionMatch[] = [];
  const ambiguous: AmbiguousTransactionMatch[] = [];
  const unmatchedTransactionIds: string[] = [];
  const linkedTransactions: BankTransactionInput[] = [];

  for (const tx of sortedTransactions) {
    if (tx.direction !== 'outflow' || tx.reversed || tx.recordedAt.getTime() > asOfMs) {
      linkedTransactions.push({ ...tx });
      continue;
    }

    // Pass 0: preserve valid explicit link
    if (tx.matchedObligationId) {
      const explicitTarget = obligationById.get(tx.matchedObligationId);
      if (explicitTarget) {
        if (tx.confirmedAllocation || !collisions.has(explicitTarget.obligation.id)) {
          matches.push({
            transactionId: tx.id,
            obligationId: explicitTarget.obligation.id,
            matchStrategy: 'explicit_link',
            matchedAmountClp: tx.amountClp,
            obligationNetPayableClp: explicitTarget.netPayableClp,
          });
          linkedTransactions.push({ ...tx, matchedObligationId: explicitTarget.obligation.id });
          continue;
        }
        ambiguous.push({
          transactionId: tx.id,
          candidateObligationIds: collisionGroupOf(explicitTarget),
          reason: 'MULTIPLE_OBLIGATIONS_MATCH_FOLIO_AND_RUT',
        });
        linkedTransactions.push({ ...tx, matchedObligationId: null });
        continue;
      }
    }

    const txRuts = movementRuts(tx, input.companyRut);
    const txRut = movementRut(tx, input.companyRut);
    const reference = normalizeFolio(tx.referenceFolio) ?? extractFolioFromDescription(tx.description);
    const txFolio = reference && invoiceReferences(tx).has(reference) ? reference : null;

    // Pass 1: explicit folio + normalized RUT
    if (txRut && txFolio) {
      const folioCandidates = indexedObligations.filter(
        (item) => item.normalizedRut === txRut && item.normalizedFolio === txFolio &&
          item.obligation.issuedAt.getTime() < chileDayMs(tx.postedAt) + prepaymentWindowMs + MS_PER_DAY,
      );

      if (folioCandidates.length === 1 && !collisions.has(folioCandidates[0]!.obligation.id)) {
        const target = folioCandidates[0]!;
        matches.push({
          transactionId: tx.id,
          obligationId: target.obligation.id,
          matchStrategy: 'folio_and_rut',
          matchedAmountClp: tx.amountClp,
          obligationNetPayableClp: target.netPayableClp,
        });
        linkedTransactions.push({ ...tx, matchedObligationId: target.obligation.id });
        continue;
      }

      if (
        folioCandidates.length > 1 ||
        (folioCandidates.length === 1 && collisions.has(folioCandidates[0]!.obligation.id))
      ) {
        const candidateObligationIds =
          folioCandidates.length > 1
            ? folioCandidates.map((c) => c.obligation.id)
            : collisionGroupOf(folioCandidates[0]!);
        ambiguous.push({
          transactionId: tx.id,
          candidateObligationIds,
          reason: 'MULTIPLE_OBLIGATIONS_MATCH_FOLIO_AND_RUT',
        });
        linkedTransactions.push({ ...tx, matchedObligationId: null });
        continue;
      }
    }

    // Pass 2: exact net-payable amount + normalized RUT within date window
    if (txRut) {
      const txPostedMs = tx.postedAt.getTime();
      const amountCandidates = indexedObligations.filter((item) => {
        if (item.normalizedRut !== txRut) return false;
        if (Math.abs(tx.amountClp - item.netPayableClp) > toleranceClp) return false;
        const issuedMs = item.obligation.issuedAt.getTime();
        const deltaMs = txPostedMs - issuedMs;
        return deltaMs >= -prepaymentWindowMs && deltaMs <= matchWindowMs;
      });

      if (amountCandidates.length === 1 && !collisions.has(amountCandidates[0]!.obligation.id)) {
        const target = amountCandidates[0]!;
        matches.push({
          transactionId: tx.id,
          obligationId: target.obligation.id,
          matchStrategy: 'exact_net_amount_and_rut',
          matchedAmountClp: tx.amountClp,
          obligationNetPayableClp: target.netPayableClp,
        });
        linkedTransactions.push({ ...tx, matchedObligationId: target.obligation.id });
        continue;
      }

      if (
        amountCandidates.length > 1 ||
        (amountCandidates.length === 1 && collisions.has(amountCandidates[0]!.obligation.id))
      ) {
        const candidateObligationIds =
          amountCandidates.length > 1
            ? amountCandidates.map((c) => c.obligation.id)
            : collisionGroupOf(amountCandidates[0]!);
        ambiguous.push({
          transactionId: tx.id,
          candidateObligationIds,
          reason:
            amountCandidates.length > 1
              ? 'MULTIPLE_OBLIGATIONS_MATCH_AMOUNT_AND_RUT'
              : 'MULTIPLE_OBLIGATIONS_MATCH_FOLIO_AND_RUT',
        });
        linkedTransactions.push({ ...tx, matchedObligationId: null });
        continue;
      }
    }

    // Multi-RUT fail-closed guard: when 2+ non-company RUTs appear on the bank row,
    // never auto-match, but still surface conservative ambiguity candidates so readiness
    // holds matching invoices instead of leaving them payable.
    if (!txRut && txRuts.length >= 2) {
      const multiRutSet = new Set(txRuts);
      const refs = invoiceReferences(tx);
      const folioCutoffMs = chileDayMs(tx.postedAt) + prepaymentWindowMs + MS_PER_DAY;
      const multiFolioCandidates =
        refs.size > 0
          ? indexedObligations.filter(
              (item) =>
                item.normalizedRut !== null &&
                multiRutSet.has(item.normalizedRut) &&
                item.normalizedFolio !== null &&
                refs.has(item.normalizedFolio) &&
                item.obligation.issuedAt.getTime() < folioCutoffMs,
            )
          : [];
      const txPostedMs = tx.postedAt.getTime();
      const multiAmountCandidates = indexedObligations.filter((item) => {
        if (item.normalizedRut === null || !multiRutSet.has(item.normalizedRut)) return false;
        if (Math.abs(tx.amountClp - item.netPayableClp) > toleranceClp) return false;
        const deltaMs = txPostedMs - item.obligation.issuedAt.getTime();
        return deltaMs >= -prepaymentWindowMs && deltaMs <= matchWindowMs;
      });
      const candidateObligationIds = uniqueSorted([
        ...multiFolioCandidates.flatMap((c) =>
          collisions.has(c.obligation.id) ? collisionGroupOf(c) : [c.obligation.id],
        ),
        ...multiAmountCandidates.flatMap((c) =>
          collisions.has(c.obligation.id) ? collisionGroupOf(c) : [c.obligation.id],
        ),
      ]);
      if (candidateObligationIds.length > 0) {
        ambiguous.push({
          transactionId: tx.id,
          candidateObligationIds,
          reason:
            multiFolioCandidates.length > 0
              ? 'MULTIPLE_OBLIGATIONS_MATCH_FOLIO_AND_RUT'
              : 'MULTIPLE_OBLIGATIONS_MATCH_AMOUNT_AND_RUT',
        });
        linkedTransactions.push({ ...tx, matchedObligationId: null });
        continue;
      }
    }

    unmatchedTransactionIds.push(tx.id);
    linkedTransactions.push({ ...tx, matchedObligationId: null });
  }

  return {
    matches,
    ambiguous,
    unmatchedTransactionIds,
    linkedTransactions,
  };
}
