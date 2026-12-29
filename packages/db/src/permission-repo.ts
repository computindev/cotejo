import type pg from 'pg';
import {
  CHECKPOINT_REQUIRED_OPERATION,
  DelegableOperationSchema,
  FORBIDDEN_DELEGATED_OPERATIONS,
  PermissionEnvironmentSchema,
  PermissionPurposeSchema,
  ScopedPermissionFieldSchema,
  evaluateScopedPermission,
  normalizeCanonicalRutForComparison,
  type DelegableOperation,
  type PermissionCheckpoint,
  type PermissionEnvironment,
  type PermissionPurpose,
  type ScopedPermissionEvaluation,
  type ScopedPermissionState,
} from '@cotejo/core';
import { withTenantTx, type TenantScope } from './client.js';
import { invalidateActiveApprovalBindingsInTx } from './approval-binding-repo.js';

export interface GrantScopedPermissionInput {
  subjectPersonId: string;
  applicationId: string;
  deviceId: string;
  environment: PermissionEnvironment;
  purpose: PermissionPurpose;
  operations: readonly string[];
  allowedFields: readonly string[];
  validFrom: Date;
  validUntil: Date;
  grantedByActorId: string;
  /** Optional client-supplied RUT — NEVER trusted; fails closed if it disagrees with DB `tax_identifiers`. */
  claimedEntityRut?: string | undefined;
}

export interface UpdateScopedPermissionInput {
  permissionId: string;
  actorId: string;
  operations: readonly string[];
  allowedFields: readonly string[];
  validFrom: Date;
  validUntil: Date;
  reasonCode: string;
}

export interface RevokeScopedPermissionInput {
  permissionId: string;
  actorId: string;
  reasonCode: string;
}

export interface RevokeScopedPermissionResult {
  permissionId: string;
  status: 'revoked';
  alreadyRevoked: boolean;
  revokedAt: Date;
  cancelledDeliveryIds: string[];
}

export interface RevalidateScopedPermissionInput {
  permissionId: string;
  subjectPersonId: string;
  applicationId: string;
  deviceId: string;
  environment: PermissionEnvironment;
  purpose: PermissionPurpose;
  checkpoint: PermissionCheckpoint;
  operation: string;
  requestedFields: readonly string[];
  claimedEntityRut?: string | undefined;
  /** Optional explicit clock override ONLY for deterministic unit/boundary tests; defaults to DB `clock_timestamp()`. */
  evaluatedAtOverride?: Date | undefined;
}

export interface EnqueuePermissionDeliveryInput {
  permissionId: string;
  subjectPersonId: string;
  applicationId: string;
  deviceId: string;
  environment: PermissionEnvironment;
  purpose: PermissionPurpose;
  operation: DelegableOperation;
  requestedFields: readonly string[];
  payloadRef: string;
  actorId: string;
  claimedEntityRut?: string | undefined;
}

export interface PermissionDeliverySummary {
  id: string;
  permissionId: string;
  operation: DelegableOperation;
  purpose: PermissionPurpose;
  requestedFields: string[];
  environment: PermissionEnvironment;
  payloadRef: string;
  latestStatus:
    | 'queued'
    | 'revalidated'
    | 'delivered'
    | 'cancelled_on_revocation'
    | 'blocked_expired'
    | 'blocked_scope';
  latestReasonCode: string;
  recordedAt: Date;
}

export interface ProcessPendingDeliveriesResult {
  deliveredIds: string[];
  cancelledOnRevocationIds: string[];
  blockedExpiredIds: string[];
  blockedScopeIds: string[];
}

interface ScopedPermissionRow {
  id: string;
  tenant_id: string;
  legal_entity_id: string;
  entity_rut: string;
  subject_person_id: string;
  application_id: string;
  device_id: string;
  environment: PermissionEnvironment;
  purpose: PermissionPurpose;
  operations: DelegableOperation[];
  allowed_fields: string[];
  status: 'active' | 'revoked';
  valid_from: Date;
  valid_until: Date;
  recorded_at: Date;
}

