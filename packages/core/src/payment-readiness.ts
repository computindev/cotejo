import { z } from 'zod';
import { BankPaymentSummarySchema } from './reconcile-payments.js';
import { PurchasesCoverageSchema, purchasesCoverageGap, type PurchasesCoverage } from './purchases-coverage.js';
import { BankCoverageSchema, bankCoverageGap, type BankCoverage } from './rpetc-coverage.js';
import {
  ControlResultSchema,
  DocumentTypeSchema,
  PriorDecisionSchema,
  type DocumentType,
  type PriorDecision,
} from './types.js';

/**
 * M10 Payment Readiness ("Semáforo de Pagos") — the SINGLE pure truth engine that
 * governs the Semáforo home, the payment-batch export gate, the post-upload delta,
 * the daily digest, and the read-only MCP `get_semaforo` tool.
 *
 * Pure TypeScript + Zod: zero DB, zero HTTP, zero wall-clock reads. The caller passes
 * `evaluatedAt` (read from PostgreSQL `clock_timestamp()` inside the same snapshot).
 *
 * 13-rule first-match-wins precedence:
 *   1. C1 `not_applicable`                                         -> gris     / no_aplica
 *   2. C1 cession exception | unassessed cession evidence | any
 *      confirmed cession evidence                                  -> rojo     / cedida
 *   3. C3 exception | active `mark_duplicate` | C2
 *      DUPLICATE_PAYMENT_DETECTED / OVERPAYMENT_IGNORING_CREDIT_NOTE -> rojo   / duplicada
 *      (a mere economic candidate paid for its exact net goes on to rule 5)
 *   4. C4 CREDIT_NOTE_INOPONIBLE_LEY_19983                         -> rojo     / nota_credito
 *   5. matched confirmed bank outflows >= netPayable (> 0) or
 *      confirmed bank settlement                                   -> gris     / pagada
 *      (derived from `bank_tx` evidence, NEVER from the C2 verdict, so a later
 *       `partial` cartola can never resurrect an already-paid invoice)
 *      Open balance with a possible bank payment, an unlinked credit
 *      note or an incomplete purchases file                       -> amarillo / retenida
 *   6. 0 < matched outflows < netPayable                           -> amarillo / pago_parcial
 *   7. netPayable <= 0                                             -> gris     / sin_saldo
 *   8. already exported in a payment batch with no newer active
 *      `approve_for_payment` decision after that export            -> gris     / en_nomina
 *   9. active hold / redirect / escalate decision, another
 *      blocking C4 exception (e.g. CLAIM_WINDOW_EXPIRING_URGENT),
 *      or post-export reconciliation / legacy partial-evidence hold -> amarillo / retenida
 *  10. C1 missing, not clean, no TTL, or TTL <= evaluatedAt, or
 *      (when supplied) bank statements or purchases coverage missing,
 *      incomplete, expired, or not covering every required day/month -> amarillo / sin_verificar
 *  11. clean & unexpired, < 2h remaining, NO active approval        -> amarillo / vence_pronto
 *  12. clean & unexpired, no active approval                        -> verde    / por_aprobar
 *  13. clean & unexpired, active approval                           -> verde    / lista
 *      (an approved item with < 2h remaining stays `lista` with caveat `EXPIRES_SOON`)
 *
 * INVARIANT (property-tested): `exportable === (light === 'verde' && state === 'lista')`.
 * `rojo`, `amarillo`, `gris` and `por_aprobar` are NEVER exportable, and every `verde`
 * result carries `validUntil > evaluatedAt`: the earliest deadline of the active evidence.
 */

export const READINESS_EXPIRES_SOON_MS = 2 * 60 * 60 * 1000;

export const ReadinessLightSchema = z.enum(['verde', 'amarillo', 'rojo', 'gris']);
export type ReadinessLight = z.infer<typeof ReadinessLightSchema>;

export const READINESS_LIGHTS: readonly ReadinessLight[] = ['verde', 'amarillo', 'rojo', 'gris'];

export const ReadinessStateSchema = z.enum([
  'lista',
  'por_aprobar',
  'cedida',
  'duplicada',
  'nota_credito',
  'sin_verificar',
  'vence_pronto',
  'pago_parcial',
  'retenida',
  'pagada',
  'en_nomina',
  'sin_saldo',
  'no_aplica',
]);
export type ReadinessState = z.infer<typeof ReadinessStateSchema>;

export const READINESS_STATES: readonly ReadinessState[] = ReadinessStateSchema.options;

/** Canonical light for every state (a state always maps to exactly one light). */
export const READINESS_STATE_LIGHT: Readonly<Record<ReadinessState, ReadinessLight>> = {
  lista: 'verde',
  por_aprobar: 'verde',
  cedida: 'rojo',
  duplicada: 'rojo',
  nota_credito: 'rojo',
  sin_verificar: 'amarillo',
  vence_pronto: 'amarillo',
  pago_parcial: 'amarillo',
  retenida: 'amarillo',
  pagada: 'gris',
  en_nomina: 'gris',
  sin_saldo: 'gris',
  no_aplica: 'gris',
};

