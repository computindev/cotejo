import { z } from 'zod';

export type AppView =
  | 'pagos'
  | 'cargar'
  | 'nominas'
  | 'multicompany'
  | 'guia'
  | 'agentes'
  | 'inbox'
  | 'reconciliation'
  | 'duplicates'
  | 'claim-window'
  | 'cuenta'
  | 'policies'
  | 'keys';

export const ControlResultSchema = z.enum([
  'clean',
  'exception',
  'missing_evidence',
  'not_applicable',
]);
export type ControlResult = z.infer<typeof ControlResultSchema>;

export const SnapshotStatusSchema = z.enum(['complete', 'partial', 'failed']);
export type SnapshotStatus = z.infer<typeof SnapshotStatusSchema>;

export const DecisionActionSchema = z.enum([
  'approve_for_payment',
  'hold_payment',
  'redirect_to_cessionaire',
  'mark_duplicate',
  'escalate',
]);
export type DecisionAction = z.infer<typeof DecisionActionSchema>;

export const QueueItemSchema = z.object({
  obligationId: z.string(),
  issuerRut: z.string(),
  folio: z.string(),
  documentType: z.string(),
  amountClp: z.number(),
  issuedAt: z.string(),
  ingestionCount: z.number(),
  hasDuplicateIngestion: z.boolean(),
  latestAssessment: z
    .object({
      id: z.string(),
      result: ControlResultSchema,
      reasonCode: z.string(),
      summary: z.string(),
      cleanValidUntil: z.string().nullable(),
      recordedAt: z.string(),
    })
    .nullable(),
  latestDecision: z
    .object({
      id: z.string(),
      action: z.string(),
      status: z.string(),
      actorId: z.string(),
      rationale: z.string(),
      recordedAt: z.string(),
    })
    .nullable(),
});
export type QueueItem = z.infer<typeof QueueItemSchema>;

export const QueueResponseSchema = z.object({
  count: z.number(),
  items: z.array(QueueItemSchema),
});
export type QueueResponse = z.infer<typeof QueueResponseSchema>;

export const IngestRcvResultItemSchema = z.object({
  obligationId: z.string(),
  folio: z.string(),
  isDuplicate: z.boolean(),
  assessmentResult: z.string(),
  assessmentId: z.string(),
});

export const IngestRcvResponseSchema = z.object({
  ingestedCount: z.number(),
  warnings: z.array(z.string()),
  payloadSha256: z.string(),
  results: z.array(IngestRcvResultItemSchema),
});
export type IngestRcvResponse = z.infer<typeof IngestRcvResponseSchema>;

export const IngestRpetcReevaluatedItemSchema = z.object({
  obligationId: z.string(),
  result: z.string(),
  supersededDecisionIds: z.array(z.string()),
});

export const IngestRpetcResponseSchema = z.object({
  snapshotId: z.string(),
  status: SnapshotStatusSchema,
  validUntil: z.string(),
  parsedCessions: z.number(),
  matchedCessions: z.number(),
  warnings: z.array(z.string()),
  reevaluated: z.array(IngestRpetcReevaluatedItemSchema),
});
export type IngestRpetcResponse = z.infer<typeof IngestRpetcResponseSchema>;

export const AuditObligationSchema = z.object({
  id: z.string(),
  issuerRut: z.string(),
  folio: z.string(),
  documentType: z.string(),
  amountClp: z.number(),
  issuedAt: z.string(),
  recordedAt: z.string(),
});

export const AuditAssessmentSchema = z.object({
  id: z.string(),
  controlKey: z.string().default('cl.sii.rpetc_cession'),
  result: ControlResultSchema,
  reasonCode: z.string(),
  summary: z.string(),
  cleanValidUntil: z.string().nullable(),
  recordedAt: z.string(),
});

export const AuditEvidenceSchema = z.object({
  id: z.string(),
  kind: z.string(),
  sourceSnapshotId: z.string(),
  payload: z.unknown(),
  effectiveAt: z.string(),
  recordedAt: z.string(),
});

export const AuditDecisionEventSchema = z.object({
  id: z.string(),
  status: z.string(),
  causedByAssessmentId: z.string().nullable(),
  reason: z.string(),
  recordedAt: z.string(),
});

export const AuditDecisionSchema = z.object({
  id: z.string(),
  assessmentId: z.string(),
  actorId: z.string(),
  action: z.string(),
  rationale: z.string(),
  recordedAt: z.string(),
  events: z.array(AuditDecisionEventSchema),
});

export const AuditPackSchema = z.object({
  obligation: AuditObligationSchema,
  asOfRecordedAt: z.string(),
  assessments: z.array(AuditAssessmentSchema),
  evidence: z.array(AuditEvidenceSchema),
  decisions: z.array(AuditDecisionSchema),
});
export type AuditPack = z.infer<typeof AuditPackSchema>;

export const SignedAuditBundleIntegritySchema = z.object({
  algorithm: z.literal('HMAC-SHA256'),
  payloadSha256: z.string().regex(/^[0-9a-f]{64}$/i, 'Invalid SHA-256 hex digest'),
  signature: z.string().regex(/^[0-9a-f]{64}$/i, 'Invalid HMAC-SHA256 hex signature'),
  keyFingerprint: z.string().min(8),
});
export type SignedAuditBundleIntegrity = z.infer<typeof SignedAuditBundleIntegritySchema>;

export const SignedAuditBundlePayloadSchema = z
  .object({
    schemaVersion: z.string().min(1),
    exportedAt: z.string(),
    asOfRecordedAt: z.string(),
    tenantId: z.string(),
    legalEntityId: z.string(),
    issuerLabel: z.string().optional(),
    obligation: AuditObligationSchema.passthrough(),
    ingestions: z.array(z.unknown()).optional(),
    linkedCreditNotes: z.array(z.unknown()).optional(),
    assessments: z.array(AuditAssessmentSchema.passthrough()),
    evidence: z.array(AuditEvidenceSchema.passthrough()),
    decisions: z.array(
      AuditDecisionSchema.extend({
        events: z.array(AuditDecisionEventSchema.passthrough()),
      }).passthrough(),
    ),
  })
  .passthrough();
export type SignedAuditBundlePayload = z.infer<typeof SignedAuditBundlePayloadSchema>;

export const SignedAuditBundleSchema = z.object({
  payload: SignedAuditBundlePayloadSchema,
  integrity: SignedAuditBundleIntegritySchema,
});
export type SignedAuditBundle = z.infer<typeof SignedAuditBundleSchema>;

export const BatchRevisionIdSchema = z.string().regex(/^batch_[0-9a-f]{64}$/);
export type BatchRevisionId = z.infer<typeof BatchRevisionIdSchema>;

export const EXPORT_RECEIPT_DISCLAIMER_ES =
  'Comprobante de archivo generado por Cotejo. No acredita un pago ejecutado ni constituye confirmación bancaria; la ejecución y confirmación ocurren en tu banco.';

export const BlockedPaymentItemSchema = z.object({
  obligationId: z.string().min(1),
  folio: z.string().min(1),
  reason: z.string().min(1),
});
export type BlockedPaymentItem = z.infer<typeof BlockedPaymentItemSchema>;

export const ReplacementBatchProposalSchema = z
  .object({
    proposalId: z.string().uuid().optional(),
    previousBatchRevisionId: BatchRevisionIdSchema,
    proposedBatchRevisionId: BatchRevisionIdSchema,
    requestedObligationIds: z.array(z.string().uuid()).min(1),
    proposedObligationIds: z.array(z.string().uuid()).min(1),
    excludedObligationIds: z.array(z.string().uuid()).min(1),
    rowCount: z.number().int().positive(),
    totalAmountClp: z.number().int().nonnegative(),
    requiresNewApproval: z.literal(true),
    status: z.literal('pending_human_review'),
    reasonSummaryEs: z.string().min(1),
  })
  .superRefine((val, ctx) => {
    if (val.proposedObligationIds.length !== val.rowCount) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['rowCount'],
        message: 'proposedObligationIds length must equal rowCount',
      });
    }
    if (val.proposedBatchRevisionId === val.previousBatchRevisionId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['proposedBatchRevisionId'],
        message: 'proposedBatchRevisionId must differ from previousBatchRevisionId',
      });
    }
  });
export type ReplacementBatchProposal = z.infer<typeof ReplacementBatchProposalSchema>;

export const PaymentBatchBlockedSchema = z.object({
  error: z.literal('PAYMENT_BATCH_BLOCKED'),
  batchRevisionId: BatchRevisionIdSchema.nullable().optional(),
  evaluatedAt: z.string().datetime({ offset: true }).optional(),
  blockedItems: z.array(BlockedPaymentItemSchema).min(1),
  proposedRevision: ReplacementBatchProposalSchema.nullable().optional(),
});
export type PaymentBatchBlocked = z.infer<typeof PaymentBatchBlockedSchema>;

export const BatchRequiresNewApprovalSchema = z.object({
  error: z.literal('BATCH_REVISION_REQUIRES_NEW_APPROVAL'),
  message: z.string().optional(),
  proposalId: z.string().uuid(),
  proposedBatchRevisionId: BatchRevisionIdSchema,
  rowCount: z.number().int().positive(),
  totalAmountClp: z.number().int().nonnegative(),
});
export type BatchRequiresNewApproval = z.infer<typeof BatchRequiresNewApprovalSchema>;

export const StaleBatchRevisionSchema = z.object({
  error: z.literal('STALE_BATCH_REVISION'),
  expectedBatchRevisionId: BatchRevisionIdSchema,
  liveBatchRevisionId: BatchRevisionIdSchema,
});
export type StaleBatchRevision = z.infer<typeof StaleBatchRevisionSchema>;

export interface PaymentBatchExportOptions {
  idempotencyKey?: string;
  expectedBatchRevisionId?: BatchRevisionId;
  allowReexport?: boolean;
  bankFormat?: string;
}

export type PaymentBatchExportOutcome =
  | {
      ok: true;
      csv: string;
      filename: string;
      exportedCount: number;
      totalAmountClp: number;
      batchId: string | null;
      batchRevisionId: BatchRevisionId | null;
      csvSha256: string | null;
      replayed: boolean;
      receiptId: string | null;
      receiptSha256: string | null;
      receiptKind: 'export_file_generated';
      bankConfirmation: 'not_confirmed_by_bank';
      disclaimerEs: string;
    }
  | {
      ok: false;
      error: 'PAYMENT_BATCH_BLOCKED';
      batchRevisionId: BatchRevisionId | null;
      evaluatedAt: string | null;
      blockedItems: BlockedPaymentItem[];
      proposedRevision: ReplacementBatchProposal | null;
    }
  | {
      ok: false;
      error: 'BATCH_REVISION_REQUIRES_NEW_APPROVAL';
      proposalId: string;
      proposedBatchRevisionId: BatchRevisionId;
      rowCount: number;
      totalAmountClp: number;
      message: string | null;
    }
  | {
      ok: false;
      error: 'STALE_BATCH_REVISION';
      expectedBatchRevisionId: BatchRevisionId;
      liveBatchRevisionId: BatchRevisionId;
    };

