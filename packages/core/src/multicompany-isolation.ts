import { z } from 'zod';
import { RuleDefinitionSchema, type RuleDefinition } from './policy-engine.js';
import {
  checkCanaryLeakage,
  type CanaryCheckResult,
} from './privacy-outputs.js';
import { normalizeCanonicalRutForComparison } from './scoped-permissions.js';

/**
 * Pure domain contracts for Issue #22:
 * Multi-company inbox & mobile summary strict isolation by RUT.
 *
 * HARD INVARIANTS:
 * - Pure TypeScript + Zod only: ZERO DB, ZERO HTTP, ZERO `Date.now()` / `new Date()`.
 * - Strict separation of roles/capabilities: read, contribute_documents, review, approve.
 * - Template replication copies ONLY declarative definitions: ZERO dossiers, credentials,
 *   permissions, RUTs, folios, or amounts.
 * - External notices NEVER leak amounts, RUTs, beneficiaries, folios, or reusable
 *   authority tokens; they point strictly to the authenticated session entry URL.
 * - Mobile summary is strictly single-RUT, enforces field-level authorization,
 *   surfaces lastSyncAt / coverage / device_offline / stale status / changes since last review,
 *   and requires the local exact-version confirmation circuit (#12) to approve.
 */

export const MULTICOMPANY_SCHEMA_VERSION = 'cotejo.multicompany_mobile_summary.v1' as const;
export const EXTERNAL_NOTICE_SCHEMA_VERSION = 'cotejo.external_notice.v1' as const;
export const ROUTINE_TEMPLATE_SCHEMA_VERSION = 'cotejo.routine_template.v1' as const;

export const EntityAccessCapabilitySchema = z.enum([
  'read',
  'contribute_documents',
  'review',
  'approve',
]);
export type EntityAccessCapability = z.infer<typeof EntityAccessCapabilitySchema>;

export const EntityInvitationRoleSchema = z.enum([
  'viewer',
  'document_contributor',
  'analyst',
  'controller',
  'cfo',
  'admin',
  'owner',
]);
export type EntityInvitationRole = z.infer<typeof EntityInvitationRoleSchema>;

export const ROLE_DEFAULT_CAPABILITIES: Readonly<
  Record<EntityInvitationRole, readonly EntityAccessCapability[]>
> = Object.freeze({
  viewer: ['read'],
  document_contributor: ['read', 'contribute_documents'],
  analyst: ['read', 'review'],
  controller: ['read', 'contribute_documents', 'review', 'approve'],
  cfo: ['read', 'contribute_documents', 'review', 'approve'],
  admin: ['read', 'contribute_documents', 'review', 'approve'],
  owner: ['read', 'contribute_documents', 'review', 'approve'],
});

export function capabilitiesForRole(
  role: EntityInvitationRole,
): readonly EntityAccessCapability[] {
  return ROLE_DEFAULT_CAPABILITIES[role];
}

export function roleHasCapability(
  role: string | undefined,
  capability: EntityAccessCapability,
): boolean {
  const parsed = EntityInvitationRoleSchema.safeParse(role);
  if (!parsed.success) return false;
  return ROLE_DEFAULT_CAPABILITIES[parsed.data].includes(capability);
}

export const MobileAuthorizedFieldSchema = z.enum([
  'status',
  'urgency',
  'responsible',
  'validity',
  'coverage',
  'last_sync',
  'amounts',
  'supplier_name',
  'folio',
]);
export type MobileAuthorizedField = z.infer<typeof MobileAuthorizedFieldSchema>;

export const DEFAULT_MINIMAL_MOBILE_FIELDS: readonly MobileAuthorizedField[] = Object.freeze([
  'status',
  'urgency',
  'responsible',
  'validity',
  'coverage',
  'last_sync',
]);

export const FULL_AUTHORIZED_MOBILE_FIELDS: readonly MobileAuthorizedField[] = Object.freeze([
  'status',
  'urgency',
  'responsible',
  'validity',
  'coverage',
  'last_sync',
  'amounts',
  'supplier_name',
  'folio',
]);

export const EntityInvitationStatusSchema = z.enum([
  'active',
  'revoked',
  'removed',
  'expired',
]);
export type EntityInvitationStatus = z.infer<typeof EntityInvitationStatusSchema>;

export const EntityInvitationStateSchema = z
  .object({
    id: z.string().uuid(),
    firmId: z.string().min(1).max(128),
    firmName: z.string().min(1).max(200),
    tenantId: z.string().uuid(),
    legalEntityId: z.string().uuid(),
    /** Server-authoritative entity RUT resolved from `tax_identifiers`. */
    entityRut: z.string().min(3).max(20),
    inviteeUserId: z.string().min(1).max(128),
    inviteeEmail: z.string().email().max(255),
    role: EntityInvitationRoleSchema,
    capabilities: z.array(EntityAccessCapabilitySchema).min(1),
    allowedMobileFields: z.array(MobileAuthorizedFieldSchema).min(1),
    status: EntityInvitationStatusSchema,
    validFrom: z.date(),
    validUntil: z.date(),
    recordedAt: z.date(),
  })
  .strict();