function validateDelegableOperations(operations: readonly string[]): DelegableOperation[] {
  if (operations.length === 0) {
    throw new Error('INVALID_OPERATIONS: at least one operation is required');
  }
  const validated: DelegableOperation[] = [];
  for (const op of operations) {
    if (FORBIDDEN_DELEGATED_OPERATIONS.has(op)) {
      throw new Error(`APPROVAL_DELEGATION_FORBIDDEN: cannot delegate '${op}'`);
    }
    const parsed = DelegableOperationSchema.safeParse(op);
    if (!parsed.success) {
      throw new Error(`INVALID_OPERATIONS: unsupported operation '${op}'`);
    }
    if (!validated.includes(parsed.data)) {
      validated.push(parsed.data);
    }
  }
  return validated;
}

function validateAllowedFields(fields: readonly string[]): string[] {
  if (fields.length === 0) {
    throw new Error('INVALID_FIELDS: at least one allowed field is required');
  }
  const validated: string[] = [];
  for (const field of fields) {
    const parsed = ScopedPermissionFieldSchema.safeParse(field);
    if (!parsed.success) {
      throw new Error(`INVALID_FIELDS: invalid field identifier '${field}'`);
    }
    if (!validated.includes(parsed.data)) {
      validated.push(parsed.data);
    }
  }
  return validated;
}

async function resolveAuthoritativeEntityRut(
  client: pg.PoolClient,
  scope: TenantScope,
): Promise<string> {
  const res = await client.query<{ value: string }>(
    `SELECT value
       FROM tax_identifiers
      WHERE tenant_id = $1
        AND legal_entity_id = $2
        AND scheme = 'CL_RUT'
      ORDER BY recorded_at DESC
      LIMIT 1`,
    [scope.tenantId, scope.legalEntityId],
  );
  const rut = res.rows[0]?.value;
  if (!rut) {
    throw new Error('ENTITY_RUT_NOT_REGISTERED: legal entity has no authoritative CL_RUT');
  }
  return normalizeCanonicalRutForComparison(rut);
}

async function readDbNow(client: pg.PoolClient): Promise<Date> {
  const res = await client.query<{ now: Date }>('SELECT clock_timestamp() AS now');
  return new Date(res.rows[0]!.now);
}

function mapPermissionRow(row: ScopedPermissionRow): ScopedPermissionState {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    legalEntityId: row.legal_entity_id,
    entityRut: row.entity_rut,
    subjectPersonId: row.subject_person_id,
    applicationId: row.application_id,
    deviceId: row.device_id,
    environment: row.environment,
    purpose: row.purpose,
    operations: row.operations,
    allowedFields: row.allowed_fields,
    status: row.status,
    validFrom: new Date(row.valid_from),
    validUntil: new Date(row.valid_until),
    recordedAt: new Date(row.recorded_at),
  };
}

async function loadScopedPermissionInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  permissionId: string,
): Promise<ScopedPermissionState | null> {
  const res = await client.query<ScopedPermissionRow>(
    `SELECT sp.id,
            sp.tenant_id,
            sp.legal_entity_id,
            sp.entity_rut,
            sp.subject_person_id,
            sp.application_id,
            sp.device_id,
            sp.environment,
            sp.purpose,
            ev.operations,
            ev.allowed_fields,
            CASE WHEN ev.event_type = 'revoked' THEN 'revoked' ELSE 'active' END AS status,
            ev.valid_from,
            ev.valid_until,
            ev.recorded_at
       FROM scoped_permissions sp
       JOIN LATERAL (
         SELECT spe.event_type,
                spe.operations,
                spe.allowed_fields,
                spe.valid_from,
                spe.valid_until,
                spe.recorded_at
           FROM scoped_permission_events spe
          WHERE spe.tenant_id = sp.tenant_id
            AND spe.legal_entity_id = sp.legal_entity_id
            AND spe.permission_id = sp.id
          ORDER BY spe.event_seq DESC
          LIMIT 1
       ) ev ON TRUE
      WHERE sp.tenant_id = $1
        AND sp.legal_entity_id = $2
        AND sp.id = $3`,
    [scope.tenantId, scope.legalEntityId, permissionId],
  );
  const row = res.rows[0];
  return row ? mapPermissionRow(row) : null;
}

/**
 * Grants a new entity-scoped permission inside `withTenantTx` (serialized per entity,
 * reading `clock_timestamp()` AFTER acquiring the advisory lock).
 * Resolves `entity_rut` strictly from `tax_identifiers` — never trusts client RUT.
 */
