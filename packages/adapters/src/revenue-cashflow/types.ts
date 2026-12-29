import crypto from 'node:crypto';
import { Ed25519PublicJwkSchema, type Ed25519PublicJwk } from '@cotejo/core';
import { z } from 'zod';
import { computeEd25519JwkThumbprint } from '../review-receipt-crypto.js';

export const OMITTED_REVENUE_13W_SCHEMA_VERSION = 'cotejo.omitted_revenue_13w.v1' as const;
export const PROJECT_REVIEW_AUTH_VERSION = 'cotejo.project_review_authorization.v1' as const;
export const REGULATED_EVALUATION_VERSION = 'cotejo.independent_regulated_evaluation.v1' as const;

/**
 * Hard safety and operational boundaries for omitted-revenue review and 13-week cash-flow
 * projections (Issue #29).
 *
 * Scenarios and omission findings ONLY propose human review with traceable evidence.
 * They NEVER issue invoices, charge customers, initiate payments, or contact third parties.
 * Any regulated external access requires an independent evaluation gate.
 */
export const REVENUE_REVIEW_BOUNDARIES = Object.freeze({
  schemaVersion: OMITTED_REVENUE_13W_SCHEMA_VERSION,
  allowsOmissionDetection: true as const,
  allowsHumanReviewProposals: true as const,
  allows13WeekProjection: true as const,
  allowsAutonomousInvoicing: false as const,
  allowsAutonomousCollection: false as const,
  allowsAutonomousPayment: false as const,
  allowsThirdPartyContact: false as const,
  scenarioCanAuthorizeCollection: false as const,
  scenarioCanAuthorizePayment: false as const,
  regulatedAccessRequiresIndependentEvaluation: true as const,
});

export const REVENUE_ALLOWED_ACTIONS = Object.freeze([
  'evaluate_omissions',
  'propose_human_review',
  'project_13w_cashflow',
  'run_controlled_contrast',
] as const);
export type RevenueAllowedAction = (typeof REVENUE_ALLOWED_ACTIONS)[number];

export const REVENUE_FORBIDDEN_AUTONOMOUS_ACTIONS = Object.freeze([
  'issue_invoice',
  'emit_dte',
  'charge_customer',
  'collect_payment',
  'authorize_collection',
  'authorize_payment',
  'execute_transfer',
  'contact_third_party',
  'send_collection_email',
  'erp_regulated_write',
] as const);
export type RevenueForbiddenAutonomousAction =
  (typeof REVENUE_FORBIDDEN_AUTONOMOUS_ACTIONS)[number];

const UuidSchema = z.string().uuid();
const IsoUtcSchema = z.string().datetime({ offset: true });
const IsoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected ISO calendar date YYYY-MM-DD')
  .refine((value) => isValidCalendarDate(value), {
    message: 'Expected valid Gregorian calendar date YYYY-MM-DD',
  });
const OpaqueIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._:@-]{2,95}$/, 'Expected lowercase opaque identifier');
const Sha256HexSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, 'Expected 64-char lowercase SHA-256 hex');
const Base64Url43Schema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/, 'Expected 43-char base64url thumbprint');
const Ed25519SigSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{86}$/, 'Expected 86-char base64url Ed25519 signature');
const SafeIntSchema = z.number().int().safe();
const NonNegativeSafeIntSchema = z.number().int().safe().nonnegative();
const PositiveSafeIntSchema = z.number().int().safe().positive();

export function isValidCalendarDate(dateStr: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

export function parseIsoUtcMs(iso: string): number {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    throw new Error(`Invalid ISO UTC timestamp: ${iso}`);
  }
  return ms;
}

export function parseIsoDateUtcMs(dateStr: string): number {
  if (!isValidCalendarDate(dateStr)) {
    throw new Error(`Invalid ISO calendar date: ${dateStr}`);
  }
  const ms = Date.parse(`${dateStr}T00:00:00.000Z`);
  if (!Number.isFinite(ms)) {
    throw new Error(`Invalid ISO calendar date: ${dateStr}`);
  }
  return ms;
}

export function formatUtcDateMs(ms: number): string {
  const d = new Date(ms);
  const year = String(d.getUTCFullYear()).padStart(4, '0');
  const month = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function canonicalizeJsonValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJsonValue(item));
  }
  const obj = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    const val = obj[key];
    if (val !== undefined) {
      sorted[key] = canonicalizeJsonValue(val);
    }
  }
  return sorted;
}

