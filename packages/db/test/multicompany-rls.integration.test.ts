import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  assertRuntimeRole,
  createEntityInvitation,
  createPool,
  createRoutineTemplate,
  deleteTenantMembership,
  evaluateUserEntityInvitation,
  getLatestEntitySyncHeartbeat,
  listEntityInvitationAuditTrail,
  listEntityInvitations,
  listRoutineTemplates,
  listUserMemberships,
  recordEntitySyncHeartbeat,
  recordExternalNoticeDispatch,
  replicateRoutineTemplateToEntity,
  revokeEntityInvitation,
  upsertTenantMembership,
  withTenantTx,
  type TenantScope,
} from '../src/index.js';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';
const AUTH_URL =
  process.env.DATABASE_AUTH_URL ??
  'postgres://auth_runtime:auth_runtime_dev_only@127.0.0.1:5439/cotejo_dev';

function computeRutDv(digits: string): string {
  let sum = 0;
  let mul = 2;
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    sum += Number(digits[i]) * mul;
    mul = mul === 7 ? 2 : mul + 1;
  }
  const rem = 11 - (sum % 11);
  if (rem === 11) return '0';
  if (rem === 10) return 'K';
  return String(rem);
}

function makeUniqueRut(seedNum: number): string {
  const digits = String(70_000_000 + (seedNum % 25_000_000));
  return `${digits}-${computeRutDv(digits)}`;
}

