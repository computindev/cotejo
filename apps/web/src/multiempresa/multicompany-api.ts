import { z } from 'zod';
import { getActiveEntityGuardHeaders, parseApiError } from '../api';

export const MulticompanySortModeSchema = z.enum(['urgency', 'responsible', 'validity']);
export type MulticompanySortMode = z.infer<typeof MulticompanySortModeSchema>;

export const PortfolioEntitySchema = z.object({
  tenantId: z.string(),
  tenantName: z.string(),
  legalEntityId: z.string(),
  legalName: z.string(),
  entityRut: z.string().nullable(),
  isActive: z.boolean(),
  role: z.string(),
  capabilities: z.array(z.string()),
  allowedMobileFields: z.array(z.string()),
  firmId: z.string().nullable(),
  firmName: z.string().nullable(),
  invitationValidUntil: z.string().nullable(),
  lastSyncAt: z.string().nullable(),
  deviceState: z.enum(['online', 'device_offline', 'connector_off_files_only']),
  isStale: z.boolean(),
  pendingCount: z.number(),
  criticalCount: z.number(),
});
export type PortfolioEntity = z.infer<typeof PortfolioEntitySchema>;

export const PortfolioResponseSchema = z.object({
  activeScope: z.object({ tenantId: z.string(), legalEntityId: z.string() }),
  count: z.number(),
  entities: z.array(PortfolioEntitySchema),
});
export type PortfolioResponse = z.infer<typeof PortfolioResponseSchema>;

export const MobileSourceCoverageSchema = z.object({
  source: z.enum(['sii_rcv', 'sii_rpetc', 'bank_feed']),
  status: z.enum(['complete', 'partial', 'missing', 'expired']),
  lastCutoffAt: z.string().nullable(),
  validUntil: z.string().nullable(),
  fresh: z.boolean(),
});

export const AuthorizedMobilePendingItemSchema = z.object({
  itemRef: z.string(),
  obligationId: z.string().nullable(),
  folio: z.string().nullable(),
  supplierName: z.string().nullable(),
  supplierRut: z.string().nullable(),
  amountClp: z.number().nullable(),
  urgency: z.enum(['critical', 'high', 'medium', 'low']),
  responsibleRole: z.string(),
  statusCode: z.string(),
  statusLabel: z.string(),
  light: z.enum(['verde', 'amarillo', 'rojo', 'gris']),
  validUntil: z.string().nullable(),
  isExpired: z.boolean(),
  isStale: z.boolean(),
  nextStep: z.string(),
  redactedFields: z.array(z.string()),
  confirmationCircuit: z.object({
    canConfirm: z.boolean(),
    requiresLocalStepUp: z.literal(true),
    requiredRevisionId: z.string().nullable(),
    previewEndpoint: z.literal('/api/approvals/preview'),
    confirmationEndpoint: z.literal('/api/approvals/confirm'),
    stepUpEndpoint: z.literal('/api/approvals/step-up'),
    blockedReason: z.string().nullable(),
  }),
});
export type AuthorizedMobilePendingItem = z.infer<typeof AuthorizedMobilePendingItemSchema>;

export const AuthorizedMobileSummarySchema = z.object({
  schemaVersion: z.literal('cotejo.multicompany_mobile_summary.v1'),
  evaluatedAt: z.string(),
  sortMode: MulticompanySortModeSchema,
  entityScope: z.object({
    tenantId: z.string(),
    legalEntityId: z.string(),
    legalName: z.string(),
    entityRut: z.string(),
    activeRole: z.string(),
    capabilities: z.array(z.string()),
    allowedMobileFields: z.array(z.string()),
    firmId: z.string().nullable(),
    firmName: z.string().nullable(),
  }),
  syncStatus: z.object({
    lastSyncAt: z.string().nullable(),
    deviceState: z.enum(['online', 'device_offline', 'connector_off_files_only']),
    deviceOfflineWarning: z.string().nullable(),
    isStale: z.boolean(),
    staleReasonCodes: z.array(z.string()),
    coverage: z.array(MobileSourceCoverageSchema),
  }),
  changesSinceLastReview: z.object({
    hasChanges: z.boolean(),
    previousRevisionId: z.string().nullable(),
    currentRevisionId: z.string(),
    changedCount: z.number().nullable(),
    summaryEs: z.string(),
  }),
  totals: z.object({
    amountsRedacted: z.boolean(),
    totalPendingCount: z.number(),
    criticalCount: z.number(),
    blockedClp: z.number().nullable(),
    uncertainClp: z.number().nullable(),
    verifiedReadyClp: z.number().nullable(),
  }),
  pagination: z.object({
    limit: z.number(),
    offset: z.number(),
    totalPendingCount: z.number(),
    returnedCount: z.number(),
    hasMore: z.boolean(),
  }),
  items: z.array(AuthorizedMobilePendingItemSchema),
});
export type AuthorizedMobileSummary = z.infer<typeof AuthorizedMobileSummarySchema>;