/** Stable machine-readable rule id (1..13) for each state (audit/debug only). */
export const READINESS_STATE_RULE: Readonly<Record<ReadinessState, number>> = {
  no_aplica: 1,
  cedida: 2,
  duplicada: 3,
  nota_credito: 4,
  pagada: 5,
  pago_parcial: 6,
  sin_saldo: 7,
  en_nomina: 8,
  retenida: 9,
  sin_verificar: 10,
  vence_pronto: 11,
  por_aprobar: 12,
  lista: 13,
};

export const ReadinessRecommendedActionSchema = z.enum([
  'export_payment',
  'approve_for_payment',
  'approve_or_refresh_rpetc',
  'refresh_rpetc',
  'approve_or_upload_bank_statement',
  'upload_bank_statement',
  'complete_purchases',
  'redirect_to_cessionaire',
  'review_duplicate',
  'review_credit_note',
  'reconcile_partial_payment',
  'review_hold',
  'none',
]);
export type ReadinessRecommendedAction = z.infer<typeof ReadinessRecommendedActionSchema>;

export const ReadinessBlockerSchema = z.enum([
  'DOCUMENT_NOT_PAYABLE',
  'CESSION_DETECTED',
  'CESSION_EVIDENCE_UNASSESSED',
  'DUPLICATE_OBLIGATION',
  'MARKED_DUPLICATE',
  'DUPLICATE_PAYMENT_DETECTED',
  'OVERPAYMENT_IGNORING_CREDIT_NOTE',
  'CREDIT_NOTE_INOPONIBLE',
  'ALREADY_PAID',
  'PARTIAL_PAYMENT',
  'NO_BALANCE',
  'ALREADY_IN_PAYMENT_BATCH',
  'HELD_BY_DECISION',
  'CLAIM_WINDOW_BLOCKING',
  'UNLINKED_CREDIT_NOTE',
  'AMBIGUOUS_BANK_PAYMENT',
  'PURCHASES_INCOMPLETE',
  'BANK_STATEMENT_PARTIAL',
  'RCV_SNAPSHOT_PARTIAL',
  'RPETC_MISSING',
  'RPETC_NOT_CLEAN',
  'RPETC_EXPIRED',
  'RPETC_EXPIRES_SOON',
  'BANK_STATEMENT_MISSING',
  'BANK_STATEMENT_INCOMPLETE',
  'BANK_STATEMENT_EXPIRED',
  'BANK_PERIOD_NOT_COVERED',
  'BANK_STATEMENT_EXPIRES_SOON',
  'PURCHASES_MONTH_MISSING',
  'PURCHASES_EXPIRE_SOON',
  'APPROVAL_MISSING',
  'ALREADY_SETTLED_AT_BANK_CONFIRMED',
  'POST_EXPORT_RECONCILIATION_REQUIRED',
]);
export type ReadinessBlocker = z.infer<typeof ReadinessBlockerSchema>;

export const ReadinessCaveatSchema = z.enum([
  'EXPIRES_SOON',
  'APPROVAL_SUPERSEDED',
  'APPROVAL_REVOKED',
  'CREDIT_NOTE_APPLIED',
  'PAID_AFTER_BATCH',
  'OVERPAID',
  'REAPPROVED_AFTER_BATCH',
]);
export type ReadinessCaveat = z.infer<typeof ReadinessCaveatSchema>;

export const ReadinessControlFactSchema = z.object({
  assessmentId: z.string().min(1),
  result: ControlResultSchema,
  reasonCode: z.string().min(1),
  cleanValidUntil: z.date().nullable(),
  recordedAt: z.date(),
});
export type ReadinessControlFact = z.infer<typeof ReadinessControlFactSchema>;

export const ReadinessDecisionFactSchema = z.object({
  id: z.string().min(1),
  action: PriorDecisionSchema.shape.action,
  status: PriorDecisionSchema.shape.status,
  /** When the decision itself was recorded (NOT its latest status event). */
  recordedAt: z.date(),
});
export type ReadinessDecisionFact = z.infer<typeof ReadinessDecisionFactSchema>;