export async function grantScopedPermission(
  pool: pg.Pool,
  scope: TenantScope,
  input: GrantScopedPermissionInput,
): Promise<ScopedPermissionState> {
  const operations = validateDelegableOperations(input.operations);
  const allowedFields = validateAllowedFields(input.allowedFields);
  PermissionEnvironmentSchema.parse(input.environment);
  PermissionPurposeSchema.parse(input.purpose);
  if (input.validUntil.getTime() <= input.validFrom.getTime()) {
    throw new Error('INVALID_VALIDITY_WINDOW: validUntil must be strictly after validFrom');
  }

  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const authoritativeRut = await resolveAuthoritativeEntityRut(client, scope);
      if (input.claimedEntityRut !== undefined) {
        const claimed = normalizeCanonicalRutForComparison(input.claimedEntityRut);
        if (claimed !== authoritativeRut) {
          throw new Error('CLIENT_RUT_UNTRUSTED_MISMATCH: client RUT does not match authoritative legal entity RUT');
        }
      }

      const inserted = await client.query<{ id: string }>(
        `INSERT INTO scoped_permissions (
           tenant_id, legal_entity_id, entity_rut, subject_person_id, application_id,
           device_id, environment, purpose, operations, allowed_fields,
           granted_by_actor_id, valid_from, valid_until, recorded_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, clock_timestamp())
         RETURNING id`,
        [
          scope.tenantId,
          scope.legalEntityId,
          authoritativeRut,
          input.subjectPersonId,
          input.applicationId,
          input.deviceId,
          input.environment,
          input.purpose,
          operations,
          allowedFields,
          input.grantedByActorId,
          input.validFrom,
          input.validUntil,
        ],
      );
      const permissionId = inserted.rows[0]!.id;

      await client.query(
        `INSERT INTO scoped_permission_events (
           tenant_id, legal_entity_id, permission_id, event_type, actor_id,
           operations, allowed_fields, valid_from, valid_until, reason_code, recorded_at
         )
         VALUES ($1, $2, $3, 'granted', $4, $5, $6, $7, $8, 'INITIAL_GRANT', clock_timestamp())`,
        [
          scope.tenantId,
          scope.legalEntityId,
          permissionId,
          input.grantedByActorId,
          operations,
          allowedFields,
          input.validFrom,
          input.validUntil,
        ],
      );

      const state = await loadScopedPermissionInTx(client, scope, permissionId);
      if (!state) throw new Error('SCOPED_PERMISSION_PERSIST_ERROR');
      return state;
    },
    { serializeEntityWrites: true },
  );
}

/**
 * Appends an immutable update event (`updated`) for an active permission.
 * Refuses if missing or already revoked (terminal revocation).
 */
export async function updateScopedPermission(
  pool: pg.Pool,
  scope: TenantScope,
  input: UpdateScopedPermissionInput,
): Promise<ScopedPermissionState> {
  const operations = validateDelegableOperations(input.operations);
  const allowedFields = validateAllowedFields(input.allowedFields);
  if (input.validUntil.getTime() <= input.validFrom.getTime()) {
    throw new Error('INVALID_VALIDITY_WINDOW: validUntil must be strictly after validFrom');
  }

  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const current = await loadScopedPermissionInTx(client, scope, input.permissionId);
      if (!current) {
        throw new Error('PERMISSION_NOT_FOUND');
      }
      if (current.status === 'revoked') {
        throw new Error('PERMISSION_ALREADY_REVOKED: revoked permissions are terminal');
      }

      await client.query(
        `INSERT INTO scoped_permission_events (
           tenant_id, legal_entity_id, permission_id, event_type, actor_id,
           operations, allowed_fields, valid_from, valid_until, reason_code, recorded_at
         )
         VALUES ($1, $2, $3, 'updated', $4, $5, $6, $7, $8, $9, clock_timestamp())`,
        [
          scope.tenantId,
          scope.legalEntityId,
          input.permissionId,
          input.actorId,
          operations,
          allowedFields,
          input.validFrom,
          input.validUntil,
          input.reasonCode,
        ],
      );

      const updated = await loadScopedPermissionInTx(client, scope, input.permissionId);
      if (!updated) throw new Error('SCOPED_PERMISSION_PERSIST_ERROR');
      const now = await readDbNow(client);
      await invalidateActiveApprovalBindingsInTx(client, scope, {
        permissionId: input.permissionId,
        reasonCode: input.reasonCode || 'PERMISSION_CHANGED',
        changeCodes: ['PERMISSION_CHANGED'],
        actorId: input.actorId,
        now,
      });
      return updated;
    },
    { serializeEntityWrites: true },
  );
}

