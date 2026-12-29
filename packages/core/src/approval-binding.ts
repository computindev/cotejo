import { z } from 'zod';
import { normalizeCanonicalRutForComparison } from './scoped-permissions.js';
import { ControlResultSchema, DocumentTypeSchema } from './types.js';
import { VERIFIED_BATCH_POLICY } from './verified-batch.js';

export const STEP_UP_MAX_AGE_MS = 5 * 60 * 1000;

export const PayeeProvenanceSourceSchema = z.enum([
  'erp_master',
  'sii_registry',
  'supplier_onboarding',
  'bank_confirmation',
  'manual_entry',
]);
export type PayeeProvenanceSource = z.infer<typeof PayeeProvenanceSourceSchema>;

export const PayeeVerificationChannelSchema = z.enum([
  'known_callback',
  'verified_email_domain',
  'signed_bank_certificate',
  'in_person_validation',
  'micro_deposit',
]);
export type PayeeVerificationChannel = z.infer<typeof PayeeVerificationChannelSchema>;

export const PayeeAccountTypeSchema = z.enum(['checking', 'sight', 'savings']);
export type PayeeAccountType = z.infer<typeof PayeeAccountTypeSchema>;

export const PayeeAccountStatusSchema = z.enum([
  'pending_verification',
  'verified',
  'revoked',
  'superseded',
]);
export type PayeeAccountStatus = z.infer<typeof PayeeAccountStatusSchema>;

export const StepUpAuthMethodSchema = z.enum([
  'reauth_password',
  'passkey_webauthn',
  'totp_mfa',
  'hardware_token',
]);
export type StepUpAuthMethod = z.infer<typeof StepUpAuthMethodSchema>;

export const ApprovalMaterialChangeCodeSchema = z.enum([
  'ACCOUNT_CHANGED',
  'ACCOUNT_UNVERIFIED',
  'ACCOUNT_REVOKED',
  'PAYEE_CHANGED',
  'PAYEE_EXPIRED',
  'AMOUNT_CHANGED',
  'CESSION_CHANGED',
  'ASSESSMENT_CHANGED',
  'EVIDENCE_CHANGED',
  'POLICY_CHANGED',
  'PERMISSION_REVOKED',
  'PERMISSION_EXPIRED',
  'PERMISSION_CHANGED',
  'APPROVAL_EXPIRED',
  'BATCH_MEMBERSHIP_CHANGED',
]);
export type ApprovalMaterialChangeCode = z.infer<typeof ApprovalMaterialChangeCodeSchema>;

export const ApprovalConfirmationBlockerSchema = z.enum([
  'INVALID_INPUT',
  'APPROVAL_NOT_HUMAN',
  'FORBIDDEN_ROLE',
  'STEP_UP_AUTH_REQUIRED',
  'STEP_UP_AUTH_MISMATCH',
  'STEP_UP_AUTH_EXPIRED',
  'STEP_UP_AUTH_FUTURE',
  'STALE_ASSESSMENT_CAS',
  'STALE_REVISION_CONFLICT',
  'DOCUMENT_NOT_PAYABLE',
  'NO_BALANCE',
  'APPROVAL_REQUIRES_FRESH_CLEAN',
  'CESSION_DETECTED',
  'CESSION_EVIDENCE_UNASSESSED',
  'DUPLICATE_OBLIGATION',
  'CLAIM_WINDOW_BLOCKING',
  'UNLINKED_CREDIT_NOTE',
  'AMBIGUOUS_BANK_PAYMENT',
  'BANK_STATEMENT_PARTIAL',
  'RCV_SNAPSHOT_PARTIAL',
  'ALREADY_PAID',
  'PARTIAL_PAYMENT',
  'PAYEE_MISSING',
  'ISSUER_MISMATCH',
  'ACCOUNT_MISSING',
  'ACCOUNT_UNVERIFIED',
  'INDEPENDENT_VERIFIER_REQUIRED',
  'PAYEE_EXPIRED',
  'PERMISSION_REVOKED',
  'PERMISSION_NOT_YET_VALID',
  'PERMISSION_EXPIRED',
  'PERMISSION_MISMATCH',
  'DRAFT_TOKEN_EXPIRED',
  'DRAFT_SCOPE_MISMATCH',
  'DRAFT_SUBJECT_MISMATCH',
  'DRAFT_NOT_APPROVAL',
]);
export type ApprovalConfirmationBlocker = z.infer<typeof ApprovalConfirmationBlockerSchema>;