export const PaymentReadinessFactsSchema = z.object({
  obligationId: z.string().min(1),
  documentType: DocumentTypeSchema,
  grossAmountClp: z.number().int().nonnegative(),
  /** Sum of DISTINCT linked `dte_61` credit notes. */
  creditNoteDeductionClp: z.number().int().nonnegative(),
  /** Latest Control #1 (`cl.sii.rpetc_cession`). */
  cession: ReadinessControlFactSchema.nullable(),
  /** Latest Control #2 (`cl.bank.reconciliation`). */
  reconciliation: ReadinessControlFactSchema.nullable(),
  /** Latest Control #3 (`cl.duplicate_obligation`). */
  duplicate: ReadinessControlFactSchema.nullable(),
  /** Latest Control #4 (`cl.sii_8day_claim_window`). */
  claimWindow: ReadinessControlFactSchema.nullable(),
  /** Count of persisted `sii_rpetc_cession` evidence rows for this obligation. */
  confirmedCessionEvidenceCount: z.number().int().nonnegative(),
  /** Cession evidence recorded at/after the latest C1 assessment (or with no/clean C1). */
  hasUnassessedCessionEvidence: z.boolean(),
  /** Sum of confirmed, non-reversed, matched `bank_tx` OUTFLOW evidence (CLP). */
  matchedBankOutflowClp: z.number().int().nonnegative(),
  /** Unexplained bank transfers that could cover this invoice (`findBankPaymentHolds`). */
  ambiguousBankPayments: z.array(BankPaymentSummarySchema).optional(),
  /** True when the supplier has an unlinked `dte_61` credit note that could reduce this invoice. */
  hasUnlinkedCreditNote: z.boolean().optional(),
  /** Why a purchases file of the company may have lost a credit note (`resolvePurchasesHold`), or null. */
  purchasesHold: z.string().nullable().optional(),
  /** Do the bank statements cover every day since a week before the issue date, in every account? */
  bankCoverage: BankCoverageSchema.optional(),
  /** Were the purchases of every month since the issue date loaded? */
  purchasesCoverage: PurchasesCoverageSchema.optional(),
  /** Latest decision for the obligation with its latest status. */
  latestDecision: ReadinessDecisionFactSchema.nullable(),
  /** `recorded_at` of the latest `payment_batch_items` row for this obligation. */
  latestBatchRecordedAt: z.date().nullable(),
  latestBatchId: z.string().min(1).nullable().optional(),
  /** Unlinked `dte_61` credit notes from the same supplier that could affect this invoice. */
  unlinkedCreditNoteCount: z.number().int().nonnegative().optional(),
  /** Unassigned bank outflows that ambiguously match this invoice as a candidate. */
  ambiguousBankPaymentCount: z.number().int().nonnegative().optional(),
  /** True when the purchases (`sii_rcv`) evidence covering this invoice is incomplete (`partial`/`failed`). */
  rcvSnapshotPartial: z.boolean().optional(),
  /** True when the latest bank statement (`bank_feed`) snapshot is incomplete (`partial`/`failed`). */
  bankSnapshotPartial: z.boolean().optional(),
  /** True when a prior payment batch containing this invoice was confirmed settled at the bank. */
  settledAtBankConfirmed: z.boolean().optional(),
  /** True when a prior payment batch containing this invoice was superseded post-export and still requires reconciliation. */
  postExportReconciliationRequired: z.boolean().optional(),
});
export type PaymentReadinessFacts = z.infer<typeof PaymentReadinessFactsSchema>;

/** `ok` = checked and nothing found; `missing` = its evidence is not in place; `review` = a person must look; `conflict` = do not pay. */
export const ReadinessCheckSchema = z.enum(['ok', 'missing', 'review', 'conflict']);
export type ReadinessCheck = z.infer<typeof ReadinessCheckSchema>;

/** Every control on its own: `blockers` stops at the first rule that applies, so it cannot say what else is pending. */
export const ReadinessChecksSchema = z.object({
  cession: ReadinessCheckSchema,
  /** Could a credit note reduce it? */
  creditNotes: ReadinessCheckSchema,
  bank: ReadinessCheckSchema,
  duplicate: ReadinessCheckSchema,
  approval: ReadinessCheckSchema,
});
export type ReadinessChecks = z.infer<typeof ReadinessChecksSchema>;

export const PaymentReadinessResultSchema = z.object({
  obligationId: z.string().min(1),
  light: ReadinessLightSchema,
  state: ReadinessStateSchema,
  rule: z.number().int().min(1).max(13),
  exportable: z.boolean(),
  grossAmountClp: z.number().int().nonnegative(),
  creditNoteDeductionClp: z.number().int().nonnegative(),
  netPayableClp: z.number().int().nonnegative(),
  paidClp: z.number().int().nonnegative(),
  outstandingClp: z.number().int().nonnegative(),
  blockers: z.array(ReadinessBlockerSchema),
  checks: ReadinessChecksSchema,
  ambiguousBankPayments: z.array(BankPaymentSummarySchema),
  bankCoverage: BankCoverageSchema.optional(),
  purchasesCoverage: PurchasesCoverageSchema.optional(),
  purchasesHold: z.string().nullable(),
  caveats: z.array(ReadinessCaveatSchema),
  validUntil: z.date().nullable(),
  hasActiveApproval: z.boolean(),
  recommendedAction: ReadinessRecommendedActionSchema,
  evaluatedAt: z.date(),
});
export type PaymentReadinessResult = z.infer<typeof PaymentReadinessResultSchema>;

const DUPLICATE_RECONCILIATION_CODES: ReadonlySet<string> = new Set([
  'DUPLICATE_PAYMENT_DETECTED',
  'OVERPAYMENT_IGNORING_CREDIT_NOTE',
]);

const HOLD_ACTIONS: ReadonlySet<PriorDecision['action']> = new Set([
  'hold_payment',
  'redirect_to_cessionaire',
  'escalate',
]);

const NON_PAYABLE_DOCUMENT_TYPES: ReadonlySet<DocumentType> = new Set(['dte_61']);

function isActive(decision: ReadinessDecisionFact | null, action?: PriorDecision['action']) {
  if (!decision || decision.status !== 'active') return false;
  return action === undefined ? true : decision.action === action;
}

/** Independent decision facts also used when a projection must report every concurrent veto. */
export function readinessDecisionFacts({ latestDecision: decision, latestBatchRecordedAt }: PaymentReadinessFacts) {
  const approved = isActive(decision, 'approve_for_payment');
  return {
    approved,
    markedDuplicate: isActive(decision, 'mark_duplicate'),
    held: decision !== null && decision.status === 'active' && HOLD_ACTIONS.has(decision.action),
    reapproved: latestBatchRecordedAt !== null && approved && decision !== null && decision.recordedAt > latestBatchRecordedAt,
  };
}