export type BlockedReasonCategory =
  | 'ASSESSMENT_NOT_CLEAN'
  | 'CLEAN_TTL_EXPIRED'
  | 'NO_ACTIVE_APPROVAL'
  | 'NO_ASSESSMENT'
  | 'UNKNOWN';

export function classifyBlockedReason(reason: string): {
  code: BlockedReasonCategory;
  label: string;
} {
  if (reason.startsWith('ASSESSMENT_NOT_CLEAN')) {
    return {
      code: 'ASSESSMENT_NOT_CLEAN',
      label: 'Evaluación no está CLEAN (excepción o sin evidencia)',
    };
  }
  if (reason.startsWith('CLEAN_TTL_EXPIRED')) {
    return {
      code: 'CLEAN_TTL_EXPIRED',
      label: 'Ventana TTL de evidencia CLEAN expirada',
    };
  }
  if (reason.startsWith('NO_ACTIVE_APPROVAL')) {
    return {
      code: 'NO_ACTIVE_APPROVAL',
      label: 'Sin aprobación humana activa (o reemplazada por recheck)',
    };
  }
  if (reason.startsWith('NO_ASSESSMENT')) {
    return {
      code: 'NO_ASSESSMENT',
      label: 'Sin evaluación determinística registrada',
    };
  }
  return {
    code: 'UNKNOWN',
    label: 'Bloqueo determinístico de nómina',
  };
}

export const PolicyRuleModeSchema = z.enum(['shadow', 'propose', 'enforce', 'archived']);
export type PolicyRuleMode = z.infer<typeof PolicyRuleModeSchema>;

export const PolicyDocumentTypeSchema = z.enum([
  'dte_33',
  'dte_34',
  'dte_61',
  'dte_56',
  'dte_39',
  'other',
]);
export type PolicyDocumentType = z.infer<typeof PolicyDocumentTypeSchema>;

export const PolicyRuleDefinitionSchema = z.object({
  matchIssuerRut: z.string().min(3).optional(),
  matchDocumentType: PolicyDocumentTypeSchema.optional(),
  maxAmountClp: z.number().int().nonnegative().optional(),
  recommendedAction: DecisionActionSchema,
  rationaleTemplate: z.string().min(3).max(500),
});
export type PolicyRuleDefinition = z.infer<typeof PolicyRuleDefinitionSchema>;

export const PolicyRuleEventTypeSchema = z.enum([
  'created',
  'promoted',
  'demoted',
  'archived',
]);
export type PolicyRuleEventType = z.infer<typeof PolicyRuleEventTypeSchema>;

export const PolicyRuleSchema = z.object({
  id: z.string(),
  ruleKey: z.string(),
  version: z.number().int().positive(),
  mode: PolicyRuleModeSchema,
  shadowMatches: z.number().int().nonnegative(),
  shadowConflicts: z.number().int().nonnegative(),
  definition: PolicyRuleDefinitionSchema,
  lastEventType: PolicyRuleEventTypeSchema.nullable(),
  lastActorId: z.string().nullable(),
  recordedAt: z.string(),
});
export type PolicyRule = z.infer<typeof PolicyRuleSchema>;

export const PolicyListResponseSchema = z.object({
  count: z.number().int().nonnegative(),
  policies: z.array(PolicyRuleSchema),
});
export type PolicyListResponse = z.infer<typeof PolicyListResponseSchema>;

export const PolicyTransitionResponseSchema = PolicyRuleSchema.extend({
  reason: z.string(),
});
export type PolicyTransitionResponse = z.infer<typeof PolicyTransitionResponseSchema>;

export const SessionUserSchema = z.object({
  id: z.string(),
  email: z.string(),
  name: z.string().nullable().optional(),
});
export type SessionUser = z.infer<typeof SessionUserSchema>;

export const SessionActiveScopeSchema = z.object({
  tenantId: z.string(),
  legalEntityId: z.string(),
  legalName: z.string().optional(),
  rut: z.string().nullable().optional(),
});
export type SessionActiveScope = z.infer<typeof SessionActiveScopeSchema>;

export const SessionMembershipSchema = z.object({
  tenantId: z.string(),
  tenantName: z.string().optional(),
  legalEntityId: z.string(),
  legalName: z.string(),
  rut: z.string().nullable().optional(),
  role: z.string().optional(),
});
export type SessionMembership = z.infer<typeof SessionMembershipSchema>;

export const SessionResponseSchema = z.object({
  authenticated: z.literal(true),
  user: SessionUserSchema,
  activeScope: SessionActiveScopeSchema.nullable(),
  memberships: z.array(SessionMembershipSchema),
});
export type SessionResponse = z.infer<typeof SessionResponseSchema>;

let activeExpectedScope: { tenantId: string; legalEntityId: string; rut: string | null } | null =
  null;

/**
 * Binds outgoing domain requests to the active `(tenantId, legalEntityId, rut)` rendered
 * in the UI so cross-tab company switching fails closed (`409 ACTIVE_ENTITY_MISMATCH`).
 */
export function setActiveEntityGuardScope(
  scope: { tenantId: string; legalEntityId: string; rut?: string | null | undefined } | null,
): void {
  activeExpectedScope = scope
    ? {
        tenantId: scope.tenantId,
        legalEntityId: scope.legalEntityId,
        rut: scope.rut ?? null,
      }
    : null;
}

export function getActiveEntityGuardHeaders(): Record<string, string> {
  if (!activeExpectedScope) return {};
  return {
    'x-cotejo-expected-entity': `${activeExpectedScope.tenantId}:${activeExpectedScope.legalEntityId}`,
    ...(activeExpectedScope.rut ? { 'x-cotejo-expected-rut': activeExpectedScope.rut } : {}),
  };
}

export function getActiveEntityGuardScopeKey(): string | null {
  if (!activeExpectedScope) return null;
  return `${activeExpectedScope.tenantId}:${activeExpectedScope.legalEntityId}:${activeExpectedScope.rut ?? ''}`;
}

export interface MatchedPolicySuggestion {
  ruleId: string;
  ruleKey: string;
  version: number;
  mode: 'propose' | 'enforce';
  recommendedAction: DecisionAction;
  rationale: string;
  blockedByHardControl: boolean;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly reason: string | undefined;
  readonly detail: string | undefined;

  constructor(options: {
    message: string;
    status: number;
    code: string;
    reason?: string;
    detail?: string;
  }) {
    super(options.message);
    this.name = 'ApiError';
    this.status = options.status;
    this.code = options.code;
    this.reason = options.reason;
    this.detail = options.detail;
  }
}

export function isUnauthenticatedError(err: unknown): boolean {
  if (err instanceof ApiError) {
    return err.status === 401 || err.code === 'UNAUTHENTICATED';
  }
  if (err instanceof Error) {
    return err.message.includes('UNAUTHENTICATED');
  }
  return false;
}

/**
 * Pure client-side Chilean RUT normalizer compatible with `@cotejo/adapters` `normalizeRut`
 * (`NNNNNNNN-DV`, no dots, uppercase DV, stripped leading zeros).
 */
export function normalizeRutClient(raw: string): string {
  const trimmed = raw.trim();
  const cleaned = trimmed.replace(/[^0-9kK]/g, '').toUpperCase();
  if (cleaned.length < 2) {
    return trimmed.toUpperCase();
  }
  const body = cleaned.slice(0, -1).replace(/^0+/, '') || '0';
  const dv = cleaned.slice(-1);
  return `${body}-${dv}`;
}

export function describePolicyReason(reason: string): string {
  switch (reason) {
    case 'CANNOT_SKIP_PROPOSE_STAGE':
      return 'La regla tiene que proponer antes de ser de confianza.';
    case 'INSUFFICIENT_SHADOW_MATCHES':
    case 'INSUFFICIENT_SHADOW_EVIDENCE_FOR_PROPOSE':
      return 'Le falta un acierto para empezar a proponer.';
    case 'INSUFFICIENT_SHADOW_EVIDENCE_FOR_ENFORCE':
      return 'Necesita 2 aciertos y ningún error para ser de confianza.';
    case 'SHADOW_CONFLICTS_PRESENT':
    case 'SHADOW_CONFLICTS_BLOCK_ENFORCE':
      return 'La regla ya se equivocó. Archívala y crea una más precisa.';
    case 'ARCHIVED_RULE_IS_TERMINAL':
      return 'Una regla archivada ya no se puede cambiar.';
    case 'POLICY_ALREADY_EXISTS':
      return 'Esa regla ya existe.';
    case 'PROMOTED_TO_PROPOSE':
      return 'Regla promovida a modo propose.';
    case 'PROMOTED_TO_ENFORCE':
      return 'Regla promovida a modo enforce.';
    case 'DEMOTED_TO_PROPOSE':
      return 'Regla degradada a modo propose.';
    case 'DEMOTED_TO_SHADOW':
      return 'Regla degradada a modo shadow.';
    case 'ARCHIVED_BY_HUMAN':
      return 'Regla archivada de forma terminal.';
    default:
      return reason;
  }
}

/**
 * Pure deterministic matcher that finds `propose` and `enforce` policies applicable to a queue item.
 * HARD INVARIANT: `approve_for_payment` is flagged `blockedByHardControl` whenever
 * `latestAssessment` is not a valid `clean` with non-null `cleanValidUntil`.
 */
export function matchPoliciesForItem(
  item: Pick<QueueItem, 'issuerRut' | 'documentType' | 'amountClp' | 'latestAssessment'>,
  policies: readonly PolicyRule[],
): MatchedPolicySuggestion[] {
  const itemRut = normalizeRutClient(item.issuerRut);
  const itemDocType = item.documentType.trim().toLowerCase();
  const isCleanWithTtl =
    item.latestAssessment?.result === 'clean' &&
    item.latestAssessment.cleanValidUntil !== null;

  const matches: MatchedPolicySuggestion[] = [];

  for (const policy of policies) {
    if (policy.mode !== 'propose' && policy.mode !== 'enforce') {
      continue;
    }

    const def = policy.definition;
    if (def.matchIssuerRut && normalizeRutClient(def.matchIssuerRut) !== itemRut) {
      continue;
    }
    if (def.matchDocumentType && def.matchDocumentType.toLowerCase() !== itemDocType) {
      continue;
    }
    if (def.maxAmountClp !== undefined && item.amountClp > def.maxAmountClp) {
      continue;
    }

    const blockedByHardControl =
      def.recommendedAction === 'approve_for_payment' && !isCleanWithTtl;

    matches.push({
      ruleId: policy.id,
      ruleKey: policy.ruleKey,
      version: policy.version,
      mode: policy.mode,
      recommendedAction: def.recommendedAction,
      rationale: def.rationaleTemplate,
      blockedByHardControl,
    });
  }

  matches.sort((a, b) => {
    if (a.mode !== b.mode) return a.mode === 'enforce' ? -1 : 1;
    if (a.blockedByHardControl !== b.blockedByHardControl) {
      return a.blockedByHardControl ? 1 : -1;
    }
    return a.ruleKey.localeCompare(b.ruleKey);
  });

  return matches;
}