export type EntityInvitationState = z.infer<typeof EntityInvitationStateSchema>;

export const EntityInvitationAccessRequestSchema = z
  .object({
    tenantId: z.string().uuid(),
    legalEntityId: z.string().uuid(),
    authoritativeEntityRut: z.string().min(3).max(20),
    claimedEntityRut: z.string().min(3).max(20).optional(),
    userId: z.string().min(1).max(128),
    requiredCapability: EntityAccessCapabilitySchema,
  })
  .strict();
export type EntityInvitationAccessRequest = z.infer<typeof EntityInvitationAccessRequestSchema>;

export const EntityInvitationBlockerSchema = z.enum([
  'INVALID_INPUT',
  'TENANT_MISMATCH',
  'LEGAL_ENTITY_MISMATCH',
  'ENTITY_RUT_MISMATCH',
  'CLIENT_RUT_UNTRUSTED_MISMATCH',
  'USER_MISMATCH',
  'INVITATION_REVOKED',
  'INVITATION_REMOVED',
  'INVITATION_NOT_YET_VALID',
  'INVITATION_EXPIRED',
  'CAPABILITY_NOT_GRANTED',
  'ROLE_CAPABILITY_ESCALATION_FORBIDDEN',
]);
export type EntityInvitationBlocker = z.infer<typeof EntityInvitationBlockerSchema>;

export interface EntityInvitationEvaluation {
  readonly allowed: boolean;
  readonly blockers: readonly EntityInvitationBlocker[];
  readonly effectiveCapabilities: readonly EntityAccessCapability[];
  readonly allowedMobileFields: readonly MobileAuthorizedField[];
}

/**
 * Pure, deterministic evaluator for per-company invitations.
 * Ensures:
 * - Strict isolation by (tenantId, legalEntityId, authoritativeEntityRut, userId).
 * - Revoked / removed / expired invitations immediately deny access.
 * - Granted capabilities can never exceed the ceiling allowed by the assigned role.
 */
export function evaluateEntityInvitationAccess(
  rawInvitation: unknown,
  rawRequest: unknown,
  evaluatedAt: Date,
): EntityInvitationEvaluation {
  const parsedInv = EntityInvitationStateSchema.safeParse(rawInvitation);
  const parsedReq = EntityInvitationAccessRequestSchema.safeParse(rawRequest);
  const validInstant = evaluatedAt instanceof Date && !Number.isNaN(evaluatedAt.getTime());

  if (!parsedInv.success || !parsedReq.success || !validInstant) {
    return {
      allowed: false,
      blockers: ['INVALID_INPUT'],
      effectiveCapabilities: [],
      allowedMobileFields: [],
    };
  }

  const inv = parsedInv.data;
  const req = parsedReq.data;
  const blockers = new Set<EntityInvitationBlocker>();

  if (inv.tenantId !== req.tenantId) blockers.add('TENANT_MISMATCH');
  if (inv.legalEntityId !== req.legalEntityId) blockers.add('LEGAL_ENTITY_MISMATCH');

  const invRut = normalizeCanonicalRutForComparison(inv.entityRut);
  const authRut = normalizeCanonicalRutForComparison(req.authoritativeEntityRut);
  if (invRut !== authRut) blockers.add('ENTITY_RUT_MISMATCH');

  if (req.claimedEntityRut !== undefined) {
    const claimedRut = normalizeCanonicalRutForComparison(req.claimedEntityRut);
    if (claimedRut !== authRut) blockers.add('CLIENT_RUT_UNTRUSTED_MISMATCH');
  }

  if (inv.inviteeUserId !== req.userId) blockers.add('USER_MISMATCH');

  if (inv.status === 'revoked') blockers.add('INVITATION_REVOKED');
  if (inv.status === 'removed') blockers.add('INVITATION_REMOVED');
  if (inv.status === 'expired') blockers.add('INVITATION_EXPIRED');

  if (inv.validUntil.getTime() <= inv.validFrom.getTime()) {
    blockers.add('INVALID_INPUT');
  }
  if (evaluatedAt.getTime() < inv.validFrom.getTime()) {
    blockers.add('INVITATION_NOT_YET_VALID');
  }
  if (evaluatedAt.getTime() >= inv.validUntil.getTime()) {
    blockers.add('INVITATION_EXPIRED');
  }

  const roleCeiling = new Set<EntityAccessCapability>(ROLE_DEFAULT_CAPABILITIES[inv.role]);
  for (const cap of inv.capabilities) {
    if (!roleCeiling.has(cap)) {
      blockers.add('ROLE_CAPABILITY_ESCALATION_FORBIDDEN');
    }
  }

  const effectiveCapabilities = inv.capabilities.filter((cap) => roleCeiling.has(cap));
  if (!effectiveCapabilities.includes(req.requiredCapability)) {
    blockers.add('CAPABILITY_NOT_GRANTED');
  }

  return {
    allowed: blockers.size === 0,
    blockers: [...blockers],
    effectiveCapabilities: blockers.size === 0 ? effectiveCapabilities : [],
    allowedMobileFields: blockers.size === 0 ? [...inv.allowedMobileFields] : [],
  };
}