const OpaqueIdSchema = z.string().regex(/^\S.{0,127}$/, 'Expected non-empty identifier');
const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/, 'Expected lowercase SHA-256 hex');
const AccountLast4Schema = z.string().regex(/^[0-9]{4}$/, 'Expected last 4 digits');
const NonNegIntSchema = z.number().int().safe().nonnegative();

export const ApprovalCompanySummarySchema = z.object({
  tenantId: z.string().uuid(),
  legalEntityId: z.string().uuid(),
  legalName: z.string().min(1).max(200),
  entityRut: OpaqueIdSchema,
}).strict();
export type ApprovalCompanySummary = z.infer<typeof ApprovalCompanySummarySchema>;

export const ApprovalDocumentSummarySchema = z.object({
  obligationId: z.string().uuid(),
  issuerRut: OpaqueIdSchema,
  folio: z.string().min(1).max(64),
  documentType: DocumentTypeSchema,
  grossAmountClp: NonNegIntSchema,
  creditNoteDeductionClp: NonNegIntSchema,
  netPayableClp: NonNegIntSchema,
  expectedAssessmentId: z.string().uuid().nullable(),
}).strict();
export type ApprovalDocumentSummary = z.infer<typeof ApprovalDocumentSummarySchema>;

export const ApprovalPayeeSummarySchema = z.object({
  payeeId: z.string().uuid(),
  issuerRut: OpaqueIdSchema,
  legalName: z.string().min(1).max(200),
  provenanceSource: PayeeProvenanceSourceSchema,
  provenanceRef: z.string().min(1).max(200),
}).strict();
export type ApprovalPayeeSummary = z.infer<typeof ApprovalPayeeSummarySchema>;

export const ApprovalAccountSummarySchema = z.object({
  accountId: z.string().uuid(),
  accountSeq: z.number().int().positive(),
  bankCode: z.string().min(1).max(32),
  accountType: PayeeAccountTypeSchema,
  accountLast4: AccountLast4Schema,
  accountFingerprintSha256: Sha256HexSchema,
  currency: z.literal('CLP'),
  status: PayeeAccountStatusSchema,
  provenanceSource: PayeeProvenanceSourceSchema,
  provenanceRef: z.string().min(1).max(200),
  proposedByActorId: OpaqueIdSchema,
  verificationChannel: PayeeVerificationChannelSchema.nullable(),
  verificationRef: z.string().min(1).max(200).nullable(),
  verifiedByActorId: OpaqueIdSchema.nullable(),
  verifiedValidUntil: z.date().nullable(),
}).strict();
export type ApprovalAccountSummary = z.infer<typeof ApprovalAccountSummarySchema>;

export const ApprovalEvidenceSummarySchema = z.object({
  cessionAssessmentId: z.string().uuid().nullable(),
  cessionResult: ControlResultSchema.nullable(),
  cessionReasonCode: z.string().min(1).nullable(),
  cessionCleanValidUntil: z.date().nullable(),
  rpetcSnapshotId: z.string().uuid().nullable(),
  rpetcValidUntil: z.date().nullable(),
  bankSnapshotId: z.string().uuid().nullable(),
  bankValidUntil: z.date().nullable(),
  rcvSnapshotId: z.string().uuid().nullable(),
  rcvValidUntil: z.date().nullable(),
  matchedBankOutflowClp: NonNegIntSchema,
  confirmedCessionEvidenceCount: NonNegIntSchema,
  hasUnassessedCessionEvidence: z.boolean(),
  duplicateBlocked: z.boolean(),
  claimWindowBlocked: z.boolean().default(false),
  unlinkedCreditNoteCount: NonNegIntSchema.default(0),
  ambiguousBankPaymentCount: NonNegIntSchema.default(0),
  rcvSnapshotPartial: z.boolean().default(false),
  bankSnapshotPartial: z.boolean().default(false),
  reconciliationAssessmentId: z.string().uuid().nullable().default(null),
  duplicateAssessmentId: z.string().uuid().nullable().default(null),
  claimWindowAssessmentId: z.string().uuid().nullable().default(null),
  evidenceDigestSha256: Sha256HexSchema,
}).strict();
export type ApprovalEvidenceSummary = z.infer<typeof ApprovalEvidenceSummarySchema>;

