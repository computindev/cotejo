import { z } from 'zod';

export const PermissionEnvironmentSchema = z.enum(['local', 'certification', 'production']);
export type PermissionEnvironment = z.infer<typeof PermissionEnvironmentSchema>;

export const PermissionPurposeSchema = z.enum([
  'review_obligations',
  'share_evidence',
  'export_batch',
  'background_sync',
  'deliver_results',
]);
export type PermissionPurpose = z.infer<typeof PermissionPurposeSchema>;

/**
 * Delegable operations ONLY. Payment approvals (`approve_for_payment`), payment execution,
 * and vault/credential management are NEVER delegable via scoped permissions.
 */
export const DelegableOperationSchema = z.enum([
  'start_review',
  'resume_review',
  'share_evidence',
  'export_batch',
  'deliver_results',
]);
export type DelegableOperation = z.infer<typeof DelegableOperationSchema>;

export const FORBIDDEN_DELEGATED_OPERATIONS: ReadonlySet<string> = new Set([
  'approve_for_payment',
  'execute_payment',
  'sign_bank_transfer',
  'manage_vault',
  'approve_decision',
]);

export const PermissionCheckpointSchema = z.enum([
  'start',
  'resume',
  'share_evidence',
  'export',
  'deliver_result',
]);
export type PermissionCheckpoint = z.infer<typeof PermissionCheckpointSchema>;

export const CHECKPOINT_REQUIRED_OPERATION: Readonly<
  Record<PermissionCheckpoint, DelegableOperation>
> = Object.freeze({
  start: 'start_review',
  resume: 'resume_review',
  share_evidence: 'share_evidence',
  export: 'export_batch',
  deliver_result: 'deliver_results',
});

export const ScopedPermissionFieldSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_.-]{0,63}$/, 'Expected structured field identifier');

const OpaqueTextIdSchema = z.string().regex(/^\S.{0,127}$/, 'Expected non-empty identifier');

export const ScopedPermissionStateSchema = z.object({
  id: z.string().uuid(),
  tenantId: z.string().uuid(),
  legalEntityId: z.string().uuid(),
  /** Server-authoritative entity RUT resolved from `tax_identifiers`, never trusted from client input. */
  entityRut: OpaqueTextIdSchema,
  subjectPersonId: OpaqueTextIdSchema,
  applicationId: OpaqueTextIdSchema,
  deviceId: OpaqueTextIdSchema,
  environment: PermissionEnvironmentSchema,
  purpose: PermissionPurposeSchema,
  operations: z.array(DelegableOperationSchema).min(1),
  allowedFields: z.array(ScopedPermissionFieldSchema).min(1),
  status: z.enum(['active', 'revoked']),
  validFrom: z.date(),
  validUntil: z.date(),
  recordedAt: z.date(),
}).strict();
export type ScopedPermissionState = z.infer<typeof ScopedPermissionStateSchema>;

export const ScopedPermissionCheckRequestSchema = z.object({
  tenantId: z.string().uuid(),
  legalEntityId: z.string().uuid(),
  /** Authoritative entity RUT loaded from DB for `(tenantId, legalEntityId)`. */
  authoritativeEntityRut: OpaqueTextIdSchema,
  /** Optional client-supplied RUT; never trusted — if present and mismatched, evaluation fails closed. */
  claimedEntityRut: OpaqueTextIdSchema.optional(),
  subjectPersonId: OpaqueTextIdSchema,
  applicationId: OpaqueTextIdSchema,
  deviceId: OpaqueTextIdSchema,
  environment: PermissionEnvironmentSchema,
  purpose: PermissionPurposeSchema,
  checkpoint: PermissionCheckpointSchema,
  operation: z.string().min(1),
  requestedFields: z.array(ScopedPermissionFieldSchema).min(1),
}).strict();
export type ScopedPermissionCheckRequest = z.infer<typeof ScopedPermissionCheckRequestSchema>;

export const ScopedPermissionBlockerSchema = z.enum([
  'INVALID_INPUT',
  'TENANT_MISMATCH',
  'LEGAL_ENTITY_MISMATCH',
  'ENTITY_RUT_MISMATCH',
  'CLIENT_RUT_UNTRUSTED_MISMATCH',
  'PERSON_MISMATCH',
  'APPLICATION_MISMATCH',
  'DEVICE_MISMATCH',
  'ENVIRONMENT_MISMATCH',
  'PURPOSE_MISMATCH',
  'APPROVAL_DELEGATION_FORBIDDEN',
  'CHECKPOINT_OPERATION_MISMATCH',
  'OPERATION_NOT_PERMITTED',
  'FIELD_NOT_PERMITTED',
  'PERMISSION_REVOKED',
  'PERMISSION_NOT_YET_VALID',
  'PERMISSION_EXPIRED',
]);
export type ScopedPermissionBlocker = z.infer<typeof ScopedPermissionBlockerSchema>;