export function canonicalJsonString(value: unknown): string {
  return JSON.stringify(canonicalizeJsonValue(value));
}

export function sha256HexOfCanonical(value: unknown): string {
  return crypto.createHash('sha256').update(canonicalJsonString(value), 'utf8').digest('hex');
}

export function safeAddInt(a: number, b: number, label: string): number {
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) {
    throw new Error(`Safe integer overflow during ${label}: ${a} + ${b}`);
  }
  return sum;
}

export function safeSubInt(a: number, b: number, label: string): number {
  const diff = a - b;
  if (!Number.isSafeInteger(diff)) {
    throw new Error(`Safe integer overflow during ${label}: ${a} - ${b}`);
  }
  return diff;
}

// ---------------------------------------------------------------------------
// 1. Fail-Closed Action Guard
// ---------------------------------------------------------------------------

export const RevenueActionGuardResultSchema = z
  .object({
    allowed: z.boolean(),
    action: z.string(),
    code: z.enum([
      'ACTION_ALLOWED',
      'FORBIDDEN_AUTONOMOUS_ACTION',
      'UNKNOWN_ACTION_DENIED',
    ]),
    reason: z.string().min(1),
  })
  .strict();
export type RevenueActionGuardResult = z.infer<typeof RevenueActionGuardResultSchema>;

export function assertRevenueReviewActionAllowed(action: string): RevenueActionGuardResult {
  const normalized = action.trim().toLowerCase();
  if ((REVENUE_ALLOWED_ACTIONS as readonly string[]).includes(normalized)) {
    return {
      allowed: true,
      action: normalized,
      code: 'ACTION_ALLOWED',
      reason:
        'Action is within read-only omission evaluation, human-review proposal, or 13-week projection boundaries.',
    };
  }
  if ((REVENUE_FORBIDDEN_AUTONOMOUS_ACTIONS as readonly string[]).includes(normalized)) {
    return {
      allowed: false,
      action: normalized,
      code: 'FORBIDDEN_AUTONOMOUS_ACTION',
      reason:
        'Autonomous invoicing, collection, payment authorization, and third-party contact are strictly forbidden.',
    };
  }
  return {
    allowed: false,
    action: normalized,
    code: 'UNKNOWN_ACTION_DENIED',
    reason: 'Unknown action rejected fail-closed.',
  };
}

// ---------------------------------------------------------------------------
// 2. Company + Project Scoped Authorization (Ed25519 Signed & Trusted Registry)
// ---------------------------------------------------------------------------

export const ProjectReviewScopeSchema = z.enum([
  'revenue:read_evidence',
  'revenue:propose_human_review',
  'cashflow:project_13w',
]);
export type ProjectReviewScope = z.infer<typeof ProjectReviewScopeSchema>;

export const TrustedProjectReviewAuthoritySchema = z
  .object({
    authorityId: OpaqueIdSchema,
    tenantId: UuidSchema,
    legalEntityId: UuidSchema,
    publicKeyJwk: Ed25519PublicJwkSchema,
    keyThumbprint: Base64Url43Schema,
    status: z.enum(['active', 'revoked']),
  })
  .strict();
export type TrustedProjectReviewAuthority = z.infer<typeof TrustedProjectReviewAuthoritySchema>;

export const ProjectReviewAuthorityRegistrySchema = z
  .object({
    schemaVersion: z.literal('cotejo.project_review_authority_registry.v1'),
    authorities: z.array(TrustedProjectReviewAuthoritySchema).min(1),
  })
  .strict();
export type ProjectReviewAuthorityRegistry = z.infer<typeof ProjectReviewAuthorityRegistrySchema>;

const ProjectReviewAuthorizationPayloadSchema = z
  .object({
    schemaVersion: z.literal(PROJECT_REVIEW_AUTH_VERSION),
    authorizationId: OpaqueIdSchema,
    authorityId: OpaqueIdSchema,
    tenantId: UuidSchema,
    legalEntityId: UuidSchema,
    actorId: OpaqueIdSchema,
    allowedProjectIds: z
      .array(OpaqueIdSchema)
      .min(1)
      .max(64)
      .refine((ids) => new Set(ids).size === ids.length, {
        message: 'allowedProjectIds must not contain duplicates',
      }),
    scopes: z
      .array(ProjectReviewScopeSchema)
      .min(1)
      .refine((scopes) => new Set(scopes).size === scopes.length, {
        message: 'scopes must not contain duplicates',
      }),
    issuedAt: IsoUtcSchema,
    expiresAt: IsoUtcSchema,
    keyThumbprint: Base64Url43Schema,
  })
  .strict();