export const ApprovalPolicySummarySchema = z.object({
  policyVersion: z.literal(VERIFIED_BATCH_POLICY.version),
  ruleVersionIds: z.array(z.string().uuid()),
}).strict();
export type ApprovalPolicySummary = z.infer<typeof ApprovalPolicySummarySchema>;

export const ApprovalPermissionSummarySchema = z.object({
  permissionId: z.string().uuid(),
  subjectPersonId: OpaqueIdSchema,
  entityRut: OpaqueIdSchema,
  status: z.enum(['active', 'revoked']),
  purpose: z.string().min(1).max(64),
  validFrom: z.date(),
  validUntil: z.date(),
  latestEventSeq: z.number().int().nonnegative(),
}).strict();
export type ApprovalPermissionSummary = z.infer<typeof ApprovalPermissionSummarySchema>;

export const ApprovalRevisionSnapshotSchema = z.object({
  company: ApprovalCompanySummarySchema,
  documents: z.array(ApprovalDocumentSummarySchema).min(1),
  currency: z.literal('CLP'),
  totalNetAmountClp: NonNegIntSchema,
  payee: ApprovalPayeeSummarySchema.nullable(),
  destinationAccount: ApprovalAccountSummarySchema.nullable(),
  evidence: ApprovalEvidenceSummarySchema,
  policy: ApprovalPolicySummarySchema,
  permission: ApprovalPermissionSummarySchema.nullable(),
  validUntil: z.date().nullable(),
}).strict();
export type ApprovalRevisionSnapshot = z.infer<typeof ApprovalRevisionSnapshotSchema>;

export const PayeeVerificationRequestSchema = z.object({
  verifiedByActorId: OpaqueIdSchema,
  verifierIsHuman: z.boolean(),
  verificationChannel: PayeeVerificationChannelSchema,
  verificationRef: z.string().trim().min(3).max(200),
  validUntil: z.date(),
}).strict();
export type PayeeVerificationRequest = z.infer<typeof PayeeVerificationRequestSchema>;

export const StepUpProofSchema = z.object({
  challengeId: z.string().uuid(),
  actorId: OpaqueIdSchema,
  revisionId: z.string().regex(/^rev_[0-9a-f]{64}$/),
  authMethod: StepUpAuthMethodSchema,
  authenticatedAt: z.date(),
  expiresAt: z.date(),
}).strict();
export type StepUpProof = z.infer<typeof StepUpProofSchema>;

export const DraftContextSchema = z.object({
  tenantId: z.string().uuid(),
  legalEntityId: z.string().uuid(),
  obligationId: z.string().uuid(),
  expectedAssessmentId: z.string().uuid(),
  proposedAction: z.string().min(1),
  expiresAt: z.date(),
}).strict();
export type DraftContext = z.infer<typeof DraftContextSchema>;

// ---------------------------------------------------------------------------
// Pure FIPS 180-4 SHA-256 (zero external/node imports; identical in Node & Web)
// ---------------------------------------------------------------------------

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

