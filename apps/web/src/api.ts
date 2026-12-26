import { z } from 'zod';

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

export const DraftVerifyResponseSchema = z.object({
  valid: z.literal(true),
  draft: z.object({
    obligationId: z.string(),
    expectedAssessmentId: z.string(),
    proposedAction: DecisionActionSchema,
    rationale: z.string(),
    agentLabel: z.string(),
    expiresAtEpochMs: z.number(),
  }),
});
export type DraftVerifyResponse = z.infer<typeof DraftVerifyResponseSchema>;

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

export const BlockedPaymentItemSchema = z.object({
  obligationId: z.string(),
  folio: z.string(),
  reason: z.string().min(1),
});
export type BlockedPaymentItem = z.infer<typeof BlockedPaymentItemSchema>;

export const PaymentBatchBlockedSchema = z.object({
  error: z.literal('PAYMENT_BATCH_BLOCKED'),
  blockedItems: z.array(BlockedPaymentItemSchema).min(1),
});
export type PaymentBatchBlocked = z.infer<typeof PaymentBatchBlockedSchema>;

export type PaymentBatchExportOutcome =
  | {
      ok: true;
      csv: string;
      filename: string;
      exportedCount: number;
      totalAmountClp: number;
    }
  | {
      ok: false;
      error: 'PAYMENT_BATCH_BLOCKED';
      blockedItems: BlockedPaymentItem[];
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
  activeScope: SessionActiveScopeSchema,
  memberships: z.array(SessionMembershipSchema),
});
export type SessionResponse = z.infer<typeof SessionResponseSchema>;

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
      return 'No se puede saltar desde shadow a enforce; la regla debe pasar primero por propose.';
    case 'INSUFFICIENT_SHADOW_MATCHES':
    case 'INSUFFICIENT_SHADOW_EVIDENCE_FOR_PROPOSE':
      return 'Evidencia insuficiente: se requiere al menos 1 coincidencia en shadow (shadowMatches ≥ 1) para promover a propose.';
    case 'INSUFFICIENT_SHADOW_EVIDENCE_FOR_ENFORCE':
      return 'Evidencia insuficiente: se requieren al menos 2 coincidencias (shadowMatches ≥ 2) sin conflictos para promover a enforce.';
    case 'SHADOW_CONFLICTS_PRESENT':
    case 'SHADOW_CONFLICTS_BLOCK_ENFORCE':
      return 'Existen conflictos registrados (shadowConflicts > 0); resuelva o cree una nueva regla antes de promover.';
    case 'ARCHIVED_RULE_IS_TERMINAL':
      return 'Las reglas archivadas son terminales e inmutables; no admiten nuevas transiciones ni eventos.';
    case 'POLICY_ALREADY_EXISTS':
      return 'Ya existe una regla con ese ruleKey en esta entidad legal.';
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

async function parseApiError(res: Response, fallback: string): Promise<ApiError> {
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

export async function fetchQueue(filter: 'exceptions' | 'all'): Promise<QueueItem[]> {
  const qs = filter === 'exceptions' ? '?results=exception,missing_evidence' : '';
  const res = await fetch(`/api/queue${qs}`, { credentials: 'include' });
  if (!res.ok) throw await parseApiError(res, 'Queue fetch failed');
  const parsed = QueueResponseSchema.parse(await res.json());
  return parsed.items;
}

export async function verifyDraft(token: string): Promise<DraftVerifyResponse> {
  const res = await fetch(`/api/drafts/verify?token=${encodeURIComponent(token)}`, {
    credentials: 'include',
  });
  if (!res.ok) throw await parseApiError(res, 'Draft verification failed');
  return DraftVerifyResponseSchema.parse(await res.json());
}

export async function submitHumanDecision(input: {
  obligationId: string;
  expectedAssessmentId: string;
  action: DecisionAction;
  rationale: string;
}) {
  const idempotencyKey = `ui-${input.obligationId}-${input.expectedAssessmentId}-${input.action}-${Date.now()}`;
  const res = await fetch('/api/decisions', {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...input, idempotencyKey }),
  });
  if (!res.ok) {
    throw await parseApiError(res, 'Decision failed');
  }
  return res.json();
}

export async function ingestRcv(input: {
  csv: string;
  source?: string;
}): Promise<IngestRcvResponse> {
  const res = await fetch('/api/ingest/rcv', {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      csv: input.csv,
      source: input.source?.trim() || 'sii_rcv_csv',
    }),
  });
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
}): Promise<IngestRpetcResponse> {
  const res = await fetch('/api/ingest/rpetc', {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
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
  const res = await fetch(url, { credentials: 'include' });
  if (!res.ok) {
    throw await parseApiError(res, 'Audit pack fetch failed');
  }
  return AuditPackSchema.parse(await res.json());
}

export async function exportPaymentBatch(
  obligationIds: string[],
): Promise<PaymentBatchExportOutcome> {
  const res = await fetch('/api/export/payment-batch', {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ obligationIds }),
  });

  if (res.status === 409) {
    const blocked = PaymentBatchBlockedSchema.parse(await res.json());
    return {
      ok: false,
      error: blocked.error,
      blockedItems: blocked.blockedItems,
    };
  }

  if (!res.ok) {
    throw await parseApiError(res, 'Payment batch export failed');
  }

  const csv = await res.text();
  const exportedCount = Number(res.headers.get('x-cotejo-exported-count') ?? obligationIds.length);
  const totalAmountClp = Number(res.headers.get('x-cotejo-total-clp') ?? 0);

  return {
    ok: true,
    csv,
    filename: 'cotejo-nomina-pagos.csv',
    exportedCount: Number.isFinite(exportedCount) ? exportedCount : obligationIds.length,
    totalAmountClp: Number.isFinite(totalAmountClp) ? totalAmountClp : 0,
  };
}

export async function fetchPolicies(includeArchived = true): Promise<PolicyRule[]> {
  const qs = `?includeArchived=${includeArchived ? 'true' : 'false'}`;
  const res = await fetch(`/api/policies${qs}`, { credentials: 'include' });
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
  const res = await fetch('/api/policies', {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
  if (!res.ok) {
    throw await parseApiError(res, 'Policy creation failed');
  }
  return PolicyRuleSchema.parse(await res.json());
}

export async function recordPolicyShadowOutcome(
  ruleKey: string,
  matched: boolean,
): Promise<PolicyRule> {
  const res = await fetch(`/api/policies/${encodeURIComponent(ruleKey)}/shadow-outcome`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ matched }),
  });
  if (!res.ok) {
    throw await parseApiError(res, 'Policy shadow outcome failed');
  }
  return PolicyRuleSchema.parse(await res.json());
}

export async function transitionPolicyMode(
  ruleKey: string,
  targetMode: PolicyRuleMode,
): Promise<PolicyTransitionResponse> {
  const res = await fetch(`/api/policies/${encodeURIComponent(ruleKey)}/transition`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ targetMode }),
  });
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