/**
 * Revokes a permission (append-only `'revoked'` event) AND immediately cancels all
 * pending deliveries bound to that permission by appending `'cancelled_on_revocation'`
 * records with minimal audit trail inside the same serialized entity transaction.
 */
export async function revokeScopedPermission(
  pool: pg.Pool,
  scope: TenantScope,
  input: RevokeScopedPermissionInput,
): Promise<RevokeScopedPermissionResult> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const current = await loadScopedPermissionInTx(client, scope, input.permissionId);
      if (!current) {
        throw new Error('PERMISSION_NOT_FOUND');
      }

      const alreadyRevoked = current.status === 'revoked';
      let revokedAt = current.recordedAt;
      if (!alreadyRevoked) {
        const revRow = await client.query<{ recorded_at: Date }>(
          `INSERT INTO scoped_permission_events (
             tenant_id, legal_entity_id, permission_id, event_type, actor_id,
             operations, allowed_fields, valid_from, valid_until, reason_code, recorded_at
           )
           VALUES ($1, $2, $3, 'revoked', $4, $5, $6, $7, $8, $9, clock_timestamp())
           RETURNING recorded_at`,
          [
            scope.tenantId,
            scope.legalEntityId,
            input.permissionId,
            input.actorId,
            current.operations,
            current.allowedFields,
            current.validFrom,
            current.validUntil,
            input.reasonCode,
          ],
        );
        revokedAt = new Date(revRow.rows[0]!.recorded_at);
      }

      // Cancel every in-flight pending delivery for this permission atomically.
      const pending = await client.query<{ id: string }>(
        `SELECT pd.id
           FROM permission_deliveries pd
           JOIN LATERAL (
             SELECT pde.event_type
               FROM permission_delivery_events pde
              WHERE pde.tenant_id = pd.tenant_id
                AND pde.legal_entity_id = pd.legal_entity_id
                AND pde.delivery_id = pd.id
              ORDER BY pde.event_seq DESC
              LIMIT 1
           ) latest ON TRUE
          WHERE pd.tenant_id = $1
            AND pd.legal_entity_id = $2
            AND pd.permission_id = $3
            AND latest.event_type IN ('queued', 'revalidated')`,
        [scope.tenantId, scope.legalEntityId, input.permissionId],
      );

      const cancelledDeliveryIds: string[] = [];
      for (const row of pending.rows) {
        await client.query(
          `INSERT INTO permission_delivery_events (
             tenant_id, legal_entity_id, delivery_id, permission_id,
             event_type, reason_code, actor_id, recorded_at
           )
           VALUES ($1, $2, $3, $4, 'cancelled_on_revocation', $5, $6, clock_timestamp())`,
          [
            scope.tenantId,
            scope.legalEntityId,
            row.id,
            input.permissionId,
            input.reasonCode || 'PERMISSION_REVOKED_IN_FLIGHT',
            input.actorId,
          ],
        );
        cancelledDeliveryIds.push(row.id);
      }

      await invalidateActiveApprovalBindingsInTx(client, scope, {
        permissionId: input.permissionId,
        reasonCode: input.reasonCode || 'PERMISSION_REVOKED',
        changeCodes: ['PERMISSION_REVOKED', 'PERMISSION_CHANGED'],
        actorId: input.actorId,
        now: revokedAt,
        decisionStatus: 'revoked',
      });

      return {
        permissionId: input.permissionId,
        status: 'revoked',
        alreadyRevoked,
        revokedAt,
        cancelledDeliveryIds,
      };
    },
    { serializeEntityWrites: true },
  );
}

/**
 * Lists all scoped permissions visible inside `(scope.tenantId, scope.legalEntityId)` under FORCE RLS.
 */
