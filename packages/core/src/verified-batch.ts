import { z } from 'zod';
import { DEFAULT_MAX_SNAPSHOT_AGE_MS } from './evaluate-cession.js';
import { ClaimWindowReasonCodeSchema } from './evaluate-claim-window.js';
import { DuplicateReasonCodeSchema, DEFAULT_RCV_SNAPSHOT_MAX_AGE_MS } from './evaluate-duplicate.js';
import {
  evaluatePaymentReadiness, readinessDecisionFacts, PaymentReadinessFactsSchema, ReadinessBlockerSchema,
  type ReadinessCaveat,
  ReadinessControlFactSchema, ReadinessDecisionFactSchema,
} from './payment-readiness.js';
import { DEFAULT_BANK_SNAPSHOT_MAX_AGE_MS, ReconciliationReasonCodeSchema } from './reconcile-payments.js';
import { CessionReasonCodeSchema, SourceSnapshotSchema, type DocumentType } from './types.js';

// Only the claim window differs between supported invoices. No default payable class.
export const VERIFIED_BATCH_POLICY = Object.freeze({
  version: 1,
  classes: Object.freeze({
    dte_33: 'invoice', dte_34: 'exempt_invoice', dte_61: 'non_payable',
    dte_39: 'unsupported', dte_56: 'unsupported', other: 'unsupported',
  } as const satisfies Record<DocumentType, string>),
});

const id = z.string().regex(/^\S+$/);
const clp = z.number().int().safe().nonnegative();
const assessment = ReadinessControlFactSchema.extend({ assessmentId: id, obligationId: id }).strict();
const evidence = SourceSnapshotSchema.extend({ id }).strict();
const validity = { recordedAt: z.date(), validUntil: z.date() };
const destination = { payeeId: id, accountId: id };

/** A single entity-scoped revision. Coverage is resolved by the source controls, not by the UI. */
export const VerifiedBatchInputSchema = PaymentReadinessFactsSchema.extend({
  policyVersion: z.literal(VERIFIED_BATCH_POLICY.version), revisionId: id, obligationId: id, issuerId: id,
  grossAmountClp: clp, matchedBankOutflowClp: clp, creditNoteDeductionClp: clp,
  confirmedCessionEvidenceCount: z.number().int().safe().nonnegative(),
  latestBatchId: id.nullish(),
  cession: assessment.extend({ reasonCode: CessionReasonCodeSchema }).nullable().default(null),
  reconciliation: assessment.extend({ reasonCode: ReconciliationReasonCodeSchema }).nullable().default(null),
  duplicate: assessment.extend({ reasonCode: DuplicateReasonCodeSchema }).nullable().default(null),
  claimWindow: assessment.extend({ reasonCode: ClaimWindowReasonCodeSchema }).nullable().default(null),
  rpetc: evidence.extend({
    source: z.literal('sii_rpetc'), assessmentId: id, obligationId: id,
    official: z.boolean(), periodCovered: z.boolean(),
  }).nullable().default(null),
  requiredAccountIds: z.array(id).default([]),
  statements: z.array(evidence.extend({
    source: z.literal('bank_feed'), assessmentId: id, accountId: id,
    periodCovered: z.boolean(), ambiguousPayment: z.boolean(),
  })).default([]),
  purchases: evidence.extend({
    source: z.literal('sii_rcv'), missingMonths: z.array(z.string().regex(/^\d{4}(0[1-9]|1[0-2])$/)),
    hasLinkedCreditNote: z.boolean(), hasUnlinkedCreditNote: z.boolean(),
  }).nullable().default(null),
  payee: z.object({ ...validity, ...destination, issuerId: id, verified: z.boolean() }).strict().nullable().default(null),
  permission: z.object({
    ...validity, id, actorId: id, status: z.enum(['active', 'revoked']),
  }).strict().nullable().default(null),
  latestDecision: ReadinessDecisionFactSchema.extend({
    ...validity, ...destination, id, human: z.boolean(), actorId: id, permissionId: id,
    policyVersion: z.number().int().safe().positive(), revisionId: id, obligationId: id,
    assessmentId: id, amountClp: clp,
  }).strict().nullable().default(null),
}).strict();
export type VerifiedBatchInput = z.infer<typeof VerifiedBatchInputSchema>;

