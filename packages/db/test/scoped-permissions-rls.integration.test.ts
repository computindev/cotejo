import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { CHECKPOINT_REQUIRED_OPERATION, type PermissionCheckpoint } from '@cotejo/core';
import {
  assertRuntimeRole,
  createPool,
  enqueuePermissionDelivery,
  grantScopedPermission,
  listPermissionDeliveries,
  listScopedPermissions,
  processPendingPermissionDeliveries,
  revalidateScopedPermission,
  revokeScopedPermission,
  updateScopedPermission,
  withTenantTx,
} from '../src/index.js';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';

describe('PostgreSQL 17 Scoped Entity Permissions & Delivery Queue (014 FORCE RLS)', () => {
  let adminPool: pg.Pool;
  let runtimePool: pg.Pool;

  const tenantA = crypto.randomUUID();
  const entityA1 = crypto.randomUUID();
  const entityA2 = crypto.randomUUID();
  const tenantB = crypto.randomUUID();
  const entityB1 = crypto.randomUUID();

  const rutA1 = '76010001-9';
  const rutA2 = '76010002-7';
  const rutB1 = '76020001-3';

  beforeAll(async () => {
    adminPool = createPool(ADMIN_URL);
    runtimePool = createPool(RUNTIME_URL);
    await assertRuntimeRole(runtimePool);

    await adminPool.query(
      `INSERT INTO tenants (id, name) VALUES ($1, 'Perm Org A'), ($2, 'Perm Org B')`,
      [tenantA, tenantB],
    );
    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES
         ($1, $2, 'Perm Entity A1 SpA', 'CL'),
         ($1, $3, 'Perm Entity A2 Ltda', 'CL'),
         ($4, $5, 'Perm Entity B1 SpA', 'CL')`,
      [tenantA, entityA1, entityA2, tenantB, entityB1],
    );
    await adminPool.query(
      `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
       VALUES
         ($1, $2, $3, 'CL_RUT', $4),
         ($1, $5, $6, 'CL_RUT', $7),
         ($8, $9, $10, 'CL_RUT', $11)`,
      [
        tenantA,
        entityA1,
        crypto.randomUUID(),
        rutA1,
        entityA2,
        crypto.randomUUID(),
        rutA2,
        tenantB,
        entityB1,
        crypto.randomUUID(),
        rutB1,
      ],
    );
  });

  afterAll(async () => {
    await runtimePool.end();
    await adminPool.end();
  });

  it('enforces append-only immutability (zero UPDATE, zero DELETE) for app_runtime on all 4 permission tables', async () => {
    const scope = { tenantId: tenantA, legalEntityId: entityA1 };
    const now = new Date();
    const grant = await grantScopedPermission(runtimePool, scope, {
      subjectPersonId: 'person-immut-1',
      applicationId: 'cotejo-cli',
      deviceId: 'device-01',
      environment: 'local',
      purpose: 'review_obligations',
      operations: ['start_review', 'deliver_results'],
      allowedFields: ['obligation.folio'],
      validFrom: new Date(now.getTime() - 60_000),
      validUntil: new Date(now.getTime() + 3_600_000),
      grantedByActorId: 'owner-a1',
    });

    for (const sql of [
      `UPDATE scoped_permissions SET purpose = 'export_batch' WHERE id = $1`,
      `DELETE FROM scoped_permissions WHERE id = $1`,
      `UPDATE scoped_permission_events SET event_type = 'granted' WHERE permission_id = $1`,
      `DELETE FROM scoped_permission_events WHERE permission_id = $1`,
      `UPDATE permission_deliveries SET payload_ref = 'tampered' WHERE permission_id = $1`,
      `DELETE FROM permission_deliveries WHERE permission_id = $1`,
      `UPDATE permission_delivery_events SET event_type = 'delivered' WHERE permission_id = $1`,
      `DELETE FROM permission_delivery_events WHERE permission_id = $1`,
    ]) {
      await expect(
        withTenantTx(runtimePool, scope, async (client) => {
          await client.query(sql, [grant.id]);
        }),
      ).rejects.toThrow(/permission denied/i);
    }
  });

  it('resolves authoritative entity RUT from DB, rejects client-spoofed RUTs and approval delegation', async () => {
    const scopeA1 = { tenantId: tenantA, legalEntityId: entityA1 };
    const now = new Date();

    // Spoofed RUT pointing to Entity A2 is rejected.
    await expect(
      grantScopedPermission(runtimePool, scopeA1, {
        subjectPersonId: 'person-1',
        applicationId: 'cotejo-web',
        deviceId: 'dev-1',
        environment: 'local',
        purpose: 'review_obligations',
        operations: ['start_review'],
        allowedFields: ['obligation.folio'],
        validFrom: new Date(now.getTime() - 60_000),
        validUntil: new Date(now.getTime() + 3_600_000),
        grantedByActorId: 'owner-a1',
        claimedEntityRut: rutA2,
      }),
    ).rejects.toThrow(/CLIENT_RUT_UNTRUSTED_MISMATCH/);

    // Delegating approve_for_payment is always forbidden.
    await expect(
      grantScopedPermission(runtimePool, scopeA1, {
        subjectPersonId: 'person-1',
        applicationId: 'cotejo-web',
        deviceId: 'dev-1',
        environment: 'local',
        purpose: 'review_obligations',
        operations: ['start_review', 'approve_for_payment'],
        allowedFields: ['obligation.folio'],
        validFrom: new Date(now.getTime() - 60_000),
        validUntil: new Date(now.getTime() + 3_600_000),
        grantedByActorId: 'owner-a1',
      }),
    ).rejects.toThrow(/APPROVAL_DELEGATION_FORBIDDEN/);

    // Valid grant stores canonical server-derived RUT from tax_identifiers.
    const granted = await grantScopedPermission(runtimePool, scopeA1, {
      subjectPersonId: 'person-1',
      applicationId: 'cotejo-web',
      deviceId: 'dev-1',
      environment: 'local',
      purpose: 'review_obligations',
      operations: ['start_review', 'resume_review', 'share_evidence', 'export_batch', 'deliver_results'],
      allowedFields: ['obligation.folio', 'assessment.result'],
      validFrom: new Date(now.getTime() - 60_000),
      validUntil: new Date(now.getTime() + 3_600_000),
      grantedByActorId: 'owner-a1',
    });
    expect(granted.entityRut).toBe(rutA1);
  });

  it('isolates 2 organizations and 2 RUTs within the same organization across queries, revalidation and background delivery workers', async () => {
    const scopeA1 = { tenantId: tenantA, legalEntityId: entityA1 };
    const scopeA2 = { tenantId: tenantA, legalEntityId: entityA2 };
    const scopeB1 = { tenantId: tenantB, legalEntityId: entityB1 };
    const now = new Date();
    const validFrom = new Date(now.getTime() - 60_000);
    const validUntil = new Date(now.getTime() + 3_600_000);

    const grantA1 = await grantScopedPermission(runtimePool, scopeA1, {
      subjectPersonId: 'reviewer-a1',
      applicationId: 'bpo-worker',
      deviceId: 'node-01',
      environment: 'certification',
      purpose: 'deliver_results',
      operations: ['start_review', 'resume_review', 'share_evidence', 'export_batch', 'deliver_results'],
      allowedFields: ['obligation.folio', 'assessment.result'],
      validFrom,
      validUntil,
      grantedByActorId: 'owner-a1',
    });

    const grantA2 = await grantScopedPermission(runtimePool, scopeA2, {
      subjectPersonId: 'reviewer-a2',
      applicationId: 'bpo-worker',
      deviceId: 'node-02',
      environment: 'certification',
      purpose: 'deliver_results',
      operations: ['start_review', 'deliver_results'],
      allowedFields: ['obligation.folio'],
      validFrom,
      validUntil,
      grantedByActorId: 'owner-a2',
    });

    const grantB1 = await grantScopedPermission(runtimePool, scopeB1, {
      subjectPersonId: 'reviewer-b1',
      applicationId: 'bpo-worker',
      deviceId: 'node-03',
      environment: 'certification',
      purpose: 'deliver_results',
      operations: ['start_review', 'deliver_results'],
      allowedFields: ['obligation.folio'],
      validFrom,
      validUntil,
      grantedByActorId: 'owner-b1',
    });

    // Zero cross-entity or cross-tenant rows in listScopedPermissions.
    const listA1 = await listScopedPermissions(runtimePool, scopeA1);
    const listA2 = await listScopedPermissions(runtimePool, scopeA2);
    const listB1 = await listScopedPermissions(runtimePool, scopeB1);
    expect(listA1.some((p) => p.id === grantA1.id)).toBe(true);
    expect(listA1.some((p) => p.id === grantA2.id || p.id === grantB1.id)).toBe(false);
    expect(listA2.map((p) => p.id)).toEqual([grantA2.id]);
    expect(listB1.map((p) => p.id)).toEqual([grantB1.id]);

    // Cross-entity & cross-tenant revalidation returns null (invisible under FORCE RLS).
    expect(
      await revalidateScopedPermission(runtimePool, scopeA2, {
        permissionId: grantA1.id,
        subjectPersonId: 'reviewer-a1',
        applicationId: 'bpo-worker',
        deviceId: 'node-01',
        environment: 'certification',
        purpose: 'deliver_results',
        checkpoint: 'start',
        operation: 'start_review',
        requestedFields: ['obligation.folio'],
      }),
    ).toBeNull();
    expect(
      await revalidateScopedPermission(runtimePool, scopeB1, {
        permissionId: grantA1.id,
        subjectPersonId: 'reviewer-a1',
        applicationId: 'bpo-worker',
        deviceId: 'node-01',
        environment: 'certification',
        purpose: 'deliver_results',
        checkpoint: 'start',
        operation: 'start_review',
        requestedFields: ['obligation.folio'],
      }),
    ).toBeNull();

    // Enqueue one delivery per entity (A1, A2, B1).
    const delivA1 = await enqueuePermissionDelivery(runtimePool, scopeA1, {
      permissionId: grantA1.id,
      subjectPersonId: 'reviewer-a1',
      applicationId: 'bpo-worker',
      deviceId: 'node-01',
      environment: 'certification',
      purpose: 'deliver_results',
      operation: 'deliver_results',
      requestedFields: ['obligation.folio'],
      payloadRef: 'pack-a1-001',
      actorId: 'worker-a1',
    });
    const delivA2 = await enqueuePermissionDelivery(runtimePool, scopeA2, {
      permissionId: grantA2.id,
      subjectPersonId: 'reviewer-a2',
      applicationId: 'bpo-worker',
      deviceId: 'node-02',
      environment: 'certification',
      purpose: 'deliver_results',
      operation: 'deliver_results',
      requestedFields: ['obligation.folio'],
      payloadRef: 'pack-a2-001',
      actorId: 'worker-a2',
    });
    const delivB1 = await enqueuePermissionDelivery(runtimePool, scopeB1, {
      permissionId: grantB1.id,
      subjectPersonId: 'reviewer-b1',
      applicationId: 'bpo-worker',
      deviceId: 'node-03',
      environment: 'certification',
      purpose: 'deliver_results',
      operation: 'deliver_results',
      requestedFields: ['obligation.folio'],
      payloadRef: 'pack-b1-001',
      actorId: 'worker-b1',
    });

    // Background worker for A2 processes ONLY A2's delivery — never A1 or B1!
    const processedA2 = await processPendingPermissionDeliveries(runtimePool, scopeA2, {
      workerActorId: 'bg-worker-a2',
    });
    expect(processedA2.deliveredIds).toEqual([delivA2.id]);
    expect(processedA2.deliveredIds).not.toContain(delivA1.id);
    expect(processedA2.deliveredIds).not.toContain(delivB1.id);

    // A1 and B1 deliveries remain untouched (`queued`) under their respective scopes.
    expect((await listPermissionDeliveries(runtimePool, scopeA1)).find((d) => d.id === delivA1.id)?.latestStatus).toBe('queued');
    expect((await listPermissionDeliveries(runtimePool, scopeB1)).find((d) => d.id === delivB1.id)?.latestStatus).toBe('queued');
  });

  it('revalidates all 5 checkpoints, cancels pending deliveries on in-flight revocation, and blocks expired grants with zero deliveries', async () => {
    const scope = { tenantId: tenantA, legalEntityId: entityA1 };
    const now = new Date();
    const validFrom = new Date(now.getTime() - 60_000);
    const validUntil = new Date(now.getTime() + 3_600_000);

    const grant = await grantScopedPermission(runtimePool, scope, {
      subjectPersonId: 'person-lifecycle',
      applicationId: 'cotejo-web',
      deviceId: 'device-lifecycle',
      environment: 'local',
      purpose: 'review_obligations',
      operations: ['start_review', 'resume_review', 'share_evidence', 'export_batch', 'deliver_results'],
      allowedFields: ['obligation.folio', 'assessment.result'],
      validFrom,
      validUntil,
      grantedByActorId: 'owner-a1',
    });

    // All 5 checkpoints pass while active & unexpired.
    for (const checkpoint of [
      'start',
      'resume',
      'share_evidence',
      'export',
      'deliver_result',
    ] as PermissionCheckpoint[]) {
      const ev = await revalidateScopedPermission(runtimePool, scope, {
        permissionId: grant.id,
        subjectPersonId: 'person-lifecycle',
        applicationId: 'cotejo-web',
        deviceId: 'device-lifecycle',
        environment: 'local',
        purpose: 'review_obligations',
        checkpoint,
        operation: CHECKPOINT_REQUIRED_OPERATION[checkpoint],
        requestedFields: ['obligation.folio'],
      });
      expect(ev?.allowed).toBe(true);
    }

    // Narrow allowed fields via append-only update event -> removed field is now blocked.
    await updateScopedPermission(runtimePool, scope, {
      permissionId: grant.id,
      actorId: 'owner-a1',
      operations: ['start_review', 'deliver_results'],
      allowedFields: ['obligation.folio'],
      validFrom,
      validUntil,
      reasonCode: 'NARROW_FIELDS',
    });
    const afterNarrow = await revalidateScopedPermission(runtimePool, scope, {
      permissionId: grant.id,
      subjectPersonId: 'person-lifecycle',
      applicationId: 'cotejo-web',
      deviceId: 'device-lifecycle',
      environment: 'local',
      purpose: 'review_obligations',
      checkpoint: 'share_evidence',
      operation: 'share_evidence',
      requestedFields: ['assessment.result'],
    });
    expect(afterNarrow?.allowed).toBe(false);
    expect(afterNarrow?.blockers).toEqual(
      expect.arrayContaining(['OPERATION_NOT_PERMITTED', 'FIELD_NOT_PERMITTED']),
    );

    // Enqueue a pending delivery, then revoke the permission in flight.
    const queued = await enqueuePermissionDelivery(runtimePool, scope, {
      permissionId: grant.id,
      subjectPersonId: 'person-lifecycle',
      applicationId: 'cotejo-web',
      deviceId: 'device-lifecycle',
      environment: 'local',
      purpose: 'review_obligations',
      operation: 'deliver_results',
      requestedFields: ['obligation.folio'],
      payloadRef: 'pack-revoke-in-flight',
      actorId: 'worker-1',
    });

    const revoked = await revokeScopedPermission(runtimePool, scope, {
      permissionId: grant.id,
      actorId: 'owner-a1',
      reasonCode: 'REVOKED_BY_OWNER',
    });
    expect(revoked.status).toBe('revoked');
    expect(revoked.alreadyRevoked).toBe(false);
    expect(revoked.cancelledDeliveryIds).toEqual([queued.id]);

    // Delivery record shows minimal cancellation trail; background worker delivers ZERO items.
    const deliveriesAfterRevoke = await listPermissionDeliveries(runtimePool, scope);
    expect(deliveriesAfterRevoke.find((d) => d.id === queued.id)).toMatchObject({
      latestStatus: 'cancelled_on_revocation',
      latestReasonCode: 'REVOKED_BY_OWNER',
    });
    const afterRevokeRun = await processPendingPermissionDeliveries(runtimePool, scope, {
      workerActorId: 'bg-worker-after-revoke',
    });
    expect(afterRevokeRun.deliveredIds).not.toContain(queued.id);

    // Terminal revocation: subsequent update and revalidation are rejected.
    await expect(
      updateScopedPermission(runtimePool, scope, {
        permissionId: grant.id,
        actorId: 'owner-a1',
        operations: ['start_review'],
        allowedFields: ['obligation.folio'],
        validFrom,
        validUntil,
        reasonCode: 'TRY_REACTIVATE',
      }),
    ).rejects.toThrow(/PERMISSION_ALREADY_REVOKED/);

    // Expiration test: enqueue while active, then process at validUntil -> blocked_expired (0 deliveries).
    const expGrant = await grantScopedPermission(runtimePool, scope, {
      subjectPersonId: 'person-exp',
      applicationId: 'cotejo-web',
      deviceId: 'device-exp',
      environment: 'local',
      purpose: 'deliver_results',
      operations: ['start_review', 'deliver_results'],
      allowedFields: ['obligation.folio'],
      validFrom,
      validUntil,
      grantedByActorId: 'owner-a1',
    });
    const expQueued = await enqueuePermissionDelivery(runtimePool, scope, {
      permissionId: expGrant.id,
      subjectPersonId: 'person-exp',
      applicationId: 'cotejo-web',
      deviceId: 'device-exp',
      environment: 'local',
      purpose: 'deliver_results',
      operation: 'deliver_results',
      requestedFields: ['obligation.folio'],
      payloadRef: 'pack-expired-001',
      actorId: 'worker-exp',
    });
    const expiredRun = await processPendingPermissionDeliveries(runtimePool, scope, {
      workerActorId: 'bg-worker-exp',
      evaluatedAtOverride: validUntil,
    });
    expect(expiredRun.deliveredIds).not.toContain(expQueued.id);
    expect(expiredRun.blockedExpiredIds).toContain(expQueued.id);
  });

  it('orders same-timestamp events monotonically via event_seq and refreshes clock per delivery item mid-batch', async () => {
    const scope = { tenantId: tenantA, legalEntityId: entityA2 };
    const now = new Date();
    const validFrom = new Date(now.getTime() - 60_000);
    const validUntil = new Date(now.getTime() + 60_000);

    // 1. Even if a grant and revocation share the exact same recorded_at timestamp AND
    // the revocation has a lexicographically smaller UUID, event_seq DESC ensures revocation wins!
    const grant = await grantScopedPermission(runtimePool, scope, {
      subjectPersonId: 'person-seq-test',
      applicationId: 'cotejo-cli',
      deviceId: 'dev-seq',
      environment: 'local',
      purpose: 'deliver_results',
      operations: ['start_review', 'deliver_results'],
      allowedFields: ['obligation.folio'],
      validFrom,
      validUntil,
      grantedByActorId: 'owner-a2',
    });

    await withTenantTx(
      runtimePool,
      scope,
      async (client) => {
        const sameTimestamp = new Date('2026-12-01T12:00:00.000Z');
        const highId = `ff${crypto.randomUUID().slice(2)}`;
        const lowId = `00${crypto.randomUUID().slice(2)}`;
        await client.query(
          `INSERT INTO scoped_permission_events (
             id, tenant_id, legal_entity_id, permission_id, event_type, actor_id,
             operations, allowed_fields, valid_from, valid_until, reason_code, recorded_at
           )
           VALUES
             ($9, $1, $2, $3, 'updated', 'owner-a2', $4, $5, $6, $7, 'TIE_UPDATE', $8),
             ($10, $1, $2, $3, 'revoked', 'owner-a2', $4, $5, $6, $7, 'TIE_REVOKE', $8)`,
          [
            scope.tenantId,
            scope.legalEntityId,
            grant.id,
            ['start_review', 'deliver_results'],
            ['obligation.folio'],
            validFrom,
            validUntil,
            sameTimestamp,
            highId,
            lowId,
          ],
        );
      },
      { serializeEntityWrites: true },
    );

    const afterTie = await revalidateScopedPermission(runtimePool, scope, {
      permissionId: grant.id,
      subjectPersonId: 'person-seq-test',
      applicationId: 'cotejo-cli',
      deviceId: 'dev-seq',
      environment: 'local',
      purpose: 'deliver_results',
      checkpoint: 'deliver_result',
      operation: 'deliver_results',
      requestedFields: ['obligation.folio'],
    });
    expect(afterTie?.allowed).toBe(false);
    expect(afterTie?.blockers).toContain('PERMISSION_REVOKED');

    // 2. Per-item clock refresh: two queued items under a grant that expires between item 1 and item 2.
    const midGrant = await grantScopedPermission(runtimePool, scope, {
      subjectPersonId: 'person-mid-exp',
      applicationId: 'cotejo-cli',
      deviceId: 'dev-mid',
      environment: 'local',
      purpose: 'deliver_results',
      operations: ['start_review', 'deliver_results'],
      allowedFields: ['obligation.folio'],
      validFrom,
      validUntil,
      grantedByActorId: 'owner-a2',
    });
    const d1 = await enqueuePermissionDelivery(runtimePool, scope, {
      permissionId: midGrant.id,
      subjectPersonId: 'person-mid-exp',
      applicationId: 'cotejo-cli',
      deviceId: 'dev-mid',
      environment: 'local',
      purpose: 'deliver_results',
      operation: 'deliver_results',
      requestedFields: ['obligation.folio'],
      payloadRef: 'mid-batch-1',
      actorId: 'worker-mid',
    });
    const d2 = await enqueuePermissionDelivery(runtimePool, scope, {
      permissionId: midGrant.id,
      subjectPersonId: 'person-mid-exp',
      applicationId: 'cotejo-cli',
      deviceId: 'dev-mid',
      environment: 'local',
      purpose: 'deliver_results',
      operation: 'deliver_results',
      requestedFields: ['obligation.folio'],
      payloadRef: 'mid-batch-2',
      actorId: 'worker-mid',
    });

    let tick = 0;
    const midBatchRun = await processPendingPermissionDeliveries(runtimePool, scope, {
      workerActorId: 'bg-worker-mid',
      evaluatedAtOverride: () => {
        tick += 1;
        return tick === 1 ? new Date(validUntil.getTime() - 1) : validUntil;
      },
    });
    expect(midBatchRun.deliveredIds).toContain(d1.id);
    expect(midBatchRun.deliveredIds).not.toContain(d2.id);
    expect(midBatchRun.blockedExpiredIds).toContain(d2.id);
  });
});