export async function parseApiError(res: Response, fallback: string): Promise<ApiError> {
  const payload = (await res.json().catch(() => null)) as
    | {
        error?: string;
        code?: string;
        reason?: string;
        detail?: string;
        message?: string;
      }
    | null;

  const code = payload?.error ?? payload?.code ?? `HTTP_${res.status}`;
  const reason = typeof payload?.reason === 'string' ? payload.reason : undefined;
  const detail =
    typeof payload?.detail === 'string'
      ? payload.detail
      : typeof payload?.message === 'string'
        ? payload.message
        : undefined;

  let message: string;
  if (payload?.detail) {
    message = `${payload.error ?? payload.code ?? 'ERROR'}: ${payload.detail}`;
  } else if (payload?.reason && payload?.error) {
    message = `${payload.error}: ${payload.reason}`;
  } else if (payload?.message) {
    message = payload.code ? `${payload.code}: ${payload.message}` : payload.message;
  } else if (payload?.error) {
    message = payload.error;
  } else {
    message = `${fallback} (${res.status})`;
  }

  return new ApiError({
    message,
    status: res.status,
    code,
    ...(reason ? { reason } : {}),
    ...(detail ? { detail } : {}),
  });
}

export function isExceptionOrMissingEvidence(item: {
  latestAssessment: { result: ControlResult } | null;
}): boolean {
  return (
    item.latestAssessment === null ||
    item.latestAssessment.result === 'exception' ||
    item.latestAssessment.result === 'missing_evidence'
  );
}

export function buildDecisionIdempotencyKey(input: {
  obligationId: string;
  expectedAssessmentId: string;
  action: DecisionAction;
}): string {
  return `ui-${input.obligationId}-${input.expectedAssessmentId}-${input.action}`.slice(0, 200);
}

function domainGetInit(): RequestInit {
  const guardHeaders = getActiveEntityGuardHeaders();
  return Object.keys(guardHeaders).length > 0
    ? { credentials: 'include', headers: guardHeaders }
    : { credentials: 'include' };
}

function domainPostInit(body: unknown): RequestInit {
  return {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json', ...getActiveEntityGuardHeaders() },
    body: JSON.stringify(body),
  };
}

export const LIST_LIMIT = 500;

async function getList<T>(path: string, schema: z.ZodType<T, z.ZodTypeDef, unknown>): Promise<T> {
  const res = await fetch(path, domainGetInit());
  if (!res.ok) throw await parseApiError(res, 'List fetch failed');
  return schema.parse(await res.json());
}

export const fetchQueue = () => getList(`/api/queue?limit=${LIST_LIMIT}`, QueueResponseSchema);

export async function submitHumanDecision(input: {
  obligationId: string;
  expectedAssessmentId: string;
  action: DecisionAction;
  rationale: string;
  idempotencyKey?: string;
}) {
  const explicitKey = input.idempotencyKey?.trim();
  const idempotencyKey =
    explicitKey && explicitKey.length > 0
      ? explicitKey
      : buildDecisionIdempotencyKey(input);
  const res = await fetch(
    '/api/decisions',
    domainPostInit({
      obligationId: input.obligationId,
      expectedAssessmentId: input.expectedAssessmentId,
      action: input.action,
      rationale: input.rationale,
      idempotencyKey,
    }),
  );
  if (!res.ok) {
    throw await parseApiError(res, 'Decision failed');
  }
  return res.json();
}

export async function ingestRcv(input: {
  csv: string;
  source?: string;
}): Promise<IngestRcvResponse> {
  const res = await fetch(
    '/api/ingest/rcv',
    domainPostInit({
      csv: input.csv,
      source: input.source?.trim() || 'sii_rcv_csv',
    }),
  );
  if (!res.ok) {
    throw await parseApiError(res, 'RCV ingest failed');
  }
  return IngestRcvResponseSchema.parse(await res.json());
}

export async function ingestRpetc(input: {
  format: 'csv' | 'xml';
  content: string;
  status: SnapshotStatus;
  validForHours: number;
  downloadedAt: string;
}): Promise<IngestRpetcResponse> {
  const res = await fetch('/api/ingest/rpetc', domainPostInit(input));
  if (!res.ok) {
    throw await parseApiError(res, 'RPETC ingest failed');
  }
  return IngestRpetcResponseSchema.parse(await res.json());
}

export async function fetchObligationAudit(
  obligationId: string,
  asOf?: string,
): Promise<AuditPack> {
  const params = new URLSearchParams();
  if (asOf && asOf.trim().length > 0) {
    params.set('asOf', asOf.trim());
  }
  const qs = params.toString();
  const url = `/api/obligations/${encodeURIComponent(obligationId)}/audit${qs ? `?${qs}` : ''}`;
  const res = await fetch(url, domainGetInit());
  if (!res.ok) {
    throw await parseApiError(res, 'Audit pack fetch failed');
  }
  return AuditPackSchema.parse(await res.json());
}

export async function fetchSignedAuditBundle(
  obligationId: string,
  asOf?: string,
): Promise<SignedAuditBundle> {
  const params = new URLSearchParams();
  if (asOf && asOf.trim().length > 0) {
    params.set('asOf', asOf.trim());
  }
  const qs = params.toString();
  const url = `/api/obligations/${encodeURIComponent(obligationId)}/audit-bundle${qs ? `?${qs}` : ''}`;
  const res = await fetch(url, domainGetInit());
  if (!res.ok) {
    throw await parseApiError(res, 'Signed audit bundle fetch failed');
  }
  return SignedAuditBundleSchema.parse(await res.json());
}