export function sha256HexPure(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const totalLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const buf = new Uint8Array(totalLen);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(totalLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(totalLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((v) => v.toString(16).padStart(8, '0'))
    .join('');
}

export function computeAccountFingerprint(input: {
  bankCode: string;
  accountType: PayeeAccountType;
  accountNumber: string;
  issuerRut: string;
}): { accountLast4: string; accountFingerprintSha256: string } {
  const digits = input.accountNumber.replace(/[^0-9]/g, '');
  if (digits.length < 4) {
    throw new Error('INVALID_ACCOUNT_NUMBER: expected at least 4 digits');
  }
  const accountLast4 = digits.slice(-4);
  const canonical = JSON.stringify({
    v: 1,
    bankCode: input.bankCode.trim().toUpperCase(),
    accountType: input.accountType,
    accountNumber: digits,
    issuerRut: normalizeCanonicalRutForComparison(input.issuerRut),
  });
  return {
    accountLast4,
    accountFingerprintSha256: sha256HexPure(canonical),
  };
}

export function computeEvidenceDigest(
  evidence: Omit<ApprovalEvidenceSummary, 'evidenceDigestSha256'>,
): string {
  const canonical = JSON.stringify({
    v: 1,
    cessionAssessmentId: evidence.cessionAssessmentId,
    cessionResult: evidence.cessionResult,
    cessionReasonCode: evidence.cessionReasonCode,
    cessionCleanValidUntil: evidence.cessionCleanValidUntil?.toISOString() ?? null,
    rpetcSnapshotId: evidence.rpetcSnapshotId,
    rpetcValidUntil: evidence.rpetcValidUntil?.toISOString() ?? null,
    bankSnapshotId: evidence.bankSnapshotId,
    bankValidUntil: evidence.bankValidUntil?.toISOString() ?? null,
    rcvSnapshotId: evidence.rcvSnapshotId,
    rcvValidUntil: evidence.rcvValidUntil?.toISOString() ?? null,
    matchedBankOutflowClp: evidence.matchedBankOutflowClp,
    confirmedCessionEvidenceCount: evidence.confirmedCessionEvidenceCount,
    hasUnassessedCessionEvidence: evidence.hasUnassessedCessionEvidence,
    duplicateBlocked: evidence.duplicateBlocked,
    claimWindowBlocked: evidence.claimWindowBlocked ?? false,
    unlinkedCreditNoteCount: evidence.unlinkedCreditNoteCount ?? 0,
    ambiguousBankPaymentCount: evidence.ambiguousBankPaymentCount ?? 0,
    rcvSnapshotPartial: evidence.rcvSnapshotPartial ?? false,
    // Omit bankSnapshotPartial when false to preserve byte-identical digests for pre-existing bound approvals.
    ...(evidence.bankSnapshotPartial ? { bankSnapshotPartial: true } : {}),
    reconciliationAssessmentId: evidence.reconciliationAssessmentId ?? null,
    duplicateAssessmentId: evidence.duplicateAssessmentId ?? null,
    claimWindowAssessmentId: evidence.claimWindowAssessmentId ?? null,
  });
  return sha256HexPure(canonical);
}

/**
 * Computes a deterministic, content-addressed revision identifier bound to EVERY material
 * field of an approval preview: company, sorted documents, currency, net amount, payee,
 * destination account, evidence digest, policy/rule versions, and optional permission scope.
 */
export function computeApprovalRevisionId(snapshot: ApprovalRevisionSnapshot): string {
  const sortedDocs = [...snapshot.documents]
    .sort((a, b) => (a.obligationId < b.obligationId ? -1 : a.obligationId > b.obligationId ? 1 : 0))
    .map((doc) => ({
      obligationId: doc.obligationId,
      issuerRut: normalizeCanonicalRutForComparison(doc.issuerRut),
      folio: doc.folio,
      documentType: doc.documentType,
      grossAmountClp: doc.grossAmountClp,
      creditNoteDeductionClp: doc.creditNoteDeductionClp,
      netPayableClp: doc.netPayableClp,
      expectedAssessmentId: doc.expectedAssessmentId,
    }));

  const sortedRules = [...snapshot.policy.ruleVersionIds].sort();

  const canonical = JSON.stringify({
    v: 1,
    company: {
      tenantId: snapshot.company.tenantId,
      legalEntityId: snapshot.company.legalEntityId,
      entityRut: normalizeCanonicalRutForComparison(snapshot.company.entityRut),
    },
    currency: snapshot.currency,
    totalNetAmountClp: snapshot.totalNetAmountClp,
    documents: sortedDocs,
    payee: snapshot.payee
      ? {
          payeeId: snapshot.payee.payeeId,
          issuerRut: normalizeCanonicalRutForComparison(snapshot.payee.issuerRut),
        }
      : null,
    destinationAccount: snapshot.destinationAccount
      ? {
          accountId: snapshot.destinationAccount.accountId,
          accountSeq: snapshot.destinationAccount.accountSeq,
          accountFingerprintSha256: snapshot.destinationAccount.accountFingerprintSha256,
          status: snapshot.destinationAccount.status,
          verifiedByActorId: snapshot.destinationAccount.verifiedByActorId,
          verifiedValidUntil: snapshot.destinationAccount.verifiedValidUntil?.toISOString() ?? null,
        }
      : null,
    evidence: {
      cessionAssessmentId: snapshot.evidence.cessionAssessmentId,
      evidenceDigestSha256: snapshot.evidence.evidenceDigestSha256,
    },
    policy: {
      policyVersion: snapshot.policy.policyVersion,
      ruleVersionIds: sortedRules,
    },
    permission: snapshot.permission
      ? {
          permissionId: snapshot.permission.permissionId,
          status: snapshot.permission.status,
          latestEventSeq: snapshot.permission.latestEventSeq,
          validUntil: snapshot.permission.validUntil.toISOString(),
        }
      : null,
  });

  return `rev_${sha256HexPure(canonical)}`;
}

/**
 * Enforces four-eyes independent human verification for new or corrected destination accounts.
 */
export function evaluatePayeeAccountVerification(
  account: Pick<ApprovalAccountSummary, 'status' | 'proposedByActorId'>,
  rawRequest: unknown,
  evaluatedAt: Date,
): { allowed: boolean; blockers: readonly string[] } {
  const validInstant = evaluatedAt instanceof Date && !Number.isNaN(evaluatedAt.getTime());
  const parsed = PayeeVerificationRequestSchema.safeParse(rawRequest);
  if (!parsed.success || !validInstant) {
    return { allowed: false, blockers: ['INVALID_INPUT'] };
  }
  const req = parsed.data;
  const blockers: string[] = [];

  if (account.status === 'revoked') blockers.push('ACCOUNT_REVOKED');
  if (account.status === 'superseded') blockers.push('ACCOUNT_SUPERSEDED');
  if (!req.verifierIsHuman) blockers.push('VERIFIER_NOT_HUMAN');
  if (req.verifiedByActorId === account.proposedByActorId) {
    blockers.push('INDEPENDENT_VERIFIER_REQUIRED');
  }
  if (req.validUntil.getTime() <= evaluatedAt.getTime()) {
    blockers.push('INVALID_VERIFICATION_EXPIRY');
  }

  return { allowed: blockers.length === 0, blockers };
}

const ALLOWED_SIGNER_ROLES: ReadonlySet<string> = new Set([
  'owner',
  'admin',
  'cfo',
  'controller',
]);

export interface EvaluateApprovalConfirmationInput {
  snapshot: ApprovalRevisionSnapshot;
  liveRevisionId: string;
  expectedRevisionId: string;
  expectedAssessmentId: string;
  actorId: string;
  actorRole: string;
  actorIsHuman: boolean;
  stepUp: StepUpProof | null;
  draft?: DraftContext | null;
}

export interface EvaluateApprovalConfirmationResult {
  allowed: boolean;
  blockers: readonly ApprovalConfirmationBlocker[];
  validUntil: Date | null;
}

/**
 * Pure transactional confirmation gate: validates human authority, step-up authentication,
 * exact revision & assessment CAS, independent verified destination account, fresh clean evidence,
 * optional scoped permission validity, and optional MCP draft bounds.
 */
export function evaluateApprovalConfirmation(
  input: EvaluateApprovalConfirmationInput,
  evaluatedAt: Date,
): EvaluateApprovalConfirmationResult {
  const validInstant = evaluatedAt instanceof Date && !Number.isNaN(evaluatedAt.getTime());
  const parsedSnapshot = ApprovalRevisionSnapshotSchema.safeParse(input.snapshot);
  if (!validInstant || !parsedSnapshot.success) {
    return { allowed: false, blockers: ['INVALID_INPUT'], validUntil: null };
  }

  const snap = parsedSnapshot.data;
  const blockers = new Set<ApprovalConfirmationBlocker>();
  const nowMs = evaluatedAt.getTime();

  if (!input.actorIsHuman) blockers.add('APPROVAL_NOT_HUMAN');
  if (!ALLOWED_SIGNER_ROLES.has(input.actorRole)) blockers.add('FORBIDDEN_ROLE');

  // Reinforced step-up authentication check
  if (!input.stepUp) {
    blockers.add('STEP_UP_AUTH_REQUIRED');
  } else {
    const parsedStepUp = StepUpProofSchema.safeParse(input.stepUp);
    if (!parsedStepUp.success) {
      blockers.add('STEP_UP_AUTH_REQUIRED');
    } else {
      const su = parsedStepUp.data;
      if (su.actorId !== input.actorId || su.revisionId !== input.liveRevisionId) {
        blockers.add('STEP_UP_AUTH_MISMATCH');
      }
      if (su.authenticatedAt.getTime() > nowMs) {
        blockers.add('STEP_UP_AUTH_FUTURE');
      }
      if (
        su.expiresAt.getTime() <= nowMs ||
        nowMs - su.authenticatedAt.getTime() > STEP_UP_MAX_AGE_MS
      ) {
        blockers.add('STEP_UP_AUTH_EXPIRED');
      }
    }
  }

  // Exact assessment and revision CAS
  if (snap.evidence.cessionAssessmentId !== input.expectedAssessmentId) {
    blockers.add('STALE_ASSESSMENT_CAS');
  }
  if (input.liveRevisionId !== input.expectedRevisionId) {
    blockers.add('STALE_REVISION_CONFLICT');
  }

  // Payable document class & balance
  const primaryDoc = snap.documents[0]!;
  for (const doc of snap.documents) {
    const kind = VERIFIED_BATCH_POLICY.classes[doc.documentType];
    if (kind === 'non_payable' || kind === 'unsupported') {
      blockers.add('DOCUMENT_NOT_PAYABLE');
    }
  }
  if (snap.totalNetAmountClp <= 0) {
    blockers.add('NO_BALANCE');
  }

  // Evidence freshness & absence of adverse controls
  if (snap.evidence.confirmedCessionEvidenceCount > 0) blockers.add('CESSION_DETECTED');
  if (snap.evidence.hasUnassessedCessionEvidence) blockers.add('CESSION_EVIDENCE_UNASSESSED');
  if (snap.evidence.duplicateBlocked) blockers.add('DUPLICATE_OBLIGATION');
  if (snap.evidence.claimWindowBlocked) blockers.add('CLAIM_WINDOW_BLOCKING');
  if (snap.evidence.unlinkedCreditNoteCount > 0) blockers.add('UNLINKED_CREDIT_NOTE');
  if (snap.evidence.ambiguousBankPaymentCount > 0) blockers.add('AMBIGUOUS_BANK_PAYMENT');
  if (snap.evidence.rcvSnapshotPartial) blockers.add('RCV_SNAPSHOT_PARTIAL');
  if (snap.evidence.bankSnapshotPartial) blockers.add('BANK_STATEMENT_PARTIAL');
  if (snap.evidence.matchedBankOutflowClp > 0) {
    blockers.add(
      snap.evidence.matchedBankOutflowClp >= snap.totalNetAmountClp
        ? 'ALREADY_PAID'
        : 'PARTIAL_PAYMENT',
    );
  }
  if (
    snap.evidence.cessionResult !== 'clean' ||
    !snap.evidence.cessionCleanValidUntil ||
    snap.evidence.cessionCleanValidUntil.getTime() <= nowMs
  ) {
    blockers.add('APPROVAL_REQUIRES_FRESH_CLEAN');
  }

  // Verified payee & independent human-verified destination account
  const deadlines: number[] = [];
  if (snap.evidence.cessionCleanValidUntil) {
    deadlines.push(snap.evidence.cessionCleanValidUntil.getTime());
  }

  if (!snap.payee) {
    blockers.add('PAYEE_MISSING');
  } else {
    const payeeRut = normalizeCanonicalRutForComparison(snap.payee.issuerRut);
    for (const doc of snap.documents) {
      if (normalizeCanonicalRutForComparison(doc.issuerRut) !== payeeRut) {
        blockers.add('ISSUER_MISMATCH');
      }
    }
  }

  if (!snap.destinationAccount) {
    blockers.add('ACCOUNT_MISSING');
  } else {
    const acc = snap.destinationAccount;
    if (acc.status !== 'verified' || !acc.verifiedByActorId || !acc.verificationChannel) {
      blockers.add('ACCOUNT_UNVERIFIED');
    }
    if (acc.verifiedByActorId && acc.verifiedByActorId === acc.proposedByActorId) {
      blockers.add('INDEPENDENT_VERIFIER_REQUIRED');
    }
    if (!acc.verifiedValidUntil || acc.verifiedValidUntil.getTime() <= nowMs) {
      blockers.add('PAYEE_EXPIRED');
    } else {
      deadlines.push(acc.verifiedValidUntil.getTime());
    }
  }

  // Optional entity-scoped permission (#5) binding & revalidation
  if (snap.permission) {
    const perm = snap.permission;
    if (perm.status !== 'active') blockers.add('PERMISSION_REVOKED');
    if (
      perm.subjectPersonId !== input.actorId ||
      normalizeCanonicalRutForComparison(perm.entityRut) !==
        normalizeCanonicalRutForComparison(snap.company.entityRut)
    ) {
      blockers.add('PERMISSION_MISMATCH');
    }
    if (nowMs < perm.validFrom.getTime()) blockers.add('PERMISSION_NOT_YET_VALID');
    if (nowMs >= perm.validUntil.getTime()) {
      blockers.add('PERMISSION_EXPIRED');
    } else {
      deadlines.push(perm.validUntil.getTime());
    }
  }

  // Optional MCP draft bounds
  if (input.draft) {
    const parsedDraft = DraftContextSchema.safeParse(input.draft);
    if (!parsedDraft.success) {
      blockers.add('INVALID_INPUT');
    } else {
      const draft = parsedDraft.data;
      if (draft.expiresAt.getTime() <= nowMs) blockers.add('DRAFT_TOKEN_EXPIRED');
      if (
        draft.tenantId !== snap.company.tenantId ||
        draft.legalEntityId !== snap.company.legalEntityId
      ) {
        blockers.add('DRAFT_SCOPE_MISMATCH');
      }
      if (
        draft.obligationId !== primaryDoc.obligationId ||
        draft.expectedAssessmentId !== input.expectedAssessmentId
      ) {
        blockers.add('DRAFT_SUBJECT_MISMATCH');
      }
      if (draft.proposedAction !== 'approve_for_payment') {
        blockers.add('DRAFT_NOT_APPROVAL');
      }
    }
  }

  if (blockers.size > 0 || deadlines.length === 0) {
    return { allowed: false, blockers: [...blockers], validUntil: null };
  }

  const minDeadline = Math.min(...deadlines);
  if (minDeadline <= nowMs) {
    return { allowed: false, blockers: ['APPROVAL_REQUIRES_FRESH_CLEAN'], validUntil: null };
  }

  return {
    allowed: true,
    blockers: [],
    validUntil: new Date(minDeadline),
  };
}

/**
 * Compares a previously confirmed approval snapshot against current live state and reports
 * EVERY concurrent material drift code (account, payee, amount, cession, assessment, evidence,
 * policy/rules, permission, or expiry).
 */
export function detectApprovalMaterialDrift(
  bound: ApprovalRevisionSnapshot,
  live: ApprovalRevisionSnapshot,
  evaluatedAt: Date,
): { valid: boolean; changes: readonly ApprovalMaterialChangeCode[] } {
  const changes = new Set<ApprovalMaterialChangeCode>();
  const nowMs = evaluatedAt.getTime();

  // Expiry of the bound approval itself
  if (!bound.validUntil || bound.validUntil.getTime() <= nowMs) {
    changes.add('APPROVAL_EXPIRED');
  }

  // Payee / destination account drift
  if ((bound.payee?.payeeId ?? null) !== (live.payee?.payeeId ?? null)) {
    changes.add('PAYEE_CHANGED');
  }
  const boundAcc = bound.destinationAccount;
  const liveAcc = live.destinationAccount;
  if (!liveAcc) {
    changes.add('ACCOUNT_CHANGED');
  } else {
    if (
      !boundAcc ||
      boundAcc.accountId !== liveAcc.accountId ||
      boundAcc.accountSeq !== liveAcc.accountSeq ||
      boundAcc.accountFingerprintSha256 !== liveAcc.accountFingerprintSha256
    ) {
      changes.add('ACCOUNT_CHANGED');
    }
    if (liveAcc.status === 'revoked') {
      changes.add('ACCOUNT_REVOKED');
    } else if (liveAcc.status !== 'verified') {
      changes.add('ACCOUNT_UNVERIFIED');
    }
    if (!liveAcc.verifiedValidUntil || liveAcc.verifiedValidUntil.getTime() <= nowMs) {
      changes.add('PAYEE_EXPIRED');
    }
  }

  // Document set / amount drift
  if (bound.totalNetAmountClp !== live.totalNetAmountClp) {
    changes.add('AMOUNT_CHANGED');
  }
  const boundDocsKey = [...bound.documents]
    .map((d) => `${d.obligationId}:${d.grossAmountClp}:${d.creditNoteDeductionClp}:${d.netPayableClp}`)
    .sort()
    .join('|');
  const liveDocsKey = [...live.documents]
    .map((d) => `${d.obligationId}:${d.grossAmountClp}:${d.creditNoteDeductionClp}:${d.netPayableClp}`)
    .sort()
    .join('|');
  if (boundDocsKey !== liveDocsKey) {
    changes.add('AMOUNT_CHANGED');
  }

  // Cession / assessment / evidence drift
  if (bound.evidence.cessionAssessmentId !== live.evidence.cessionAssessmentId) {
    changes.add('ASSESSMENT_CHANGED');
  }
  if (
    bound.evidence.cessionResult !== live.evidence.cessionResult ||
    bound.evidence.cessionReasonCode !== live.evidence.cessionReasonCode ||
    bound.evidence.confirmedCessionEvidenceCount !== live.evidence.confirmedCessionEvidenceCount ||
    bound.evidence.hasUnassessedCessionEvidence !== live.evidence.hasUnassessedCessionEvidence ||
    live.evidence.confirmedCessionEvidenceCount > 0 ||
    live.evidence.hasUnassessedCessionEvidence
  ) {
    changes.add('CESSION_CHANGED');
  }
  if (bound.evidence.evidenceDigestSha256 !== live.evidence.evidenceDigestSha256) {
    changes.add('EVIDENCE_CHANGED');
  }

  // Policy & rule version drift
  const boundRules = [...bound.policy.ruleVersionIds].sort().join(',');
  const liveRules = [...live.policy.ruleVersionIds].sort().join(',');
  if (bound.policy.policyVersion !== live.policy.policyVersion || boundRules !== liveRules) {
    changes.add('POLICY_CHANGED');
  }

  // Scoped permission drift (#5)
  if (bound.permission) {
    if (!live.permission || live.permission.permissionId !== bound.permission.permissionId) {
      changes.add('PERMISSION_CHANGED');
    } else {
      if (live.permission.status !== 'active') {
        changes.add('PERMISSION_REVOKED');
      }
      if (live.permission.validUntil.getTime() <= nowMs) {
        changes.add('PERMISSION_EXPIRED');
      }
      if (live.permission.latestEventSeq !== bound.permission.latestEventSeq) {
        changes.add('PERMISSION_CHANGED');
      }
    }
  }

  return {
    valid: changes.size === 0,
    changes: [...changes],
  };
}
