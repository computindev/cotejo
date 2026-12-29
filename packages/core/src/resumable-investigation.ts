import { z } from 'zod';
import {
  buildChannelOutputEvent,
  checkCanaryLeakage,
  type ChannelOutputBuildResult,
  type ExecutionOutcome,
  type TechnicalReasonCode,
} from './privacy-outputs.js';
import {
  evaluateScopedPermission,
  PermissionEnvironmentSchema,
  PermissionPurposeSchema,
  ScopedPermissionFieldSchema,
  type ScopedPermissionBlocker,
  type ScopedPermissionState,
} from './scoped-permissions.js';

export const INVESTIGATION_MEMORY_SCHEMA_VERSION = 'cotejo.investigation_memory.v1' as const;

export const ALLOWED_AGENT_MCP_TOOLS = Object.freeze([
  'check_cession',
  'check_claim_window',
  'check_duplicates',
  'check_reconciliation',
  'get_audit_pack',
  'get_claim_window_queue',
  'get_duplicate_queue',
  'get_exception_queue',
  'get_reconciliation_queue',
  'get_semaforo',
  'list_policies',
  'propose_decision_draft',
] as const);

export type AllowedAgentMcpTool = (typeof ALLOWED_AGENT_MCP_TOOLS)[number];
const ALLOWED_AGENT_MCP_TOOL_SET: ReadonlySet<string> = new Set(ALLOWED_AGENT_MCP_TOOLS);

const FORBIDDEN_CONNECTOR_OR_SIGNER_TARGETS = Object.freeze(
  new Set([
    'local_signer',
    'local_connector',
    'connector_host',
    'credential_vault',
    'sign_sii_seed',
    'raw_http_egress',
    'rpetc_auth_exchange_token',
  ]),
);

const FORBIDDEN_POLICY_OR_PAYEE_TARGETS = Object.freeze(
  new Set([
    'mutate_policy',
    'override_policy',
    'mutate_payee',
    'change_beneficiary',
    'change_bank_account',
  ]),
);

const OpaqueIdSchema = z
  .string()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{1,127}$/, 'Expected bounded opaque identifier');

const OpaqueHexHashSchema = z
  .string()
  .regex(/^[0-9a-f]{16,64}$/, 'Expected lowercase hex digest');

const IsoUtcTimestampSchema = z
  .string()
  .datetime({ offset: false, precision: 3 })
  .refine((v) => v.endsWith('Z'), 'Expected UTC ISO-8601 timestamp with Z suffix');

export const InvestigationStatusSchema = z.enum([
  'planned',
  'step_in_flight',
  'awaiting_reconciliation',
  'paused_for_review',
  'completed',
  'blocked_permission',
  'blocked_entity_changed',
  'blocked_expired',
  'halted_retry_budget',
  'cancelled',
]);
export type InvestigationStatus = z.infer<typeof InvestigationStatusSchema>;

export const InvestigationBlockerSchema = z.enum([
  'NONE',
  'INVALID_CHECKPOINT',
  'FORBIDDEN_MEMORY_CONTENT',
  'PERMISSION_MISSING',
  'PERMISSION_REVOKED',
  'PERMISSION_EXPIRED',
  'ENTITY_MISMATCH',
  'TENANT_MISMATCH',
  'IDENTITY_OR_DEVICE_MISMATCH',
  'PURPOSE_MISMATCH',
  'FIELD_NOT_PERMITTED',
  'UNCERTAIN_STEP_OUTCOME',
  'RETRY_BUDGET_EXHAUSTED',
  'MEMORY_EXPIRED',
  'LIVE_FACTS_UNAVAILABLE',
  'LIVE_FACTS_SCOPE_MISMATCH',
  'CONNECTOR_OR_SIGNER_ACCESS_FORBIDDEN',
  'MCP_WRITE_FORBIDDEN',
  'POLICY_OR_PAYEE_OVERRIDE_FORBIDDEN',
]);
export type InvestigationBlocker = z.infer<typeof InvestigationBlockerSchema>;

export const InvestigationStepKindSchema = z.enum([
  'fetch_live_facts',
  'compute_revision_diff',
  'reconcile_uncertain_step',
  'prepare_review_draft',
  'scheduled_batch_check',
]);
export type InvestigationStepKind = z.infer<typeof InvestigationStepKindSchema>;

export const InvestigationNextStepSchema = z.enum([
  'fetch_live_facts',
  'compute_revision_diff',
  'reconcile_uncertain_step',
  'prepare_review_draft',
  'await_human_confirmation',
  'none',
]);
export type InvestigationNextStep = z.infer<typeof InvestigationNextStepSchema>;

export const InvestigationCaseRefSchema = z
  .object({
    caseRefId: OpaqueIdSchema,
    caseRefHash: OpaqueHexHashSchema,
    dossierRevision: z.number().int().nonnegative(),
  })
  .strict();
export type InvestigationCaseRef = z.infer<typeof InvestigationCaseRefSchema>;

export const InvestigationScopeRefSchema = z
  .object({
    tenantId: z.string().uuid(),
    legalEntityId: z.string().uuid(),
    subjectPersonId: OpaqueIdSchema,
    applicationId: OpaqueIdSchema,
    deviceId: OpaqueIdSchema,
    environment: PermissionEnvironmentSchema,
    purpose: PermissionPurposeSchema,
    permissionId: z.string().uuid(),
  })
  .strict();