function parseNonNegativeHeaderInt(raw: string | null): number | null {
  if (raw === null || !/^\d+$/.test(raw.trim())) return null;
  const parsed = Number(raw.trim());
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function parseSafeExportFilename(contentDisposition: string | null): string {
  if (!contentDisposition) return 'cotejo-nomina-pagos.csv';
  const match = /filename="(cotejo-nomina-[a-zA-Z0-9_-]+\.csv)"/.exec(contentDisposition);
  return match?.[1] ?? 'cotejo-nomina-pagos.csv';
}

export async function exportPaymentBatch(
  obligationIds: string[],
  optionsOrKey?: string | PaymentBatchExportOptions,
): Promise<PaymentBatchExportOutcome> {
  const options: PaymentBatchExportOptions =
    typeof optionsOrKey === 'string' ? { idempotencyKey: optionsOrKey } : (optionsOrKey ?? {});
  const idempotencyKey = options.idempotencyKey?.trim();
  const expectedBatchRevisionId =
    options.expectedBatchRevisionId !== undefined
      ? BatchRevisionIdSchema.parse(options.expectedBatchRevisionId)
      : undefined;

  const res = await fetch(
    '/api/export/payment-batch',
    domainPostInit({
      obligationIds,
      ...(idempotencyKey ? { idempotencyKey } : {}),
      ...(expectedBatchRevisionId ? { expectedBatchRevisionId } : {}),
      ...(options.allowReexport !== undefined ? { allowReexport: options.allowReexport } : {}),
      ...(options.bankFormat ? { bankFormat: options.bankFormat } : {}),
    }),
  );

  if (res.status === 409) {
    const raw: unknown = await res.clone().json().catch(() => null);
    const errorCode =
      typeof raw === 'object' && raw !== null && 'error' in raw
        ? (raw as { error?: unknown }).error
        : undefined;
    const reasonCode =
      typeof raw === 'object' && raw !== null && 'reason' in raw
        ? (raw as { reason?: unknown }).reason
        : undefined;

    if (
      errorCode === 'PAYMENT_BATCH_BLOCKED' &&
      reasonCode !== 'PAYMENT_BATCH_SUPERSEDED_RECONCILIATION_REQUIRED'
    ) {
      const blocked = PaymentBatchBlockedSchema.safeParse(raw);
      if (!blocked.success) {
        throw new ApiError({
          status: 409,
          code: 'MALFORMED_BATCH_RESPONSE',
          message: 'MALFORMED_BATCH_RESPONSE: incomplete or invalid blocked batch payload',
        });
      }
      return {
        ok: false,
        error: blocked.data.error,
        batchRevisionId: blocked.data.batchRevisionId ?? null,
        evaluatedAt: blocked.data.evaluatedAt ?? null,
        blockedItems: blocked.data.blockedItems,
        proposedRevision: blocked.data.proposedRevision ?? null,
      };
    }

    if (errorCode === 'BATCH_REVISION_REQUIRES_NEW_APPROVAL') {
      const reqApproval = BatchRequiresNewApprovalSchema.safeParse(raw);
      if (!reqApproval.success) {
        throw new ApiError({
          status: 409,
          code: 'MALFORMED_BATCH_RESPONSE',
          message: 'MALFORMED_BATCH_RESPONSE: incomplete replacement approval requirement payload',
        });
      }
      return {
        ok: false,
        error: reqApproval.data.error,
        proposalId: reqApproval.data.proposalId,
        proposedBatchRevisionId: reqApproval.data.proposedBatchRevisionId,
        rowCount: reqApproval.data.rowCount,
        totalAmountClp: reqApproval.data.totalAmountClp,
        message: reqApproval.data.message ?? null,
      };
    }

    if (errorCode === 'STALE_BATCH_REVISION') {
      const stale = StaleBatchRevisionSchema.safeParse(raw);
      if (!stale.success) {
        throw new ApiError({
          status: 409,
          code: 'MALFORMED_BATCH_RESPONSE',
          message: 'MALFORMED_BATCH_RESPONSE: incomplete stale batch revision payload',
        });
      }
      return {
        ok: false,
        error: stale.data.error,
        expectedBatchRevisionId: stale.data.expectedBatchRevisionId,
        liveBatchRevisionId: stale.data.liveBatchRevisionId,
      };
    }
  }

  if (!res.ok) {
    throw await parseApiError(res, 'Payment batch export failed');
  }

  const contentType = res.headers.get('content-type');
  if (contentType && !contentType.toLowerCase().includes('text/csv')) {
    throw new ApiError({
      status: res.status,
      code: 'MALFORMED_BATCH_RESPONSE',
      message: 'MALFORMED_BATCH_RESPONSE: unexpected content-type for CSV export',
    });
  }

  const csv = await res.text();
  if (csv.trim().length === 0) {
    throw new ApiError({
      status: res.status,
      code: 'MALFORMED_BATCH_RESPONSE',
      message: 'MALFORMED_BATCH_RESPONSE: empty CSV payload',
    });
  }

  const rawCount = res.headers.get('x-cotejo-exported-count');
  const rawTotal = res.headers.get('x-cotejo-total-clp');
  const parsedCount = parseNonNegativeHeaderInt(rawCount);
  const parsedTotal = parseNonNegativeHeaderInt(rawTotal);

  if ((rawCount !== null && (parsedCount === null || parsedCount === 0)) || (expectedBatchRevisionId && parsedCount === null)) {
    throw new ApiError({
      status: res.status,
      code: 'MALFORMED_BATCH_RESPONSE',
      message: 'MALFORMED_BATCH_RESPONSE: invalid x-cotejo-exported-count header',
    });
  }
  if (expectedBatchRevisionId !== undefined && parsedCount !== obligationIds.length) {
    throw new ApiError({
      status: 409,
      code: 'MALFORMED_BATCH_RESPONSE',
      message: `MALFORMED_BATCH_RESPONSE: exported count ${parsedCount} does not match confirmed ${obligationIds.length}`,
    });
  }
  if ((rawTotal !== null && parsedTotal === null) || (expectedBatchRevisionId && parsedTotal === null)) {
    throw new ApiError({
      status: res.status,
      code: 'MALFORMED_BATCH_RESPONSE',
      message: 'MALFORMED_BATCH_RESPONSE: invalid x-cotejo-total-clp header',
    });
  }

  const rawReceiptKind = res.headers.get('x-cotejo-receipt-kind');
  if (rawReceiptKind !== null && rawReceiptKind !== 'export_file_generated') {
    throw new ApiError({
      status: res.status,
      code: 'MALFORMED_BATCH_RESPONSE',
      message: 'MALFORMED_BATCH_RESPONSE: invalid x-cotejo-receipt-kind header',
    });
  }
  const rawBankConf = res.headers.get('x-cotejo-bank-confirmation');
  if (rawBankConf !== null && rawBankConf !== 'not_confirmed_by_bank') {
    throw new ApiError({
      status: res.status,
      code: 'MALFORMED_BATCH_RESPONSE',
      message: 'MALFORMED_BATCH_RESPONSE: invalid x-cotejo-bank-confirmation header',
    });
  }

  const rawRevisionId = res.headers.get('x-cotejo-batch-revision-id');
  let batchRevisionId: BatchRevisionId | null = null;
  if (rawRevisionId !== null) {
    const parsedRev = BatchRevisionIdSchema.safeParse(rawRevisionId);
    if (!parsedRev.success) {
      throw new ApiError({
        status: res.status,
        code: 'MALFORMED_BATCH_RESPONSE',
        message: 'MALFORMED_BATCH_RESPONSE: invalid x-cotejo-batch-revision-id header',
      });
    }
    batchRevisionId = parsedRev.data;
  }
  if (expectedBatchRevisionId !== undefined) {
    if (batchRevisionId === null) {
      throw new ApiError({
        status: res.status,
        code: 'MALFORMED_BATCH_RESPONSE',
        message: 'MALFORMED_BATCH_RESPONSE: missing x-cotejo-batch-revision-id header',
      });
    }
    if (batchRevisionId !== expectedBatchRevisionId) {
      throw new ApiError({
        status: 409,
        code: 'BATCH_REVISION_MISMATCH',
        message: `BATCH_REVISION_MISMATCH: expected ${expectedBatchRevisionId}, got ${batchRevisionId}`,
      });
    }
  }

  return {
    ok: true,
    csv,
    filename: parseSafeExportFilename(res.headers.get('content-disposition')),
    exportedCount: parsedCount ?? obligationIds.length,
    totalAmountClp: parsedTotal ?? 0,
    batchId: res.headers.get('x-cotejo-batch-id'),
    batchRevisionId,
    csvSha256: res.headers.get('x-cotejo-batch-sha256'),
    replayed: res.headers.get('x-cotejo-batch-replayed') === 'true',
    receiptId: res.headers.get('x-cotejo-receipt-id'),
    receiptSha256: res.headers.get('x-cotejo-receipt-sha256'),
    receiptKind: 'export_file_generated',
    bankConfirmation: 'not_confirmed_by_bank',
    disclaimerEs: EXPORT_RECEIPT_DISCLAIMER_ES,
  };
}

export async function fetchPolicies(includeArchived = true): Promise<PolicyRule[]> {
  const qs = `?includeArchived=${includeArchived ? 'true' : 'false'}`;
  const res = await fetch(`/api/policies${qs}`, domainGetInit());
  if (!res.ok) {
    throw await parseApiError(res, 'Policies fetch failed');
  }
  const parsed = PolicyListResponseSchema.parse(await res.json());
  return parsed.policies;
}

export async function createPolicy(input: {
  ruleKey: string;
  definition: PolicyRuleDefinition;
}): Promise<PolicyRule> {
  const res = await fetch('/api/policies', domainPostInit(input));
  if (!res.ok) {
    throw await parseApiError(res, 'Policy creation failed');
  }
  return PolicyRuleSchema.parse(await res.json());
}

export async function recordPolicyShadowOutcome(
  ruleKey: string,
  matched: boolean,
): Promise<PolicyRule> {
  const res = await fetch(
    `/api/policies/${encodeURIComponent(ruleKey)}/shadow-outcome`,
    domainPostInit({ matched }),
  );
  if (!res.ok) {
    throw await parseApiError(res, 'Policy shadow outcome failed');
  }
  return PolicyRuleSchema.parse(await res.json());
}

export async function transitionPolicyMode(
  ruleKey: string,
  targetMode: PolicyRuleMode,
): Promise<PolicyTransitionResponse> {
  const res = await fetch(
    `/api/policies/${encodeURIComponent(ruleKey)}/transition`,
    domainPostInit({ targetMode }),
  );
  if (!res.ok) {
    throw await parseApiError(res, 'Policy transition failed');
  }
  return PolicyTransitionResponseSchema.parse(await res.json());
}

export async function fetchSession(): Promise<SessionResponse | null> {
  const res = await fetch('/api/session', { credentials: 'include' });
  if (res.status === 401 || res.status === 404) {
    return null;
  }
  if (!res.ok) {
    throw await parseApiError(res, 'Session fetch failed');
  }
  const json: unknown = await res.json().catch(() => null);
  const parsed = SessionResponseSchema.safeParse(json);
  return parsed.success ? parsed.data : null;
}

export async function signInWithEmail(email: string, password: string): Promise<void> {
  const res = await fetch('/api/auth/sign-in/email', {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: email.trim(), password }),
  });
  if (!res.ok) {
    throw await parseApiError(res, 'Sign-in failed');
  }
}

export async function signOut(): Promise<void> {
  const res = await fetch('/api/auth/sign-out', {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  if (!res.ok && res.status !== 404) {
    throw await parseApiError(res, 'Sign-out failed');
  }
}

export async function switchActiveEntity(
  tenantId: string,
  legalEntityId: string,
): Promise<SessionResponse | null> {
  const res = await fetch('/api/session/active-entity', {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ tenantId, legalEntityId }),
  });
  if (!res.ok) {
    throw await parseApiError(res, 'Active entity switch failed');
  }
  const json: unknown = await res.json().catch(() => null);
  const parsed = SessionResponseSchema.safeParse(json);
  return parsed.success ? parsed.data : null;
}

// ---------------------------------------------------------------------------
// Control #2 — Bank Statement Reconciliation & Partial Credit Notes
// ---------------------------------------------------------------------------

export const BankStatementFormatSchema = z.enum(['auto', 'csv', 'ofx']);
export type BankStatementFormat = z.infer<typeof BankStatementFormatSchema>;

export const BankSnapshotSummarySchema = z.object({
  id: z.string(),
  status: SnapshotStatusSchema,
  effectiveAt: z.string(),
  validUntil: z.string(),
  recordedAt: z.string(),
});
export type BankSnapshotSummary = z.infer<typeof BankSnapshotSummarySchema>;

export const LinkedCreditNoteSchema = z.object({
  obligationId: z.string(),
  folio: z.string(),
  amountClp: z.number(),
});
export type LinkedCreditNote = z.infer<typeof LinkedCreditNoteSchema>;

export const MatchedBankPaymentSchema = z.object({
  evidenceId: z.string(),
  txId: z.string(),
  amountClp: z.number(),
  bookedAt: z.string(),
  counterpartyRut: z.string().nullable().optional().transform((v) => v ?? null),
  reference: z.string().nullable().optional().transform((v) => v ?? null),
  isDuplicateFlag: z.boolean().optional(),
});
export type MatchedBankPayment = z.infer<typeof MatchedBankPaymentSchema>;

export const ReconciliationAssessmentSummarySchema = z.object({
  id: z.string(),
  result: ControlResultSchema,
  reasonCode: z.string(),
  summary: z.string(),
  cleanValidUntil: z.string().nullable(),
  recordedAt: z.string(),
});
export type ReconciliationAssessmentSummary = z.infer<
  typeof ReconciliationAssessmentSummarySchema
>;

export const ReconciliationItemSchema = z.object({
  obligationId: z.string(),
  issuerRut: z.string(),
  folio: z.string(),
  documentType: z.string(),
  amountClp: z.number(),
  issuedAt: z.string(),
  creditNotesTotalClp: z.number(),
  netPayableClp: z.number(),
  linkedCreditNotes: z.array(LinkedCreditNoteSchema),
  matchedPayments: z.array(MatchedBankPaymentSchema),
  latestAssessment: ReconciliationAssessmentSummarySchema.nullable(),
});
export type ReconciliationItem = z.infer<typeof ReconciliationItemSchema>;

export const ReconciliationResponseSchema = z.object({
  count: z.number().int().nonnegative(),
  latestBankSnapshot: BankSnapshotSummarySchema.nullable(),
  items: z.array(ReconciliationItemSchema),
});
export type ReconciliationResponse = z.infer<typeof ReconciliationResponseSchema>;

export const IngestBankStatementReevaluatedItemSchema = z.object({
  obligationId: z.string(),
  folio: z.string().optional(),
  result: ControlResultSchema,
  reasonCode: z.string().optional(),
  cleanValidUntil: z.string().nullable().optional(),
});
export type IngestBankStatementReevaluatedItem = z.infer<
  typeof IngestBankStatementReevaluatedItemSchema
>;