export const VerifiedBatchReasonSchema = z.enum([
  ...ReadinessBlockerSchema.options, ...CessionReasonCodeSchema.options,
  ...ReconciliationReasonCodeSchema.options, ...DuplicateReasonCodeSchema.options,
  ...ClaimWindowReasonCodeSchema.options,
  'INVALID_INPUT', 'FUTURE_EVIDENCE', 'ASSESSMENT_MISMATCH', 'OBLIGATION_MISMATCH',
  'RPETC_NOT_OFFICIAL', 'RPETC_PERIOD_NOT_COVERED', 'BANK_ACCOUNTS_MISSING',
  'BANK_ACCOUNT_MISMATCH', 'BANK_STATEMENT_MISSING', 'BANK_STATEMENT_INCOMPLETE',
  'BANK_STATEMENT_EXPIRED', 'BANK_PERIOD_NOT_COVERED', 'AMBIGUOUS_BANK_PAYMENT',
  'BANK_STATEMENT_NOT_AFTER_BATCH', 'RECONCILIATION_NOT_AFTER_BATCH',
  'RECONCILIATION_MISSING', 'DUPLICATE_CHECK_MISSING', 'DUPLICATE_CHECK_EXPIRED',
  'CLAIM_WINDOW_MISSING', 'CLAIM_WINDOW_EXPIRED', 'PURCHASES_MISSING', 'PURCHASES_INCOMPLETE',
  'PURCHASES_EXPIRED', 'PURCHASES_MONTH_MISSING', 'LINKED_CREDIT_NOTE', 'UNLINKED_CREDIT_NOTE',
  'PAYEE_MISSING', 'PAYEE_UNVERIFIED', 'PAYEE_EXPIRED', 'PAYEE_CHANGED', 'ACCOUNT_CHANGED', 'ISSUER_MISMATCH',
  'PERMISSION_MISSING', 'PERMISSION_REVOKED', 'PERMISSION_EXPIRED', 'PERMISSION_MISMATCH',
  'APPROVAL_NOT_HUMAN', 'APPROVAL_INACTIVE', 'APPROVAL_EXPIRED', 'APPROVAL_PREDATES_EVIDENCE',
  'REVISION_CHANGED', 'POLICY_CHANGED', 'AMOUNT_CHANGED',
]);
type Reason = z.infer<typeof VerifiedBatchReasonSchema>;

const states = ['satisfied', 'not_applicable', 'missing', 'expired', 'exception', 'conflict'] as const;
export const VerifiedControlSchema = z.object({
  status: z.enum(states), validUntil: z.date().nullable(),
  causes: z.array(z.object({ code: VerifiedBatchReasonSchema, accountId: id.optional(), month: z.string().optional() })),
});
type Control = z.infer<typeof VerifiedControlSchema>;

function check(status: Control['status']): Control {
  return { status, validUntil: null, causes: [] };
}

function block(
  control: Control, status: 'missing' | 'expired' | 'exception' | 'conflict',
  code: Reason, detail: { accountId?: string; month?: string } = {},
) {
  if (states.indexOf(status) > states.indexOf(control.status)) control.status = status;
  if (!control.causes.some((cause) => cause.code === code && cause.accountId === detail.accountId && cause.month === detail.month)) {
    control.causes.push({ code, ...detail });
  }
}