function safeClp(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(value);
}

/** Unexpired deadlines of the evidence behind a payment: cessions, bank statements and purchases. */
function evidenceAt(facts: PaymentReadinessFacts, evaluatedAt: Date) {
  const { cession, bankCoverage, purchasesCoverage } = facts;
  const cessionValidUntil =
    cession?.result === 'clean' && cession.cleanValidUntil && cession.cleanValidUntil > evaluatedAt
      ? cession.cleanValidUntil
      : null;
  const bank: BankCoverage | undefined =
    bankCoverage === undefined
      ? undefined
      : bankCoverage.covered && bankCoverage.validUntil <= evaluatedAt
        ? bankCoverageGap('BANK_STATEMENT_EXPIRED')
        : bankCoverage;
  const purchases: PurchasesCoverage | undefined =
    purchasesCoverage === undefined
      ? undefined
      : purchasesCoverage.covered && purchasesCoverage.validUntil <= evaluatedAt
        ? purchasesCoverageGap([], [])
        : purchasesCoverage;
  const bankOk = bank === undefined || bank.covered;
  const purchasesOk = purchases === undefined || purchases.covered;
  const deadlines = [
    ...(cessionValidUntil ? [cessionValidUntil.getTime()] : []),
    ...(bank?.covered ? [bank.validUntil.getTime()] : []),
    ...(purchases?.covered ? [purchases.validUntil.getTime()] : []),
  ];
  const validUntil =
    cessionValidUntil && bankOk && purchasesOk ? new Date(Math.min(...deadlines)) : null;
  return { cessionValidUntil, bank, purchases, validUntil };
}

function checksFromEvidence(
  facts: PaymentReadinessFacts,
  { cessionValidUntil, bank, purchases }: ReturnType<typeof evidenceAt>,
): ReadinessChecks {
  const { cession, reconciliation, duplicate, claimWindow, latestDecision } = facts;
  const check = (conflict: boolean, review: boolean, proven: boolean): ReadinessCheck =>
    conflict ? 'conflict' : review ? 'review' : proven ? 'ok' : 'missing';
  const inoponible = claimWindow?.result === 'exception' && claimWindow.reasonCode === 'CREDIT_NOTE_INOPONIBLE_LEY_19983';
  const held = latestDecision?.status === 'active' && HOLD_ACTIONS.has(latestDecision.action);
  const ambiguousBank = (facts.ambiguousBankPayments?.length ?? 0) > 0 || (facts.ambiguousBankPaymentCount ?? 0) > 0;
  const unlinkedCn = Boolean(facts.hasUnlinkedCreditNote) || (facts.unlinkedCreditNoteCount ?? 0) > 0;
  const purchasesHold = facts.purchasesHold ?? null;
  return {
    cession: check(
      cession?.result === 'exception' || facts.hasUnassessedCessionEvidence || facts.confirmedCessionEvidenceCount > 0,
      false,
      cessionValidUntil !== null,
    ),
    creditNotes: check(
      inoponible,
      unlinkedCn || purchasesHold !== null,
      purchases !== undefined ? purchases.covered : !facts.rcvSnapshotPartial,
    ),
    bank: check(
      reconciliation?.result === 'exception' && DUPLICATE_RECONCILIATION_CODES.has(reconciliation.reasonCode),
      ambiguousBank || safeClp(facts.matchedBankOutflowClp) > 0 || Boolean(facts.settledAtBankConfirmed) || Boolean(facts.postExportReconciliationRequired),
      bank !== undefined ? bank.covered : !facts.bankSnapshotPartial,
    ),
    duplicate: check(duplicate?.result === 'exception' || isActive(latestDecision, 'mark_duplicate'), false, duplicate?.result === 'clean'),
    approval: check(false, held || (claimWindow?.result === 'exception' && !inoponible), isActive(latestDecision, 'approve_for_payment')),
  };
}

/** Independent status of every control at `evaluatedAt`, regardless of which rule decided `state`. */
export function checksAt(facts: PaymentReadinessFacts, evaluatedAt: Date): ReadinessChecks {
  return checksFromEvidence(facts, evidenceAt(facts, evaluatedAt));
}

/** Until when this invoice may be approved or paid, or null when its evidence is not in place. */
export function paymentEvidenceValidUntil(facts: PaymentReadinessFacts, evaluatedAt: Date): Date | null {
  return evidenceAt(facts, evaluatedAt).validUntil;
}

/**
 * Pure, deterministic payment readiness evaluator. See module docs for the 13 rules.
 */