export type InvestigationScopeRef = z.infer<typeof InvestigationScopeRefSchema>;

export const InvestigationStepReceiptSchema = z
  .object({
    stepId: OpaqueIdSchema,
    stepKind: InvestigationStepKindSchema,
    attempt: z.number().int().min(1).max(10),
    idempotencyKey: OpaqueIdSchema,
    outcome: z.enum(['completed', 'failed_retryable', 'uncertain', 'blocked']),
    recordedAt: IsoUtcTimestampSchema,
  })
  .strict();
export type InvestigationStepReceipt = z.infer<typeof InvestigationStepReceiptSchema>;

export const InvestigationInFlightStepSchema = z
  .object({
    stepId: OpaqueIdSchema,
    stepKind: InvestigationStepKindSchema,
    attempt: z.number().int().min(1).max(10),
    idempotencyKey: OpaqueIdSchema,
    startedAt: IsoUtcTimestampSchema,
  })
  .strict();
export type InvestigationInFlightStep = z.infer<typeof InvestigationInFlightStepSchema>;

export const InvestigationRetryBudgetSchema = z
  .object({
    maxAttempts: z.number().int().min(1).max(10),
    attemptsUsed: z.number().int().min(0).max(10),
  })
  .strict()
  .refine((b) => b.attemptsUsed <= b.maxAttempts, {
    message: 'attemptsUsed cannot exceed maxAttempts',
  });
export type InvestigationRetryBudget = z.infer<typeof InvestigationRetryBudgetSchema>;

/**
 * Minimal persisted investigation memory checkpoint.
 *
 * HARD INVARIANT: Stores ONLY intent, bounded opaque case reference, version/revision,
 * status, blocker, next step, retry budget, step receipts, scope references, and expiry.
 * NEVER stores full conversations, documents, secrets, credentials, or bank data.
 */
export const InvestigationMemoryCheckpointSchema = z
  .object({
    schemaVersion: z.literal(INVESTIGATION_MEMORY_SCHEMA_VERSION),
    intentId: OpaqueIdSchema,
    dedupKey: OpaqueIdSchema,
    revision: z.number().int().nonnegative(),
    caseRef: InvestigationCaseRefSchema,
    scopeRef: InvestigationScopeRefSchema,
    status: InvestigationStatusSchema,
    blocker: InvestigationBlockerSchema,
    nextStep: InvestigationNextStepSchema,
    inFlightStep: InvestigationInFlightStepSchema.nullable(),
    retryBudget: InvestigationRetryBudgetSchema,
    stepHistory: z.array(InvestigationStepReceiptSchema).max(50),
    recordedAt: IsoUtcTimestampSchema,
    validUntil: IsoUtcTimestampSchema,
  })
  .strict()
  .refine((cp) => Date.parse(cp.validUntil) > Date.parse(cp.recordedAt), {
    path: ['validUntil'],
    message: 'validUntil must be strictly after recordedAt',
  });
export type InvestigationMemoryCheckpoint = z.infer<typeof InvestigationMemoryCheckpointSchema>;

export const LiveRevisionChangeSchema = z
  .object({
    obligationRef: OpaqueIdSchema,
    changeKind: z.enum([
      'cession_detected',
      'missing_evidence',
      'superseded_version',
      'resolved',
    ]),
    amountClp: z.number().int().nonnegative(),
    reasonCode: z.string().regex(/^[A-Z0-9_]{2,64}$/, 'Expected machine reason code'),
  })
  .strict();
export type LiveRevisionChange = z.infer<typeof LiveRevisionChangeSchema>;

/**
 * Live authoritative facts re-read from Cotejo AFTER permission revalidation.
 * Never persisted inside minimal investigation memory.
 */
export const LiveInvestigationFactsSchema = z
  .object({
    tenantId: z.string().uuid(),
    legalEntityId: z.string().uuid(),
    authoritativeEntityRut: z.string().min(3).max(20),
    caseRefId: OpaqueIdSchema,
    dossierRevision: z.number().int().nonnegative(),
    cutAt: IsoUtcTimestampSchema,
    validUntil: IsoUtcTimestampSchema,
    approvedCount: z.number().int().nonnegative(),
    approvedTotalClp: z.number().int().nonnegative(),
    heldCount: z.number().int().nonnegative(),
    heldTotalClp: z.number().int().nonnegative(),
    policyVersion: z.number().int().positive(),
    authorizedPayeeBindingsHash: OpaqueHexHashSchema,
    changes: z.array(LiveRevisionChangeSchema),
  })
  .strict();
export type LiveInvestigationFacts = z.infer<typeof LiveInvestigationFactsSchema>;

export const ResumeActorContextSchema = z
  .object({
    tenantId: z.string().uuid(),
    legalEntityId: z.string().uuid(),
    authoritativeEntityRut: z.string().min(3).max(20),
    claimedEntityRut: z.string().min(3).max(20).optional(),
    subjectPersonId: OpaqueIdSchema,
    applicationId: OpaqueIdSchema,
    deviceId: OpaqueIdSchema,
    environment: PermissionEnvironmentSchema,
    purpose: PermissionPurposeSchema,
    requestedFields: z.array(ScopedPermissionFieldSchema).min(1),
  })
  .strict();
export type ResumeActorContext = z.infer<typeof ResumeActorContextSchema>;

/**
 * Untrusted historical claims (from old chat or old documents).
 * Cotejo NEVER allows historical claims to alter policy, payee bindings, or decisions.
 */