export interface ScopedPermissionEvaluation {
  readonly allowed: boolean;
  readonly blockers: readonly ScopedPermissionBlocker[];
  readonly deniedFields: readonly string[];
  readonly checkpoint: PermissionCheckpoint | null;
}

export function normalizeCanonicalRutForComparison(raw: string): string {
  const cleaned = raw.replace(/[^0-9kK]/g, '').toUpperCase();
  if (cleaned.length < 2) return raw.trim().toUpperCase();
  const body = cleaned.slice(0, -1).replace(/^0+/, '') || '0';
  return `${body}-${cleaned.slice(-1)}`;
}

/**
 * Pure, deterministic evaluator enforcing strict isolation across all 10 dimensions:
 * organization (tenant), legal entity + authoritative RUT, person, application, device,
 * operation, purpose, fields, environment, and validity window.
 *
 * Pure TS + Zod: zero DB, zero HTTP, zero wall-clock reads (`evaluatedAt` is explicit).
 */
export function evaluateScopedPermission(
  rawGrant: unknown,
  rawRequest: unknown,
  evaluatedAt: Date,
): ScopedPermissionEvaluation {
  const parsedGrant = ScopedPermissionStateSchema.safeParse(rawGrant);
  const parsedReq = ScopedPermissionCheckRequestSchema.safeParse(rawRequest);
  const validInstant = evaluatedAt instanceof Date && !Number.isNaN(evaluatedAt.getTime());

  if (!parsedGrant.success || !parsedReq.success || !validInstant) {
    return {
      allowed: false,
      blockers: ['INVALID_INPUT'],
      deniedFields: [],
      checkpoint: parsedReq.success ? parsedReq.data.checkpoint : null,
    };
  }

  const grant = parsedGrant.data;
  const req = parsedReq.data;
  const blockers = new Set<ScopedPermissionBlocker>();
  const deniedFields: string[] = [];

  if (grant.tenantId !== req.tenantId) blockers.add('TENANT_MISMATCH');
  if (grant.legalEntityId !== req.legalEntityId) blockers.add('LEGAL_ENTITY_MISMATCH');

  const grantRut = normalizeCanonicalRutForComparison(grant.entityRut);
  const authRut = normalizeCanonicalRutForComparison(req.authoritativeEntityRut);
  if (grantRut !== authRut) blockers.add('ENTITY_RUT_MISMATCH');

  if (req.claimedEntityRut !== undefined) {
    const claimedRut = normalizeCanonicalRutForComparison(req.claimedEntityRut);
    if (claimedRut !== authRut) blockers.add('CLIENT_RUT_UNTRUSTED_MISMATCH');
  }

  if (grant.subjectPersonId !== req.subjectPersonId) blockers.add('PERSON_MISMATCH');
  if (grant.applicationId !== req.applicationId) blockers.add('APPLICATION_MISMATCH');
  if (grant.deviceId !== req.deviceId) blockers.add('DEVICE_MISMATCH');
  if (grant.environment !== req.environment) blockers.add('ENVIRONMENT_MISMATCH');
  if (grant.purpose !== req.purpose) blockers.add('PURPOSE_MISMATCH');

  if (FORBIDDEN_DELEGATED_OPERATIONS.has(req.operation)) {
    blockers.add('APPROVAL_DELEGATION_FORBIDDEN');
  } else {
    const expectedOp = CHECKPOINT_REQUIRED_OPERATION[req.checkpoint];
    if (req.operation !== expectedOp) {
      blockers.add('CHECKPOINT_OPERATION_MISMATCH');
    }
    if (!grant.operations.includes(expectedOp)) {
      blockers.add('OPERATION_NOT_PERMITTED');
    }
  }

  const allowedFieldSet = new Set(grant.allowedFields);
  for (const field of req.requestedFields) {
    if (!allowedFieldSet.has(field)) {
      deniedFields.push(field);
    }
  }
  if (deniedFields.length > 0) blockers.add('FIELD_NOT_PERMITTED');

  if (grant.status !== 'active') blockers.add('PERMISSION_REVOKED');
  if (grant.validUntil.getTime() <= grant.validFrom.getTime()) blockers.add('INVALID_INPUT');
  if (evaluatedAt.getTime() < grant.validFrom.getTime()) blockers.add('PERMISSION_NOT_YET_VALID');
  if (evaluatedAt.getTime() >= grant.validUntil.getTime()) blockers.add('PERMISSION_EXPIRED');

  return {
    allowed: blockers.size === 0,
    blockers: [...blockers],
    deniedFields,
    checkpoint: req.checkpoint,
  };
}