/** A stricter projection of the shared gate, never a replacement for its veto. */
export function evaluateVerifiedBatch(input: unknown, evaluatedAt: Date) {
  const parsed = VerifiedBatchInputSchema.safeParse(input);
  const instant = z.date().safeParse(evaluatedAt);
  const policyVersion = VERIFIED_BATCH_POLICY.version;
  const initial = parsed.success && instant.success ? 'satisfied' : 'missing';
  const controls = {
    cession: check(initial), payments: check(initial), duplicates: check(initial), notes: check(initial),
    claimWindow: check(initial), payee: check(initial), permission: check(initial), approval: check(initial),
  };
  const caveats: ReadinessCaveat[] = [];
  const held = (blockers: Reason[]) => ({ status: 'held' as const, validUntil: null, policyVersion, controls, blockers, caveats });
  if (!parsed.success || !instant.success) {
    for (const control of Object.values(controls)) block(control, 'missing', 'INVALID_INPUT');
    return held(['INVALID_INPUT']);
  }
  const f = parsed.data;
  const now = instant.data;
  const kind = VERIFIED_BATCH_POLICY.classes[f.documentType];
  if (kind === 'non_payable' || kind === 'unsupported') {
    for (const control of Object.values(controls)) control.status = 'not_applicable';
    return held(['DOCUMENT_NOT_PAYABLE']);
  }
  const readiness = evaluatePaymentReadiness(f, now);
  const { cession, payments, duplicates, notes, claimWindow, payee, permission, approval } = controls;
  const decision = f.latestDecision;
  const { rpetc, purchases, reconciliation, latestBatchRecordedAt: batch } = f;
  for (const [control, fact] of [
    [cession, f.cession], [payments, reconciliation], [duplicates, f.duplicate], [claimWindow, f.claimWindow],
  ] as const) {
    if (fact && fact.obligationId !== f.obligationId) block(control, 'conflict', 'OBLIGATION_MISMATCH');
  }
  const flags = readinessDecisionFacts(f);
  caveats.push(...readiness.caveats);
  if (flags.reapproved && !caveats.includes('REAPPROVED_AFTER_BATCH')) caveats.push('REAPPROVED_AFTER_BATCH');
  if (flags.markedDuplicate) block(duplicates, 'conflict', 'MARKED_DUPLICATE');
  if (flags.held) block(approval, 'conflict', 'HELD_BY_DECISION');
  if (batch && !flags.reapproved) block(payments, 'conflict', 'ALREADY_IN_PAYMENT_BATCH');

  function visible(control: Control, recordedAt: Date, detail: { accountId?: string } = {}) {
    if (recordedAt > now) block(control, 'missing', 'FUTURE_EVIDENCE', detail);
    if (decision?.action === 'approve_for_payment' && recordedAt >= decision.recordedAt) {
      block(approval, 'conflict', 'APPROVAL_PREDATES_EVIDENCE', detail);
    }
  }
  function expires(control: Control, until: Date, code: Reason, detail: { accountId?: string } = {}) {
    if (!control.validUntil || until < control.validUntil) control.validUntil = until;
    if (until <= now) block(control, 'expired', code, detail);
  }
  function snapshot(
    control: Control, source: z.infer<typeof evidence>, ttl: number,
    incomplete: Reason, expired: Reason, detail: { accountId?: string } = {},
  ) {
    visible(control, source.recordedAt, detail);
    if (source.effectiveAt > source.recordedAt) block(control, 'missing', 'FUTURE_EVIDENCE', detail);
    if (source.status !== 'complete') block(control, 'missing', incomplete, detail);
    expires(control, new Date(Math.min(+source.validUntil, +source.effectiveAt + ttl)), expired, detail);
  }
  function requireClean(
    control: Control, fact: VerifiedBatchInput['cession' | 'duplicate' | 'claimWindow'],
    allowed: Reason[], missing: Reason, expired: Reason,
  ) {
    if (!fact) return block(control, 'missing', missing);
    visible(control, fact.recordedAt);
    const reason = fact.reasonCode;
    if (fact.result !== 'clean' || !allowed.includes(reason)) {
      if (reason === 'RPETC_SNAPSHOT_STALE' || reason === 'RCV_SNAPSHOT_EXPIRED') block(control, 'expired', reason);
      else if (reason === 'ECONOMIC_DUPLICATE_CANDIDATE' || reason === 'CLAIM_WINDOW_EXPIRING_URGENT') block(control, 'exception', reason);
      else if (fact.result === 'missing_evidence' || fact.result === 'not_applicable') block(control, 'missing', reason);
      else block(control, 'conflict', reason);
    } else if (!fact.cleanValidUntil) block(control, 'missing', missing);
    else expires(control, fact.cleanValidUntil, expired);
  }

  requireClean(cession, f.cession, ['NO_CESSION_WITH_COMPLETE_SNAPSHOT'], 'RPETC_MISSING', 'RPETC_EXPIRED');
  if (f.confirmedCessionEvidenceCount > 0) block(cession, 'conflict', 'CESSION_DETECTED');
  if (f.hasUnassessedCessionEvidence) block(cession, 'conflict', 'CESSION_EVIDENCE_UNASSESSED');
  if (!rpetc) block(cession, 'missing', 'RPETC_SNAPSHOT_MISSING');
  else {
    snapshot(cession, rpetc, DEFAULT_MAX_SNAPSHOT_AGE_MS, 'RPETC_SNAPSHOT_INCOMPLETE', 'RPETC_EXPIRED');
    if (!rpetc.official) block(cession, 'missing', 'RPETC_NOT_OFFICIAL');
    if (!rpetc.periodCovered) block(cession, 'missing', 'RPETC_PERIOD_NOT_COVERED');
    if (rpetc.obligationId !== f.obligationId) block(cession, 'conflict', 'OBLIGATION_MISMATCH');
    if (f.cession && (rpetc.assessmentId !== f.cession.assessmentId || rpetc.recordedAt > f.cession.recordedAt)) {
      block(cession, 'conflict', 'ASSESSMENT_MISMATCH');
    }
  }

  // C2 is a settlement check: its clean means already settled, not permission to pay again.
  if (readiness.paidClp > 0) block(payments, 'conflict', readiness.outstandingClp > 0 ? 'PARTIAL_PAYMENT' : 'ALREADY_PAID');
  if (f.settledAtBankConfirmed) block(payments, 'conflict', 'ALREADY_SETTLED_AT_BANK_CONFIRMED');
  if (f.postExportReconciliationRequired) block(payments, 'conflict', 'POST_EXPORT_RECONCILIATION_REQUIRED');
  if (readiness.netPayableClp <= 0) block(payments, 'conflict', 'NO_BALANCE');
  if (!reconciliation) block(payments, 'missing', 'RECONCILIATION_MISSING');
  else {
    visible(payments, reconciliation.recordedAt);
    if (batch && reconciliation.recordedAt <= batch) block(payments, 'missing', 'RECONCILIATION_NOT_AFTER_BATCH');
    const reason = reconciliation.reasonCode;
    if (reason === 'PAYMENT_NOT_FOUND_IN_STATEMENT') {
      if (reconciliation.result !== 'exception' || reconciliation.cleanValidUntil !== null) {
        block(payments, 'conflict', 'ASSESSMENT_MISMATCH');
      }
    } else if (reason === 'BANK_SNAPSHOT_EXPIRED') block(payments, 'expired', reason);
    else if (reconciliation.result === 'missing_evidence') block(payments, 'missing', reason);
    else block(payments, 'conflict', reason);
  }
  const required = new Set(f.requiredAccountIds);
  const covered = new Set<string>();
  const statementIds = new Set<string>();
  if (!required.size) block(payments, 'missing', 'BANK_ACCOUNTS_MISSING');
  if (required.size !== f.requiredAccountIds.length) block(payments, 'conflict', 'BANK_ACCOUNT_MISMATCH');
  for (const statement of f.statements) {
    const { accountId } = statement;
    if (!required.has(accountId) || covered.has(accountId) || statementIds.has(statement.id)) {
      block(payments, 'conflict', 'BANK_ACCOUNT_MISMATCH', { accountId });
    }
    covered.add(accountId);
    statementIds.add(statement.id);
    snapshot(payments, statement, DEFAULT_BANK_SNAPSHOT_MAX_AGE_MS, 'BANK_STATEMENT_INCOMPLETE', 'BANK_STATEMENT_EXPIRED', { accountId });
    if (batch && statement.effectiveAt <= batch) block(payments, 'missing', 'BANK_STATEMENT_NOT_AFTER_BATCH', { accountId });
    if (!statement.periodCovered) block(payments, 'missing', 'BANK_PERIOD_NOT_COVERED', { accountId });
    if (statement.ambiguousPayment) block(payments, 'exception', 'AMBIGUOUS_BANK_PAYMENT', { accountId });
    if (reconciliation && (statement.assessmentId !== reconciliation.assessmentId || statement.recordedAt > reconciliation.recordedAt)) {
      block(payments, 'conflict', 'ASSESSMENT_MISMATCH', { accountId });
    }
  }
  for (const accountId of required) {
    if (!covered.has(accountId)) block(payments, 'missing', 'BANK_STATEMENT_MISSING', { accountId });
  }

  requireClean(duplicates, f.duplicate, [
    'NO_DUPLICATE_DETECTED', 'IDEMPOTENT_REINGESTION_CLEAN', 'REINVOICED_AFTER_CREDIT_NOTE_ANNULMENT',
  ], 'DUPLICATE_CHECK_MISSING', 'DUPLICATE_CHECK_EXPIRED');
  if (kind === 'invoice') {
    requireClean(claimWindow, f.claimWindow, ['WITHIN_8_DAY_CLAIM_WINDOW', 'IRREVOCABLY_ACCEPTED_NO_CONFLICT'],
      'CLAIM_WINDOW_MISSING', 'CLAIM_WINDOW_EXPIRED');
  } else {
    if (!claimWindow.causes.length) claimWindow.status = 'not_applicable';
    if (f.claimWindow) {
      if (f.claimWindow.recordedAt > now) block(claimWindow, 'missing', 'FUTURE_EVIDENCE');
      if (f.claimWindow.result !== 'not_applicable' || f.claimWindow.reasonCode !== 'NON_APPLICABLE_DOCUMENT_TYPE' ||
        f.claimWindow.cleanValidUntil !== null) block(claimWindow, 'conflict', 'ASSESSMENT_MISMATCH');
    }
  }
  if (f.creditNoteDeductionClp > 0 || purchases?.hasLinkedCreditNote) block(notes, 'conflict', 'LINKED_CREDIT_NOTE');
  if (!purchases) block(notes, 'missing', 'PURCHASES_MISSING');
  else {
    snapshot(notes, purchases, DEFAULT_RCV_SNAPSHOT_MAX_AGE_MS, 'PURCHASES_INCOMPLETE', 'PURCHASES_EXPIRED');
    for (const month of purchases.missingMonths) block(notes, 'missing', 'PURCHASES_MONTH_MISSING', { month });
    if (purchases.hasUnlinkedCreditNote) block(notes, 'exception', 'UNLINKED_CREDIT_NOTE');
    if (f.duplicate && purchases.recordedAt > f.duplicate.recordedAt) block(duplicates, 'conflict', 'ASSESSMENT_MISMATCH');
    if (kind === 'invoice' && f.claimWindow && purchases.recordedAt > f.claimWindow.recordedAt) block(claimWindow, 'conflict', 'ASSESSMENT_MISMATCH');
  }

  if (!f.payee) block(payee, 'missing', 'PAYEE_MISSING');
  else {
    visible(payee, f.payee.recordedAt);
    expires(payee, f.payee.validUntil, 'PAYEE_EXPIRED');
    if (!f.payee.verified) block(payee, 'missing', 'PAYEE_UNVERIFIED');
    if (f.payee.issuerId !== f.issuerId) block(payee, 'conflict', 'ISSUER_MISMATCH');
  }
  if (!f.permission) block(permission, 'missing', 'PERMISSION_MISSING');
  else {
    visible(permission, f.permission.recordedAt);
    expires(permission, f.permission.validUntil, 'PERMISSION_EXPIRED');
    if (f.permission.status !== 'active') block(permission, 'conflict', 'PERMISSION_REVOKED');
    if (decision && (decision.actorId !== f.permission.actorId || decision.permissionId !== f.permission.id)) {
      block(permission, 'conflict', 'PERMISSION_MISMATCH');
    }
  }
  if (!decision) block(approval, 'missing', 'APPROVAL_MISSING');
  else {
    if (decision.recordedAt > now) block(approval, 'missing', 'FUTURE_EVIDENCE');
    expires(approval, decision.validUntil, 'APPROVAL_EXPIRED');
    if (!readiness.hasActiveApproval) block(approval, 'conflict', 'APPROVAL_INACTIVE');
    if (!decision.human) block(approval, 'conflict', 'APPROVAL_NOT_HUMAN');
    if (decision.policyVersion !== policyVersion) block(approval, 'conflict', 'POLICY_CHANGED');
    if (decision.revisionId !== f.revisionId) block(approval, 'conflict', 'REVISION_CHANGED');
    if (decision.obligationId !== f.obligationId) block(approval, 'conflict', 'OBLIGATION_MISMATCH');
    if (decision.assessmentId !== f.cession?.assessmentId) block(approval, 'conflict', 'ASSESSMENT_MISMATCH');
    if (decision.amountClp !== readiness.netPayableClp) block(approval, 'conflict', 'AMOUNT_CHANGED');
    if (f.payee && decision.payeeId !== f.payee.payeeId) block(approval, 'conflict', 'PAYEE_CHANGED');
    if (f.payee && decision.accountId !== f.payee.accountId) block(approval, 'conflict', 'ACCOUNT_CHANGED');
  }
  if (f.latestBatchId && !f.latestBatchRecordedAt) block(approval, 'missing', 'INVALID_INPUT');
  if (f.latestBatchRecordedAt && f.latestBatchRecordedAt > now) block(approval, 'missing', 'FUTURE_EVIDENCE');

  const applicable = Object.values(controls).filter((control) => control.status !== 'not_applicable');
  const blockers = new Set<Reason>(readiness.blockers);
  for (const control of applicable) for (const cause of control.causes) blockers.add(cause.code);
  if (!readiness.exportable || blockers.size) return held([...blockers]);
  const deadline = Math.min(...applicable.map((control) => control.validUntil?.getTime() ?? -Infinity));
  if (deadline <= +now) return held(['INVALID_INPUT']);
  return { status: 'ready' as const, validUntil: new Date(deadline), policyVersion, controls, blockers: [], caveats };
}
export type VerifiedBatchDecision = ReturnType<typeof evaluateVerifiedBatch>;