export async function listScopedPermissions(
  pool: pg.Pool,
  scope: TenantScope,
): Promise<ScopedPermissionState[]> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const res = await client.query<ScopedPermissionRow>(
        `SELECT sp.id,
                sp.tenant_id,
                sp.legal_entity_id,
                sp.entity_rut,
                sp.subject_person_id,
                sp.application_id,
                sp.device_id,
                sp.environment,
                sp.purpose,
                ev.operations,
                ev.allowed_fields,
                CASE WHEN ev.event_type = 'revoked' THEN 'revoked' ELSE 'active' END AS status,
                ev.valid_from,
                ev.valid_until,
                ev.recorded_at
           FROM scoped_permissions sp
           JOIN LATERAL (
             SELECT spe.event_type,
                    spe.operations,
                    spe.allowed_fields,
                    spe.valid_from,
                    spe.valid_until,
                    spe.recorded_at
               FROM scoped_permission_events spe
              WHERE spe.tenant_id = sp.tenant_id
                AND spe.legal_entity_id = sp.legal_entity_id
                AND spe.permission_id = sp.id
              ORDER BY spe.recorded_at DESC, spe.id DESC
              LIMIT 1
           ) ev ON TRUE
          ORDER BY sp.recorded_at DESC, sp.id DESC`,
      );
      return res.rows.map(mapPermissionRow);
    },
    { readOnly: true },
  );
}

/**
 * Revalidates a scoped permission at any of the 5 lifecycle checkpoints
 * (`start`, `resume`, `share_evidence`, `export`, `deliver_result`) against
 * authoritative DB state and DB `clock_timestamp()`.
 */
export async function revalidateScopedPermission(
  pool: pg.Pool,
  scope: TenantScope,
  input: RevalidateScopedPermissionInput,
): Promise<ScopedPermissionEvaluation | null> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const dbNow = input.evaluatedAtOverride ?? (await readDbNow(client));
      const grant = await loadScopedPermissionInTx(client, scope, input.permissionId);
      if (!grant) return null;
      const authoritativeEntityRut = await resolveAuthoritativeEntityRut(client, scope);
      return evaluateScopedPermission(
        grant,
        {
          tenantId: scope.tenantId,
          legalEntityId: scope.legalEntityId,
          authoritativeEntityRut,
          ...(input.claimedEntityRut !== undefined
            ? { claimedEntityRut: input.claimedEntityRut }
            : {}),
          subjectPersonId: input.subjectPersonId,
          applicationId: input.applicationId,
          deviceId: input.deviceId,
          environment: input.environment,
          purpose: input.purpose,
          checkpoint: input.checkpoint,
          operation: input.operation,
          requestedFields: [...input.requestedFields],
        },
        dbNow,
      );
    },
    { readOnly: true },
  );
}

/**
 * Enqueues a permission-bound delivery work item ONLY after revalidating at `start`
 * inside the serialized entity transaction.
 */
export async function enqueuePermissionDelivery(
  pool: pg.Pool,
  scope: TenantScope,
  input: EnqueuePermissionDeliveryInput,
): Promise<PermissionDeliverySummary> {
  const requestedFields = validateAllowedFields(input.requestedFields);
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const dbNow = await readDbNow(client);
      const grant = await loadScopedPermissionInTx(client, scope, input.permissionId);
      if (!grant) {
        throw new Error('PERMISSION_NOT_FOUND');
      }
      const authoritativeEntityRut = await resolveAuthoritativeEntityRut(client, scope);
      const check = evaluateScopedPermission(
        grant,
        {
          tenantId: scope.tenantId,
          legalEntityId: scope.legalEntityId,
          authoritativeEntityRut,
          ...(input.claimedEntityRut !== undefined
            ? { claimedEntityRut: input.claimedEntityRut }
            : {}),
          subjectPersonId: input.subjectPersonId,
          applicationId: input.applicationId,
          deviceId: input.deviceId,
          environment: input.environment,
          purpose: input.purpose,
          checkpoint: 'start',
          operation: CHECKPOINT_REQUIRED_OPERATION.start,
          requestedFields,
        },
        dbNow,
      );
      if (!check.allowed) {
        throw new Error(`PERMISSION_DENIED: ${check.blockers.join(', ')}`);
      }
      if (!grant.operations.includes(input.operation)) {
        throw new Error(`PERMISSION_DENIED: OPERATION_NOT_PERMITTED (${input.operation})`);
      }

      const inserted = await client.query<{ id: string; recorded_at: Date }>(
        `INSERT INTO permission_deliveries (
           tenant_id, legal_entity_id, permission_id, operation, purpose,
           requested_fields, environment, payload_ref, recorded_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, clock_timestamp())
         RETURNING id, recorded_at`,
        [
          scope.tenantId,
          scope.legalEntityId,
          input.permissionId,
          input.operation,
          input.purpose,
          requestedFields,
          input.environment,
          input.payloadRef,
        ],
      );
      const deliveryId = inserted.rows[0]!.id;
      const recordedAt = new Date(inserted.rows[0]!.recorded_at);

      await client.query(
        `INSERT INTO permission_delivery_events (
           tenant_id, legal_entity_id, delivery_id, permission_id,
           event_type, reason_code, actor_id, recorded_at
         )
         VALUES ($1, $2, $3, $4, 'queued', 'ENQUEUED_WITH_ACTIVE_GRANT', $5, clock_timestamp())`,
        [
          scope.tenantId,
          scope.legalEntityId,
          deliveryId,
          input.permissionId,
          input.actorId,
        ],
      );

      return {
        id: deliveryId,
        permissionId: input.permissionId,
        operation: input.operation,
        purpose: input.purpose,
        requestedFields,
        environment: input.environment,
        payloadRef: input.payloadRef,
        latestStatus: 'queued',
        latestReasonCode: 'ENQUEUED_WITH_ACTIVE_GRANT',
        recordedAt,
      };
    },
    { serializeEntityWrites: true },
  );
}