export const ProjectReviewAuthorizationSchema = ProjectReviewAuthorizationPayloadSchema.extend({
  signature: Ed25519SigSchema,
}).strict();
export type ProjectReviewAuthorization = z.infer<typeof ProjectReviewAuthorizationSchema>;

export function createSignedProjectReviewAuthorization(input: {
  readonly authorizationId: string;
  readonly authorityId: string;
  readonly tenantId: string;
  readonly legalEntityId: string;
  readonly actorId: string;
  readonly allowedProjectIds: readonly string[];
  readonly scopes: readonly ProjectReviewScope[];
  readonly issuedAt: string;
  readonly expiresAt: string;
  readonly privateKeyPem: string;
  readonly publicKeyJwk: Ed25519PublicJwk;
}): ProjectReviewAuthorization {
  const keyThumbprint = computeEd25519JwkThumbprint(input.publicKeyJwk);
  const payload = ProjectReviewAuthorizationPayloadSchema.parse({
    schemaVersion: PROJECT_REVIEW_AUTH_VERSION,
    authorizationId: input.authorizationId,
    authorityId: input.authorityId,
    tenantId: input.tenantId,
    legalEntityId: input.legalEntityId,
    actorId: input.actorId,
    allowedProjectIds: [...input.allowedProjectIds],
    scopes: [...input.scopes],
    issuedAt: input.issuedAt,
    expiresAt: input.expiresAt,
    keyThumbprint,
  });

  if (parseIsoUtcMs(payload.expiresAt) <= parseIsoUtcMs(payload.issuedAt)) {
    throw new Error('ProjectReviewAuthorization expiresAt must be strictly after issuedAt');
  }

  const privateKey = crypto.createPrivateKey(input.privateKeyPem);
  const sig = crypto
    .sign(null, Buffer.from(canonicalJsonString(payload), 'utf8'), privateKey)
    .toString('base64url');

  return ProjectReviewAuthorizationSchema.parse({
    ...payload,
    signature: sig,
  });
}

export const ProjectAuthorizationCheckResultSchema = z
  .object({
    authorized: z.boolean(),
    code: z.enum([
      'AUTHORIZED',
      'INVALID_AUTHORIZATION',
      'UNTRUSTED_AUTHORITY',
      'AUTHORITY_REVOKED',
      'KEY_THUMBPRINT_MISMATCH',
      'INVALID_SIGNATURE',
      'AUTHORIZATION_EXPIRED_OR_NOT_YET_VALID',
      'CROSS_ENTITY_ISOLATION_VIOLATION',
      'CROSS_PROJECT_ISOLATION_VIOLATION',
      'MISSING_REQUIRED_SCOPE',
    ]),
    reason: z.string().min(1),
  })
  .strict();
export type ProjectAuthorizationCheckResult = z.infer<
  typeof ProjectAuthorizationCheckResultSchema
>;