describe('Issue #22 PG17 FORCE RLS & Append-Only Multi-Company Isolation', () => {
  const adminPool = createPool(ADMIN_URL);
  const runtimePool = createPool(RUNTIME_URL);
  const authPool = createPool(AUTH_URL);

  const runSalt = Number.parseInt(crypto.randomBytes(3).toString('hex'), 16);
  const tenantA = crypto.randomUUID();
  const tenantB = crypto.randomUUID();
  const entityA1 = crypto.randomUUID();
  const entityA2 = crypto.randomUUID();
  const entityB1 = crypto.randomUUID();

  const rutA1 = makeUniqueRut(runSalt + 1);
  const rutA2 = makeUniqueRut(runSalt + 2);
  const rutB1 = makeUniqueRut(runSalt + 3);

  const scopeA1: TenantScope = { tenantId: tenantA, legalEntityId: entityA1 };
  const scopeA2: TenantScope = { tenantId: tenantA, legalEntityId: entityA2 };
  const scopeB1: TenantScope = { tenantId: tenantB, legalEntityId: entityB1 };

  const userContributorId = `mc-rls-contrib-${crypto.randomUUID()}`;
  const userReviewerId = `mc-rls-reviewer-${crypto.randomUUID()}`;

  beforeAll(async () => {
    await assertRuntimeRole(runtimePool, 'app_runtime');
    await assertRuntimeRole(authPool, 'auth_runtime');

    await adminPool.query(
      `INSERT INTO tenants (id, name) VALUES ($1, 'Estudio Norte RLS'), ($2, 'Estudio Sur RLS')`,
      [tenantA, tenantB],
    );
    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES
         ($1, $2, 'Empresa A1 SpA', 'CL'),
         ($1, $3, 'Empresa A2 Ltda', 'CL'),
         ($4, $5, 'Empresa B1 SpA', 'CL')`,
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
    await authPool.query(
      `INSERT INTO "user" ("id", "name", "email", "emailVerified")
       VALUES
         ($1, 'Aportante Sintético', $2, true),
         ($3, 'Revisora Sintética', $4, true)`,
      [
        userContributorId,
        `${userContributorId}@synthetic.test`,
        userReviewerId,
        `${userReviewerId}@synthetic.test`,
      ],
    );
  });

  afterAll(async () => {
    await runtimePool.end();
    await authPool.end();
    await adminPool.end();
  });

  it('enforces FORCE RLS isolation and append-only immutability (zero UPDATE/DELETE) across all 5 new tables', async () => {
    const validFrom = new Date(Date.now() - 60_000);
    const validUntil = new Date(Date.now() + 86_400_000);

    const invA1 = await createEntityInvitation(runtimePool, scopeA1, {
      firmId: 'firm-norte',
      firmName: 'Estudio Contable Norte',
      inviteeUserId: userReviewerId,
      inviteeEmail: `${userReviewerId}@synthetic.test`,
      role: 'analyst',
      capabilities: ['read', 'review'],
      allowedMobileFields: ['status', 'urgency', 'responsible', 'validity', 'coverage', 'last_sync'],
      validFrom,
      validUntil,
      invitedByActorId: 'owner-a1@synthetic.test',
    });

    const tplA1 = await createRoutineTemplate(runtimePool, scopeA1, {
      rawDefinition: {
        templateKey: 'weekly-check-rls',
        name: 'Control semanal',
        description: 'Plantilla declarativa sin datos.',
        scheduleCadence: 'weekly',
        requiredSources: ['sii_rcv', 'sii_rpetc', 'bank_feed'],
        ruleSpecs: [],
      },
      createdByActorId: 'owner-a1@synthetic.test',
    });

    const hbA1 = await recordEntitySyncHeartbeat(runtimePool, scopeA1, {
      deviceId: 'laptop-a1-01',
      deviceState: 'device_offline',
      lastSyncAt: new Date(Date.now() - 3_600_000),
      reportedByActorId: 'owner-a1@synthetic.test',
    });

    const noticeA1 = await recordExternalNoticeDispatch(runtimePool, scopeA1, {
      eventCategory: 'sync_offline',
      urgency: 'high',
      recipientUserId: userReviewerId,
      webBaseUrl: 'http://127.0.0.1:4100',
    });

    // Entity A2 (same tenant, different RUT) and Entity B1 (different tenant) see ZERO rows of A1
    for (const foreignScope of [scopeA2, scopeB1]) {
      expect(await listEntityInvitations(runtimePool, foreignScope)).toEqual([]);
      expect(await listEntityInvitationAuditTrail(runtimePool, foreignScope)).toEqual([]);
      expect(await listRoutineTemplates(runtimePool, foreignScope)).toEqual([]);
      expect(await getLatestEntitySyncHeartbeat(runtimePool, foreignScope)).toBeNull();
    }

    // Cross-entity INSERT forged under scopeB1 targeting scopeA1 MUST be blocked by FORCE RLS
    await expect(
      withTenantTx(runtimePool, scopeB1, (client) =>
        client.query(
          `INSERT INTO entity_sync_heartbeats
             (id, tenant_id, legal_entity_id, device_id, device_state, reported_by_actor_id)
           VALUES ($1, $2, $3, 'spoof', 'online', 'attacker')`,
          [crypto.randomUUID(), tenantA, entityA1],
        ),
      ),
    ).rejects.toThrow(/row-level security/i);

    // Append-only immutability: UPDATE and DELETE by app_runtime MUST fail (42501) on all 5 tables
    const immutabilityChecks: Array<[string, string, string]> = [
      ['entity_invitations', invA1.id, 'UPDATE entity_invitations SET firm_name = $1 WHERE id = $2'],
      ['entity_invitation_events', invA1.latestEvent!.id, 'UPDATE entity_invitation_events SET reason_code = $1 WHERE id = $2'],
      ['routine_templates', tplA1.id, 'UPDATE routine_templates SET name = $1 WHERE id = $2'],
      ['entity_sync_heartbeats', hbA1.id, 'UPDATE entity_sync_heartbeats SET device_id = $1 WHERE id = $2'],
      ['external_notice_dispatches', noticeA1.record.id, 'UPDATE external_notice_dispatches SET urgency = $1 WHERE id = $2'],
    ];

    for (const [table, rowId, updateSql] of immutabilityChecks) {
      await expect(
        withTenantTx(runtimePool, scopeA1, (client) => client.query(updateSql, ['mutated', rowId])),
      ).rejects.toThrow(/permission denied/i);

      await expect(
        withTenantTx(runtimePool, scopeA1, (client) =>
          client.query(`DELETE FROM ${table} WHERE id = $1`, [rowId]),
        ),
      ).rejects.toThrow(/permission denied/i);
    }

    // Preserves migration 005 hardening: app_runtime still has ZERO SELECT on tenant_memberships
    await expect(
      withTenantTx(runtimePool, scopeA1, (client) =>
        client.query('SELECT id FROM tenant_memberships LIMIT 1'),
      ),
    ).rejects.toThrow(/permission denied/i);
  });

  it('replicates only declarative template definitions to a second RUT and revokes/removes entities cleanly without touching audit or sibling entities', async () => {
    const validFrom = new Date(Date.now() - 60_000);
    const validUntil = new Date(Date.now() + 86_400_000);

    // auth_runtime supports the separated 'document_contributor' role and selective removal
    await upsertTenantMembership(authPool, {
      userId: userContributorId,
      tenantId: tenantA,
      legalEntityId: entityA1,
      role: 'document_contributor',
    });
    await upsertTenantMembership(authPool, {
      userId: userContributorId,
      tenantId: tenantA,
      legalEntityId: entityA2,
      role: 'viewer',
    });

    const beforeRemove = await listUserMemberships(authPool, userContributorId);
    expect(beforeRemove.map((m) => [m.legalEntityId, m.role])).toEqual(
      expect.arrayContaining([
        [entityA1, 'document_contributor'],
        [entityA2, 'viewer'],
      ]),
    );

    // Replicate template from A1 -> A2: ONLY definition copied, ZERO dossiers/credentials/permissions
    const replicated = await replicateRoutineTemplateToEntity(runtimePool, scopeA1, scopeA2, {
      templateKey: 'weekly-check-rls',
      actorId: 'analyst@synthetic.test',
    });
    expect(replicated.copiedDossiers).toBe(0);
    expect(replicated.copiedCredentials).toBe(0);
    expect(replicated.copiedPermissions).toBe(0);
    expect(replicated.template.legalEntityId).toBe(entityA2);
    expect(replicated.template.replicatedFromTemplateKey).toBe('weekly-check-rls');

    // A2 did NOT inherit A1's invitations or heartbeats
    expect(await listEntityInvitations(runtimePool, scopeA2)).toEqual([]);
    expect(await getLatestEntitySyncHeartbeat(runtimePool, scopeA2)).toBeNull();

    // Create separate invitation for A1, revoke it, and remove A1 membership while A2 remains intact
    const invContrib = await createEntityInvitation(runtimePool, scopeA1, {
      firmId: 'firm-norte',
      firmName: 'Estudio Contable Norte',
      inviteeUserId: userContributorId,
      inviteeEmail: `${userContributorId}@synthetic.test`,
      role: 'document_contributor',
      capabilities: ['read', 'contribute_documents'],
      validFrom,
      validUntil,
      invitedByActorId: 'owner-a1@synthetic.test',
    });

    const evalBefore = await evaluateUserEntityInvitation(runtimePool, scopeA1, {
      userId: userContributorId,
      requiredCapability: 'contribute_documents',
    });
    expect(evalBefore?.evaluation.allowed).toBe(true);

    await revokeEntityInvitation(runtimePool, scopeA1, {
      invitationId: invContrib.id,
      actorId: 'owner-a1@synthetic.test',
      reasonCode: 'ENTITY_REMOVED_TEST',
      mode: 'removed',
    });
    const removedMem = await deleteTenantMembership(authPool, userContributorId, scopeA1);
    expect(removedMem.removed).toBe(true);

    // Immediately denied on A1, while A2 membership is untouched and A1's owner retains full audit trail
    const evalAfter = await evaluateUserEntityInvitation(runtimePool, scopeA1, {
      userId: userContributorId,
      requiredCapability: 'read',
    });
    expect(evalAfter?.evaluation.allowed).toBe(false);
    expect(evalAfter?.evaluation.blockers).toContain('INVITATION_REMOVED');

    const remainingMemberships = await listUserMemberships(authPool, userContributorId);
    expect(remainingMemberships.map((m) => m.legalEntityId)).toEqual([entityA2]);

    const auditTrailA1 = await listEntityInvitationAuditTrail(runtimePool, scopeA1);
    expect(auditTrailA1.some((e) => e.invitationId === invContrib.id && e.eventType === 'removed')).toBe(
      true,
    );
  });
});
