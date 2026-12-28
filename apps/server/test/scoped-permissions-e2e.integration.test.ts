import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { assertRuntimeRole, createPool } from '@cotejo/db';
import { createCotejoApp } from '../src/app.js';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';
const ORIGIN = 'http://localhost:5173';

describe('Scoped Entity Permissions API E2E Matrix (014 FORCE RLS + CSRF)', () => {
  let adminPool: pg.Pool;
  let runtimePool: pg.Pool;

  const tenantA = crypto.randomUUID();
  const entityA1 = crypto.randomUUID();
  const entityA2 = crypto.randomUUID();
  const tenantB = crypto.randomUUID();
  const entityB1 = crypto.randomUUID();

  const rutA1 = '76030001-5';
  const rutA2 = '76030002-3';
  const rutB1 = '76040001-K';

  let app: ReturnType<typeof createCotejoApp>;

  beforeAll(async () => {
    adminPool = createPool(ADMIN_URL);
    runtimePool = createPool(RUNTIME_URL);
    await assertRuntimeRole(runtimePool);

    await adminPool.query(
      `INSERT INTO tenants (id, name) VALUES ($1, 'API Perm Org A'), ($2, 'API Perm Org B')`,
      [tenantA, tenantB],
    );
    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES
         ($1, $2, 'API Perm A1 SpA', 'CL'),
         ($1, $3, 'API Perm A2 Ltda', 'CL'),
         ($4, $5, 'API Perm B1 SpA', 'CL')`,
      [tenantA, entityA1, entityA2, tenantB, entityB1],
    );
    await adminPool.query(
      `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
       VALUES
         ($1, $2, $3, 'CL_RUT', $4),
         ($1, $5, $6, 'CL_RUT', $7),
         ($8, $9, $10, 'CL_RUT', $11)`,
      [
        tenantA, entityA1, crypto.randomUUID(), rutA1,
        entityA2, crypto.randomUUID(), rutA2,
        tenantB, entityB1, crypto.randomUUID(), rutB1,
      ],
    );

    const scopes: Record<string, { tenantId: string; legalEntityId: string; actorId: string }> = {
      a1: { tenantId: tenantA, legalEntityId: entityA1, actorId: 'cfo-a1' },
      a2: { tenantId: tenantA, legalEntityId: entityA2, actorId: 'cfo-a2' },
      b1: { tenantId: tenantB, legalEntityId: entityB1, actorId: 'cfo-b1' },
    };

    app = createCotejoApp({
      pool: runtimePool,
      allowedOrigins: [ORIGIN],
      webBaseUrl: ORIGIN,
      draftSigningSecret: 'synthetic-e2e-perm-secret-32-bytes!',
      resolveSession: async (req) => {
        const key = req.headers.get('x-test-actor') ?? 'a1';
        const match = scopes[key];
        if (!match) return null;
        return {
          scope: { tenantId: match.tenantId, legalEntityId: match.legalEntityId },
          actorId: match.actorId,
          email: `${match.actorId}@synthetic.invalid`,
          role: 'cfo',
          authMethod: 'session',
        };
      },
    });
  });

  afterAll(async () => {
    await runtimePool.end();
    await adminPool.end();
  });

  async function req(
    method: 'GET' | 'POST',
    path: string,
    opts: { actor?: string; body?: unknown; includeOrigin?: boolean } = {},
  ) {
    const headers: Record<string, string> = {
      'x-test-actor': opts.actor ?? 'a1',
    };
    if (opts.includeOrigin !== false && method === 'POST') {
      headers.origin = ORIGIN;
    }
    if (opts.body !== undefined) {
      headers['content-type'] = 'application/json';
    }
    return app.request(path, {
      method,
      headers,
      ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
    });
  }

  it('enforces CSRF, blocks spoofed RUT and approval delegation, revalidates checkpoints, isolates entities, and cancels deliveries on revocation', async () => {
    const now = Date.now();
    const validFrom = new Date(now - 60_000).toISOString();
    const validUntil = new Date(now + 3_600_000).toISOString();

    const baseGrant = {
      subjectPersonId: 'person-api-1',
      applicationId: 'cotejo-web',
      deviceId: 'dev-api-1',
      environment: 'local',
      purpose: 'review_obligations',
      operations: ['start_review', 'resume_review', 'share_evidence', 'export_batch', 'deliver_results'],
      allowedFields: ['obligation.folio', 'assessment.result'],
      validFrom,
      validUntil,
    };

    // 1. Missing Origin on mutating POST fails JSON CSRF guard.
    const csrfBlocked = await req('POST', '/api/permissions', {
      body: baseGrant,
      includeOrigin: false,
    });
    expect(csrfBlocked.status).toBe(403);

    // 2. Spoofed client RUT rejected with 403.
    const spoofedRut = await req('POST', '/api/permissions', {
      body: { ...baseGrant, claimedEntityRut: rutA2 },
    });
    expect(spoofedRut.status).toBe(403);
    expect(await spoofedRut.json()).toMatchObject({ error: 'CLIENT_RUT_UNTRUSTED_MISMATCH' });

    // 3. Delegating approve_for_payment rejected with 403.
    const approvalDeleg = await req('POST', '/api/permissions', {
      body: { ...baseGrant, operations: ['start_review', 'approve_for_payment'] },
    });
    expect(approvalDeleg.status).toBe(403);
    expect(await approvalDeleg.json()).toMatchObject({ error: 'APPROVAL_DELEGATION_FORBIDDEN' });

    // 4. Valid grant succeeds on A1 with authoritative RUT A1.
    const createdRes = await req('POST', '/api/permissions', { body: baseGrant });
    expect(createdRes.status).toBe(201);
    const created = (await createdRes.json()) as { id: string; entityRut: string };
    expect(created.entityRut).toBe(rutA1);

    // 5. Cross-entity (A2) and cross-tenant (B1) see ZERO rows and get 404 on revalidate.
    for (const otherActor of ['a2', 'b1']) {
      const listOther = await req('GET', '/api/permissions', { actor: otherActor });
      expect(listOther.status).toBe(200);
      expect(await listOther.json()).toEqual({ count: 0, permissions: [] });

      const revalOther = await req('POST', `/api/permissions/${created.id}/revalidate`, {
        actor: otherActor,
        body: {
          subjectPersonId: 'person-api-1',
          applicationId: 'cotejo-web',
          deviceId: 'dev-api-1',
          environment: 'local',
          purpose: 'review_obligations',
          checkpoint: 'start',
          operation: 'start_review',
          requestedFields: ['obligation.folio'],
        },
      });
      expect(revalOther.status).toBe(404);
    }

    // 6. Revalidate at export checkpoint passes on A1, fails with 403 on unauthorized field.
    const revalOk = await req('POST', `/api/permissions/${created.id}/revalidate`, {
      body: {
        subjectPersonId: 'person-api-1',
        applicationId: 'cotejo-web',
        deviceId: 'dev-api-1',
        environment: 'local',
        purpose: 'review_obligations',
        checkpoint: 'export',
        operation: 'export_batch',
        requestedFields: ['obligation.folio'],
      },
    });
    expect(revalOk.status).toBe(200);

    const revalBadField = await req('POST', `/api/permissions/${created.id}/revalidate`, {
      body: {
        subjectPersonId: 'person-api-1',
        applicationId: 'cotejo-web',
        deviceId: 'dev-api-1',
        environment: 'local',
        purpose: 'review_obligations',
        checkpoint: 'share_evidence',
        operation: 'share_evidence',
        requestedFields: ['vault.ciphertext'],
      },
    });
    expect(revalBadField.status).toBe(403);

    // 7. Enqueue delivery -> revoke permission -> pending delivery cancelled -> process delivers 0!
    const enqRes = await req('POST', `/api/permissions/${created.id}/deliveries`, {
      body: {
        subjectPersonId: 'person-api-1',
        applicationId: 'cotejo-web',
        deviceId: 'dev-api-1',
        environment: 'local',
        purpose: 'review_obligations',
        operation: 'deliver_results',
        requestedFields: ['obligation.folio'],
        payloadRef: 'api-delivery-001',
      },
    });
    expect(enqRes.status).toBe(201);
    const enq = (await enqRes.json()) as { id: string };

    const revRes = await req('POST', `/api/permissions/${created.id}/revoke`, {
      body: { reasonCode: 'DELEGATION_ENDED' },
    });
    expect(revRes.status).toBe(200);
    expect(await revRes.json()).toMatchObject({
      status: 'revoked',
      cancelledDeliveryIds: [enq.id],
    });

    const procRes = await req('POST', '/api/permissions/deliveries/process', { body: {} });
    expect(procRes.status).toBe(200);
    expect(await procRes.json()).toMatchObject({ deliveredIds: [] });

    // 8. Revalidate after revocation returns 403 PERMISSION_REVOKED.
    const revalAfter = await req('POST', `/api/permissions/${created.id}/revalidate`, {
      body: {
        subjectPersonId: 'person-api-1',
        applicationId: 'cotejo-web',
        deviceId: 'dev-api-1',
        environment: 'local',
        purpose: 'review_obligations',
        checkpoint: 'resume',
        operation: 'resume_review',
        requestedFields: ['obligation.folio'],
      },
    });
    expect(revalAfter.status).toBe(403);
    expect(await revalAfter.json()).toMatchObject({
      allowed: false,
      blockers: expect.arrayContaining(['PERMISSION_REVOKED']),
    });
  });
});