export function verifyProjectReviewAuthorization(input: {
  readonly authorization: unknown;
  readonly authorityRegistry: unknown;
  readonly expectedTenantId: string;
  readonly expectedLegalEntityId: string;
  readonly requestedProjectIds: readonly string[];
  readonly requiredScopes: readonly ProjectReviewScope[];
  readonly evaluatedAt: string;
}): ProjectAuthorizationCheckResult {
  const parsedAuth = ProjectReviewAuthorizationSchema.safeParse(input.authorization);
  if (!parsedAuth.success) {
    return {
      authorized: false,
      code: 'INVALID_AUTHORIZATION',
      reason: 'Authorization payload failed strict schema validation.',
    };
  }
  const parsedRegistry = ProjectReviewAuthorityRegistrySchema.safeParse(input.authorityRegistry);
  if (!parsedRegistry.success) {
    return {
      authorized: false,
      code: 'UNTRUSTED_AUTHORITY',
      reason: 'Authority registry failed strict schema validation.',
    };
  }

  const auth = parsedAuth.data;
  const evaluatedAtMs = Date.parse(input.evaluatedAt);
  const issuedAtMs = Date.parse(auth.issuedAt);
  const expiresAtMs = Date.parse(auth.expiresAt);
  if (
    !Number.isFinite(evaluatedAtMs) ||
    !Number.isFinite(issuedAtMs) ||
    !Number.isFinite(expiresAtMs) ||
    expiresAtMs <= issuedAtMs
  ) {
    return {
      authorized: false,
      code: 'INVALID_AUTHORIZATION',
      reason: 'Authorization or evaluation timestamps are invalid.',
    };
  }

  if (
    auth.tenantId !== input.expectedTenantId ||
    auth.legalEntityId !== input.expectedLegalEntityId
  ) {
    return {
      authorized: false,
      code: 'CROSS_ENTITY_ISOLATION_VIOLATION',
      reason: 'Authorization does not match the target company (tenantId + legalEntityId).',
    };
  }

  const authority = parsedRegistry.data.authorities.find(
    (entry) =>
      entry.authorityId === auth.authorityId &&
      entry.tenantId === input.expectedTenantId &&
      entry.legalEntityId === input.expectedLegalEntityId,
  );
  if (!authority) {
    return {
      authorized: false,
      code: 'UNTRUSTED_AUTHORITY',
      reason: `Authority ${auth.authorityId} is not registered for this company.`,
    };
  }
  if (authority.status !== 'active') {
    return {
      authorized: false,
      code: 'AUTHORITY_REVOKED',
      reason: `Authority ${auth.authorityId} has been revoked.`,
    };
  }

  const computedThumbprint = computeEd25519JwkThumbprint(authority.publicKeyJwk);
  if (
    computedThumbprint !== authority.keyThumbprint ||
    computedThumbprint !== auth.keyThumbprint
  ) {
    return {
      authorized: false,
      code: 'KEY_THUMBPRINT_MISMATCH',
      reason: 'Authority public key thumbprint mismatch.',
    };
  }

  const { signature, ...unsignedPayload } = auth;
  let signatureValid = false;
  try {
    const publicKey = crypto.createPublicKey({ key: authority.publicKeyJwk, format: 'jwk' });
    signatureValid = crypto.verify(
      null,
      Buffer.from(canonicalJsonString(unsignedPayload), 'utf8'),
      publicKey,
      Buffer.from(signature, 'base64url'),
    );
  } catch {
    signatureValid = false;
  }
  if (!signatureValid) {
    return {
      authorized: false,
      code: 'INVALID_SIGNATURE',
      reason: 'Ed25519 authorization signature verification failed.',
    };
  }

  if (evaluatedAtMs < issuedAtMs || evaluatedAtMs >= expiresAtMs) {
    return {
      authorized: false,
      code: 'AUTHORIZATION_EXPIRED_OR_NOT_YET_VALID',
      reason: 'Authorization is expired or not yet valid at evaluatedAt.',
    };
  }

  const allowedProjects = new Set(auth.allowedProjectIds);
  for (const projectId of input.requestedProjectIds) {
    if (!allowedProjects.has(projectId)) {
      return {
        authorized: false,
        code: 'CROSS_PROJECT_ISOLATION_VIOLATION',
        reason: `Project ${projectId} is outside the authorized project set.`,
      };
    }
  }

  const grantedScopes = new Set(auth.scopes);
  for (const scope of input.requiredScopes) {
    if (!grantedScopes.has(scope)) {
      return {
        authorized: false,
        code: 'MISSING_REQUIRED_SCOPE',
        reason: `Missing required scope: ${scope}.`,
      };
    }
  }

  return {
    authorized: true,
    code: 'AUTHORIZED',
    reason: 'Company and project scoped Ed25519 authorization verified.',
  };
}

// ---------------------------------------------------------------------------
// 3. 6-Stage Evidence Chain Schemas (Order -> Reception -> Delivery ->
//    Approved Change -> Sales Invoice -> Payment Receipt)
// ---------------------------------------------------------------------------

export const PurchaseOrderRecordSchema = z
  .object({
    orderId: OpaqueIdSchema,
    tenantId: UuidSchema,
    legalEntityId: UuidSchema,
    projectId: OpaqueIdSchema,
    clientRef: OpaqueIdSchema,
    externalOrderNumber: z.string().trim().min(2).max(64),
    scopeKey: OpaqueIdSchema,
    description: z.string().trim().min(3).max(200),
    baseAmountClp: PositiveSafeIntSchema,
    expectedBillingDate: IsoDateSchema,
    responsibleActorId: OpaqueIdSchema,
    recordedAt: IsoUtcSchema,
    effectiveAt: IsoUtcSchema,
    evidenceSha256: Sha256HexSchema,
  })
  .strict();
export type PurchaseOrderRecord = z.infer<typeof PurchaseOrderRecordSchema>;