export function evaluatePaymentReadiness(
  facts: PaymentReadinessFacts,
  evaluatedAt: Date,
): PaymentReadinessResult {
  const nowMs = evaluatedAt.getTime();
  const grossAmountClp = safeClp(facts.grossAmountClp);
  const creditNoteDeductionClp = safeClp(facts.creditNoteDeductionClp);
  const netPayableClp = NON_PAYABLE_DOCUMENT_TYPES.has(facts.documentType)
    ? 0
    : Math.max(0, grossAmountClp - creditNoteDeductionClp);
  const paidClp = safeClp(facts.matchedBankOutflowClp);
  const outstandingClp = Math.max(0, netPayableClp - paidClp);

  const c1 = facts.cession;
  const c2 = facts.reconciliation;
  const c3 = facts.duplicate;
  const c4 = facts.claimWindow;
  const decision = facts.latestDecision;
  const { approved: hasActiveApproval, markedDuplicate, held, reapproved } = readinessDecisionFacts(facts);
  const ambiguousBankPayments = facts.ambiguousBankPayments ?? [];
  const purchasesHold = facts.purchasesHold ?? null;

  const caveats: ReadinessCaveat[] = [];
  if (creditNoteDeductionClp > 0 && netPayableClp > 0) caveats.push('CREDIT_NOTE_APPLIED');
  if (decision && decision.action === 'approve_for_payment') {
    if (decision.status === 'superseded_by_recheck') caveats.push('APPROVAL_SUPERSEDED');
    if (decision.status === 'revoked') caveats.push('APPROVAL_REVOKED');
  }

  const evidence = evidenceAt(facts, evaluatedAt);
  const checks = checksFromEvidence(facts, evidence);

  const build = (
    state: ReadinessState,
    blockers: ReadinessBlocker[],
    recommendedAction: ReadinessRecommendedAction,
    extraCaveats: ReadinessCaveat[] = [],
  ): PaymentReadinessResult => {
    const light = READINESS_STATE_LIGHT[state];
    const exportable = light === 'verde' && state === 'lista';
    const validUntil =
      state === 'lista' || state === 'por_aprobar' || state === 'vence_pronto'
        ? evidence.validUntil
        : null;
    return {
      obligationId: facts.obligationId,
      light,
      state,
      rule: READINESS_STATE_RULE[state],
      exportable,
      grossAmountClp,
      creditNoteDeductionClp,
      netPayableClp,
      paidClp,
      outstandingClp,
      blockers,
      checks,
      ambiguousBankPayments,
      ...(evidence.bank !== undefined ? { bankCoverage: evidence.bank } : {}),
      ...(evidence.purchases !== undefined ? { purchasesCoverage: evidence.purchases } : {}),
      purchasesHold,
      caveats: dedupe([...caveats, ...extraCaveats]),
      validUntil,
      hasActiveApproval,
      recommendedAction,
      evaluatedAt,
    };
  };

  // Rule 1 — document not subject to payment control (e.g. DTE 61 credit note).
  if (c1?.result === 'not_applicable') {
    return build('no_aplica', ['DOCUMENT_NOT_PAYABLE'], 'none');
  }

  // Rule 2 — cession to a factoring/cessionaire (confirmed or not yet assessed).
  const c1CessionException = c1?.result === 'exception';
  if (
    c1CessionException ||
    facts.hasUnassessedCessionEvidence ||
    facts.confirmedCessionEvidenceCount > 0
  ) {
    const blockers: ReadinessBlocker[] = [];
    if (c1CessionException || facts.confirmedCessionEvidenceCount > 0) {
      blockers.push('CESSION_DETECTED');
    }
    if (facts.hasUnassessedCessionEvidence) blockers.push('CESSION_EVIDENCE_UNASSESSED');
    return build('cedida', blockers, 'redirect_to_cessionaire');
  }

  // Rule 3 — duplicate obligation / duplicate payment.
  const dupBlockers: ReadinessBlocker[] = [];
  if (c3?.result === 'exception') dupBlockers.push('DUPLICATE_OBLIGATION');
  if (markedDuplicate) dupBlockers.push('MARKED_DUPLICATE');
  if (c2?.result === 'exception' && DUPLICATE_RECONCILIATION_CODES.has(c2.reasonCode)) {
    dupBlockers.push(
      c2.reasonCode === 'DUPLICATE_PAYMENT_DETECTED'
        ? 'DUPLICATE_PAYMENT_DETECTED'
        : 'OVERPAYMENT_IGNORING_CREDIT_NOTE',
    );
  }
  // Looking like another invoice says nothing about one already paid exactly:
  // the unpaid twin keeps the duplicate alert while the exact-net paid invoice reads `pagada`.
  const isPaidCandidate =
    dupBlockers.length === 1 &&
    c3?.result === 'exception' &&
    c3.reasonCode === 'ECONOMIC_DUPLICATE_CANDIDATE' &&
    paidClp > 0 &&
    paidClp === netPayableClp;
  if (dupBlockers.length > 0 && !isPaidCandidate) {
    return build('duplicada', dupBlockers, 'review_duplicate');
  }

  // Rule 4 — credit note inoponible under Ley 19.983.
  if (c4?.result === 'exception' && c4.reasonCode === 'CREDIT_NOTE_INOPONIBLE_LEY_19983') {
    return build('nota_credito', ['CREDIT_NOTE_INOPONIBLE'], 'review_credit_note');
  }

  // Rule 5 — fully paid according to persisted bank_tx evidence or confirmed bank settlement.
  const settledByBankTx = paidClp > 0 && paidClp >= netPayableClp;
  if (settledByBankTx || facts.settledAtBankConfirmed) {
    const blockers: ReadinessBlocker[] = [];
    if (settledByBankTx) blockers.push('ALREADY_PAID');
    if (facts.settledAtBankConfirmed) blockers.push('ALREADY_SETTLED_AT_BANK_CONFIRMED');
    const extra: ReadinessCaveat[] = [];
    if (settledByBankTx && paidClp > netPayableClp) extra.push('OVERPAID');
    if (facts.latestBatchRecordedAt) extra.push('PAID_AFTER_BATCH');
    return build('pagada', blockers, 'none', extra);
  }

  // An unexplained transfer can cover the remaining balance, including after a partial payment.
  if (outstandingClp > 0 && (ambiguousBankPayments.length > 0 || facts.hasUnlinkedCreditNote || purchasesHold)) {
    const blockers: ReadinessBlocker[] = [];
    if (ambiguousBankPayments.length > 0) blockers.push('AMBIGUOUS_BANK_PAYMENT');
    if (facts.hasUnlinkedCreditNote) blockers.push('UNLINKED_CREDIT_NOTE');
    if (purchasesHold) blockers.push('PURCHASES_INCOMPLETE');
    return build('retenida', blockers, blockers[0] === 'PURCHASES_INCOMPLETE' ? 'complete_purchases' : 'review_hold');
  }

  // Rule 6 — partially paid.
  if (paidClp > 0 && paidClp < netPayableClp) {
    return build('pago_parcial', ['PARTIAL_PAYMENT'], 'reconcile_partial_payment');
  }

  // Rule 7 — nothing left to pay (credit notes cover the invoice, or zero amount).
  if (netPayableClp <= 0) {
    return build('sin_saldo', ['NO_BALANCE'], 'none');
  }

  // Rule 8 — already exported in an immutable payment batch.
  if (facts.latestBatchRecordedAt) {
    if (!reapproved) {
      return build('en_nomina', ['ALREADY_IN_PAYMENT_BATCH'], 'none');
    }
    caveats.push('REAPPROVED_AFTER_BATCH');
  }

  // Rule 9 — held by a human decision, a blocking claim-window exception, post-export reconciliation,
  // or legacy unlinked credit note / ambiguous bank payment / partial snapshot indicators.
  const holdBlockers: ReadinessBlocker[] = [];
  if (held) {
    holdBlockers.push('HELD_BY_DECISION');
  }
  if (c4?.result === 'exception') {
    holdBlockers.push('CLAIM_WINDOW_BLOCKING');
  }
  if ((facts.unlinkedCreditNoteCount ?? 0) > 0) {
    holdBlockers.push('UNLINKED_CREDIT_NOTE');
  }
  if ((facts.ambiguousBankPaymentCount ?? 0) > 0) {
    holdBlockers.push('AMBIGUOUS_BANK_PAYMENT');
  }
  if (facts.rcvSnapshotPartial) {
    holdBlockers.push('RCV_SNAPSHOT_PARTIAL');
  }
  if (facts.bankSnapshotPartial) {
    holdBlockers.push('BANK_STATEMENT_PARTIAL');
  }
  if (facts.postExportReconciliationRequired) {
    holdBlockers.push('POST_EXPORT_RECONCILIATION_REQUIRED');
  }
  if (holdBlockers.length > 0) {
    const recommendedAction: ReadinessRecommendedAction =
      holdBlockers.includes('UNLINKED_CREDIT_NOTE')
        ? 'review_credit_note'
        : holdBlockers.includes('AMBIGUOUS_BANK_PAYMENT') ||
            holdBlockers.includes('BANK_STATEMENT_PARTIAL')
          ? 'reconcile_partial_payment'
          : 'review_hold';
    return build('retenida', holdBlockers, recommendedAction);
  }

  // Rule 10 — no complete, unexpired cessions files (No False Clean), bank statements or purchases of every month.
  const { cessionValidUntil, bank, purchases, validUntil } = evidence;
  if (!validUntil) {
    const blockers: ReadinessBlocker[] = [];
    if (!cessionValidUntil) {
      blockers.push(!c1 ? 'RPETC_MISSING' : c1.result === 'clean' ? 'RPETC_EXPIRED' : 'RPETC_NOT_CLEAN');
    }
    if (bank && !bank.covered) blockers.push(bank.gap);
    if (purchases && !purchases.covered) blockers.push('PURCHASES_MONTH_MISSING');
    const nextFile = !bank || bank.covered ? 'complete_purchases' : 'upload_bank_statement';
    return build('sin_verificar', blockers, cessionValidUntil ? nextFile : 'refresh_rpetc');
  }

  const isSoon = (deadline: Date) => deadline.getTime() - nowMs < READINESS_EXPIRES_SOON_MS;
  const expiresSoon = isSoon(validUntil);

  if (!hasActiveApproval) {
    // Rule 11 — clean but about to expire and not yet approved.
    if (expiresSoon) {
      const cessionSoon = isSoon(cessionValidUntil!);
      const bankSoon = Boolean(bank?.covered && isSoon(bank.validUntil));
      const purchasesSoon = Boolean(purchases?.covered && isSoon(purchases.validUntil));
      const nextFile = bankSoon ? 'approve_or_upload_bank_statement' : 'complete_purchases';
      return build(
        'vence_pronto',
        [
          ...(cessionSoon ? (['RPETC_EXPIRES_SOON'] as const) : []),
          ...(bankSoon ? (['BANK_STATEMENT_EXPIRES_SOON'] as const) : []),
          ...(purchasesSoon ? (['PURCHASES_EXPIRE_SOON'] as const) : []),
          'APPROVAL_MISSING',
        ],
        cessionSoon ? 'approve_or_refresh_rpetc' : nextFile,
        ['EXPIRES_SOON'],
      );
    }
    // Rule 12 — clean, waiting for human approval.
    return build('por_aprobar', ['APPROVAL_MISSING'], 'approve_for_payment');
  }

  // Rule 13 — clean, unexpired, actively approved: the ONLY exportable state.
  return build('lista', [], 'export_payment', expiresSoon ? ['EXPIRES_SOON'] : []);
}