export const IngestBankStatementUnmatchedSchema = z.union([
  z.string(),
  z
    .object({
      transactionId: z.string().optional(),
      txId: z.string().optional(),
      id: z.string().optional(),
      amountClp: z.number().optional(),
      description: z.string().optional(),
    })
    .passthrough(),
]);

export const IngestBankStatementAmbiguousSchema = z.union([
  z.string(),
  z
    .object({
      transactionId: z.string().optional(),
      txId: z.string().optional(),
      candidateObligationIds: z.array(z.string()).optional(),
      reason: z.string().optional(),
    })
    .passthrough(),
]);

export const IngestBankStatementResponseSchema = z.object({
  snapshotId: z.string(),
  detectedFormat: z.enum(['csv', 'ofx']),
  status: SnapshotStatusSchema,
  validUntil: z.string(),
  payloadSha256: z.string(),
  totalTransactions: z.number().int().nonnegative(),
  matchedCount: z.number().int().nonnegative(),
  unmatchedTransactions: z.union([
    z.array(IngestBankStatementUnmatchedSchema),
    z.number().int().nonnegative(),
  ]),
  ambiguousTransactions: z.union([
    z.array(IngestBankStatementAmbiguousSchema),
    z.number().int().nonnegative(),
  ]),
  warnings: z.array(z.string()),
  reevaluated: z.array(IngestBankStatementReevaluatedItemSchema),
});
export type IngestBankStatementResponse = z.infer<
  typeof IngestBankStatementResponseSchema
>;

export const LinkCreditNoteResponseSchema = z.object({
  linkId: z.string(),
  targetObligationId: z.string(),
  creditNoteObligationId: z.string(),
  assessment: z
    .object({
      id: z.string().optional(),
      result: ControlResultSchema.optional(),
      reasonCode: z.string().optional(),
      summary: z.string().optional(),
      cleanValidUntil: z.string().nullable().optional(),
      recordedAt: z.string().optional(),
    })
    .passthrough()
    .optional(),
});
export type LinkCreditNoteResponse = z.infer<typeof LinkCreditNoteResponseSchema>;

export interface ReconciliationReasonMeta {
  code: string;
  label: string;
  detail: string;
}

export function describeReconciliationReason(reasonCode: string): ReconciliationReasonMeta {
  switch (reasonCode) {
    case 'DUPLICATE_PAYMENT_DETECTED':
      return {
        code: reasonCode,
        label: 'Pago duplicado detectado',
        detail:
          'Se registraron dos o más egresos bancarios no reversados para la misma obligación o contraparte/monto.',
      };
    case 'OVERPAYMENT_IGNORING_CREDIT_NOTE':
      return {
        code: reasonCode,
        label: 'Sobrepago ignorando Nota de Crédito',
        detail:
          'El pago bancario cubrió el monto bruto sin descontar las Notas de Crédito (DTE 61) vinculadas.',
      };
    case 'OVERPAYMENT_DETECTED':
      return {
        code: reasonCode,
        label: 'Sobrepago detectado',
        detail: 'El total pagado en cartola excede el monto neto a pagar de la obligación.',
      };
    case 'UNDERPAYMENT_OR_PARTIAL_PAYMENT':
      return {
        code: reasonCode,
        label: 'Pago parcial / saldo pendiente',
        detail:
          'El total conciliado en cartola bancaria es menor al monto neto a pagar de la obligación.',
      };
    case 'PAYMENT_NOT_FOUND_IN_STATEMENT':
      return {
        code: reasonCode,
        label: 'Pago no encontrado en cartola',
        detail:
          'Existe snapshot bancario completo vigente, pero ningún egreso concilió esta obligación.',
      };
    case 'CREDIT_NOTE_INOPONIBLE_POST_CESSION':
      return {
        code: reasonCode,
        label: 'Nota de Crédito inoponible post-cesión (Ley 19.983)',
        detail:
          'La Nota de Crédito llegó después de la cesión RPETC; no puede rebajar silenciosamente una factura cedida.',
      };
    case 'CREDIT_NOTE_EXCEEDS_OBLIGATION':
      return {
        code: reasonCode,
        label: 'Notas de Crédito exceden monto bruto',
        detail: 'La suma de Notas de Crédito vinculadas supera el monto bruto de la factura.',
      };
    case 'BANK_SNAPSHOT_MISSING':
      return {
        code: reasonCode,
        label: 'Sin cartola bancaria (nunca falso clean)',
        detail: 'No existe un snapshot bank_feed registrado para evaluar conciliación.',
      };
    case 'BANK_SNAPSHOT_INCOMPLETE':
      return {
        code: reasonCode,
        label: 'Cartola bancaria incompleta',
        detail: 'El último snapshot bank_feed tiene estado partial o failed; no habilita clean.',
      };
    case 'BANK_SNAPSHOT_EXPIRED':
      return {
        code: reasonCode,
        label: 'Cartola bancaria expirada (TTL vencido)',
        detail: 'El último snapshot bank_feed superó su ventana de validez; ingeste nueva cartola.',
      };
    case 'RECONCILED_EXACT':
      return {
        code: reasonCode,
        label: 'Conciliado exacto',
        detail: 'Pago bancario coincide exactamente con la obligación bajo snapshot complete vigente.',
      };
    case 'RECONCILED_WITH_PARTIAL_CREDIT_NOTE':
      return {
        code: reasonCode,
        label: 'Conciliado neto con Nota de Crédito',
        detail:
          'Pago bancario coincide exactamente con el neto (bruto menos DTE 61) bajo snapshot complete vigente.',
      };
    case 'NON_PAYABLE_DOCUMENT_TYPE':
      return {
        code: reasonCode,
        label: 'Documento no pagable (DTE 61)',
        detail: 'Las Notas de Crédito se vinculan como rebaja a una factura pagable.',
      };
    default:
      return {
        code: reasonCode,
        label: reasonCode === 'NO_ASSESSMENT' ? 'Sin evaluación Control #2' : reasonCode,
        detail: 'Ingeste una cartola bancaria completa para evaluar Control #2.',
      };
  }
}

export function isBankSnapshotFresh(
  snapshot: BankSnapshotSummary | null,
  nowMs = Date.now(),
): {
  coverageOk: boolean;
  expired: boolean;
  label: string;
} {
  if (!snapshot) {
    return {
      coverageOk: false,
      expired: true,
      label: 'Sin snapshot bank_feed',
    };
  }
  const validUntilMs = Date.parse(snapshot.validUntil);
  const expired = Number.isNaN(validUntilMs) || validUntilMs <= nowMs;
  if (snapshot.status !== 'complete') {
    return {
      coverageOk: false,
      expired,
      label: `Snapshot ${snapshot.status.toUpperCase()} (sin cobertura complete)`,
    };
  }
  if (expired) {
    return {
      coverageOk: false,
      expired: true,
      label: 'Snapshot COMPLETE expirado (TTL vencido)',
    };
  }
  return {
    coverageOk: true,
    expired: false,
    label: 'Cobertura COMPLETE vigente',
  };
}

export function summarizeReconciliationItems(items: readonly ReconciliationItem[]): {
  exceptions: number;
  missing: number;
  clean: number;
  notApplicable: number;
  totalNetPayableClp: number;
  totalMatchedPaidClp: number;
} {
  let exceptions = 0;
  let missing = 0;
  let clean = 0;
  let notApplicable = 0;
  let totalNetPayableClp = 0;
  let totalMatchedPaidClp = 0;

  for (const item of items) {
    const res = item.latestAssessment?.result ?? 'missing_evidence';
    if (res === 'exception') exceptions += 1;
    else if (res === 'clean') clean += 1;
    else if (res === 'not_applicable') notApplicable += 1;
    else missing += 1;

    if (item.documentType.toLowerCase() !== 'dte_61') {
      totalNetPayableClp += item.netPayableClp;
    }
    for (const p of item.matchedPayments) {
      totalMatchedPaidClp += p.amountClp;
    }
  }

  return {
    exceptions,
    missing,
    clean,
    notApplicable,
    totalNetPayableClp,
    totalMatchedPaidClp,
  };
}

export const fetchReconciliation = () =>
  getList('/api/reconciliation', ReconciliationResponseSchema);

export async function ingestBankStatement(input: {
  format: BankStatementFormat;
  content: string;
  status: SnapshotStatus;
  validForHours: number;
}): Promise<IngestBankStatementResponse> {
  const res = await fetch('/api/ingest/bank-statement', domainPostInit(input));
  if (!res.ok) {
    throw await parseApiError(res, 'Bank statement ingest failed');
  }
  return IngestBankStatementResponseSchema.parse(await res.json());
}

export async function linkCreditNote(input: {
  targetObligationId: string;
  creditNoteObligationId: string;
}): Promise<LinkCreditNoteResponse> {
  const res = await fetch(
    `/api/obligations/${encodeURIComponent(input.targetObligationId)}/credit-notes`,
    domainPostInit({
      creditNoteObligationId: input.creditNoteObligationId,
    }),
  );
  if (!res.ok) {
    throw await parseApiError(res, 'Credit note link failed');
  }
  return LinkCreditNoteResponseSchema.parse(await res.json());
}

export const PendingBankOutflowSchema = z.object({
  id: z.string(),
  fitId: z.string(),
  amountClp: z.number(),
  postedAt: z.string(),
  counterpartyRut: z.string().nullable(),
  counterpartyName: z.string(),
  description: z.string(),
  referenceFolio: z.string().nullable(),
  candidateObligationIds: z.array(z.string()),
  ambiguityReason: z.string().nullable(),
});
export type PendingBankOutflowItem = z.infer<typeof PendingBankOutflowSchema>;

export const PendingBankOutflowsResponseSchema = z.object({
  count: z.number().int().nonnegative(),
  items: z.array(PendingBankOutflowSchema),
});
export type PendingBankOutflowsResponse = z.infer<typeof PendingBankOutflowsResponseSchema>;

export async function fetchPendingBankOutflows(): Promise<PendingBankOutflowsResponse> {
  const res = await fetch('/api/reconciliation/pending-outflows', domainGetInit());
  if (!res.ok) {
    throw await parseApiError(res, 'Pending outflows fetch failed');
  }
  return PendingBankOutflowsResponseSchema.parse(await res.json());
}

export async function assignPendingBankOutflow(input: {
  unmatchedOutflowId: string;
  obligationId: string;
}): Promise<{ evidenceId: string; unmatchedOutflowId: string; obligationId: string }> {
  const res = await fetch(
    `/api/reconciliation/pending-outflows/${encodeURIComponent(input.unmatchedOutflowId)}/assign`,
    domainPostInit({ obligationId: input.obligationId }),
  );
  if (!res.ok) {
    throw await parseApiError(res, 'Pending outflow assignment failed');
  }
  return z
    .object({
      evidenceId: z.string(),
      unmatchedOutflowId: z.string(),
      obligationId: z.string(),
    })
    .parse(await res.json());
}