export const ReceptionRecordSchema = z
  .object({
    receptionId: OpaqueIdSchema,
    tenantId: UuidSchema,
    legalEntityId: UuidSchema,
    projectId: OpaqueIdSchema,
    orderId: OpaqueIdSchema,
    acceptedByClientRef: OpaqueIdSchema,
    status: z.enum(['accepted', 'pending_signature', 'rejected']),
    acceptedAmountClp: NonNegativeSafeIntSchema,
    recordedAt: IsoUtcSchema,
    effectiveAt: IsoUtcSchema,
    evidenceSha256: Sha256HexSchema,
  })
  .strict();
export type ReceptionRecord = z.infer<typeof ReceptionRecordSchema>;

export const ServiceDeliveryRecordSchema = z
  .object({
    deliveryId: OpaqueIdSchema,
    tenantId: UuidSchema,
    legalEntityId: UuidSchema,
    projectId: OpaqueIdSchema,
    orderId: OpaqueIdSchema,
    milestoneCode: OpaqueIdSchema,
    completionStatus: z.enum(['completed', 'in_progress', 'cancelled']),
    deliveredAmountClp: NonNegativeSafeIntSchema,
    recordedAt: IsoUtcSchema,
    effectiveAt: IsoUtcSchema,
    evidenceSha256: Sha256HexSchema,
  })
  .strict();
export type ServiceDeliveryRecord = z.infer<typeof ServiceDeliveryRecordSchema>;

export const ApprovedChangeOrderRecordSchema = z
  .object({
    changeOrderId: OpaqueIdSchema,
    tenantId: UuidSchema,
    legalEntityId: UuidSchema,
    projectId: OpaqueIdSchema,
    orderId: OpaqueIdSchema,
    description: z.string().trim().min(3).max(200),
    approvalStatus: z.enum(['approved', 'pending_approval', 'rejected']),
    deltaAmountClp: SafeIntSchema.refine((n) => n !== 0, {
      message: 'Change order deltaAmountClp must be non-zero',
    }),
    approvedByRef: OpaqueIdSchema.nullable(),
    recordedAt: IsoUtcSchema,
    effectiveAt: IsoUtcSchema,
    evidenceSha256: Sha256HexSchema,
  })
  .strict()
  .refine(
    (rec) => rec.approvalStatus !== 'approved' || rec.approvedByRef !== null,
    { message: 'Approved change order requires non-null approvedByRef' },
  );
export type ApprovedChangeOrderRecord = z.infer<typeof ApprovedChangeOrderRecordSchema>;

export const SalesInvoiceRecordSchema = z
  .object({
    invoiceId: OpaqueIdSchema,
    tenantId: UuidSchema,
    legalEntityId: UuidSchema,
    projectId: OpaqueIdSchema,
    orderId: OpaqueIdSchema,
    coveredChangeOrderIds: z.array(OpaqueIdSchema).max(32),
    invoiceNumber: z.string().trim().min(2).max(64),
    status: z.enum(['issued', 'voided', 'credit_note']),
    amountClp: PositiveSafeIntSchema,
    dueDate: IsoDateSchema,
    recordedAt: IsoUtcSchema,
    effectiveAt: IsoUtcSchema,
    evidenceSha256: Sha256HexSchema,
  })
  .strict();
export type SalesInvoiceRecord = z.infer<typeof SalesInvoiceRecordSchema>;

export const PaymentReceiptRecordSchema = z
  .object({
    paymentId: OpaqueIdSchema,
    tenantId: UuidSchema,
    legalEntityId: UuidSchema,
    projectId: OpaqueIdSchema,
    orderId: OpaqueIdSchema,
    invoiceId: OpaqueIdSchema,
    amountClp: PositiveSafeIntSchema,
    settlementStatus: z.enum(['confirmed', 'reversed']),
    settledDate: IsoDateSchema,
    recordedAt: IsoUtcSchema,
    effectiveAt: IsoUtcSchema,
    evidenceSha256: Sha256HexSchema,
  })
  .strict();
export type PaymentReceiptRecord = z.infer<typeof PaymentReceiptRecordSchema>;

export const EvidenceLedgerSnapshotSchema = z
  .object({
    snapshotId: OpaqueIdSchema,
    sourceKind: z.enum([
      'invoice_ledger',
      'bank_balance',
      'payable_commitments',
      'delivery_register',
    ]),
    tenantId: UuidSchema,
    legalEntityId: UuidSchema,
    projectId: OpaqueIdSchema.nullable(),
    completeness: z.enum(['complete', 'partial', 'missing']),
    recordedAt: IsoUtcSchema,
    validUntil: IsoUtcSchema,
    evidenceSha256: Sha256HexSchema,
  })
  .strict();
