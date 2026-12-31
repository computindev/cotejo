import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  createDirectDeterministicRunner,
  createInMemoryInvestigationMemoryStore,
  createPiDurableCoordinatorAdapter,
  createSimulatedPiDurableRuntime,
  type InvestigationRuntimePorts,
} from '@cotejo/adapters/durable';
import {
  checkCanaryLeakage,
  type LiveInvestigationFacts,
  type ResumeActorContext,
} from '@cotejo/core';
import {
  assertRuntimeRole,
  createPool,
  grantScopedPermission,
  listScopedPermissions,
  revalidateScopedPermission,
  revokeScopedPermission,
} from '@cotejo/db';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';

describe('Resumable Investigations backed by PG17 FORCE RLS Scoped Permissions (Issue #23)', () => {
  let adminPool: pg.Pool;
  let runtimePool: pg.Pool;

  const tenantId = crypto.randomUUID();
  const entityA = crypto.randomUUID();
  const entityB = crypto.randomUUID();
  const rutA = '76111222-8';
  const rutB = '77222333-1';

  const canaries = Object.freeze({
    rutA,
    companyA: 'Taller del Lago Sintetico SpA',
    amount1107: '17150000',
    // Use the full obligation reference rather than bare 4-hex-digit "8041",
    // which collides randomly with generated UUIDs (tenantId, entityId, permissionId).
    folio8041: 'doc-folio-8041',
    bankAccount: 'CTA-001234567890',
  });

  beforeAll(async () => {
    adminPool = createPool(ADMIN_URL);
    runtimePool = createPool(RUNTIME_URL);
    await assertRuntimeRole(runtimePool);

    await adminPool.query(
      `INSERT INTO tenants (id, name) VALUES ($1, 'Resumable Inv Tenant')`,
      [tenantId],
    );
    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES
         ($1, $2, 'Taller del Lago Sintetico SpA', 'CL'),
         ($1, $3, 'Otra Empresa Sintetica Ltda', 'CL')`,
      [tenantId, entityA, entityB],
    );
    await adminPool.query(
      `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
       VALUES
         ($1, $2, $3, 'CL_RUT', $4),
         ($1, $5, $6, 'CL_RUT', $7)`,
      [
        tenantId,
        entityA,
        crypto.randomUUID(),
        rutA,
        entityB,
        crypto.randomUUID(),
        rutB,
      ],
    );
  });

  afterAll(async () => {
    await runtimePool.end();
    await adminPool.end();
  });

  it('reproduces 09:00 -> 11:07 ($17.150.000 / 30 docs vs 0 details on PG17 revocation) identically WITH and WITHOUT Pi Durable', async () => {
    const scopeA = { tenantId, legalEntityId: entityA };
    const scopeB = { tenantId, legalEntityId: entityB };

    const now = new Date();
    const validFrom = new Date(now.getTime() - 60_000);
    const validUntil = new Date(now.getTime() + 60 * 60 * 1000);

    const comparative: Record<string, unknown> = {};

    for (const mode of ['direct_deterministic', 'pi_durable'] as const) {
      const deviceDesktop = `desktop-${mode}`;
      const deviceMobile = `mobile-${mode}`;

      // 1. Grant scoped permissions in PG17 under app_runtime FORCE RLS
      const desktopGrant = await grantScopedPermission(runtimePool, scopeA, {
        subjectPersonId: `owner-${mode}`,
        applicationId: 'cotejo-agent',
        deviceId: deviceDesktop,
        environment: 'local',
        purpose: 'review_obligations',
        operations: ['start_review', 'resume_review'],
        allowedFields: ['batch.summary', 'cession.delta'],
        validFrom,
        validUntil,
        grantedByActorId: 'owner-admin',
      });

      const mobileGrant = await grantScopedPermission(runtimePool, scopeA, {
        subjectPersonId: `owner-${mode}`,
        applicationId: 'cotejo-agent',
        deviceId: deviceMobile,
        environment: 'local',
        purpose: 'review_obligations',
        operations: ['start_review', 'resume_review'],
        allowedFields: ['batch.summary', 'cession.delta'],
        validFrom,
        validUntil,
        grantedByActorId: 'owner-admin',
      });

      // Entity B grant for cross-entity isolation check
      await grantScopedPermission(runtimePool, scopeB, {
        subjectPersonId: `owner-${mode}`,
        applicationId: 'cotejo-agent',
        deviceId: deviceMobile,
        environment: 'local',
        purpose: 'review_obligations',
        operations: ['start_review', 'resume_review'],
        allowedFields: ['batch.summary', 'cession.delta'],
        validFrom,
        validUntil,
        grantedByActorId: 'owner-admin',
      });

      let revision = 3;
      let readFactsCalls = 0;

      const makeFacts = (): LiveInvestigationFacts =>
        revision === 3
          ? {
              tenantId,
              legalEntityId: entityA,
              authoritativeEntityRut: rutA,
              caseRefId: `batch-viernes-${mode}`,
              dossierRevision: 3,
              cutAt: now.toISOString(),
              validUntil: validUntil.toISOString(),
              approvedCount: 31,
              approvedTotalClp: 18_400_000,
              heldCount: 3,
              heldTotalClp: 3_920_000,
              policyVersion: 2,
              authorizedPayeeBindingsHash: '00112233445566778899aabbccddeeff',
              changes: [],
            }
          : {
              tenantId,
              legalEntityId: entityA,
              authoritativeEntityRut: rutA,
              caseRefId: `batch-viernes-${mode}`,
              dossierRevision: 4,
              cutAt: new Date(now.getTime() + 1000).toISOString(),
              validUntil: validUntil.toISOString(),
              approvedCount: 30,
              approvedTotalClp: 17_150_000,
              heldCount: 4,
              heldTotalClp: 5_170_000,
              policyVersion: 2,
              authorizedPayeeBindingsHash: '00112233445566778899aabbccddeeff',
              changes: [
                {
                  obligationRef: 'doc-folio-8041',
                  changeKind: 'cession_detected',
                  amountClp: 1_250_000,
                  reasonCode: 'LATE_CESSION_DETECTED',
                },
              ],
            };

      const ports: InvestigationRuntimePorts = {
        clock: () => new Date(),
        // Live permission resolved directly from PG17 app_runtime FORCE RLS!
        readLivePermission: async (actor: ResumeActorContext) => {
          const scope = { tenantId: actor.tenantId, legalEntityId: actor.legalEntityId };
          const all = await listScopedPermissions(runtimePool, scope);
          const matching = all.find(
            (p) =>
              p.subjectPersonId === actor.subjectPersonId &&
              p.deviceId === actor.deviceId &&
              p.applicationId === actor.applicationId &&
              p.purpose === actor.purpose,
          );
          if (!matching) return null;
          // Double-check against authoritative PG17 revalidation checkpoint
          await revalidateScopedPermission(runtimePool, scope, {
            permissionId: matching.id,
            subjectPersonId: actor.subjectPersonId,
            applicationId: actor.applicationId,
            deviceId: actor.deviceId,
            environment: actor.environment,
            purpose: actor.purpose,
            checkpoint: 'resume',
            operation: 'resume_review',
            requestedFields: actor.requestedFields,
          });
          return matching;
        },
        readLiveFacts: async () => {
          readFactsCalls += 1;
          return makeFacts();
        },
      };

      const piRuntime = mode === 'pi_durable' ? createSimulatedPiDurableRuntime(canaries) : null;
      const store =
        mode === 'direct_deterministic'
          ? createInMemoryInvestigationMemoryStore(canaries)
          : null;
      const coordinator =
        mode === 'pi_durable'
          ? createPiDurableCoordinatorAdapter({ runtime: piRuntime!, ports, canaries })
          : createDirectDeterministicRunner({ store: store!, ports });

      const actorDesktop: ResumeActorContext = {
        tenantId,
        legalEntityId: entityA,
        authoritativeEntityRut: rutA,
        subjectPersonId: `owner-${mode}`,
        applicationId: 'cotejo-agent',
        deviceId: deviceDesktop,
        environment: 'local',
        purpose: 'review_obligations',
        requestedFields: ['batch.summary', 'cession.delta'],
      };

      // 09:00 start on desktop
      const started = await coordinator.startInvestigation({
        intentId: `inv-pg17-${mode}`,
        dedupKey: `dedup:pg17:${mode}`,
        caseRef: {
          caseRefId: `batch-viernes-${mode}`,
          caseRefHash: '0123456789abcdef0123456789abcdef',
          dossierRevision: 3,
        },
        scopeRef: {
          tenantId,
          legalEntityId: entityA,
          subjectPersonId: `owner-${mode}`,
          applicationId: 'cotejo-agent',
          deviceId: deviceDesktop,
          environment: 'local',
          purpose: 'review_obligations',
          permissionId: desktopGrant.id,
        },
        actor: actorDesktop,
        mcpTool: 'get_semaforo',
        validForMs: 60 * 60 * 1000,
      });
      expect(started.started).toBe(true);

      // 11:07 late cession -> revision 4 (30 docs / $17.150.000); resume on mobile device
      revision = 4;
      const actorMobile: ResumeActorContext = {
        ...actorDesktop,
        deviceId: deviceMobile,
      };
      const resumedOk = await coordinator.resumeInvestigation({
        intentId: `inv-pg17-${mode}`,
        resumeActor: actorMobile,
      });
      expect(resumedOk.resume.allowed).toBe(true);
      expect(resumedOk.resume.details?.approvedCount).toBe(30);
      expect(resumedOk.resume.details?.approvedTotalClp).toBe(17_150_000);
      expect(resumedOk.resume.details?.currentRevision).toBe(4);

      // Revoke mobileGrant in PG17 (app_runtime append-only event) -> ZERO details on resume!
      const callsBeforeRevoke = readFactsCalls;
      await revokeScopedPermission(runtimePool, scopeA, {
        permissionId: mobileGrant.id,
        actorId: 'owner-admin',
        reasonCode: 'MOBILE_ACCESS_REVOKED',
      });

      const resumedRevoked = await coordinator.resumeInvestigation({
        intentId: `inv-pg17-${mode}`,
        resumeActor: actorMobile,
      });
      expect(resumedRevoked.resume.allowed).toBe(false);
      expect(resumedRevoked.resume.status).toBe('blocked_permission');
      expect(resumedRevoked.resume.blocker).toBe('PERMISSION_REVOKED');
      expect(resumedRevoked.resume.details).toBeNull();
      expect(readFactsCalls).toBe(callsBeforeRevoke);

      // Cross-entity attempt (Entity B) -> ZERO details!
      const resumedEntityB = await coordinator.resumeInvestigation({
        intentId: `inv-pg17-${mode}`,
        resumeActor: {
          ...actorMobile,
          legalEntityId: entityB,
          authoritativeEntityRut: rutB,
        },
      });
      expect(resumedEntityB.resume.allowed).toBe(false);
      expect(resumedEntityB.resume.status).toBe('blocked_entity_changed');
      expect(resumedEntityB.resume.blocker).toBe('ENTITY_MISMATCH');
      expect(resumedEntityB.resume.details).toBeNull();
      expect(readFactsCalls).toBe(callsBeforeRevoke);

      // Verify zero canary leakage in stored checkpoint / Pi Durable journal
      const rawMemory =
        mode === 'pi_durable'
          ? JSON.stringify({
              state: piRuntime!.loadState(`inv-pg17-${mode}`),
              journal: piRuntime!.inspectJournal(`inv-pg17-${mode}`),
            })
          : JSON.stringify(store!.load(`inv-pg17-${mode}`));
      expect(checkCanaryLeakage(rawMemory, canaries).leaked).toBe(false);
      // Regression: the folio canary still catches real obligationRef leakage without
      // false-positiving on random UUIDs that happen to contain the 4-hex substring "8041".
      expect(
        checkCanaryLeakage(JSON.stringify({ obligationRef: 'doc-folio-8041' }), canaries),
      ).toEqual({ leaked: true, leakedKeys: ['folio8041'] });
      expect(
        checkCanaryLeakage(
          JSON.stringify({ permissionId: '00008041-1111-4222-8333-444444444444' }),
          canaries,
        ),
      ).toEqual({ leaked: false, leakedKeys: [] });

      comparative[mode] = {
        approvedCount: resumedOk.resume.details?.approvedCount,
        approvedTotalClp: resumedOk.resume.details?.approvedTotalClp,
        revokedBlocker: resumedRevoked.resume.blocker,
        revokedDetails: resumedRevoked.resume.details,
        entityBBlocker: resumedEntityB.resume.blocker,
        entityBDetails: resumedEntityB.resume.details,
      };
    }

    expect(comparative['pi_durable']).toEqual(comparative['direct_deterministic']);
  });
});