// ---------------------------------------------------------------------------
// Scoped /mcp API Keys (Milestone 2 live endpoints in apps/server/src/app.ts)
// ---------------------------------------------------------------------------

export const McpApiKeyScopeSchema = z.enum(['mcp:read', 'mcp:draft']);
export type McpApiKeyScope = z.infer<typeof McpApiKeyScopeSchema>;

export const McpApiKeySummarySchema = z.object({
  id: z.string(),
  keyPrefix: z.string(),
  label: z.string(),
  tenantId: z.string(),
  legalEntityId: z.string(),
  createdByUserId: z.string(),
  scopes: z.array(McpApiKeyScopeSchema),
  expiresAt: z.string().nullable(),
  revokedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type McpApiKeySummary = z.infer<typeof McpApiKeySummarySchema>;

export const McpApiKeyListResponseSchema = z.object({
  count: z.number().int().nonnegative(),
  apiKeys: z.array(McpApiKeySummarySchema),
});
export type McpApiKeyListResponse = z.infer<typeof McpApiKeyListResponseSchema>;

export const CreatedMcpApiKeySchema = McpApiKeySummarySchema.extend({
  rawKey: z.string().min(8),
});
export type CreatedMcpApiKey = z.infer<typeof CreatedMcpApiKeySchema>;

export type McpApiKeyLifecycleStatus = 'active' | 'revoked' | 'expired';

export function getMcpApiKeyStatus(
  key: Pick<McpApiKeySummary, 'revokedAt' | 'expiresAt'>,
  nowMs = Date.now(),
): McpApiKeyLifecycleStatus {
  if (key.revokedAt !== null) {
    return 'revoked';
  }
  if (key.expiresAt !== null) {
    const expMs = Date.parse(key.expiresAt);
    if (!Number.isNaN(expMs) && expMs <= nowMs) {
      return 'expired';
    }
  }
  return 'active';
}

export const REDACTED_MCP_KEY_PLACEHOLDER = 'ctk_REEMPLAZAR_CON_TU_CLAVE_MCP';

/**
 * Pure helper generating a ready-to-paste Streamable HTTP MCP client config snippet
 * for Claude, Gemini, or Codex — explicitly labeled read-only + draft-proposal only.
 */
export function buildMcpClientSnippet(input: {
  serverOrigin: string;
  rawKeyOrPlaceholder: string;
}): string {
  const cleanedOrigin =
    input.serverOrigin.trim().replace(/\/+$/, '') || 'http://127.0.0.1:4100';
  const token = input.rawKeyOrPlaceholder.trim() || REDACTED_MCP_KEY_PLACEHOLDER;

  const config = {
    mcpServers: {
      'cotejo-readonly': {
        type: 'http',
        url: `${cleanedOrigin}/mcp`,
        headers: {
          Authorization: `Bearer ${token}`,
        },
        description:
          'Cotejo Streamable HTTP MCP (read-only + draft-proposal only; cannot approve payments or mutate ledger rows)',
      },
    },
  };

  return JSON.stringify(config, null, 2);
}

export async function fetchMcpApiKeys(): Promise<McpApiKeySummary[]> {
  const res = await fetch('/api/auth/api-keys', domainGetInit());
  if (!res.ok) {
    throw await parseApiError(res, 'API keys fetch failed');
  }
  const parsed = McpApiKeyListResponseSchema.parse(await res.json());
  return parsed.apiKeys;
}

export async function createMcpApiKey(input: {
  label: string;
  scopes?: McpApiKeyScope[];
  expiresInDays?: number;
}): Promise<CreatedMcpApiKey> {
  const payload: {
    label: string;
    scopes?: McpApiKeyScope[];
    expiresInDays?: number;
  } = {
    label: input.label.trim(),
  };
  if (input.scopes && input.scopes.length > 0) {
    payload.scopes = input.scopes;
  }
  if (input.expiresInDays !== undefined) {
    payload.expiresInDays = input.expiresInDays;
  }

  const res = await fetch('/api/auth/api-keys', domainPostInit(payload));
  if (!res.ok) {
    throw await parseApiError(res, 'API key creation failed');
  }
  return CreatedMcpApiKeySchema.parse(await res.json());
}

export async function revokeMcpApiKey(keyId: string): Promise<McpApiKeySummary> {
  const res = await fetch(
    `/api/auth/api-keys/${encodeURIComponent(keyId)}/revoke`,
    domainPostInit({}),
  );
  if (!res.ok) {
    throw await parseApiError(res, 'API key revoke failed');
  }
  return McpApiKeySummarySchema.parse(await res.json());
}

// ---------------------------------------------------------------------------
// Control #3 — Economic & Documentary Duplicate Detection (cl.duplicate_obligation)
// ---------------------------------------------------------------------------

export const RcvSnapshotSummarySchema = z.object({
  id: z.string(),
  status: SnapshotStatusSchema,
  effectiveAt: z.string(),
  validUntil: z.string(),
  recordedAt: z.string(),
});
export type RcvSnapshotSummary = z.infer<typeof RcvSnapshotSummarySchema>;

export const DuplicateAssessmentSummarySchema = z.object({
  id: z.string(),
  result: ControlResultSchema,
  reasonCode: z.string(),
  summary: z.string(),
  cleanValidUntil: z.string().nullable(),
  recordedAt: z.string(),
});
export type DuplicateAssessmentSummary = z.infer<typeof DuplicateAssessmentSummarySchema>;

export const DuplicateItemSchema = z.object({
  obligationId: z.string(),
  issuerRut: z.string(),
  folio: z.string(),
  documentType: z.string(),
  amountClp: z.number(),
  issuedAt: z.string(),
  ingestionCount: z.number().int().nonnegative(),
  matchedPeerObligationIds: z.array(z.string()),
  minDayDelta: z.number().nullable(),
  annulledPeerObligationIds: z.array(z.string()),
  latestAssessment: DuplicateAssessmentSummarySchema.nullable(),
});
export type DuplicateItem = z.infer<typeof DuplicateItemSchema>;

export const DuplicatesResponseSchema = z.object({
  count: z.number().int().nonnegative(),
  windowDays: z.number().int().nonnegative(),
  latestRcvSnapshot: RcvSnapshotSummarySchema.nullable(),
  items: z.array(DuplicateItemSchema),
});
export type DuplicatesResponse = z.infer<typeof DuplicatesResponseSchema>;

export const ScanDuplicateResultItemSchema = z.object({
  obligationId: z.string(),
  folio: z.string(),
  result: ControlResultSchema,
  reasonCode: z.string(),
  cleanValidUntil: z.string().nullable(),
});
export type ScanDuplicateResultItem = z.infer<typeof ScanDuplicateResultItemSchema>;

export const ScanDuplicatesResponseSchema = z.object({
  scannedCount: z.number().int().nonnegative(),
  windowDays: z.number().int().nonnegative(),
  exceptionCount: z.number().int().nonnegative(),
  cleanCount: z.number().int().nonnegative(),
  missingEvidenceCount: z.number().int().nonnegative(),
  notApplicableCount: z.number().int().nonnegative(),
  results: z.array(ScanDuplicateResultItemSchema),
});
export type ScanDuplicatesResponse = z.infer<typeof ScanDuplicatesResponseSchema>;

export interface DuplicateReasonMeta {
  code: string;
  label: string;
  detail: string;
}

export function describeDuplicateReason(reasonCode: string): DuplicateReasonMeta {
  switch (reasonCode) {
    case 'ECONOMIC_DUPLICATE_CANDIDATE':
      return {
        code: reasonCode,
        label: 'Candidato a duplicado económico',
        detail:
          'Existe otra factura de distinto folio del mismo emisor y monto dentro de la ventana de días configurada.',
      };
    case 'DOCUMENTARY_AMOUNT_MISMATCH':
      return {
        code: reasonCode,
        label: 'Conflicto documental de monto',
        detail:
          'La misma clave documental (RUT emisor, tipo DTE y folio) fue ingestada con montos CLP contradictorios.',
      };
    case 'IDEMPOTENT_REINGESTION_CLEAN':
      return {
        code: reasonCode,
        label: 'Re-ingesta idempotente (seguro)',
        detail:
          'El mismo documento se importó más de una vez con monto idéntico; no constituye duplicado económico.',
      };
    case 'REINVOICED_AFTER_CREDIT_NOTE_ANNULMENT':
      return {
        code: reasonCode,
        label: 'Refacturación tras anulación con NC (DTE 61)',
        detail:
          'La factura anterior de igual monto fue anulada totalmente por Nota de Crédito (DTE 61) antes de la refacturación.',
      };
    case 'NO_DUPLICATE_DETECTED':
      return {
        code: reasonCode,
        label: 'Sin duplicados detectados',
        detail:
          'No se detectaron conflictos documentales ni duplicados económicos bajo un snapshot SII RCV complete vigente.',
      };
    case 'RCV_SNAPSHOT_MISSING':
      return {
        code: reasonCode,
        label: 'Sin snapshot SII RCV (nunca falso clean)',
        detail:
          'No existe un snapshot sii_rcv registrado para respaldar cobertura completa de Control #3.',
      };
    case 'RCV_SNAPSHOT_INCOMPLETE':
      return {
        code: reasonCode,
        label: 'Snapshot SII RCV incompleto',
        detail:
          'El último snapshot sii_rcv tiene estado partial o failed; nunca se degrada a clean.',
      };
    case 'RCV_SNAPSHOT_EXPIRED':
      return {
        code: reasonCode,
        label: 'Snapshot SII RCV expirado (TTL vencido)',
        detail:
          'El último snapshot sii_rcv superó su ventana de validez; ingeste un RCV actualizado o re-escanee.',
      };
    case 'NON_INVOICE_DOCUMENT_TYPE':
      return {
        code: reasonCode,
        label: 'Documento no factura (DTE 61)',
        detail:
          'Las Notas de Crédito no se evalúan como facturas duplicadas; actúan como respaldo de anulación.',
      };
    default:
      return {
        code: reasonCode,
        label: reasonCode === 'NO_ASSESSMENT' ? 'Sin evaluación Control #3' : reasonCode,
        detail: 'Ejecute un escaneo de duplicados o ingeste un snapshot SII RCV completo.',
      };
  }
}

export function isRcvSnapshotFresh(
  snapshot: RcvSnapshotSummary | null,
  nowMs = Date.now(),
): {
  coverageOk: boolean;
  expired: boolean;
  label: string;
} {
  if (!snapshot) {
    return {
      coverageOk: false,
      expired: true,
      label: 'Sin snapshot sii_rcv',
    };
  }
  const validUntilMs = Date.parse(snapshot.validUntil);
  const expired = Number.isNaN(validUntilMs) || validUntilMs <= nowMs;
  if (snapshot.status !== 'complete') {
    return {
      coverageOk: false,
      expired,
      label: `Snapshot ${snapshot.status.toUpperCase()} (sin cobertura complete)`,
    };
  }
  if (expired) {
    return {
      coverageOk: false,
      expired: true,
      label: 'Snapshot COMPLETE expirado (TTL vencido)',
    };
  }
  return {
    coverageOk: true,
    expired: false,
    label: 'Cobertura RCV COMPLETE vigente',
  };
}

export interface DuplicateItemsSummary {
  economicDuplicates: number;
  documentaryConflicts: number;
  idempotentReingestions: number;
  creditNoteExemptions: number;
  missingEvidence: number;
  clean: number;
  exceptions: number;
  notApplicable: number;
}

export function summarizeDuplicateItems(
  items: readonly DuplicateItem[],
): DuplicateItemsSummary {
  let economicDuplicates = 0;
  let documentaryConflicts = 0;
  let idempotentReingestions = 0;
  let creditNoteExemptions = 0;
  let missingEvidence = 0;
  let clean = 0;
  let exceptions = 0;
  let notApplicable = 0;

  for (const item of items) {
    const result = item.latestAssessment?.result ?? 'missing_evidence';
    const reasonCode = item.latestAssessment?.reasonCode ?? 'NO_ASSESSMENT';

    if (result === 'exception') {
      exceptions += 1;
    } else if (result === 'clean') {
      clean += 1;
    } else if (result === 'not_applicable') {
      notApplicable += 1;
    } else {
      missingEvidence += 1;
    }

    if (reasonCode === 'ECONOMIC_DUPLICATE_CANDIDATE') {
      economicDuplicates += 1;
    }
    if (reasonCode === 'DOCUMENTARY_AMOUNT_MISMATCH') {
      documentaryConflicts += 1;
    }
    if (
      reasonCode === 'IDEMPOTENT_REINGESTION_CLEAN' ||
      (result === 'clean' && item.ingestionCount > 1)
    ) {
      idempotentReingestions += 1;
    }
    if (
      reasonCode === 'REINVOICED_AFTER_CREDIT_NOTE_ANNULMENT' ||
      (result === 'clean' && item.annulledPeerObligationIds.length > 0)
    ) {
      creditNoteExemptions += 1;
    }
  }

  return {
    economicDuplicates,
    documentaryConflicts,
    idempotentReingestions,
    creditNoteExemptions,
    missingEvidence,
    clean,
    exceptions,
    notApplicable,
  };
}

export const fetchDuplicates = (windowDays = 7) =>
  getList(
    `/api/duplicates?windowDays=${encodeURIComponent(String(Math.floor(windowDays)))}&limit=${LIST_LIMIT}`,
    DuplicatesResponseSchema,
  );

export async function scanDuplicates(windowDays?: number): Promise<ScanDuplicatesResponse> {
  const payload =
    windowDays !== undefined && Number.isFinite(windowDays) && windowDays >= 0
      ? { windowDays: Math.floor(windowDays) }
      : {};
  const res = await fetch('/api/duplicates/scan', domainPostInit(payload));
  if (!res.ok) {
    throw await parseApiError(res, 'Duplicate scan failed');
  }
  return ScanDuplicatesResponseSchema.parse(await res.json());
}

// ---------------------------------------------------------------------------
// Control #4 — 8-Day SII Claim Window & Ley 19.983 Art. 3 & 9 (cl.sii_8day_claim_window)
// ---------------------------------------------------------------------------

export const ClaimWindowAssessmentSummarySchema = z.object({
  id: z.string(),
  result: ControlResultSchema,
  reasonCode: z.string(),
  summary: z.string(),
  cleanValidUntil: z.string().nullable(),
  recordedAt: z.string(),
});
export type ClaimWindowAssessmentSummary = z.infer<
  typeof ClaimWindowAssessmentSummarySchema
>;

export const ClaimWindowItemSchema = z.object({
  obligationId: z.string(),
  issuerRut: z.string(),
  folio: z.string(),
  documentType: z.string(),
  amountClp: z.number(),
  issuedAt: z.string(),
  siiReceivedAt: z.string().nullable(),
  claimDeadlineAt: z.string().nullable(),
  daysElapsed: z.number().nullable(),
  daysRemaining: z.number().nullable(),
  irrevocablyAccepted: z.boolean(),
  isCeded: z.boolean(),
  linkedCreditNoteCount: z.number().int().nonnegative(),
  latestAssessment: ClaimWindowAssessmentSummarySchema.nullable(),
  /** Optional live verdict when returned by the server; falls back to `latestAssessment`. */
  live: ClaimWindowAssessmentSummarySchema.pick({ result: true, reasonCode: true }).optional(),
});
export type ClaimWindowItem = z.infer<typeof ClaimWindowItemSchema>;

export const ClaimWindowResponseSchema = z.object({
  count: z.number().int().nonnegative(),
  latestRcvSnapshot: RcvSnapshotSummarySchema.nullable(),
  items: z.array(ClaimWindowItemSchema),
});
export type ClaimWindowResponse = z.infer<typeof ClaimWindowResponseSchema>;

export const ScanClaimWindowResultItemSchema = z.object({
  obligationId: z.string(),
  folio: z.string(),
  result: ControlResultSchema,
  reasonCode: z.string(),
  daysRemaining: z.number().nullable().optional(),
  irrevocablyAccepted: z.boolean().optional(),
  cleanValidUntil: z.string().nullable(),
});
export type ScanClaimWindowResultItem = z.infer<typeof ScanClaimWindowResultItemSchema>;

export const ScanClaimWindowResponseSchema = z
  .object({
    scannedCount: z.number().int().nonnegative(),
    exceptionCount: z.number().int().nonnegative(),
    cleanCount: z.number().int().nonnegative(),
    missingEvidenceCount: z.number().int().nonnegative(),
    notApplicableCount: z.number().int().nonnegative(),
    results: z.array(ScanClaimWindowResultItemSchema),
  })
  .passthrough();
export type ScanClaimWindowResponse = z.infer<typeof ScanClaimWindowResponseSchema>;

export interface ClaimWindowReasonMeta {
  code: string;
  label: string;
  detail: string;
}

export function describeClaimWindowReason(reasonCode: string): ClaimWindowReasonMeta {
  switch (reasonCode) {
    case 'CREDIT_NOTE_INOPONIBLE_LEY_19983':
      return {
        code: reasonCode,
        label: 'Nota de Crédito inoponible (Ley 19.983 Art. 3 y 9)',
        detail:
          'La factura DTE 33 está aceptada irrevocablemente y cedida en RPETC con Nota de Crédito (DTE 61) vinculada; la NC puede ser inoponible al cesionario.',
      };
    case 'CLAIM_WINDOW_EXPIRING_URGENT':
      return {
        code: reasonCode,
        label: 'Plazo de reclamo 8 días por vencer (urgente)',
        detail:
          'Restan pocos días corridos para reclamar el contenido o falta de entrega en SII antes de la aceptación irrevocable.',
      };
    case 'IRREVOCABLY_ACCEPTED_NO_CONFLICT':
      return {
        code: reasonCode,
        label: 'Aceptada irrevocablemente (sin conflicto NC)',
        detail:
          'Transcurrieron más de 8 días desde recepción SII (o aceptación expresa) sin conflicto de Nota de Crédito post-cesión bajo RCV complete vigente.',
      };
    case 'WITHIN_8_DAY_CLAIM_WINDOW':
      return {
        code: reasonCode,
        label: 'Dentro de plazo seguro de 8 días',
        detail:
          'La factura DTE 33 aún dispone de margen dentro del plazo legal de 8 días en SII bajo snapshot RCV complete vigente.',
      };
    case 'CLAIMED_WITHIN_8_DAYS':
      return {
        code: reasonCode,
        label: 'Reclamada oportunamente en SII (≤ 8 días)',
        detail:
          'Se registró un reclamo SII válido (RCD/RFP/RFT) dentro de la ventana legal de 8 días corridos.',
      };
    case 'NON_APPLICABLE_DOCUMENT_TYPE':
      return {
        code: reasonCode,
        label: 'Documento no sujeto a Ley 19.983 (DTE 61/34)',
        detail:
          'Solo las Facturas Electrónicas Afectas (DTE 33) están sujetas al plazo legal de 8 días en SII.',
      };
    case 'RCV_SNAPSHOT_MISSING':
      return {
        code: reasonCode,
        label: 'Sin snapshot SII RCV (nunca falso clean)',
        detail:
          'No existe un snapshot sii_rcv registrado para respaldar cobertura completa de Control #4.',
      };
    case 'RCV_SNAPSHOT_INCOMPLETE':
      return {
        code: reasonCode,
        label: 'Snapshot SII RCV incompleto',
        detail:
          'El último snapshot sii_rcv tiene estado partial o failed; nunca se degrada a clean.',
      };
    case 'RCV_SNAPSHOT_EXPIRED':
      return {
        code: reasonCode,
        label: 'Snapshot SII RCV expirado (TTL vencido)',
        detail:
          'El último snapshot sii_rcv superó su ventana de validez; ingeste un RCV actualizado o re-evalúe.',
      };
    case 'SII_RECEIPT_TIMESTAMP_MISSING':
      return {
        code: reasonCode,
        label: 'Sin fecha de recepción SII (RCV)',
        detail:
          'Falta la marca de tiempo de recepción SII (siiReceivedAt) para calcular el plazo legal de 8 días.',
      };
    default:
      return {
        code: reasonCode,
        label: reasonCode === 'NO_ASSESSMENT' ? 'Sin evaluación Control #4' : reasonCode,
        detail: 'Ejecute una evaluación de plazo 8 días o ingeste un snapshot SII RCV completo.',
      };
  }
}

export interface ClaimWindowItemsSummary {
  inoponibleCreditNotes: number;
  expiringUrgent: number;
  irrevocablyAccepted: number;
  withinWindow: number;
  claimedInWindow: number;
  notApplicable: number;
  missingEvidence: number;
  clean: number;
  exceptions: number;
}

export function summarizeClaimWindowItems(
  items: readonly ClaimWindowItem[],
): ClaimWindowItemsSummary {
  let inoponibleCreditNotes = 0;
  let expiringUrgent = 0;
  let irrevocablyAccepted = 0;
  let withinWindow = 0;
  let claimedInWindow = 0;
  let notApplicable = 0;
  let missingEvidence = 0;
  let clean = 0;
  let exceptions = 0;

  for (const item of items) {
    const result = item.latestAssessment?.result ?? 'missing_evidence';
    const reasonCode = item.latestAssessment?.reasonCode ?? 'NO_ASSESSMENT';

    if (result === 'exception') {
      exceptions += 1;
    } else if (result === 'clean') {
      clean += 1;
    } else if (result === 'not_applicable') {
      notApplicable += 1;
    } else {
      missingEvidence += 1;
    }

    if (reasonCode === 'CREDIT_NOTE_INOPONIBLE_LEY_19983') {
      inoponibleCreditNotes += 1;
    }
    if (reasonCode === 'CLAIM_WINDOW_EXPIRING_URGENT') {
      expiringUrgent += 1;
    }
    if (
      reasonCode === 'IRREVOCABLY_ACCEPTED_NO_CONFLICT' ||
      (item.irrevocablyAccepted && result === 'clean')
    ) {
      irrevocablyAccepted += 1;
    }
    if (reasonCode === 'CLAIMED_WITHIN_8_DAYS') {
      claimedInWindow += 1;
    }
    if (
      reasonCode === 'WITHIN_8_DAY_CLAIM_WINDOW' ||
      reasonCode === 'CLAIMED_WITHIN_8_DAYS'
    ) {
      withinWindow += 1;
    }
  }

  return {
    inoponibleCreditNotes,
    expiringUrgent,
    irrevocablyAccepted,
    withinWindow,
    claimedInWindow,
    notApplicable,
    missingEvidence,
    clean,
    exceptions,
  };
}

export const fetchClaimWindow = () =>
  getList(`/api/claim-window?limit=${LIST_LIMIT}`, ClaimWindowResponseSchema);

export async function scanClaimWindow(
  urgentThresholdDays?: number,
): Promise<ScanClaimWindowResponse> {
  const payload =
    urgentThresholdDays !== undefined &&
    Number.isFinite(urgentThresholdDays) &&
    urgentThresholdDays >= 0
      ? { urgentThresholdDays: Math.floor(urgentThresholdDays) }
      : {};
  const res = await fetch('/api/claim-window/scan', domainPostInit(payload));
  if (!res.ok) {
    throw await parseApiError(res, 'Claim window scan failed');
  }
  return ScanClaimWindowResponseSchema.parse(await res.json());
}

// ---------------------------------------------------------------------------
// Credential Vault (credential lock policy) — Metadata & Governance Only (Never Ciphertext)
// ---------------------------------------------------------------------------

export const ServerHealthResponseSchema = z
  .object({
    ok: z.boolean(),
    service: z.string().optional(),
    version: z.string().optional(),
    vaultConfigured: z.boolean().optional(),
    demoMode: z.boolean().optional(),
  })
  .passthrough();
export type ServerHealthResponse = z.infer<typeof ServerHealthResponseSchema>;

export const VaultLockEventKindSchema = z.enum([
  'created',
  'narrowed',
  'widen_requested',
  'widen_confirmed',
  'revoked',
]);
export type VaultLockEventKind = z.infer<typeof VaultLockEventKindSchema>;

export const VaultLockPolicySchema = z.object({
  hosts: z.array(z.string().min(1).max(255)),
  operations: z.array(z.string().min(1).max(128)),
  expiresAt: z.string().datetime().nullable(),
});
export type VaultLockPolicy = z.infer<typeof VaultLockPolicySchema>;

export const VaultLockStateSchema = z.object({
  credentialId: z.string().uuid(),
  seq: z.number().int().nonnegative(),
  lastEventKind: VaultLockEventKindSchema,
  policy: VaultLockPolicySchema,
  revoked: z.boolean(),
  pendingWidenSeq: z.number().int().positive().nullable().optional(),
});
export type VaultLockState = z.infer<typeof VaultLockStateSchema>;

export const VaultCredentialStatusSchema = z.enum(['active', 'revoked']);
export type VaultCredentialStatus = z.infer<typeof VaultCredentialStatusSchema>;

export const VaultCredentialMetadataSchema = z.object({
  id: z.string().uuid(),
  provider: z.string().min(1).max(64),
  label: z.string().min(1).max(160),
  status: VaultCredentialStatusSchema,
  createdBy: z.string().min(1).max(200),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  lock: VaultLockStateSchema,
});
export type VaultCredentialMetadata = z.infer<typeof VaultCredentialMetadataSchema>;

export const VaultCredentialListResponseSchema = z.object({
  count: z.number().int().nonnegative(),
  credentials: z.array(VaultCredentialMetadataSchema),
});
export type VaultCredentialListResponse = z.infer<
  typeof VaultCredentialListResponseSchema
>;

export type VaultCredentialsFetchResult =
  | { configured: true; credentials: VaultCredentialMetadata[] }
  | { configured: false; credentials: [] };

export interface VaultProviderPreset {
  readonly value: string;
  readonly label: string;
  readonly allowedHosts: readonly string[];
  readonly defaultHosts: string;
  readonly operations: readonly string[];
  readonly defaultOps: string;
}

/**
 * Code-pinned provider presets aligned with `@cotejo/adapters` live adapter manifests
 * (`BANCO_CHILE_MANIFEST` and `SII_PULL_MANIFEST`).
 */
export const VAULT_PROVIDER_PRESETS: readonly VaultProviderPreset[] = [
  {
    value: 'banco_chile',
    label: 'Banco de Chile (bank_feed)',
    allowedHosts: ['api.bancochile.cl', 'sandbox.api.bancochile.cl'],
    defaultHosts: 'api.bancochile.cl, sandbox.api.bancochile.cl',
    operations: ['bank:pull_movements'],
    defaultOps: 'bank:pull_movements',
  },
  {
    value: 'sii_rcv_pull',
    label: 'SII RCV Pull (sii_rcv · experimental / fixture_only)',
    allowedHosts: ['www.sii.cl', 'www4.sii.cl', 'palena.sii.cl', 'maulin.sii.cl'],
    defaultHosts: 'www.sii.cl, www4.sii.cl, palena.sii.cl, maulin.sii.cl',
    operations: ['sii:pull_rcv'],
    defaultOps: 'sii:pull_rcv',
  },
] as const;

export function parseCommaSeparatedList(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,\n]/)) {
    const trimmed = part.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

export function describeVaultError(code: string): string {
  switch (code) {
    case 'VAULT_NOT_CONFIGURED':
      return 'La Bóveda de Credenciales no está configurada en este servidor (modo fail-closed 503).';
    case 'VAULT_STALE_WIDEN_CAS':
      return 'Conflicto de secuencia (CAS): la credencial cambió (ej. estrechamiento intermedio o secuencia distinta) y la ampliación pendiente quedó invalidada.';
    case 'VAULT_CREDENTIAL_REVOKED':
      return 'La credencial fue revocada de forma terminal e irreversible; cree una nueva credencial si requiere rotar acceso.';
    case 'VAULT_INVALID_NARROW_POLICY':
      return 'Estrechamiento rechazado: la nueva política debe ser un subconjunto estricto de los hosts, operaciones y expiración vigentes.';
    case 'VAULT_HOST_EXCEEDS_MANIFEST':
      return 'Host rechazado: ningún host puede exceder el manifiesto de dominio fijado en código para el proveedor.';
    case 'VAULT_NO_PENDING_WIDEN':
      return 'No existe una solicitud de ampliación pendiente para confirmar.';
    case 'FORBIDDEN_ROLE':
      return 'Rol insuficiente: confirmar ampliaciones requiere owner/admin; crear/solicitar/revocar requiere owner/admin/cfo.';
    default:
      return code;
  }
}

export async function fetchServerHealth(): Promise<ServerHealthResponse | null> {
  const res = await fetch('/api/health', { credentials: 'include' });
  if (!res.ok) return null;
  const json: unknown = await res.json().catch(() => null);
  const parsed = ServerHealthResponseSchema.safeParse(json);
  return parsed.success ? parsed.data : null;
}

export async function fetchVaultCredentials(): Promise<VaultCredentialsFetchResult> {
  const res = await fetch('/api/vault/credentials', domainGetInit());
  if (res.status === 503) {
    const payload = (await res.json().catch(() => null)) as { error?: string } | null;
    if (!payload?.error || payload.error === 'VAULT_NOT_CONFIGURED') {
      return { configured: false, credentials: [] };
    }
  }
  if (!res.ok) {
    throw await parseApiError(res, 'Vault credentials fetch failed');
  }
  const parsed = VaultCredentialListResponseSchema.parse(await res.json());
  return { configured: true, credentials: parsed.credentials };
}

export async function createVaultCredential(input: {
  provider: string;
  label: string;
  secretPayload: string | Record<string, string>;
  policy: VaultLockPolicy;
}): Promise<VaultCredentialMetadata> {
  const res = await fetch('/api/vault/credentials', domainPostInit(input));
  if (!res.ok) {
    throw await parseApiError(res, 'Vault credential creation failed');
  }
  return VaultCredentialMetadataSchema.parse(await res.json());
}

export async function narrowVaultCredential(
  credentialId: string,
  input: { policy: VaultLockPolicy; reason?: string },
): Promise<VaultCredentialMetadata> {
  const res = await fetch(
    `/api/vault/credentials/${encodeURIComponent(credentialId)}/narrow`,
    domainPostInit(input),
  );
  if (!res.ok) {
    throw await parseApiError(res, 'Vault credential narrow failed');
  }
  return VaultCredentialMetadataSchema.parse(await res.json());
}

export async function requestVaultWiden(
  credentialId: string,
  input: { proposedPolicy: VaultLockPolicy; reason: string },
): Promise<VaultCredentialMetadata> {
  const res = await fetch(
    `/api/vault/credentials/${encodeURIComponent(credentialId)}/widen-request`,
    domainPostInit(input),
  );
  if (!res.ok) {
    throw await parseApiError(res, 'Vault widen request failed');
  }
  return VaultCredentialMetadataSchema.parse(await res.json());
}

export async function confirmVaultWiden(
  credentialId: string,
  input: { baseSeq: number; reason?: string },
): Promise<VaultCredentialMetadata> {
  const res = await fetch(
    `/api/vault/credentials/${encodeURIComponent(credentialId)}/widen-confirm`,
    domainPostInit(input),
  );
  if (!res.ok) {
    throw await parseApiError(res, 'Vault widen confirmation failed');
  }
  return VaultCredentialMetadataSchema.parse(await res.json());
}

export async function revokeVaultCredential(
  credentialId: string,
  reason: string,
): Promise<VaultCredentialMetadata> {
  const res = await fetch(
    `/api/vault/credentials/${encodeURIComponent(credentialId)}/revoke`,
    domainPostInit({ reason }),
  );
  if (!res.ok) {
    throw await parseApiError(res, 'Vault credential revocation failed');
  }
  return VaultCredentialMetadataSchema.parse(await res.json());
}