export type EvidenceLedgerSnapshot = z.infer<typeof EvidenceLedgerSnapshotSchema>;

export const ConfirmedBankBalanceSchema = z
  .object({
    balanceId: OpaqueIdSchema,
    tenantId: UuidSchema,
    legalEntityId: UuidSchema,
    accountRef: OpaqueIdSchema,
    observedBalanceClp: SafeIntSchema,
    asOfDate: IsoDateSchema,
    snapshotId: OpaqueIdSchema,
    completeness: z.enum(['complete', 'partial', 'missing']),
    recordedAt: IsoUtcSchema,
    validUntil: IsoUtcSchema,
    evidenceSha256: Sha256HexSchema,
  })
  .strict();
export type ConfirmedBankBalance = z.infer<typeof ConfirmedBankBalanceSchema>;

export const ScheduledCommitmentSchema = z
  .object({
    commitmentId: OpaqueIdSchema,
    tenantId: UuidSchema,
    legalEntityId: UuidSchema,
    projectId: OpaqueIdSchema,
    direction: z.enum(['inflow', 'outflow']),
    category: z.enum([
      'issued_invoice_receivable',
      'supplier_payable',
      'payroll_commitment',
      'tax_commitment',
    ]),
    counterpartyRef: OpaqueIdSchema,
    description: z.string().trim().min(3).max(200),
    amountClp: PositiveSafeIntSchema,
    dueDate: IsoDateSchema,
    sourceRecordId: OpaqueIdSchema,
    snapshotId: OpaqueIdSchema,
    recordedAt: IsoUtcSchema,
    effectiveAt: IsoUtcSchema,
    evidenceSha256: Sha256HexSchema,
  })
  .strict();
export type ScheduledCommitment = z.infer<typeof ScheduledCommitmentSchema>;

// ---------------------------------------------------------------------------
// 4. Regulated Access Independent Evaluation Gate (Fail-Closed)
// ---------------------------------------------------------------------------

export const RegulatedAccessChannelSchema = z.enum([
  'sii_live_sync',
  'bank_open_finance_pull',
  'erp_regulated_write',
  'third_party_collection_notice',
]);
export type RegulatedAccessChannel = z.infer<typeof RegulatedAccessChannelSchema>;

export const TrustedIndependentEvaluatorSchema = z
  .object({
    evaluatorId: OpaqueIdSchema,
    publicKeyJwk: Ed25519PublicJwkSchema,
    keyThumbprint: Base64Url43Schema,
    status: z.enum(['active', 'revoked']),
  })
  .strict();
export type TrustedIndependentEvaluator = z.infer<typeof TrustedIndependentEvaluatorSchema>;

export const IndependentEvaluatorRegistrySchema = z
  .object({
    schemaVersion: z.literal('cotejo.independent_evaluator_registry.v1'),
    evaluators: z.array(TrustedIndependentEvaluatorSchema).min(1),
  })
  .strict();
export type IndependentEvaluatorRegistry = z.infer<typeof IndependentEvaluatorRegistrySchema>;

const IndependentRegulatedEvaluationPayloadSchema = z
  .object({
    schemaVersion: z.literal(REGULATED_EVALUATION_VERSION),
    evaluationId: OpaqueIdSchema,
    evaluatorId: OpaqueIdSchema,
    tenantId: UuidSchema,
    legalEntityId: UuidSchema,
    channel: z.enum(['sii_live_sync', 'bank_open_finance_pull']),
    verdict: z.enum(['approved', 'rejected', 'pending']),
    evaluatorIndependenceConfirmed: z.boolean(),
    scopeSummary: z.string().trim().min(5).max(240),
    issuedAt: IsoUtcSchema,
    validUntil: IsoUtcSchema,
    keyThumbprint: Base64Url43Schema,
  })
  .strict();

export const IndependentRegulatedEvaluationSchema =
  IndependentRegulatedEvaluationPayloadSchema.extend({
    signature: Ed25519SigSchema,
  }).strict();
export type IndependentRegulatedEvaluation = z.infer<
  typeof IndependentRegulatedEvaluationSchema
>;