/**
 * Lists deliveries for the active `(tenantId, legalEntityId)` under FORCE RLS.
 */
export async function listPermissionDeliveries(
  pool: pg.Pool,
  scope: TenantScope,
): Promise<PermissionDeliverySummary[]> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const res = await client.query<{
        id: string;
        permission_id: string;
        operation: DelegableOperation;
        purpose: PermissionPurpose;
        requested_fields: string[];
        environment: PermissionEnvironment;
        payload_ref: string;
        latest_status: PermissionDeliverySummary['latestStatus'];
        latest_reason_code: string;
        recorded_at: Date;
      }>(
        `SELECT pd.id,
                pd.permission_id,
                pd.operation,
                pd.purpose,
                pd.requested_fields,
                pd.environment,
                pd.payload_ref,
                latest.event_type AS latest_status,
                latest.reason_code AS latest_reason_code,
                latest.recorded_at
           FROM permission_deliveries pd
           JOIN LATERAL (
             SELECT pde.event_type, pde.reason_code, pde.recorded_at
               FROM permission_delivery_events pde
              WHERE pde.tenant_id = pd.tenant_id
                AND pde.legal_entity_id = pd.legal_entity_id
                AND pde.delivery_id = pd.id
              ORDER BY pde.event_seq DESC
              LIMIT 1
           ) latest ON TRUE
          ORDER BY pd.recorded_at DESC, pd.id DESC`,
      );
      return res.rows.map((r) => ({
        id: r.id,
        permissionId: r.permission_id,
        operation: r.operation,
        purpose: r.purpose,
        requestedFields: r.requested_fields,
        environment: r.environment,
        payloadRef: r.payload_ref,
        latestStatus: r.latest_status,
        latestReasonCode: r.latest_reason_code,
        recordedAt: new Date(r.recorded_at),
      }));
    },
    { readOnly: true },
  );
}

/**
 * Background delivery worker for a single entity scope under `withTenantTx` as `app_runtime`.
 * Acquires the per-entity advisory lock, reads `clock_timestamp()` AFTER the lock, and
 * revalidates every queued delivery at `deliver_result` before releasing anything.
 * Guarantees zero rows from other entities and zero deliveries after revocation or expiry.
 */