// ---------------------------------------------------------------------------
// 2. Declarative Routine Template Replication (Definitions ONLY, ZERO Data)
// ---------------------------------------------------------------------------

export const TemplateCadenceSchema = z.enum(['daily', 'weekly', 'monthly', 'manual']);
export type TemplateCadence = z.infer<typeof TemplateCadenceSchema>;

export const TemplateRequiredSourceSchema = z.enum(['sii_rcv', 'sii_rpetc', 'bank_feed']);
export type TemplateRequiredSource = z.infer<typeof TemplateRequiredSourceSchema>;

export const TemplateRuleSpecSchema = z
  .object({
    ruleKey: z
      .string()
      .min(2)
      .max(120)
      .regex(/^[a-zA-Z0-9._:-]+$/),
    definition: RuleDefinitionSchema,
  })
  .strict();
export type TemplateRuleSpec = z.infer<typeof TemplateRuleSpecSchema>;

export const RoutineTemplateDefinitionSchema = z
  .object({
    schemaVersion: z.literal(ROUTINE_TEMPLATE_SCHEMA_VERSION).default(ROUTINE_TEMPLATE_SCHEMA_VERSION),
    templateKey: z
      .string()
      .min(2)
      .max(100)
      .regex(/^[a-z0-9][a-z0-9._-]{1,99}$/),
    name: z.string().trim().min(2).max(160),
    description: z.string().trim().min(2).max(600),
    scheduleCadence: TemplateCadenceSchema,
    requiredSources: z.array(TemplateRequiredSourceSchema).min(1),
    ruleSpecs: z.array(TemplateRuleSpecSchema).max(50),
  })
  .strict();
export type RoutineTemplateDefinition = z.infer<typeof RoutineTemplateDefinitionSchema>;

const FORBIDDEN_TEMPLATE_DATA_KEYS: ReadonlySet<string> = new Set([
  'tenantId',
  'tenant_id',
  'legalEntityId',
  'legal_entity_id',
  'entityRut',
  'entity_rut',
  'issuerRut',
  'issuer_rut',
  'matchIssuerRut',
  'supplierRut',
  'supplier_rut',
  'obligationId',
  'obligation_id',
  'obligations',
  'dossier',
  'dossiers',
  'credentials',
  'credential',
  'secret',
  'secrets',
  'password',
  'token',
  'apiKey',
  'api_key',
  'permissions',
  'invitations',
  'decisions',
  'assessments',
  'evidence',
  'snapshots',
  'bankAccount',
  'bank_account',
  'folio',
  'folios',
]);

const RUT_EMBEDDED_RE = /\b\d{1,2}\.?\d{3}\.?\d{3}-[0-9kK]\b/;
const EMAIL_EMBEDDED_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/;

function scanObjectForForbiddenTemplateData(
  value: unknown,
  pathPrefix: string,
  findings: string[],
): void {
  if (typeof value === 'string') {
    if (RUT_EMBEDDED_RE.test(value)) {
      findings.push(`${pathPrefix}:contains_rut`);
    }
    if (EMAIL_EMBEDDED_RE.test(value)) {
      findings.push(`${pathPrefix}:contains_email`);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) =>
      scanObjectForForbiddenTemplateData(item, `${pathPrefix}[${idx}]`, findings),
    );
    return;
  }
  if (value !== null && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_TEMPLATE_DATA_KEYS.has(key)) {
        findings.push(`${pathPrefix}.${key}:forbidden_data_key`);
        continue;
      }
      scanObjectForForbiddenTemplateData(
        child,
        pathPrefix ? `${pathPrefix}.${key}` : key,
        findings,
      );
    }
  }
}

export type CloneTemplateResult =
  | {
      readonly ok: true;
      readonly definition: RoutineTemplateDefinition;
      readonly copiedDossiers: 0;
      readonly copiedCredentials: 0;
      readonly copiedPermissions: 0;
    }
  | {
      readonly ok: false;
      readonly error: 'TEMPLATE_CONTAINS_ENTITY_DATA' | 'INVALID_TEMPLATE_DEFINITION';
      readonly findings: readonly string[];
    };