export const RoutineTemplateSchema = z.object({
  id: z.string(),
  templateKey: z.string(),
  version: z.number(),
  name: z.string(),
  description: z.string(),
  scheduleCadence: z.enum(['daily', 'weekly', 'monthly', 'manual']),
  requiredSources: z.array(z.string()),
  replicatedFromTemplateKey: z.string().nullable(),
  createdByActorId: z.string(),
  recordedAt: z.string(),
});
export type RoutineTemplate = z.infer<typeof RoutineTemplateSchema>;

export const RoutineTemplatesResponseSchema = z.object({
  count: z.number(),
  templates: z.array(RoutineTemplateSchema),
});

export const ReplicateTemplateResponseSchema = z.object({
  template: RoutineTemplateSchema,
  copiedDossiers: z.literal(0),
  copiedCredentials: z.literal(0),
  copiedPermissions: z.literal(0),
});
export type ReplicateTemplateResponse = z.infer<typeof ReplicateTemplateResponseSchema>;

export const ExternalNoticeSchema = z.object({
  schemaVersion: z.literal('cotejo.external_notice.v1'),
  noticeId: z.string(),
  correlationId: z.string(),
  eventCategory: z.string(),
  urgency: z.string(),
  createdAt: z.string(),
  authenticatedEntryUrl: z.string(),
  requiresAuthentication: z.literal(true),
  containsAuthorityToken: z.literal(false),
  messageEs: z.string(),
});
export type ExternalNotice = z.infer<typeof ExternalNoticeSchema>;

export const EntityInvitationSchema = z.object({
  id: z.string(),
  firmId: z.string(),
  firmName: z.string(),
  entityRut: z.string(),
  inviteeUserId: z.string(),
  inviteeEmail: z.string(),
  role: z.string(),
  capabilities: z.array(z.string()),
  allowedMobileFields: z.array(z.string()),
  status: z.enum(['active', 'revoked', 'removed', 'expired']),
  validFrom: z.string(),
  validUntil: z.string(),
  recordedAt: z.string(),
});
export type EntityInvitation = z.infer<typeof EntityInvitationSchema>;

export const EntityInvitationEventSchema = z.object({
  id: z.string(),
  eventSeq: z.number(),
  invitationId: z.string(),
  eventType: z.string(),
  reasonCode: z.string(),
  actorId: z.string(),
  recordedAt: z.string(),
});

export const InvitationsResponseSchema = z.object({
  count: z.number(),
  invitations: z.array(EntityInvitationSchema),
  auditTrail: z.array(EntityInvitationEventSchema),
});
export type InvitationsResponse = z.infer<typeof InvitationsResponseSchema>;

async function getJson<S extends z.ZodTypeAny>(path: string, schema: S): Promise<z.infer<S>> {
  const res = await fetch(path, {
    credentials: 'include',
    headers: getActiveEntityGuardHeaders(),
  });
  if (!res.ok) throw await parseApiError(res, 'Request failed');
  return schema.parse(await res.json());
}