export async function processPendingPermissionDeliveries(
  pool: pg.Pool,
  scope: TenantScope,
  options: {
    workerActorId: string;
    evaluatedAtOverride?: Date | (() => Date);
  },
): Promise<ProcessPendingDeliveriesResult> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const resolveItemNow = async (): Promise<Date> => {
        if (typeof options.evaluatedAtOverride === 'function') {
          return options.evaluatedAtOverride();
        }
        return options.evaluatedAtOverride ?? (await readDbNow(client));
      };
      const authoritativeEntityRut = await resolveAuthoritativeEntityRut(client, scope);

      const pending = await client.query<{
        id: string;
        permission_id: string;
        operation: DelegableOperation;
        purpose: PermissionPurpose;
        requested_fields: string[];
        environment: PermissionEnvironment;
      }>(
        `SELECT pd.id,
                pd.permission_id,
                pd.operation,
                pd.purpose,
                pd.requested_fields,
                pd.environment
           FROM permission_deliveries pd
           JOIN LATERAL (
             SELECT pde.event_type
               FROM permission_delivery_events pde
              WHERE pde.tenant_id = pd.tenant_id
                AND pde.legal_entity_id = pd.legal_entity_id
                AND pde.delivery_id = pd.id
              ORDER BY pde.event_seq DESC
              LIMIT 1
           ) latest ON TRUE
          WHERE latest.event_type IN ('queued', 'revalidated')
          ORDER BY pd.recorded_at ASC, pd.id ASC`,
      );

      const deliveredIds: string[] = [];
      const cancelledOnRevocationIds: string[] = [];
      const blockedExpiredIds: string[] = [];
      const blockedScopeIds: string[] = [];

      for (const item of pending.rows) {
        // Re-read the database clock immediately before evaluating each item so a grant
        // expiring mid-batch never releases subsequent deliveries.
        const itemNow = await resolveItemNow();
        const grant = await loadScopedPermissionInTx(client, scope, item.permission_id);
        if (!grant) {
          await client.query(
            `INSERT INTO permission_delivery_events (
               tenant_id, legal_entity_id, delivery_id, permission_id,
               event_type, reason_code, actor_id, recorded_at
             )
             VALUES ($1, $2, $3, $4, 'blocked_scope', 'PERMISSION_NOT_FOUND', $5, clock_timestamp())`,
            [scope.tenantId, scope.legalEntityId, item.id, item.permission_id, options.workerActorId],
          );
          blockedScopeIds.push(item.id);
          continue;
        }

        const evalRes = evaluateScopedPermission(
          grant,
          {
            tenantId: scope.tenantId,
            legalEntityId: scope.legalEntityId,
            authoritativeEntityRut,
            subjectPersonId: grant.subjectPersonId,
            applicationId: grant.applicationId,
            deviceId: grant.deviceId,
            environment: item.environment,
            purpose: item.purpose,
            checkpoint: 'deliver_result',
            operation: 'deliver_results',
            requestedFields: item.requested_fields,
          },
          itemNow,
        );

        const operationStillAllowed = grant.operations.includes(item.operation);
        if (evalRes.allowed && operationStillAllowed) {
          await client.query(
            `INSERT INTO permission_delivery_events (
               tenant_id, legal_entity_id, delivery_id, permission_id,
               event_type, reason_code, actor_id, recorded_at
             )
             VALUES ($1, $2, $3, $4, 'delivered', 'REVALIDATED_AT_DELIVERY', $5, clock_timestamp())`,
            [scope.tenantId, scope.legalEntityId, item.id, item.permission_id, options.workerActorId],
          );
          deliveredIds.push(item.id);
        } else if (evalRes.blockers.includes('PERMISSION_REVOKED')) {
          await client.query(
            `INSERT INTO permission_delivery_events (
               tenant_id, legal_entity_id, delivery_id, permission_id,
               event_type, reason_code, actor_id, recorded_at
             )
             VALUES ($1, $2, $3, $4, 'cancelled_on_revocation', 'PERMISSION_REVOKED', $5, clock_timestamp())`,
            [scope.tenantId, scope.legalEntityId, item.id, item.permission_id, options.workerActorId],
          );
          cancelledOnRevocationIds.push(item.id);
        } else if (
          evalRes.blockers.includes('PERMISSION_EXPIRED') ||
          evalRes.blockers.includes('PERMISSION_NOT_YET_VALID')
        ) {
          await client.query(
            `INSERT INTO permission_delivery_events (
               tenant_id, legal_entity_id, delivery_id, permission_id,
               event_type, reason_code, actor_id, recorded_at
             )
             VALUES ($1, $2, $3, $4, 'blocked_expired', 'PERMISSION_EXPIRED', $5, clock_timestamp())`,
            [scope.tenantId, scope.legalEntityId, item.id, item.permission_id, options.workerActorId],
          );
          blockedExpiredIds.push(item.id);
        } else {
          const reason = evalRes.blockers[0] ?? 'OPERATION_NOT_PERMITTED';
          await client.query(
            `INSERT INTO permission_delivery_events (
               tenant_id, legal_entity_id, delivery_id, permission_id,
               event_type, reason_code, actor_id, recorded_at
             )
             VALUES ($1, $2, $3, $4, 'blocked_scope', $5, $6, clock_timestamp())`,
            [scope.tenantId, scope.legalEntityId, item.id, item.permission_id, reason, options.workerActorId],
          );
          blockedScopeIds.push(item.id);
        }
      }

      return {
        deliveredIds,
        cancelledOnRevocationIds,
        blockedExpiredIds,
        blockedScopeIds,
      };
    },
    { serializeEntityWrites: true },
  );
}