export function createSignedIndependentEvaluation(input: {
  readonly evaluationId: string;
  readonly evaluatorId: string;
  readonly tenantId: string;
  readonly legalEntityId: string;
  readonly channel: 'sii_live_sync' | 'bank_open_finance_pull';
  readonly verdict: 'approved' | 'rejected' | 'pending';
  readonly evaluatorIndependenceConfirmed: boolean;
  readonly scopeSummary: string;
  readonly issuedAt: string;
  readonly validUntil: string;
  readonly privateKeyPem: string;
  readonly publicKeyJwk: Ed25519PublicJwk;
}): IndependentRegulatedEvaluation {
  const keyThumbprint = computeEd25519JwkThumbprint(input.publicKeyJwk);
  const payload = IndependentRegulatedEvaluationPayloadSchema.parse({
    schemaVersion: REGULATED_EVALUATION_VERSION,
    evaluationId: input.evaluationId,
    evaluatorId: input.evaluatorId,
    tenantId: input.tenantId,
    legalEntityId: input.legalEntityId,
    channel: input.channel,
    verdict: input.verdict,
    evaluatorIndependenceConfirmed: input.evaluatorIndependenceConfirmed,
    scopeSummary: input.scopeSummary,
    issuedAt: input.issuedAt,
    validUntil: input.validUntil,
    keyThumbprint,
  });

  if (parseIsoUtcMs(payload.validUntil) <= parseIsoUtcMs(payload.issuedAt)) {
    throw new Error('IndependentRegulatedEvaluation validUntil must be strictly after issuedAt');
  }

  const privateKey = crypto.createPrivateKey(input.privateKeyPem);
  const sig = crypto
    .sign(null, Buffer.from(canonicalJsonString(payload), 'utf8'), privateKey)
    .toString('base64url');

  return IndependentRegulatedEvaluationSchema.parse({
    ...payload,
    signature: sig,
  });
}

export const RegulatedAccessGateResultSchema = z
  .object({
    allowed: z.boolean(),
    channel: RegulatedAccessChannelSchema,
    code: z.enum([
      'REGULATED_READ_EVALUATION_VERIFIED',
      'FORBIDDEN_AUTONOMOUS_ACTION',
      'INDEPENDENT_EVALUATION_REQUIRED',
      'INVALID_EVALUATION_RECORD',
      'UNTRUSTED_EVALUATOR',
      'EVALUATOR_NOT_INDEPENDENT',
      'EVALUATION_SIGNATURE_INVALID',
      'EVALUATION_NOT_APPROVED',
      'EVALUATION_ENTITY_OR_CHANNEL_MISMATCH',
      'EVALUATION_EXPIRED_OR_NOT_YET_VALID',
    ]),
    reason: z.string().min(1),
    allowsBillingOrCollection: z.literal(false),
    allowsPaymentExecution: z.literal(false),
  })
  .strict();
export type RegulatedAccessGateResult = z.infer<typeof RegulatedAccessGateResultSchema>;