async function postJson<S extends z.ZodTypeAny>(
  path: string,
  body: unknown,
  schema: S,
): Promise<z.infer<S>> {
  const res = await fetch(path, {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json', ...getActiveEntityGuardHeaders() },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw await parseApiError(res, 'Request failed');
  return schema.parse(await res.json());
}

export function fetchMulticompanyPortfolio(): Promise<PortfolioResponse> {
  return getJson('/api/multicompany/portfolio', PortfolioResponseSchema);
}

export function fetchMobileSummary(
  sort: MulticompanySortMode,
  options?: {
    previousRevisionId?: string | null;
    limit?: number;
    offset?: number;
  },
): Promise<AuthorizedMobileSummary> {
  const params = new URLSearchParams({ sort });
  if (options?.previousRevisionId) params.set('previousRevisionId', options.previousRevisionId);
  if (options?.limit !== undefined) params.set('limit', String(options.limit));
  if (options?.offset !== undefined) params.set('offset', String(options.offset));
  return getJson(`/api/multicompany/mobile-summary?${params.toString()}`, AuthorizedMobileSummarySchema);
}

export function fetchRoutineTemplates() {
  return getJson('/api/multicompany/templates', RoutineTemplatesResponseSchema);
}

export function createRoutineTemplateApi(input: {
  templateKey: string;
  name: string;
  description: string;
  scheduleCadence: 'daily' | 'weekly' | 'monthly' | 'manual';
  requiredSources: Array<'sii_rcv' | 'sii_rpetc' | 'bank_feed'>;
}) {
  return postJson(
    '/api/multicompany/templates',
    { ...input, ruleSpecs: [] },
    z.object({ template: RoutineTemplateSchema }),
  );
}

export function replicateRoutineTemplateApi(input: {
  templateKey: string;
  targetTenantId: string;
  targetLegalEntityId: string;
}): Promise<ReplicateTemplateResponse> {
  return postJson(
    `/api/multicompany/templates/${encodeURIComponent(input.templateKey)}/replicate`,
    {
      targetTenantId: input.targetTenantId,
      targetLegalEntityId: input.targetLegalEntityId,
    },
    ReplicateTemplateResponseSchema,
  );
}

export function previewExternalNoticeApi(input: {
  eventCategory: 'pending_review' | 'evidence_expired' | 'late_change_detected' | 'sync_offline';
  urgency: 'critical' | 'high' | 'medium' | 'low';
}) {
  return postJson(
    '/api/multicompany/external-notices/preview',
    input,
    z.object({ notice: ExternalNoticeSchema }),
  );
}

export function fetchEntityInvitations(): Promise<InvitationsResponse> {
  return getJson('/api/multicompany/invitations', InvitationsResponseSchema);
}

export function revokeEntityInvitationApi(input: {
  invitationId: string;
  reasonCode: string;
  mode?: 'revoked' | 'removed';
}) {
  return postJson(
    `/api/multicompany/invitations/${encodeURIComponent(input.invitationId)}/revoke`,
    { reasonCode: input.reasonCode, mode: input.mode ?? 'revoked' },
    z.object({
      invitation: EntityInvitationSchema,
      membershipRemoved: z.boolean(),
      externalNotice: ExternalNoticeSchema,
    }),
  );
}

export const ApprovalSnapshotCompanySchema = z.object({
  tenantId: z.string(),
  legalEntityId: z.string(),
  legalName: z.string(),
  entityRut: z.string(),
});

export const ApprovalSnapshotDocumentSchema = z.object({
  obligationId: z.string(),
  issuerRut: z.string(),
  folio: z.string(),
  documentType: z.string(),
  grossAmountClp: z.number(),
  creditNoteDeductionClp: z.number(),
  netPayableClp: z.number(),
  expectedAssessmentId: z.string().nullable(),
});

export const ApprovalSnapshotPayeeSchema = z.object({
  payeeId: z.string(),
  issuerRut: z.string(),
  legalName: z.string(),
  provenanceSource: z.string(),
  provenanceRef: z.string(),
});

export const ApprovalSnapshotAccountSchema = z.object({
  accountId: z.string(),
  accountSeq: z.number(),
  bankCode: z.string(),
  accountType: z.enum(['checking', 'sight', 'savings']),
  accountLast4: z.string().regex(/^[0-9]{4}$/),
  accountFingerprintSha256: z.string(),
  currency: z.literal('CLP'),
  status: z.enum(['pending_verification', 'verified', 'revoked', 'superseded']),
  provenanceSource: z.string(),
  provenanceRef: z.string(),
  proposedByActorId: z.string(),
  verificationChannel: z.string().nullable(),
  verificationRef: z.string().nullable(),
  verifiedByActorId: z.string().nullable(),
  verifiedValidUntil: z.string().nullable(),
});
export type ApprovalSnapshotAccount = z.infer<typeof ApprovalSnapshotAccountSchema>;

export const ApprovalSnapshotEvidenceSchema = z.object({
  cessionAssessmentId: z.string().nullable(),
  cessionResult: z.string().nullable(),
  cessionReasonCode: z.string().nullable(),
  cessionCleanValidUntil: z.string().nullable(),
  evidenceDigestSha256: z.string(),
});

export const ApprovalRevisionSnapshotSchema = z.object({
  company: ApprovalSnapshotCompanySchema,
  documents: z.array(ApprovalSnapshotDocumentSchema).min(1),
  currency: z.literal('CLP'),
  totalNetAmountClp: z.number(),
  payee: ApprovalSnapshotPayeeSchema.nullable(),
  destinationAccount: ApprovalSnapshotAccountSchema.nullable(),
  evidence: ApprovalSnapshotEvidenceSchema,
  validUntil: z.string().nullable(),
});
export type ApprovalRevisionSnapshot = z.infer<typeof ApprovalRevisionSnapshotSchema>;

export const ApprovalPreviewResponseSchema = z.object({
  binding: z.literal(false),
  canConfirm: z.boolean(),
  approvable: z.boolean(),
  revisionId: z.string(),
  evaluatedAt: z.string(),
  blockers: z.array(z.string()),
  snapshot: ApprovalRevisionSnapshotSchema,
});
export type ApprovalPreviewResponse = z.infer<typeof ApprovalPreviewResponseSchema>;

export const StepUpChallengeResponseSchema = z.object({
  challengeId: z.string(),
  actorId: z.string(),
  revisionId: z.string(),
  authMethod: z.string(),
  authenticatedAt: z.string(),
  expiresAt: z.string(),
});
export type StepUpChallengeResponse = z.infer<typeof StepUpChallengeResponseSchema>;

export const ApprovalConfirmResponseSchema = z.object({
  id: z.string(),
  decisionId: z.string(),
  obligationId: z.string(),
  expectedAssessmentId: z.string(),
  revisionId: z.string(),
  currency: z.literal('CLP'),
  netAmountClp: z.number(),
  payeeId: z.string(),
  accountId: z.string(),
  stepUpChallengeId: z.string(),
  stepUpAuthMethod: z.string(),
  actorId: z.string(),
  actorRole: z.string(),
  status: z.string(),
  validUntil: z.string(),
  recordedAt: z.string(),
  snapshot: ApprovalRevisionSnapshotSchema,
});
export type ApprovalConfirmResponse = z.infer<typeof ApprovalConfirmResponseSchema>;

export function previewLocalApprovalApi(input: {
  obligationId: string;
}): Promise<ApprovalPreviewResponse> {
  return postJson(
    '/api/approvals/preview',
    { obligationId: input.obligationId },
    ApprovalPreviewResponseSchema,
  );
}

export function issueLocalStepUpApi(input: {
  revisionId: string;
  reauthProof: string;
  ttlSeconds?: number;
}): Promise<StepUpChallengeResponse> {
  return postJson(
    '/api/approvals/step-up',
    {
      revisionId: input.revisionId,
      authMethod: 'reauth_password',
      reauthProof: input.reauthProof,
      ...(input.ttlSeconds !== undefined ? { ttlSeconds: input.ttlSeconds } : {}),
    },
    StepUpChallengeResponseSchema,
  );
}

export function confirmLocalApprovalApi(input: {
  obligationId: string;
  expectedAssessmentId: string;
  expectedRevisionId: string;
  accountId?: string;
  stepUpChallengeId: string;
  idempotencyKey: string;
  rationale: string;
}): Promise<ApprovalConfirmResponse> {
  return postJson(
    '/api/approvals/confirm',
    {
      obligationId: input.obligationId,
      expectedAssessmentId: input.expectedAssessmentId,
      expectedRevisionId: input.expectedRevisionId,
      ...(input.accountId ? { accountId: input.accountId } : {}),
      stepUpChallengeId: input.stepUpChallengeId,
      idempotencyKey: input.idempotencyKey,
      rationale: input.rationale,
    },
    ApprovalConfirmResponseSchema,
  );
}
