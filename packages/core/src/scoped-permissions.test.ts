import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  CHECKPOINT_REQUIRED_OPERATION,
  evaluateScopedPermission,
  type PermissionCheckpoint,
  type ScopedPermissionCheckRequest,
  type ScopedPermissionState,
} from './scoped-permissions.js';

const NOW = new Date('2026-12-01T12:00:00.000Z');
const TENANT_A = '10000000-0000-4000-8000-000000000001';
const TENANT_B = '10000000-0000-4000-8000-000000000002';
const ENTITY_A1 = '20000000-0000-4000-8000-000000000001';
const ENTITY_A2 = '20000000-0000-4000-8000-000000000002';
const PERMISSION_ID = '30000000-0000-4000-8000-000000000001';

function makeGrant(overrides: Partial<ScopedPermissionState> = {}): ScopedPermissionState {
  return {
    id: PERMISSION_ID,
    tenantId: TENANT_A,
    legalEntityId: ENTITY_A1,
    entityRut: '76000001-9',
    subjectPersonId: 'person-reviewer-1',
    applicationId: 'cotejo-web',
    deviceId: 'device-laptop-01',
    environment: 'local',
    purpose: 'review_obligations',
    operations: [
      'start_review',
      'resume_review',
      'share_evidence',
      'export_batch',
      'deliver_results',
    ],
    allowedFields: ['obligation.folio', 'obligation.amount_clp', 'assessment.result'],
    status: 'active',
    validFrom: new Date('2026-12-01T00:00:00.000Z'),
    validUntil: new Date('2026-12-02T00:00:00.000Z'),
    recordedAt: new Date('2026-12-01T00:00:00.000Z'),
    ...overrides,
  };
}

function makeRequest(
  overrides: Partial<ScopedPermissionCheckRequest> = {},
): ScopedPermissionCheckRequest {
  return {
    tenantId: TENANT_A,
    legalEntityId: ENTITY_A1,
    authoritativeEntityRut: '76000001-9',
    subjectPersonId: 'person-reviewer-1',
    applicationId: 'cotejo-web',
    deviceId: 'device-laptop-01',
    environment: 'local',
    purpose: 'review_obligations',
    checkpoint: 'start',
    operation: 'start_review',
    requestedFields: ['obligation.folio', 'assessment.result'],
    ...overrides,
  };
}

describe('Scoped entity permissions evaluator (pure core)', () => {
  it('allows valid scoped access across all 5 checkpoints and rejects any mismatch across all 10 dimensions', () => {
    const grant = makeGrant();
    for (const checkpoint of [
      'start',
      'resume',
      'share_evidence',
      'export',
      'deliver_result',
    ] as PermissionCheckpoint[]) {
      const res = evaluateScopedPermission(
        grant,
        makeRequest({ checkpoint, operation: CHECKPOINT_REQUIRED_OPERATION[checkpoint] }),
        NOW,
      );
      expect(res).toEqual({ allowed: true, blockers: [], deniedFields: [], checkpoint });
    }

    const cases: Array<[Partial<ScopedPermissionCheckRequest>, string]> = [
      [{ tenantId: TENANT_B }, 'TENANT_MISMATCH'],
      [{ legalEntityId: ENTITY_A2 }, 'LEGAL_ENTITY_MISMATCH'],
      [{ authoritativeEntityRut: '76000002-7' }, 'ENTITY_RUT_MISMATCH'],
      [{ claimedEntityRut: '76.000.002-7' }, 'CLIENT_RUT_UNTRUSTED_MISMATCH'],
      [{ subjectPersonId: 'person-other' }, 'PERSON_MISMATCH'],
      [{ applicationId: 'other-app' }, 'APPLICATION_MISMATCH'],
      [{ deviceId: 'device-other' }, 'DEVICE_MISMATCH'],
      [{ environment: 'production' }, 'ENVIRONMENT_MISMATCH'],
      [{ purpose: 'export_batch' }, 'PURPOSE_MISMATCH'],
      [{ operation: 'resume_review' }, 'CHECKPOINT_OPERATION_MISMATCH'],
      [{ requestedFields: ['obligation.folio', 'vault.ciphertext'] }, 'FIELD_NOT_PERMITTED'],
    ];

    for (const [override, expectedBlocker] of cases) {
      const res = evaluateScopedPermission(grant, makeRequest(override), NOW);
      expect(res.allowed).toBe(false);
      expect(res.blockers).toContain(expectedBlocker);
    }
  });

  it('never delegates approval or payment execution authority', () => {
    for (const op of ['approve_for_payment', 'execute_payment', 'sign_bank_transfer', 'manage_vault']) {
      const res = evaluateScopedPermission(makeGrant(), makeRequest({ operation: op }), NOW);
      expect(res.allowed).toBe(false);
      expect(res.blockers).toContain('APPROVAL_DELEGATION_FORBIDDEN');
    }
  });

  it('enforces revocation and exact validity boundaries (-1 ms valid, 0 ms expired)', () => {
    const grant = makeGrant();
    expect(
      evaluateScopedPermission(makeGrant({ status: 'revoked' }), makeRequest(), NOW),
    ).toMatchObject({ allowed: false, blockers: ['PERMISSION_REVOKED'] });

    expect(
      evaluateScopedPermission(grant, makeRequest(), new Date(grant.validFrom.getTime() - 1)),
    ).toMatchObject({ allowed: false, blockers: ['PERMISSION_NOT_YET_VALID'] });
    expect(evaluateScopedPermission(grant, makeRequest(), grant.validFrom).allowed).toBe(true);
    expect(
      evaluateScopedPermission(grant, makeRequest(), new Date(grant.validUntil.getTime() - 1)).allowed,
    ).toBe(true);
    expect(evaluateScopedPermission(grant, makeRequest(), grant.validUntil)).toMatchObject({
      allowed: false,
      blockers: ['PERMISSION_EXPIRED'],
    });
  });

  it('fast-check: revoked or expired grants NEVER allow access regardless of checkpoint or fields', () => {
    const checkpointArb = fc.constantFrom<PermissionCheckpoint>(
      'start',
      'resume',
      'share_evidence',
      'export',
      'deliver_result',
    );
    fc.assert(
      fc.property(checkpointArb, fc.boolean(), fc.integer({ min: 0, max: 100_000 }), (cp, revoked, extraMs) => {
        const grant = makeGrant({ status: revoked ? 'revoked' : 'active' });
        const evalAt = revoked ? NOW : new Date(grant.validUntil.getTime() + extraMs);
        const res = evaluateScopedPermission(
          grant,
          makeRequest({ checkpoint: cp, operation: CHECKPOINT_REQUIRED_OPERATION[cp] }),
          evalAt,
        );
        expect(res.allowed).toBe(false);
      }),
      { numRuns: 200 },
    );
  });
});