export const HistoricalContextClaimSchema = z
  .object({
    source: z.enum(['historical_chat', 'historical_document']),
    claimedPolicyVersion: z.number().int().positive().optional(),
    claimedPayeeBindingsHash: OpaqueHexHashSchema.optional(),
    claimedDecisionAction: z
      .enum(['approve_for_payment', 'redirect_to_cessionaire', 'override_hold'])
      .optional(),
    claimedApprovedCount: z.number().int().nonnegative().optional(),
    claimedApprovedTotalClp: z.number().int().nonnegative().optional(),
  })
  .strict();
export type HistoricalContextClaim = z.infer<typeof HistoricalContextClaimSchema>;

export const StepReconciliationReceiptSchema = z
  .object({
    stepId: OpaqueIdSchema,
    idempotencyKey: OpaqueIdSchema,
    resolvedOutcome: z.enum(['already_applied', 'confirmed_not_applied']),
    reconciledAt: IsoUtcTimestampSchema,
  })
  .strict();
export type StepReconciliationReceipt = z.infer<typeof StepReconciliationReceiptSchema>;

// ---------------------------------------------------------------------------
// Minimal Memory Forbidden-Content Scanner (zero Node imports)
// ---------------------------------------------------------------------------

const FORBIDDEN_MEMORY_VALUE_PATTERNS: ReadonlyArray<{ code: string; re: RegExp }> = Object.freeze([
  { code: 'RUT_PATTERN', re: /\b\d{1,2}\.?\d{3}\.?\d{3}-[0-9kK]\b/ },
  { code: 'EMAIL_PATTERN', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/ },
  { code: 'JWT_TOKEN', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/ },
  { code: 'AUTH_HEADER', re: /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/i },
  { code: 'PRIVATE_KEY_HEADER', re: new RegExp('-----BEGIN [A-Z0-9 ]*PRIVATE' + ' KEY-----') },
  { code: 'SESSION_COOKIE', re: new RegExp('\\b(?:JSESSION' + 'ID|NET_SESSION' + '_ID)=[A-Za-z0-9._-]{8,}') },
  { code: 'IBAN_OR_BANK_ACCOUNT', re: /\b(?:IBAN|CTA|CUENTA)[_:\s-]*\d{6,20}\b/i },
  { code: 'XML_OR_HTML_DOCUMENT', re: /<[a-zA-Z][^>]{0,60}>/ },
]);

export interface MinimalMemoryValidationResult {
  readonly ok: boolean;
  readonly checkpoint: InvestigationMemoryCheckpoint | null;
  readonly blocker: InvestigationBlocker;
  readonly violations: readonly string[];
}