export function evaluateRegulatedAccessGate(input: {
  readonly channel: RegulatedAccessChannel;
  readonly tenantId: string;
  readonly legalEntityId: string;
  readonly requestorActorId: string;
  readonly evaluatedAt: string;
  readonly evaluation?: unknown;
  readonly evaluatorRegistry?: unknown;
}): RegulatedAccessGateResult {
  const channel = RegulatedAccessChannelSchema.parse(input.channel);

  if (channel === 'erp_regulated_write' || channel === 'third_party_collection_notice') {
    return {
      allowed: false,
      channel,
      code: 'FORBIDDEN_AUTONOMOUS_ACTION',
      reason:
        'Regulated writes and third-party collection notices are strictly forbidden regardless of evaluation.',
      allowsBillingOrCollection: false,
      allowsPaymentExecution: false,
    };
  }

  if (input.evaluation === undefined || input.evaluation === null) {
    return {
      allowed: false,
      channel,
      code: 'INDEPENDENT_EVALUATION_REQUIRED',
      reason: `Regulated channel ${channel} is blocked fail-closed until an independent evaluation is provided.`,
      allowsBillingOrCollection: false,
      allowsPaymentExecution: false,
    };
  }

  const parsedEval = IndependentRegulatedEvaluationSchema.safeParse(input.evaluation);
  if (!parsedEval.success) {
    return {
      allowed: false,
      channel,
      code: 'INVALID_EVALUATION_RECORD',
      reason: 'Independent evaluation record failed strict schema validation.',
      allowsBillingOrCollection: false,
      allowsPaymentExecution: false,
    };
  }

  const parsedRegistry = IndependentEvaluatorRegistrySchema.safeParse(input.evaluatorRegistry);
  if (!parsedRegistry.success) {
    return {
      allowed: false,
      channel,
      code: 'UNTRUSTED_EVALUATOR',
      reason: 'Independent evaluator registry is missing or invalid.',
      allowsBillingOrCollection: false,
      allowsPaymentExecution: false,
    };
  }

  const ev = parsedEval.data;
  if (!ev.evaluatorIndependenceConfirmed || ev.evaluatorId === input.requestorActorId) {
    return {
      allowed: false,
      channel,
      code: 'EVALUATOR_NOT_INDEPENDENT',
      reason: 'Regulated access evaluation must be attested by an independent evaluator distinct from the requestor.',
      allowsBillingOrCollection: false,
      allowsPaymentExecution: false,
    };
  }

  if (
    ev.tenantId !== input.tenantId ||
    ev.legalEntityId !== input.legalEntityId ||
    ev.channel !== channel
  ) {
    return {
      allowed: false,
      channel,
      code: 'EVALUATION_ENTITY_OR_CHANNEL_MISMATCH',
      reason: 'Independent evaluation does not match target company or regulated channel.',
      allowsBillingOrCollection: false,
      allowsPaymentExecution: false,
    };
  }

  const trusted = parsedRegistry.data.evaluators.find(
    (entry) => entry.evaluatorId === ev.evaluatorId && entry.status === 'active',
  );
  if (!trusted) {
    return {
      allowed: false,
      channel,
      code: 'UNTRUSTED_EVALUATOR',
      reason: `Evaluator ${ev.evaluatorId} is not active in the trusted independent evaluator registry.`,
      allowsBillingOrCollection: false,
      allowsPaymentExecution: false,
    };
  }

  const computedThumbprint = computeEd25519JwkThumbprint(trusted.publicKeyJwk);
  if (computedThumbprint !== trusted.keyThumbprint || computedThumbprint !== ev.keyThumbprint) {
    return {
      allowed: false,
      channel,
      code: 'EVALUATION_SIGNATURE_INVALID',
      reason: 'Independent evaluator key thumbprint mismatch.',
    allowsBillingOrCollection: false,
      allowsPaymentExecution: false,
    };
  }

  const { signature, ...unsigned } = ev;
  let validSig = false;
  try {
    const pub = crypto.createPublicKey({ key: trusted.publicKeyJwk, format: 'jwk' });
    validSig = crypto.verify(
      null,
      Buffer.from(canonicalJsonString(unsigned), 'utf8'),
      pub,
      Buffer.from(signature, 'base64url'),
    );
  } catch {
    validSig = false;
  }
  if (!validSig) {
    return {
      allowed: false,
      channel,
      code: 'EVALUATION_SIGNATURE_INVALID',
      reason: 'Independent evaluation Ed25519 signature verification failed.',
      allowsBillingOrCollection: false,
      allowsPaymentExecution: false,
    };
  }

  if (ev.verdict !== 'approved') {
    return {
      allowed: false,
      channel,
      code: 'EVALUATION_NOT_APPROVED',
      reason: `Independent evaluation verdict is '${ev.verdict}', not 'approved'.`,
      allowsBillingOrCollection: false,
      allowsPaymentExecution: false,
    };
  }

  const evaluatedAtMs = Date.parse(input.evaluatedAt);
  const issuedAtMs = Date.parse(ev.issuedAt);
  const validUntilMs = Date.parse(ev.validUntil);
  if (
    !Number.isFinite(evaluatedAtMs) ||
    !Number.isFinite(issuedAtMs) ||
    !Number.isFinite(validUntilMs) ||
    validUntilMs <= issuedAtMs ||
    evaluatedAtMs < issuedAtMs ||
    evaluatedAtMs >= validUntilMs
  ) {
    return {
      allowed: false,
      channel,
      code: 'EVALUATION_EXPIRED_OR_NOT_YET_VALID',
      reason: 'Independent evaluation is expired or not yet valid.',
      allowsBillingOrCollection: false,
      allowsPaymentExecution: false,
    };
  }

  return {
    allowed: true,
    channel,
    code: 'REGULATED_READ_EVALUATION_VERIFIED',
    reason:
      'Independent evaluation verified for read-only regulated channel; autonomous billing, collection, and payment remain strictly forbidden.',
    allowsBillingOrCollection: false,
    allowsPaymentExecution: false,
  };
}