function dedupe<T>(values: readonly T[]): T[] {
  return Array.from(new Set(values));
}

// ---------------------------------------------------------------------------
// Whole-entity summary
// ---------------------------------------------------------------------------

export interface ReadinessSummaryItem {
  obligationId: string;
  light: ReadinessLight;
  state: ReadinessState;
  exportable: boolean;
  netPayableClp: number;
  outstandingClp: number;
  hasActiveApproval: boolean;
  /** Held because a bank payment may already cover it. */
  possiblyPaid?: boolean;
  folio?: string | null;
  issuerRut?: string | null;
  issuerName?: string | null;
  validUntil?: Date | null;
}

export interface ReadinessLightTotals {
  count: number;
  /** Sum of net payable CLP (gross minus distinct linked credit notes). */
  netClp: number;
  /** Sum of outstanding CLP (net payable minus matched bank outflows). */
  outstandingClp: number;
}

export interface ReadinessSummary {
  totalCount: number;
  totalNetClp: number;
  byLight: Record<ReadinessLight, ReadinessLightTotals>;
  byState: Record<ReadinessState, number>;
  /** `lista` items (clean + unexpired + active approval) — exactly the exportable set. */
  approvedReadyCount: number;
  approvedReadyClp: number;
  /** `por_aprobar` items waiting for a human approval. */
  pendingApprovalCount: number;
  pendingApprovalClp: number;
  /** Invoices held because a bank payment may already cover them. */
  possiblyPaidCount: number;
  /** Earliest `validUntil` among `verde` items (null when none). */
  earliestGreenValidUntil: Date | null;
}