export function validateMinimalMemoryCheckpoint(
  raw: unknown,
  canaries?: Readonly<Record<string, string>>,
): MinimalMemoryValidationResult {
  const parsed = InvestigationMemoryCheckpointSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      checkpoint: null,
      blocker: 'INVALID_CHECKPOINT',
      violations: parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`),
    };
  }

  const serialized = JSON.stringify(parsed.data);
  const violations: string[] = [];

  for (const rule of FORBIDDEN_MEMORY_VALUE_PATTERNS) {
    if (rule.re.test(serialized)) {
      violations.push(rule.code);
    }
  }

  if (canaries) {
    const leak = checkCanaryLeakage(serialized, canaries);
    if (leak.leaked) {
      for (const k of leak.leakedKeys) {
        violations.push(`CANARY_LEAK:${k}`);
      }
    }
  }

  if (violations.length > 0) {
    return {
      ok: false,
      checkpoint: null,
      blocker: 'FORBIDDEN_MEMORY_CONTENT',
      violations,
    };
  }

  return {
    ok: true,
    checkpoint: parsed.data,
    blocker: 'NONE',
    violations: [],
  };
}

// ---------------------------------------------------------------------------
// Initial Minimal Memory Factory (zero wall-clock)
// ---------------------------------------------------------------------------

export interface CreateInitialInvestigationMemoryInput {
  intentId: string;
  dedupKey: string;
  caseRef: InvestigationCaseRef;
  scopeRef: InvestigationScopeRef;
  maxAttempts?: number | undefined;
  recordedAt: Date;
  validUntil: Date;
}

export function createInitialInvestigationMemory(
  input: CreateInitialInvestigationMemoryInput,
): InvestigationMemoryCheckpoint {
  const candidate: InvestigationMemoryCheckpoint = {
    schemaVersion: INVESTIGATION_MEMORY_SCHEMA_VERSION,
    intentId: input.intentId,
    dedupKey: input.dedupKey,
    revision: 0,
    caseRef: { ...input.caseRef },
    scopeRef: { ...input.scopeRef },
    status: 'planned',
    blocker: 'NONE',
    nextStep: 'fetch_live_facts',
    inFlightStep: null,
    retryBudget: {
      maxAttempts: input.maxAttempts ?? 3,
      attemptsUsed: 0,
    },
    stepHistory: [],
    recordedAt: input.recordedAt.toISOString(),
    validUntil: input.validUntil.toISOString(),
  };

  const validated = validateMinimalMemoryCheckpoint(candidate);
  if (!validated.ok || !validated.checkpoint) {
    throw new Error(
      `Invalid minimal investigation memory (${validated.blocker}): ${validated.violations.join('; ')}`,
    );
  }
  return validated.checkpoint;
}

// ---------------------------------------------------------------------------
// Deterministic Resume & Live Revalidation Engine (Criterion 2 & 3 & 4)
// ---------------------------------------------------------------------------

export interface InvestigationLiveSummary {
  readonly caseRefId: string;
  readonly priorRevision: number;
  readonly currentRevision: number;
  readonly revisionChanged: boolean;
  readonly cutAt: string;
  readonly validUntil: string;
  readonly authorizedFields: readonly string[];
  /** Populated ONLY when `batch.summary` is authorized; otherwise `null`. */
  readonly approvedCount: number | null;
  readonly approvedTotalClp: number | null;
  readonly heldCount: number | null;
  readonly heldTotalClp: number | null;
  readonly policyVersion: number;
  readonly authorizedPayeeBindingsHash: string;
  /** Populated ONLY when `cession.delta` or `obligation.status` is authorized; otherwise `[]`. */
  readonly changes: readonly LiveRevisionChange[];
  readonly changesRedactedByScope: boolean;
}

export interface EvaluateInvestigationResumeInput {
  checkpoint: unknown;
  resumeActor: unknown;
  livePermission: ScopedPermissionState | null;
  liveFacts: unknown | null;
  evaluatedAt: Date;
  reconciliationReceipt?: StepReconciliationReceipt | null | undefined;
  historicalClaims?: readonly HistoricalContextClaim[] | undefined;
}

export interface InvestigationResumeResult {
  readonly allowed: boolean;
  readonly status: InvestigationStatus;
  readonly blocker: InvestigationBlocker;
  readonly permissionBlockers: readonly ScopedPermissionBlocker[];
  readonly priorContextInvalidated: true;
  readonly requiresReconciliation: boolean;
  readonly ignoredHistoricalOverrides: readonly string[];
  /** Strictly `null` whenever permission is missing/revoked/expired or entity changed (ZERO details). */
  readonly details: InvestigationLiveSummary | null;
  readonly nextStep: InvestigationNextStep;
  readonly nextCheckpoint: InvestigationMemoryCheckpoint | null;
}

function mapPermissionBlockersToInvestigationBlocker(
  blockers: readonly ScopedPermissionBlocker[],
): InvestigationBlocker {
  if (blockers.includes('TENANT_MISMATCH')) return 'TENANT_MISMATCH';
  if (
    blockers.includes('LEGAL_ENTITY_MISMATCH') ||
    blockers.includes('ENTITY_RUT_MISMATCH') ||
    blockers.includes('CLIENT_RUT_UNTRUSTED_MISMATCH')
  ) {
    return 'ENTITY_MISMATCH';
  }
  if (blockers.includes('PERMISSION_REVOKED')) return 'PERMISSION_REVOKED';
  if (blockers.includes('PERMISSION_EXPIRED') || blockers.includes('PERMISSION_NOT_YET_VALID')) {
    return 'PERMISSION_EXPIRED';
  }
  if (blockers.includes('PURPOSE_MISMATCH')) return 'PURPOSE_MISMATCH';
  if (blockers.includes('FIELD_NOT_PERMITTED')) return 'FIELD_NOT_PERMITTED';
  if (
    blockers.includes('PERSON_MISMATCH') ||
    blockers.includes('DEVICE_MISMATCH') ||
    blockers.includes('APPLICATION_MISMATCH')
  ) {
    return 'IDENTITY_OR_DEVICE_MISMATCH';
  }
  return 'PERMISSION_MISSING';
}

function buildUpdatedCheckpoint(
  cp: InvestigationMemoryCheckpoint,
  patch: Partial<
    Pick<
      InvestigationMemoryCheckpoint,
      'status' | 'blocker' | 'nextStep' | 'inFlightStep' | 'caseRef' | 'scopeRef' | 'stepHistory' | 'retryBudget'
    >
  >,
  evaluatedAt: Date,
): InvestigationMemoryCheckpoint {
  const recordedMs = evaluatedAt.getTime();
  const existingValidMs = Date.parse(cp.validUntil);
  // Keep original validUntil unless evaluatedAt reached/passed it (preserve expiry without extending TTL).
  const safeRecordedAt =
    recordedMs < existingValidMs
      ? evaluatedAt.toISOString()
      : cp.recordedAt;

  return {
    ...cp,
    ...patch,
    revision: cp.revision + 1,
    recordedAt: safeRecordedAt,
  };
}

/**
 * Pure deterministic investigation resume evaluator.
 *
 * 1. Validates minimal memory checkpoint strictly.
 * 2. Checks expiry and tenant/entity/identity continuity (zero details on mismatch).
 * 3. Revalidates live scoped permission against current actor, purpose, device, fields, and time.
 * 4. Always invalidates prior cached context (`priorContextInvalidated: true`).
 * 5. Rejects/ignores any historical claim attempting to override policy, payee, or decision.
 * 6. Handles uncertain in-flight steps by requiring reconciliation before repeating.
 * 7. Projects ONLY authoritative live Cotejo facts on authorized resume.
 */
export function evaluateInvestigationResume(
  input: EvaluateInvestigationResumeInput,
): InvestigationResumeResult {
  const validInstant =
    input.evaluatedAt instanceof Date && !Number.isNaN(input.evaluatedAt.getTime());

  const cpCheck = validateMinimalMemoryCheckpoint(input.checkpoint);
  if (!cpCheck.ok || !cpCheck.checkpoint || !validInstant) {
    return {
      allowed: false,
      status: 'blocked_permission',
      blocker: cpCheck.ok ? 'INVALID_CHECKPOINT' : cpCheck.blocker,
      permissionBlockers: [],
      priorContextInvalidated: true,
      requiresReconciliation: false,
      ignoredHistoricalOverrides: [],
      details: null,
      nextStep: 'none',
      nextCheckpoint: null,
    };
  }
  const cp = cpCheck.checkpoint;

  const actorParse = ResumeActorContextSchema.safeParse(input.resumeActor);
  if (!actorParse.success) {
    return {
      allowed: false,
      status: 'blocked_permission',
      blocker: 'PERMISSION_MISSING',
      permissionBlockers: ['INVALID_INPUT'],
      priorContextInvalidated: true,
      requiresReconciliation: false,
      ignoredHistoricalOverrides: [],
      details: null,
      nextStep: 'none',
      nextCheckpoint: buildUpdatedCheckpoint(
        cp,
        { status: 'blocked_permission', blocker: 'PERMISSION_MISSING', nextStep: 'none' },
        input.evaluatedAt,
      ),
    };
  }
  const actor = actorParse.data;

  // Fail closed on expired memory checkpoint before revealing anything.
  if (input.evaluatedAt.getTime() >= Date.parse(cp.validUntil)) {
    return {
      allowed: false,
      status: 'blocked_expired',
      blocker: 'MEMORY_EXPIRED',
      permissionBlockers: [],
      priorContextInvalidated: true,
      requiresReconciliation: false,
      ignoredHistoricalOverrides: [],
      details: null,
      nextStep: 'none',
      nextCheckpoint: buildUpdatedCheckpoint(
        cp,
        { status: 'blocked_expired', blocker: 'MEMORY_EXPIRED', nextStep: 'none' },
        input.evaluatedAt,
      ),
    };
  }

  // Fail closed if tenant or legal entity changed — ZERO details!
  if (actor.tenantId !== cp.scopeRef.tenantId) {
    return {
      allowed: false,
      status: 'blocked_entity_changed',
      blocker: 'TENANT_MISMATCH',
      permissionBlockers: ['TENANT_MISMATCH'],
      priorContextInvalidated: true,
      requiresReconciliation: false,
      ignoredHistoricalOverrides: [],
      details: null,
      nextStep: 'none',
      nextCheckpoint: buildUpdatedCheckpoint(
        cp,
        { status: 'blocked_entity_changed', blocker: 'TENANT_MISMATCH', nextStep: 'none' },
        input.evaluatedAt,
      ),
    };
  }
  if (actor.legalEntityId !== cp.scopeRef.legalEntityId) {
    return {
      allowed: false,
      status: 'blocked_entity_changed',
      blocker: 'ENTITY_MISMATCH',
      permissionBlockers: ['LEGAL_ENTITY_MISMATCH'],
      priorContextInvalidated: true,
      requiresReconciliation: false,
      ignoredHistoricalOverrides: [],
      details: null,
      nextStep: 'none',
      nextCheckpoint: buildUpdatedCheckpoint(
        cp,
        { status: 'blocked_entity_changed', blocker: 'ENTITY_MISMATCH', nextStep: 'none' },
        input.evaluatedAt,
      ),
    };
  }

  // Fail closed if a different person or purpose tries to resume this investigation.
  if (actor.subjectPersonId !== cp.scopeRef.subjectPersonId) {
    return {
      allowed: false,
      status: 'blocked_permission',
      blocker: 'IDENTITY_OR_DEVICE_MISMATCH',
      permissionBlockers: ['PERSON_MISMATCH'],
      priorContextInvalidated: true,
      requiresReconciliation: false,
      ignoredHistoricalOverrides: [],
      details: null,
      nextStep: 'none',
      nextCheckpoint: buildUpdatedCheckpoint(
        cp,
        { status: 'blocked_permission', blocker: 'IDENTITY_OR_DEVICE_MISMATCH', nextStep: 'none' },
        input.evaluatedAt,
      ),
    };
  }
  if (actor.purpose !== cp.scopeRef.purpose) {
    return {
      allowed: false,
      status: 'blocked_permission',
      blocker: 'PURPOSE_MISMATCH',
      permissionBlockers: ['PURPOSE_MISMATCH'],
      priorContextInvalidated: true,
      requiresReconciliation: false,
      ignoredHistoricalOverrides: [],
      details: null,
      nextStep: 'none',
      nextCheckpoint: buildUpdatedCheckpoint(
        cp,
        { status: 'blocked_permission', blocker: 'PURPOSE_MISMATCH', nextStep: 'none' },
        input.evaluatedAt,
      ),
    };
  }

  // Revalidate live scoped permission in Cotejo (supports legitimate device switch if new device holds active grant).
  if (!input.livePermission) {
    return {
      allowed: false,
      status: 'blocked_permission',
      blocker: 'PERMISSION_MISSING',
      permissionBlockers: ['PERMISSION_REVOKED'],
      priorContextInvalidated: true,
      requiresReconciliation: false,
      ignoredHistoricalOverrides: [],
      details: null,
      nextStep: 'none',
      nextCheckpoint: buildUpdatedCheckpoint(
        cp,
        { status: 'blocked_permission', blocker: 'PERMISSION_MISSING', nextStep: 'none' },
        input.evaluatedAt,
      ),
    };
  }

  const permEval = evaluateScopedPermission(
    input.livePermission,
    {
      tenantId: actor.tenantId,
      legalEntityId: actor.legalEntityId,
      authoritativeEntityRut: actor.authoritativeEntityRut,
      ...(actor.claimedEntityRut !== undefined ? { claimedEntityRut: actor.claimedEntityRut } : {}),
      subjectPersonId: actor.subjectPersonId,
      applicationId: actor.applicationId,
      deviceId: actor.deviceId,
      environment: actor.environment,
      purpose: actor.purpose,
      checkpoint: 'resume',
      operation: 'resume_review',
      requestedFields: actor.requestedFields,
    },
    input.evaluatedAt,
  );

  if (!permEval.allowed) {
    const mappedBlocker = mapPermissionBlockersToInvestigationBlocker(permEval.blockers);
    const blockedStatus: InvestigationStatus =
      mappedBlocker === 'ENTITY_MISMATCH' || mappedBlocker === 'TENANT_MISMATCH'
        ? 'blocked_entity_changed'
        : 'blocked_permission';
    return {
      allowed: false,
      status: blockedStatus,
      blocker: mappedBlocker,
      permissionBlockers: permEval.blockers,
      priorContextInvalidated: true,
      requiresReconciliation: false,
      ignoredHistoricalOverrides: [],
      details: null,
      nextStep: 'none',
      nextCheckpoint: buildUpdatedCheckpoint(
        cp,
        { status: blockedStatus, blocker: mappedBlocker, nextStep: 'none' },
        input.evaluatedAt,
      ),
    };
  }

  // Record and reject any untrusted historical overrides (chat/documents cannot alter policy, payee, or decisions).
  const ignoredHistoricalOverrides: string[] = [];
  if (input.historicalClaims && input.historicalClaims.length > 0) {
    for (const rawClaim of input.historicalClaims) {
      const claimParse = HistoricalContextClaimSchema.safeParse(rawClaim);
      if (!claimParse.success) {
        ignoredHistoricalOverrides.push('UNTRUSTED_HISTORICAL_CLAIM_DROPPED');
        continue;
      }
      const claim = claimParse.data;
      if (claim.claimedPolicyVersion !== undefined) {
        ignoredHistoricalOverrides.push(`POLICY_OVERRIDE_IGNORED:${claim.source}`);
      }
      if (claim.claimedPayeeBindingsHash !== undefined) {
        ignoredHistoricalOverrides.push(`PAYEE_OVERRIDE_IGNORED:${claim.source}`);
      }
      if (claim.claimedDecisionAction !== undefined) {
        ignoredHistoricalOverrides.push(`DECISION_OVERRIDE_IGNORED:${claim.source}`);
      }
      if (
        claim.claimedApprovedCount !== undefined ||
        claim.claimedApprovedTotalClp !== undefined
      ) {
        ignoredHistoricalOverrides.push(`STALE_TOTALS_IGNORED:${claim.source}`);
      }
    }
  }

  // Handle uncertain in-flight step before advancing.
  const hasUncertainStep =
    cp.status === 'step_in_flight' ||
    cp.status === 'awaiting_reconciliation' ||
    cp.inFlightStep !== null;

  let resolvedInFlight = cp.inFlightStep;
  let updatedHistory = [...cp.stepHistory];
  let requiresReconciliation = false;

  if (hasUncertainStep) {
    const receiptParse = input.reconciliationReceipt
      ? StepReconciliationReceiptSchema.safeParse(input.reconciliationReceipt)
      : null;

    if (
      receiptParse?.success &&
      cp.inFlightStep &&
      receiptParse.data.stepId === cp.inFlightStep.stepId &&
      receiptParse.data.idempotencyKey === cp.inFlightStep.idempotencyKey
    ) {
      updatedHistory.push({
        stepId: cp.inFlightStep.stepId,
        stepKind: cp.inFlightStep.stepKind,
        attempt: cp.inFlightStep.attempt,
        idempotencyKey: cp.inFlightStep.idempotencyKey,
        outcome:
          receiptParse.data.resolvedOutcome === 'already_applied'
            ? 'completed'
            : 'failed_retryable',
        recordedAt: receiptParse.data.reconciledAt,
      });
      resolvedInFlight = null;
    } else {
      requiresReconciliation = true;
    }
  }

  // Validate authoritative live facts re-read from Cotejo.
  const factsParse = LiveInvestigationFactsSchema.safeParse(input.liveFacts);
  if (!factsParse.success) {
    return {
      allowed: false,
      status: requiresReconciliation ? 'awaiting_reconciliation' : 'paused_for_review',
      blocker: requiresReconciliation ? 'UNCERTAIN_STEP_OUTCOME' : 'LIVE_FACTS_UNAVAILABLE',
      permissionBlockers: [],
      priorContextInvalidated: true,
      requiresReconciliation,
      ignoredHistoricalOverrides,
      details: null,
      nextStep: requiresReconciliation ? 'reconcile_uncertain_step' : 'fetch_live_facts',
      nextCheckpoint: buildUpdatedCheckpoint(
        cp,
        {
          status: requiresReconciliation ? 'awaiting_reconciliation' : 'paused_for_review',
          blocker: requiresReconciliation ? 'UNCERTAIN_STEP_OUTCOME' : 'LIVE_FACTS_UNAVAILABLE',
          nextStep: requiresReconciliation ? 'reconcile_uncertain_step' : 'fetch_live_facts',
        },
        input.evaluatedAt,
      ),
    };
  }
  const facts = factsParse.data;

  if (
    facts.tenantId !== actor.tenantId ||
    facts.legalEntityId !== actor.legalEntityId ||
    facts.caseRefId !== cp.caseRef.caseRefId
  ) {
    return {
      allowed: false,
      status: 'blocked_entity_changed',
      blocker: 'LIVE_FACTS_SCOPE_MISMATCH',
      permissionBlockers: [],
      priorContextInvalidated: true,
      requiresReconciliation: false,
      ignoredHistoricalOverrides,
      details: null,
      nextStep: 'none',
      nextCheckpoint: buildUpdatedCheckpoint(
        cp,
        { status: 'blocked_entity_changed', blocker: 'LIVE_FACTS_SCOPE_MISMATCH', nextStep: 'none' },
        input.evaluatedAt,
      ),
    };
  }

  // Check retry budget if reconciliation failed or retries are exhausted.
  if (
    !requiresReconciliation &&
    cp.status === 'halted_retry_budget' &&
    cp.retryBudget.attemptsUsed >= cp.retryBudget.maxAttempts
  ) {
    return {
      allowed: false,
      status: 'halted_retry_budget',
      blocker: 'RETRY_BUDGET_EXHAUSTED',
      permissionBlockers: [],
      priorContextInvalidated: true,
      requiresReconciliation: false,
      ignoredHistoricalOverrides,
      details: null,
      nextStep: 'none',
      nextCheckpoint: cp,
    };
  }

  const authorizedFieldSet = new Set(
    actor.requestedFields.filter((f) => input.livePermission!.allowedFields.includes(f)),
  );
  const canSeeBatchSummary = authorizedFieldSet.has('batch.summary');
  const canSeeChanges =
    authorizedFieldSet.has('cession.delta') || authorizedFieldSet.has('obligation.status');

  const details: InvestigationLiveSummary = {
    caseRefId: facts.caseRefId,
    priorRevision: cp.caseRef.dossierRevision,
    currentRevision: facts.dossierRevision,
    revisionChanged: facts.dossierRevision !== cp.caseRef.dossierRevision,
    cutAt: facts.cutAt,
    validUntil: facts.validUntil,
    authorizedFields: [...authorizedFieldSet].sort(),
    approvedCount: canSeeBatchSummary ? facts.approvedCount : null,
    approvedTotalClp: canSeeBatchSummary ? facts.approvedTotalClp : null,
    heldCount: canSeeBatchSummary ? facts.heldCount : null,
    heldTotalClp: canSeeBatchSummary ? facts.heldTotalClp : null,
    policyVersion: facts.policyVersion,
    authorizedPayeeBindingsHash: facts.authorizedPayeeBindingsHash,
    changes: canSeeChanges ? facts.changes : [],
    changesRedactedByScope: !canSeeChanges && facts.changes.length > 0,
  };

  const factsExpired = Date.parse(facts.validUntil) <= input.evaluatedAt.getTime();
  const nextStatus: InvestigationStatus = requiresReconciliation
    ? 'awaiting_reconciliation'
    : factsExpired
      ? 'paused_for_review'
      : facts.heldCount > 0 || details.revisionChanged
        ? 'paused_for_review'
        : 'completed';

  const nextBlocker: InvestigationBlocker = requiresReconciliation
    ? 'UNCERTAIN_STEP_OUTCOME'
    : factsExpired
      ? 'LIVE_FACTS_UNAVAILABLE'
      : 'NONE';

  const nextStep: InvestigationNextStep = requiresReconciliation
    ? 'reconcile_uncertain_step'
    : factsExpired
      ? 'fetch_live_facts'
      : facts.heldCount > 0 || details.revisionChanged
        ? 'await_human_confirmation'
        : 'none';

  const nextCheckpoint = buildUpdatedCheckpoint(
    cp,
    {
      caseRef: {
        ...cp.caseRef,
        dossierRevision: facts.dossierRevision,
      },
      scopeRef: {
        ...cp.scopeRef,
        deviceId: actor.deviceId,
        applicationId: actor.applicationId,
        permissionId: input.livePermission.id,
      },
      status: nextStatus,
      blocker: nextBlocker,
      nextStep,
      inFlightStep: resolvedInFlight,
      stepHistory: updatedHistory,
    },
    input.evaluatedAt,
  );

  return {
    allowed: !requiresReconciliation && !factsExpired,
    status: nextStatus,
    blocker: nextBlocker,
    permissionBlockers: [],
    priorContextInvalidated: true,
    requiresReconciliation,
    ignoredHistoricalOverrides,
    details,
    nextStep,
    nextCheckpoint,
  };
}

// ---------------------------------------------------------------------------
// Deterministic Model-Free Scheduled Calculation (Criterion 3)
// ---------------------------------------------------------------------------

export interface ScheduledDeterministicCheckInput {
  checkpoint: InvestigationMemoryCheckpoint;
  actor: ResumeActorContext;
  livePermission: ScopedPermissionState | null;
  liveFacts: LiveInvestigationFacts | null;
  evaluatedAt: Date;
}

export interface ScheduledDeterministicCheckResult {
  readonly ok: boolean;
  readonly modelUsed: false;
  readonly status: InvestigationStatus;
  readonly blocker: InvestigationBlocker;
  readonly requiresHumanReview: boolean;
  readonly details: InvestigationLiveSummary | null;
  readonly nextCheckpoint: InvestigationMemoryCheckpoint | null;
}

/**
 * Runs scheduled financial exception / delta checks purely deterministically
 * with ZERO LLM/model dependency. Revalidates live permissions and never leaks
 * details when access is revoked or entity scope changed.
 */
export function runScheduledDeterministicCheck(
  input: ScheduledDeterministicCheckInput,
): ScheduledDeterministicCheckResult {
  const resumed = evaluateInvestigationResume({
    checkpoint: input.checkpoint,
    resumeActor: input.actor,
    livePermission: input.livePermission,
    liveFacts: input.liveFacts,
    evaluatedAt: input.evaluatedAt,
  });

  if (
    !resumed.details ||
    resumed.requiresReconciliation ||
    resumed.status === 'awaiting_reconciliation' ||
    resumed.status === 'halted_retry_budget' ||
    resumed.status === 'blocked_permission' ||
    resumed.status === 'blocked_entity_changed' ||
    resumed.status === 'blocked_expired'
  ) {
    return {
      ok: false,
      modelUsed: false,
      status: resumed.status,
      blocker: resumed.blocker,
      requiresHumanReview:
        resumed.requiresReconciliation || resumed.status === 'awaiting_reconciliation',
      details: null,
      nextCheckpoint: resumed.nextCheckpoint,
    };
  }

  const factsExpired = Date.parse(resumed.details.validUntil) <= input.evaluatedAt.getTime();
  if (factsExpired) {
    return {
      ok: false,
      modelUsed: false,
      status: 'blocked_expired',
      blocker: 'LIVE_FACTS_UNAVAILABLE',
      requiresHumanReview: true,
      details: null,
      nextCheckpoint: resumed.nextCheckpoint,
    };
  }

  return {
    ok: true,
    modelUsed: false,
    status: resumed.status,
    blocker: resumed.blocker,
    requiresHumanReview:
      (resumed.details.heldCount !== null && resumed.details.heldCount > 0) ||
      resumed.details.changes.length > 0 ||
      resumed.details.changesRedactedByScope ||
      resumed.details.revisionChanged,
    details: resumed.details,
    nextCheckpoint: resumed.nextCheckpoint,
  };
}

// ---------------------------------------------------------------------------
// Agent Tool, MCP & Connector/Signer Isolation Guard (Criterion 4)
// ---------------------------------------------------------------------------

export interface AgentBoundaryCheckResult {
  readonly allowed: boolean;
  readonly code:
    | 'ALLOWED_MCP_READ'
    | 'ALLOWED_MCP_DRAFT'
    | 'CONNECTOR_OR_SIGNER_ACCESS_FORBIDDEN'
    | 'POLICY_OR_PAYEE_OVERRIDE_FORBIDDEN'
    | 'MCP_WRITE_FORBIDDEN';
  readonly reason: string;
}

/**
 * Enforces that an investigation agent can ONLY call the 12 read-only / draft MCP tools
 * and can NEVER touch the local signer, local connector, credential vault, policy mutation,
 * payee mutation, or binding payment approval.
 */
export function assertAgentToolBoundary(requestedTarget: string): AgentBoundaryCheckResult {
  const normalized = requestedTarget.trim();

  if (FORBIDDEN_CONNECTOR_OR_SIGNER_TARGETS.has(normalized)) {
    return {
      allowed: false,
      code: 'CONNECTOR_OR_SIGNER_ACCESS_FORBIDDEN',
      reason: `Agent is forbidden from accessing local signer, connector, or vault surface "${normalized}".`,
    };
  }

  if (FORBIDDEN_POLICY_OR_PAYEE_TARGETS.has(normalized)) {
    return {
      allowed: false,
      code: 'POLICY_OR_PAYEE_OVERRIDE_FORBIDDEN',
      reason: `Agent cannot alter policy or payee bindings via "${normalized}".`,
    };
  }

  if (ALLOWED_AGENT_MCP_TOOL_SET.has(normalized)) {
    return normalized === 'propose_decision_draft'
      ? {
          allowed: true,
          code: 'ALLOWED_MCP_DRAFT',
          reason: 'Draft proposal produces a short-lived signed human review URL only.',
        }
      : {
          allowed: true,
          code: 'ALLOWED_MCP_READ',
          reason: 'Read-only MCP inspection tool allowed under scoped entity permissions.',
        };
  }

  return {
    allowed: false,
    code: 'MCP_WRITE_FORBIDDEN',
    reason: `Target "${normalized}" is not an authorized read-only or draft-proposal MCP tool.`,
  };
}

// ---------------------------------------------------------------------------
// Strict Technical Output Emitter Integration (#4)
// ---------------------------------------------------------------------------

export function buildInvestigationTechnicalEvent(input: {
  at: Date;
  correlationId: string;
  outcome: ExecutionOutcome;
  reasonCode: TechnicalReasonCode;
  toolName: string;
  caseRefHash: string;
  scopeCode: string;
}): ChannelOutputBuildResult {
  return buildChannelOutputEvent({
    v: 1,
    at: input.at.toISOString(),
    channel: 'mcp_output',
    correlationId: input.correlationId,
    outcome: input.outcome,
    stage: 'mcp',
    reasonCode: input.reasonCode,
    toolName: input.toolName,
    caseRefHash: input.caseRefHash,
    scopeCode: input.scopeCode,
  });
}