/**
 * Validates and clones ONLY declarative routine template definitions for replication
 * to a second RUT. Rejects ANY embedded entity data (RUTs, emails, supplier-specific
 * issuerRuts in rule conditions, credentials, permissions, dossiers, or unknown fields).
 */
export function cloneRoutineTemplateDefinition(rawInput: unknown): CloneTemplateResult {
  const findings: string[] = [];
  scanObjectForForbiddenTemplateData(rawInput, 'template', findings);
  if (findings.length > 0) {
    return {
      ok: false,
      error: 'TEMPLATE_CONTAINS_ENTITY_DATA',
      findings,
    };
  }

  const parsed = RoutineTemplateDefinitionSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      ok: false,
      error: 'INVALID_TEMPLATE_DEFINITION',
      findings: parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}:${i.message}`),
    };
  }

  // Also ensure rule definitions themselves do not pin a source entity's matchIssuerRut
  for (const spec of parsed.data.ruleSpecs) {
    const def: RuleDefinition = spec.definition;
    if (def.matchIssuerRut !== undefined) {
      return {
        ok: false,
        error: 'TEMPLATE_CONTAINS_ENTITY_DATA',
        findings: [`ruleSpecs.${spec.ruleKey}.matchIssuerRut:forbidden_data_key`],
      };
    }
  }

  const uniqueSources = Array.from(new Set(parsed.data.requiredSources)).sort();
  return {
    ok: true,
    definition: {
      schemaVersion: ROUTINE_TEMPLATE_SCHEMA_VERSION,
      templateKey: parsed.data.templateKey,
      name: parsed.data.name,
      description: parsed.data.description,
      scheduleCadence: parsed.data.scheduleCadence,
      requiredSources: uniqueSources,
      ruleSpecs: parsed.data.ruleSpecs.map((spec) => ({
        ruleKey: spec.ruleKey,
        definition: { ...spec.definition },
      })),
    },
    copiedDossiers: 0,
    copiedCredentials: 0,
    copiedPermissions: 0,
  };
}

// ---------------------------------------------------------------------------
// 3. Pending Item Ordering (Urgency, Responsible, Validity)
// ---------------------------------------------------------------------------

export const MulticompanySortModeSchema = z.enum(['urgency', 'responsible', 'validity']);
export type MulticompanySortMode = z.infer<typeof MulticompanySortModeSchema>;

export const DeviceConnectionStateSchema = z.enum([
  'online',
  'device_offline',
  'connector_off_files_only',
]);
export type DeviceConnectionState = z.infer<typeof DeviceConnectionStateSchema>;

export const MobileUrgencySchema = z.enum(['critical', 'high', 'medium', 'low']);
export type MobileUrgency = z.infer<typeof MobileUrgencySchema>;

const URGENCY_RANK: Readonly<Record<MobileUrgency, number>> = Object.freeze({
  critical: 1,
  high: 2,
  medium: 3,
  low: 4,
});

export const MobilePendingItemInputSchema = z
  .object({
    obligationId: z.string().uuid(),
    folio: z.string().min(1),
    supplierName: z.string().nullable(),
    supplierRut: z.string().min(1),
    amountClp: z.number().int().nonnegative(),
    urgency: MobileUrgencySchema,
    responsibleRole: z.string().min(1),
    statusCode: z.string().min(1),
    statusLabel: z.string().min(1),
    light: z.enum(['verde', 'amarillo', 'rojo', 'gris']),
    validUntil: z.string().nullable(),
    isExpired: z.boolean(),
    isStale: z.boolean(),
    nextStep: z.string().min(1),
    canConfirmInCurrentState: z.boolean(),
    confirmationBlockedReason: z.string().nullable(),
    /** Per-obligation approval revision from `loadApprovalPreview` (never whole-entity Semáforo revision). */
    approvalRevisionId: z.string().min(1).nullable().optional(),
  })
  .strict();
export type MobilePendingItemInput = z.infer<typeof MobilePendingItemInputSchema>;

export const AuthorizedMobilePendingItemSchema = z
  .object({
    itemRef: z.string().min(1),
    obligationId: z.string().uuid().nullable(),
    folio: z.string().nullable(),
    supplierName: z.string().nullable(),
    supplierRut: z.string().nullable(),
    amountClp: z.number().int().nonnegative().nullable(),
    urgency: MobileUrgencySchema,
    responsibleRole: z.string().min(1),
    statusCode: z.string().min(1),
    statusLabel: z.string().min(1),
    light: z.enum(['verde', 'amarillo', 'rojo', 'gris']),
    validUntil: z.string().nullable(),
    isExpired: z.boolean(),
    isStale: z.boolean(),
    nextStep: z.string().min(1),
    redactedFields: z.array(MobileAuthorizedFieldSchema),
    confirmationCircuit: z
      .object({
        canConfirm: z.boolean(),
        requiresLocalStepUp: z.literal(true),
        requiredRevisionId: z.string().min(1).nullable(),
        previewEndpoint: z.literal('/api/approvals/preview'),
        confirmationEndpoint: z.literal('/api/approvals/confirm'),
        stepUpEndpoint: z.literal('/api/approvals/step-up'),
        blockedReason: z.string().nullable(),
      })
      .strict(),
  })
  .strict();
export type AuthorizedMobilePendingItem = z.infer<typeof AuthorizedMobilePendingItemSchema>;

function validitySortKey(item: { isExpired: boolean; isStale: boolean; validUntil: string | null }): number {
  if (item.isExpired) return -2;
  if (item.isStale) return -1;
  if (!item.validUntil) return Number.MAX_SAFE_INTEGER;
  const parsed = Date.parse(item.validUntil);
  return Number.isNaN(parsed) ? Number.MAX_SAFE_INTEGER : parsed;
}

export function sortMulticompanyPendingItems<
  T extends {
    readonly itemRef: string;
    readonly urgency: MobileUrgency;
    readonly responsibleRole: string;
    readonly isExpired: boolean;
    readonly isStale: boolean;
    readonly validUntil: string | null;
  },
>(items: readonly T[], mode: MulticompanySortMode): T[] {
  const copy = [...items];
  copy.sort((a, b) => {
    if (mode === 'responsible') {
      const roleDiff = a.responsibleRole.localeCompare(b.responsibleRole, 'es');
      if (roleDiff !== 0) return roleDiff;
      const urgDiff = URGENCY_RANK[a.urgency] - URGENCY_RANK[b.urgency];
      if (urgDiff !== 0) return urgDiff;
      const valDiff = validitySortKey(a) - validitySortKey(b);
      if (valDiff !== 0) return valDiff;
      return a.itemRef.localeCompare(b.itemRef);
    }
    if (mode === 'validity') {
      const valDiff = validitySortKey(a) - validitySortKey(b);
      if (valDiff !== 0) return valDiff;
      const urgDiff = URGENCY_RANK[a.urgency] - URGENCY_RANK[b.urgency];
      if (urgDiff !== 0) return urgDiff;
      const roleDiff = a.responsibleRole.localeCompare(b.responsibleRole, 'es');
      if (roleDiff !== 0) return roleDiff;
      return a.itemRef.localeCompare(b.itemRef);
    }
    // Default: urgency -> validity -> responsible -> itemRef
    const urgDiff = URGENCY_RANK[a.urgency] - URGENCY_RANK[b.urgency];
    if (urgDiff !== 0) return urgDiff;
    const valDiff = validitySortKey(a) - validitySortKey(b);
    if (valDiff !== 0) return valDiff;
    const roleDiff = a.responsibleRole.localeCompare(b.responsibleRole, 'es');
    if (roleDiff !== 0) return roleDiff;
    return a.itemRef.localeCompare(b.itemRef);
  });
  return copy;
}

// ---------------------------------------------------------------------------
// 4. Single-RUT Authorized Mobile Summary Projection
// ---------------------------------------------------------------------------

export const MobileSourceCoverageSchema = z
  .object({
    source: TemplateRequiredSourceSchema,
    status: z.enum(['complete', 'partial', 'missing', 'expired']),
    lastCutoffAt: z.string().nullable(),
    validUntil: z.string().nullable(),
    fresh: z.boolean(),
  })
  .strict();
export type MobileSourceCoverage = z.infer<typeof MobileSourceCoverageSchema>;

export const MobileChangeSinceLastReviewSchema = z
  .object({
    hasChanges: z.boolean(),
    previousRevisionId: z.string().nullable(),
    currentRevisionId: z.string().min(1),
    /**
     * Exact number of changed obligations when computed against a prior snapshot;
     * `null` when a revision change was detected without a prior item-level snapshot
     * (never fabricates a count from currently blocked/stale items).
     */
    changedCount: z.number().int().nonnegative().nullable(),
    summaryEs: z.string().min(1),
  })
  .strict();
export type MobileChangeSinceLastReview = z.infer<typeof MobileChangeSinceLastReviewSchema>;

export const AuthorizedMobileSummarySchema = z
  .object({
    schemaVersion: z.literal(MULTICOMPANY_SCHEMA_VERSION),
    evaluatedAt: z.string().min(1),
    sortMode: MulticompanySortModeSchema,
    entityScope: z
      .object({
        tenantId: z.string().uuid(),
        legalEntityId: z.string().uuid(),
        legalName: z.string().min(1),
        entityRut: z.string().min(3),
        activeRole: EntityInvitationRoleSchema,
        capabilities: z.array(EntityAccessCapabilitySchema).min(1),
        allowedMobileFields: z.array(MobileAuthorizedFieldSchema).min(1),
        firmId: z.string().nullable(),
        firmName: z.string().nullable(),
      })
      .strict(),
    syncStatus: z
      .object({
        lastSyncAt: z.string().nullable(),
        deviceState: DeviceConnectionStateSchema,
        deviceOfflineWarning: z.string().nullable(),
        isStale: z.boolean(),
        staleReasonCodes: z.array(z.string().min(1)),
        coverage: z.array(MobileSourceCoverageSchema).length(3),
      })
      .strict(),
    changesSinceLastReview: MobileChangeSinceLastReviewSchema,
    totals: z
      .object({
        amountsRedacted: z.boolean(),
        totalPendingCount: z.number().int().nonnegative(),
        criticalCount: z.number().int().nonnegative(),
        blockedClp: z.number().int().nonnegative().nullable(),
        uncertainClp: z.number().int().nonnegative().nullable(),
        verifiedReadyClp: z.number().int().nonnegative().nullable(),
      })
      .strict(),
    pagination: z
      .object({
        limit: z.number().int().positive(),
        offset: z.number().int().nonnegative(),
        totalPendingCount: z.number().int().nonnegative(),
        returnedCount: z.number().int().nonnegative(),
        hasMore: z.boolean(),
      })
      .strict(),
    items: z.array(AuthorizedMobilePendingItemSchema),
  })
  .strict();
export type AuthorizedMobileSummary = z.infer<typeof AuthorizedMobileSummarySchema>;

export interface BuildAuthorizedMobileSummaryInput {
  readonly evaluatedAt: Date;
  readonly sortMode: MulticompanySortMode;
  readonly limit?: number;
  readonly offset?: number;
  readonly tenantId: string;
  readonly legalEntityId: string;
  readonly legalName: string;
  readonly entityRut: string;
  readonly activeRole: EntityInvitationRole;
  readonly capabilities: readonly EntityAccessCapability[];
  readonly allowedMobileFields: readonly MobileAuthorizedField[];
  readonly firmId?: string | null;
  readonly firmName?: string | null;
  readonly lastSyncAt: Date | null;
  readonly deviceState: DeviceConnectionState;
  readonly coverage: readonly MobileSourceCoverage[];
  readonly currentRevisionId: string;
  readonly previousRevisionId?: string | null;
  readonly changedCount?: number | null;
  readonly changeSummaryEs?: string;
  readonly items: readonly MobilePendingItemInput[];
}

export function buildAuthorizedMobileSummary(
  input: BuildAuthorizedMobileSummaryInput,
): AuthorizedMobileSummary {
  const allowedSet = new Set<MobileAuthorizedField>(input.allowedMobileFields);
  const canSeeAmounts = allowedSet.has('amounts');
  const canSeeSupplier = allowedSet.has('supplier_name');
  const canSeeFolio = allowedSet.has('folio');
  const roleCeiling = new Set(ROLE_DEFAULT_CAPABILITIES[input.activeRole]);
  const effectiveCapabilities = input.capabilities.filter((cap) => roleCeiling.has(cap));
  const canApproveByRole = effectiveCapabilities.includes('approve');

  const staleReasonCodes: string[] = [];
  for (const cov of input.coverage) {
    if (!cov.fresh) {
      staleReasonCodes.push(`${cov.source.toUpperCase()}_${cov.status.toUpperCase()}`);
    }
  }
  if (input.deviceState === 'device_offline') {
    staleReasonCodes.push('DEVICE_OFFLINE');
  }
  const isEntityStale = staleReasonCodes.length > 0;

  const deviceOfflineWarning =
    input.deviceState === 'device_offline'
      ? 'Equipo local apagado o desconectado: se muestra el último corte registrado y los controles afectados se suspenden al vencer la evidencia.'
      : input.deviceState === 'connector_off_files_only'
        ? 'Conector automático apagado (solo archivos oficiales cargados por el usuario).'
        : null;

  let blockedClp = 0;
  let uncertainClp = 0;
  let verifiedReadyClp = 0;
  let criticalCount = 0;

  const projectedItems: AuthorizedMobilePendingItem[] = input.items.map((raw, idx) => {
    const item = MobilePendingItemInputSchema.parse(raw);
    const effectiveStale = item.isStale || isEntityStale;
    const redactedFields: MobileAuthorizedField[] = [];
    if (!canSeeAmounts) redactedFields.push('amounts');
    if (!canSeeSupplier) redactedFields.push('supplier_name');
    if (!canSeeFolio) redactedFields.push('folio');

    if (item.urgency === 'critical') criticalCount += 1;
    if (item.light === 'rojo') {
      blockedClp += item.amountClp;
    } else if (item.light === 'amarillo' || effectiveStale) {
      uncertainClp += item.amountClp;
    } else if (item.light === 'verde') {
      verifiedReadyClp += item.amountClp;
    }

    let blockedReason: string | null = item.confirmationBlockedReason;
    const approvalRevisionId = item.approvalRevisionId ?? null;
    if (!canApproveByRole) {
      blockedReason = 'ROLE_CANNOT_APPROVE';
    } else if (effectiveStale || item.isExpired) {
      blockedReason =
        input.deviceState === 'device_offline'
          ? 'DEVICE_OFFLINE_OR_STALE_EVIDENCE'
          : 'EVIDENCE_STALE_OR_EXPIRED';
    } else if (item.canConfirmInCurrentState && !approvalRevisionId) {
      blockedReason = 'APPROVAL_PREVIEW_REQUIRED';
    }
    const canConfirm =
      canApproveByRole &&
      item.canConfirmInCurrentState &&
      approvalRevisionId !== null &&
      !effectiveStale &&
      !item.isExpired;

    const itemRef = `item-${String(idx + 1).padStart(3, '0')}-${item.obligationId.slice(0, 8)}`;

    return {
      itemRef,
      obligationId: canApproveByRole || canSeeFolio ? item.obligationId : null,
      folio: canSeeFolio ? item.folio : null,
      supplierName: canSeeSupplier ? item.supplierName : null,
      supplierRut: canSeeSupplier ? item.supplierRut : null,
      amountClp: canSeeAmounts ? item.amountClp : null,
      urgency: item.urgency,
      responsibleRole: item.responsibleRole,
      statusCode: item.statusCode,
      statusLabel: item.statusLabel,
      light: item.light,
      validUntil: item.validUntil,
      isExpired: item.isExpired,
      isStale: effectiveStale,
      nextStep: item.nextStep,
      redactedFields,
      confirmationCircuit: {
        canConfirm,
        requiresLocalStepUp: true,
        requiredRevisionId: approvalRevisionId,
        previewEndpoint: '/api/approvals/preview',
        confirmationEndpoint: '/api/approvals/confirm',
        stepUpEndpoint: '/api/approvals/step-up',
        blockedReason: canConfirm ? null : blockedReason ?? 'CONFIRMATION_NOT_READY',
      },
    };
  });

  const orderedItems = sortMulticompanyPendingItems(projectedItems, input.sortMode);
  const totalPendingCount = orderedItems.length;
  const offset = Math.max(0, input.offset ?? 0);
  const limit = Math.max(1, input.limit ?? Math.max(1, totalPendingCount));
  const pagedItems = orderedItems.slice(offset, offset + limit);
  const hasMore = offset + pagedItems.length < totalPendingCount;
  const revisionChanged = Boolean(
    input.previousRevisionId && input.previousRevisionId !== input.currentRevisionId,
  );
  const changedCount: number | null =
    input.changedCount !== undefined
      ? input.changedCount
      : revisionChanged
        ? null
        : 0;
  const hasChanges = revisionChanged || (changedCount !== null && changedCount > 0);

  return AuthorizedMobileSummarySchema.parse({
    schemaVersion: MULTICOMPANY_SCHEMA_VERSION,
    evaluatedAt: input.evaluatedAt.toISOString(),
    sortMode: input.sortMode,
    entityScope: {
      tenantId: input.tenantId,
      legalEntityId: input.legalEntityId,
      legalName: input.legalName,
      entityRut: normalizeCanonicalRutForComparison(input.entityRut),
      activeRole: input.activeRole,
      capabilities: effectiveCapabilities.length > 0 ? effectiveCapabilities : ['read'],
      allowedMobileFields: [...input.allowedMobileFields],
      firmId: input.firmId ?? null,
      firmName: input.firmName ?? null,
    },
    syncStatus: {
      lastSyncAt: input.lastSyncAt ? input.lastSyncAt.toISOString() : null,
      deviceState: input.deviceState,
      deviceOfflineWarning,
      isStale: isEntityStale,
      staleReasonCodes,
      coverage: [...input.coverage],
    },
    changesSinceLastReview: {
      hasChanges,
      previousRevisionId: input.previousRevisionId ?? null,
      currentRevisionId: input.currentRevisionId,
      changedCount,
      summaryEs:
        input.changeSummaryEs ??
        (hasChanges
          ? changedCount !== null
            ? `Se registraron ${changedCount} cambio(s) desde la última revisión (${input.previousRevisionId ?? 'corte previo'} -> ${input.currentRevisionId}).`
            : `Se detectaron cambios desde la última revisión (${input.previousRevisionId ?? 'corte previo'} -> ${input.currentRevisionId}); conteo exacto no disponible sin snapshot previo.`
          : 'Sin cambios respecto a la última revisión registrada.'),
    },
    totals: {
      amountsRedacted: !canSeeAmounts,
      totalPendingCount,
      criticalCount,
      blockedClp: canSeeAmounts ? blockedClp : null,
      uncertainClp: canSeeAmounts ? uncertainClp : null,
      verifiedReadyClp: canSeeAmounts ? (isEntityStale ? 0 : verifiedReadyClp) : null,
    },
    pagination: {
      limit,
      offset,
      totalPendingCount,
      returnedCount: pagedItems.length,
      hasMore,
    },
    items: pagedItems,
  });
}

// ---------------------------------------------------------------------------
// 5. Zero-Leakage External Notice Projection (No Amounts, RUT, Beneficiaries,
//    or Reusable Authority Links)
// ---------------------------------------------------------------------------

export const ExternalNoticeCategorySchema = z.enum([
  'pending_review',
  'evidence_expired',
  'late_change_detected',
  'sync_offline',
  'access_revoked',
]);
export type ExternalNoticeCategory = z.infer<typeof ExternalNoticeCategorySchema>;

const SAFE_AUTH_ENTRY_URL_RE = /^https?:\/\/[a-zA-Z0-9.-]+(?::\d+)?\/(?:\?view=multicompany)?$/;

export const ExternalNoticeProjectionSchema = z
  .object({
    schemaVersion: z.literal(EXTERNAL_NOTICE_SCHEMA_VERSION),
    noticeId: z.string().uuid(),
    correlationId: z.string().regex(/^notice-[a-z0-9_-]{8,56}$/),
    eventCategory: ExternalNoticeCategorySchema,
    urgency: MobileUrgencySchema,
    createdAt: z.string().datetime({ offset: false }),
    /**
     * Points strictly to the authenticated entry route with ZERO tokens,
     * ZERO query secrets, ZERO tenant/entity IDs, and ZERO reusable authority.
     */
    authenticatedEntryUrl: z
      .string()
      .regex(
        SAFE_AUTH_ENTRY_URL_RE,
        'External notice URL must point strictly to authenticated entry without tokens or entity identifiers',
      ),
    requiresAuthentication: z.literal(true),
    containsAuthorityToken: z.literal(false),
    messageEs: z.string().min(10).max(240),
  })
  .strict();
export type ExternalNoticeProjection = z.infer<typeof ExternalNoticeProjectionSchema>;

const EXTERNAL_NOTICE_MESSAGES: Readonly<Record<ExternalNoticeCategory, string>> = Object.freeze({
  pending_review:
    'Hay pendientes por revisar en Cotejo. Inicia sesión autenticada para consultar el detalle autorizado.',
  evidence_expired:
    'Una verificación venció en Cotejo. Inicia sesión autenticada para revisar la vigencia y actualizar respaldos.',
  late_change_detected:
    'Se detectó un cambio posterior a la revisión en Cotejo. Inicia sesión autenticada antes de continuar.',
  sync_offline:
    'El equipo local aparece sin sincronización reciente. Inicia sesión autenticada en Cotejo para ver el último corte.',
  access_revoked:
    'Tu acceso a una entidad fue actualizado en Cotejo. Inicia sesión autenticada para ver tu cartera vigente.',
});

export interface BuildExternalNoticeInput {
  readonly noticeId: string;
  readonly correlationId: string;
  readonly eventCategory: ExternalNoticeCategory;
  readonly urgency: MobileUrgency;
  readonly webBaseUrl: string;
  readonly createdAt: Date;
}

/**
 * Builds a strict zero-leakage external notification payload.
 * Guarantees:
 * - Zero amounts, zero RUTs, zero legal/supplier/beneficiary names, zero folios.
 * - Zero query tokens, zero HMAC draft links, zero reusable authority URLs.
 * - Directs strictly to the authenticated session entry route.
 */
export function buildExternalNoticeProjection(
  input: BuildExternalNoticeInput,
): ExternalNoticeProjection {
  const originMatch = /^(https?:\/\/[a-zA-Z0-9.-]+(?::\d+)?)/.exec(input.webBaseUrl.trim());
  const originOnly = originMatch?.[1] ?? '';
  const authenticatedEntryUrl = `${originOnly}/?view=multicompany`;

  return ExternalNoticeProjectionSchema.parse({
    schemaVersion: EXTERNAL_NOTICE_SCHEMA_VERSION,
    noticeId: input.noticeId,
    correlationId: input.correlationId,
    eventCategory: input.eventCategory,
    urgency: input.urgency,
    createdAt: input.createdAt.toISOString(),
    authenticatedEntryUrl,
    requiresAuthentication: true,
    containsAuthorityToken: false,
    messageEs: EXTERNAL_NOTICE_MESSAGES[input.eventCategory],
  });
}

export function verifyExternalNoticeZeroLeakage(
  notice: ExternalNoticeProjection,
  canaries: Readonly<Record<string, string>>,
): CanaryCheckResult {
  return checkCanaryLeakage(JSON.stringify(notice), canaries);
}