export function emptyReadinessSummary(): ReadinessSummary {
  const byLight = {} as Record<ReadinessLight, ReadinessLightTotals>;
  for (const light of READINESS_LIGHTS) byLight[light] = { count: 0, netClp: 0, outstandingClp: 0 };
  const byState = {} as Record<ReadinessState, number>;
  for (const state of READINESS_STATES) byState[state] = 0;
  return {
    totalCount: 0,
    totalNetClp: 0,
    byLight,
    byState,
    approvedReadyCount: 0,
    approvedReadyClp: 0,
    pendingApprovalCount: 0,
    pendingApprovalClp: 0,
    possiblyPaidCount: 0,
    earliestGreenValidUntil: null,
  };
}

/** Exact whole-entity counts and net CLP totals per light (computed BEFORE any pagination). */
export function summarizeReadiness(items: readonly ReadinessSummaryItem[]): ReadinessSummary {
  const summary = emptyReadinessSummary();
  for (const item of items) {
    const net = safeClp(item.netPayableClp);
    const outstanding = safeClp(item.outstandingClp);
    summary.totalCount += 1;
    summary.totalNetClp += net;
    const bucket = summary.byLight[item.light];
    bucket.count += 1;
    bucket.netClp += net;
    bucket.outstandingClp += outstanding;
    summary.byState[item.state] += 1;
    if (item.exportable && item.state === 'lista') {
      summary.approvedReadyCount += 1;
      summary.approvedReadyClp += net;
    }
    if (item.state === 'por_aprobar') {
      summary.pendingApprovalCount += 1;
      summary.pendingApprovalClp += net;
    }
    if (item.possiblyPaid) summary.possiblyPaidCount += 1;
    if (item.light === 'verde' && item.validUntil) {
      if (
        !summary.earliestGreenValidUntil ||
        item.validUntil.getTime() < summary.earliestGreenValidUntil.getTime()
      ) {
        summary.earliestGreenValidUntil = item.validUntil;
      }
    }
  }
  return summary;
}

/** Projects a full readiness result (+ optional display fields) into a summary item. */
export function toReadinessSummaryItem(
  result: PaymentReadinessResult,
  display: { folio?: string | null; issuerRut?: string | null; issuerName?: string | null } = {},
): ReadinessSummaryItem {
  return {
    obligationId: result.obligationId,
    light: result.light,
    state: result.state,
    exportable: result.exportable,
    netPayableClp: result.netPayableClp,
    outstandingClp: result.outstandingClp,
    hasActiveApproval: result.hasActiveApproval,
    possiblyPaid: result.blockers.includes('AMBIGUOUS_BANK_PAYMENT'),
    validUntil: result.validUntil,
    folio: display.folio ?? null,
    issuerRut: display.issuerRut ?? null,
    issuerName: display.issuerName ?? null,
  };
}

// ---------------------------------------------------------------------------
// Before/after delta (post-upload "qué cambió")
// ---------------------------------------------------------------------------

export interface ReadinessDeltaEntry {
  obligationId: string;
  folio: string | null;
  fromState: ReadinessState | null;
  toState: ReadinessState;
}

export interface ReadinessDelta {
  /** Obligations present after but not before. */
  addedCount: number;
  /** Obligations present before but not after (normally 0: the ledger is append-only). */
  removedCount: number;
  /** Obligations whose state changed (excluding added/removed). */
  changedCount: number;
  /** Became `rojo` (includes newly added items that arrive red). */
  newlyRed: ReadinessDeltaEntry[];
  /** Became `verde` (includes newly added items that arrive green). */
  newlyGreen: ReadinessDeltaEntry[];
  /** Became `pagada`. */
  newlyPaid: ReadinessDeltaEntry[];
  /** Became `retenida`. */
  newlyHeld: ReadinessDeltaEntry[];
  /** Had an active approval before and no longer do (superseded/revoked by recheck). */
  supersededApprovals: ReadinessDeltaEntry[];
  /** Calm, plain Chilean Spanish one-liners for the UI ("+12 facturas · ..."). */
  summaryLinesEs: string[];
}

function plural(n: number, singular: string, pluralForm: string): string {
  return `${n} ${n === 1 ? singular : pluralForm}`;
}

function sortEntries(entries: ReadinessDeltaEntry[]): ReadinessDeltaEntry[] {
  return entries.sort((a, b) =>
    a.obligationId < b.obligationId ? -1 : a.obligationId > b.obligationId ? 1 : 0,
  );
}

/** Pure before/after diff of two readiness evaluations taken at different instants. */
export function diffReadiness(
  before: readonly ReadinessSummaryItem[],
  after: readonly ReadinessSummaryItem[],
): ReadinessDelta {
  const beforeById = new Map(before.map((item) => [item.obligationId, item]));
  const afterIds = new Set(after.map((item) => item.obligationId));

  let addedCount = 0;
  let changedCount = 0;
  const newlyRed: ReadinessDeltaEntry[] = [];
  const newlyGreen: ReadinessDeltaEntry[] = [];
  const newlyPaid: ReadinessDeltaEntry[] = [];
  const newlyHeld: ReadinessDeltaEntry[] = [];
  const supersededApprovals: ReadinessDeltaEntry[] = [];

  for (const item of after) {
    const prev = beforeById.get(item.obligationId);
    const entry: ReadinessDeltaEntry = {
      obligationId: item.obligationId,
      folio: item.folio ?? prev?.folio ?? null,
      fromState: prev?.state ?? null,
      toState: item.state,
    };
    if (!prev) {
      addedCount += 1;
    } else if (prev.state !== item.state) {
      changedCount += 1;
    }
    if (item.light === 'rojo' && prev?.light !== 'rojo') newlyRed.push(entry);
    if (item.light === 'verde' && prev?.light !== 'verde') newlyGreen.push(entry);
    if (item.state === 'pagada' && prev?.state !== 'pagada') newlyPaid.push(entry);
    if (item.state === 'retenida' && prev?.state !== 'retenida') newlyHeld.push(entry);
    if (prev && prev.hasActiveApproval && !item.hasActiveApproval) {
      supersededApprovals.push(entry);
    }
  }

  let removedCount = 0;
  for (const prev of before) {
    if (!afterIds.has(prev.obligationId)) removedCount += 1;
  }

  const summaryLinesEs: string[] = [];
  if (addedCount > 0) {
    summaryLinesEs.push(`+${plural(addedCount, 'factura nueva', 'facturas nuevas')}`);
  }
  if (newlyRed.length > 0) {
    const cedidas = newlyRed.filter((e) => e.toState === 'cedida').length;
    const detail = cedidas === newlyRed.length ? ' por cesión a factoring' : '';
    summaryLinesEs.push(
      `${plural(newlyRed.length, 'pasó', 'pasaron')} a rojo${detail} (no pagar sin revisar)`,
    );
  }
  if (newlyHeld.length > 0) {
    summaryLinesEs.push(
      `${plural(newlyHeld.length, 'factura quedó retenida', 'facturas quedaron retenidas')} para revisión`,
    );
  }
  if (newlyPaid.length > 0) {
    summaryLinesEs.push(
      `${plural(newlyPaid.length, 'quedó pagada', 'quedaron pagadas')} según la cartola`,
    );
  }
  if (supersededApprovals.length > 0) {
    summaryLinesEs.push(
      `${plural(supersededApprovals.length, 'aprobación quedó anulada', 'aprobaciones quedaron anuladas')} por nueva información`,
    );
  }
  if (newlyGreen.length > 0) {
    summaryLinesEs.push(
      `${plural(newlyGreen.length, 'pasó', 'pasaron')} a verde (lista para aprobar o pagar)`,
    );
  }
  if (summaryLinesEs.length === 0) {
    summaryLinesEs.push('Sin cambios en el semáforo.');
  }

  return {
    addedCount,
    removedCount,
    changedCount,
    newlyRed: sortEntries(newlyRed),
    newlyGreen: sortEntries(newlyGreen),
    newlyPaid: sortEntries(newlyPaid),
    newlyHeld: sortEntries(newlyHeld),
    supersededApprovals: sortEntries(supersededApprovals),
    summaryLinesEs,
  };
}
