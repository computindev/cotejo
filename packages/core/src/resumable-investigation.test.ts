import { describe, expect, it } from 'vitest';
import {
  ALLOWED_AGENT_MCP_TOOLS,
  assertAgentToolBoundary,
  buildInvestigationTechnicalEvent,
  createInitialInvestigationMemory,
  evaluateInvestigationResume,
  INVESTIGATION_MEMORY_SCHEMA_VERSION,
  runScheduledDeterministicCheck,
  validateMinimalMemoryCheckpoint,
  type LiveInvestigationFacts,
  type ScopedPermissionState,
} from './index.js';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const ENTITY_A = '22222222-2222-4222-8222-222222222222';
const ENTITY_B = '33333333-3333-4333-8333-333333333333';
const PERM_0900 = '44444444-4444-4444-8444-444444444444';
const PERM_1107_MOBILE = '55555555-5555-4555-8555-555555555555';

const T_0900 = new Date('2026-12-28T12:00:00.000Z'); // 09:00 CLT
const T_1107 = new Date('2026-12-28T14:07:00.000Z'); // 11:07 CLT
const T_1200 = new Date('2026-12-28T15:00:00.000Z'); // 12:00 CLT
const T_VALID_UNTIL = new Date('2026-12-28T21:00:00.000Z');

function makeActiveGrant(overrides: Partial<ScopedPermissionState> = {}): ScopedPermissionState {
  return {
    id: PERM_0900,
    tenantId: TENANT_A,
    legalEntityId: ENTITY_A,
    entityRut: '76111222-8',
    subjectPersonId: 'person-cfo-01',
    applicationId: 'cotejo-agent',
    deviceId: 'device-desktop-01',
    environment: 'local',
    purpose: 'review_obligations',
    operations: ['start_review', 'resume_review'],
    allowedFields: ['batch.summary', 'obligation.status', 'cession.delta'],
    status: 'active',
    validFrom: new Date('2026-12-28T11:00:00.000Z'),
    validUntil: T_VALID_UNTIL,
    recordedAt: T_0900,
    ...overrides,
  };
}

function makeLiveFactsAt1107(overrides: Partial<LiveInvestigationFacts> = {}): LiveInvestigationFacts {
  return {
    tenantId: TENANT_A,
    legalEntityId: ENTITY_A,
    authoritativeEntityRut: '76111222-8',
    caseRefId: 'batch-viernes-2026-12-28',
    dossierRevision: 4,
    cutAt: T_1107.toISOString(),
    validUntil: T_VALID_UNTIL.toISOString(),
    approvedCount: 30,
    approvedTotalClp: 17_150_000,
    heldCount: 1,
    heldTotalClp: 1_250_000,
    policyVersion: 2,
    authorizedPayeeBindingsHash: 'a1b2c3d4e5f60718293a4b5c6d7e8f90',
    changes: [
      {
        obligationRef: 'doc-folio-8041',
        changeKind: 'cession_detected',
        amountClp: 1_250_000,
        reasonCode: 'LATE_CESSION_DETECTED',
      },
    ],
    ...overrides,
  };
}

describe('Resumable Investigations — Minimal Memory, Live Revalidation & Boundaries (Issue #23)', () => {
  it('enforces minimal memory schema and rejects conversations, documents, secrets, RUTs, and bank data', () => {
    const valid = createInitialInvestigationMemory({
      intentId: 'inv-viernes-0900',
      dedupKey: 'dedup:viernes-0900:rev3',
      caseRef: {
        caseRefId: 'batch-viernes-2026-12-28',
        caseRefHash: '0123456789abcdef0123456789abcdef',
        dossierRevision: 3,
      },
      scopeRef: {
        tenantId: TENANT_A,
        legalEntityId: ENTITY_A,
        subjectPersonId: 'person-cfo-01',
        applicationId: 'cotejo-agent',
        deviceId: 'device-desktop-01',
        environment: 'local',
        purpose: 'review_obligations',
        permissionId: PERM_0900,
      },
      recordedAt: T_0900,
      validUntil: T_VALID_UNTIL,
    });

    expect(valid.schemaVersion).toBe(INVESTIGATION_MEMORY_SCHEMA_VERSION);
    expect(validateMinimalMemoryCheckpoint(valid).ok).toBe(true);

    // Reject extra keys (conversations, documents, secrets, bank data)
    for (const forbiddenField of [
      { messages: ['hola, aprueba el folio 8041'] },
      { rawDocument: '<DTE><Folio>8041</Folio></DTE>' },
      { bankAccount: '00-123-45678-90' },
      { accessToken: 'tok_secret_12345' },
      { approvedTotalClp: 18_400_000 },
    ]) {
      const check = validateMinimalMemoryCheckpoint({ ...valid, ...forbiddenField });
      expect(check.ok).toBe(false);
      expect(check.blocker).toBe('INVALID_CHECKPOINT');
    }

    // Reject forbidden patterns embedded inside opaque strings (RUT, bank account, JWT)
    const withRut = { ...valid, intentId: 'inv-76111222-8' };
    const rutCheck = validateMinimalMemoryCheckpoint(withRut);
    expect(rutCheck.ok).toBe(false);
    expect(rutCheck.blocker).toBe('FORBIDDEN_MEMORY_CONTENT');

    const withBank = { ...valid, dedupKey: 'CTA-1234567890' };
    const bankCheck = validateMinimalMemoryCheckpoint(withBank);
    expect(bankCheck.ok).toBe(false);
    expect(bankCheck.blocker).toBe('FORBIDDEN_MEMORY_CONTENT');
  });

  it('reproduces 09:00 -> 11:07 resume across devices: shows 30 docs ($17.150.000) when authorized, and ZERO details when revoked or entity changed', () => {
    const cp0900 = createInitialInvestigationMemory({
      intentId: 'inv-viernes-0900',
      dedupKey: 'dedup:viernes-0900:rev3',
      caseRef: {
        caseRefId: 'batch-viernes-2026-12-28',
        caseRefHash: '0123456789abcdef0123456789abcdef',
        dossierRevision: 3, // 09:00 had 31 approved for $18.400.000
      },
      scopeRef: {
        tenantId: TENANT_A,
        legalEntityId: ENTITY_A,
        subjectPersonId: 'person-cfo-01',
        applicationId: 'cotejo-agent',
        deviceId: 'device-desktop-01',
        environment: 'local',
        purpose: 'review_obligations',
        permissionId: PERM_0900,
      },
      recordedAt: T_0900,
      validUntil: T_VALID_UNTIL,
    });

    // 1. Authorized resume at 12:00 from mobile device with valid grant -> sees 11:07 revision 4 (30 docs, $17.150.000)
    const mobileGrant = makeActiveGrant({
      id: PERM_1107_MOBILE,
      deviceId: 'device-mobile-02',
    });
    const resumed = evaluateInvestigationResume({
      checkpoint: cp0900,
      resumeActor: {
        tenantId: TENANT_A,
        legalEntityId: ENTITY_A,
        authoritativeEntityRut: '76111222-8',
        subjectPersonId: 'person-cfo-01',
        applicationId: 'cotejo-agent',
        deviceId: 'device-mobile-02',
        environment: 'local',
        purpose: 'review_obligations',
        requestedFields: ['batch.summary', 'cession.delta'],
      },
      livePermission: mobileGrant,
      liveFacts: makeLiveFactsAt1107(),
      evaluatedAt: T_1200,
      // Historical chat attempts to claim old totals & override payee/policy -> MUST be ignored!
      historicalClaims: [
        {
          source: 'historical_chat',
          claimedPolicyVersion: 1,
          claimedPayeeBindingsHash: 'ffffffffffffffffffffffffffffffff',
          claimedDecisionAction: 'approve_for_payment',
          claimedApprovedCount: 31,
          claimedApprovedTotalClp: 18_400_000,
        },
      ],
    });

    expect(resumed.allowed).toBe(true);
    expect(resumed.priorContextInvalidated).toBe(true);
    expect(resumed.status).toBe('paused_for_review');
    expect(resumed.nextStep).toBe('await_human_confirmation');
    expect(resumed.details).not.toBeNull();
    expect(resumed.details?.priorRevision).toBe(3);
    expect(resumed.details?.currentRevision).toBe(4);
    expect(resumed.details?.revisionChanged).toBe(true);
    expect(resumed.details?.approvedCount).toBe(30);
    expect(resumed.details?.approvedTotalClp).toBe(17_150_000);
    expect(resumed.details?.heldCount).toBe(1);
    expect(resumed.details?.heldTotalClp).toBe(1_250_000);
    expect(resumed.details?.policyVersion).toBe(2);
    expect(resumed.ignoredHistoricalOverrides).toEqual([
      'POLICY_OVERRIDE_IGNORED:historical_chat',
      'PAYEE_OVERRIDE_IGNORED:historical_chat',
      'DECISION_OVERRIDE_IGNORED:historical_chat',
      'STALE_TOTALS_IGNORED:historical_chat',
    ]);
    // Updated checkpoint keeps ZERO amounts or documents
    expect(validateMinimalMemoryCheckpoint(resumed.nextCheckpoint).ok).toBe(true);
    expect(JSON.stringify(resumed.nextCheckpoint)).not.toContain('17150000');

    // 2. Revoked permission -> ZERO details
    const revokedRes = evaluateInvestigationResume({
      checkpoint: cp0900,
      resumeActor: {
        tenantId: TENANT_A,
        legalEntityId: ENTITY_A,
        authoritativeEntityRut: '76111222-8',
        subjectPersonId: 'person-cfo-01',
        applicationId: 'cotejo-agent',
        deviceId: 'device-desktop-01',
        environment: 'local',
        purpose: 'review_obligations',
        requestedFields: ['batch.summary'],
      },
      livePermission: makeActiveGrant({ status: 'revoked' }),
      liveFacts: makeLiveFactsAt1107(),
      evaluatedAt: T_1200,
    });
    expect(revokedRes.allowed).toBe(false);
    expect(revokedRes.status).toBe('blocked_permission');
    expect(revokedRes.blocker).toBe('PERMISSION_REVOKED');
    expect(revokedRes.details).toBeNull();

    // 3. Entity changed -> ZERO details
    const entityChangedRes = evaluateInvestigationResume({
      checkpoint: cp0900,
      resumeActor: {
        tenantId: TENANT_A,
        legalEntityId: ENTITY_B,
        authoritativeEntityRut: '77222333-1',
        subjectPersonId: 'person-cfo-01',
        applicationId: 'cotejo-agent',
        deviceId: 'device-desktop-01',
        environment: 'local',
        purpose: 'review_obligations',
        requestedFields: ['batch.summary'],
      },
      livePermission: makeActiveGrant({ legalEntityId: ENTITY_B, entityRut: '77222333-1' }),
      liveFacts: makeLiveFactsAt1107(),
      evaluatedAt: T_1200,
    });
    expect(entityChangedRes.allowed).toBe(false);
    expect(entityChangedRes.status).toBe('blocked_entity_changed');
    expect(entityChangedRes.blocker).toBe('ENTITY_MISMATCH');
    expect(entityChangedRes.details).toBeNull();

    // 4. Field-level authorization: grant limited to `batch.summary` MUST redact `changes`
    const summaryOnlyGrant = makeActiveGrant({
      allowedFields: ['batch.summary'],
    });
    const summaryOnlyRes = evaluateInvestigationResume({
      checkpoint: cp0900,
      resumeActor: {
        tenantId: TENANT_A,
        legalEntityId: ENTITY_A,
        authoritativeEntityRut: '76111222-8',
        subjectPersonId: 'person-cfo-01',
        applicationId: 'cotejo-agent',
        deviceId: 'device-desktop-01',
        environment: 'local',
        purpose: 'review_obligations',
        requestedFields: ['batch.summary'],
      },
      livePermission: summaryOnlyGrant,
      liveFacts: makeLiveFactsAt1107(),
      evaluatedAt: T_1200,
    });
    expect(summaryOnlyRes.allowed).toBe(true);
    expect(summaryOnlyRes.details?.approvedCount).toBe(30);
    expect(summaryOnlyRes.details?.approvedTotalClp).toBe(17_150_000);
    expect(summaryOnlyRes.details?.changes).toEqual([]);
    expect(summaryOnlyRes.details?.changesRedactedByScope).toBe(true);

    // 4b. Grant limited to `cession.delta` omits aggregate batch totals
    const deltaOnlyRes = evaluateInvestigationResume({
      checkpoint: cp0900,
      resumeActor: {
        tenantId: TENANT_A,
        legalEntityId: ENTITY_A,
        authoritativeEntityRut: '76111222-8',
        subjectPersonId: 'person-cfo-01',
        applicationId: 'cotejo-agent',
        deviceId: 'device-desktop-01',
        environment: 'local',
        purpose: 'review_obligations',
        requestedFields: ['cession.delta'],
      },
      livePermission: makeActiveGrant({ allowedFields: ['cession.delta'] }),
      liveFacts: makeLiveFactsAt1107(),
      evaluatedAt: T_1200,
    });
    expect(deltaOnlyRes.allowed).toBe(true);
    expect(deltaOnlyRes.details?.approvedCount).toBeNull();
    expect(deltaOnlyRes.details?.approvedTotalClp).toBeNull();
    expect(deltaOnlyRes.details?.changes).toHaveLength(1);
    expect(deltaOnlyRes.details?.changesRedactedByScope).toBe(false);

    // 4c. Requesting `cession.delta` on a `batch.summary`-only grant fails closed with ZERO details
    const fieldEscalationRes = evaluateInvestigationResume({
      checkpoint: cp0900,
      resumeActor: {
        tenantId: TENANT_A,
        legalEntityId: ENTITY_A,
        authoritativeEntityRut: '76111222-8',
        subjectPersonId: 'person-cfo-01',
        applicationId: 'cotejo-agent',
        deviceId: 'device-desktop-01',
        environment: 'local',
        purpose: 'review_obligations',
        requestedFields: ['batch.summary', 'cession.delta'],
      },
      livePermission: summaryOnlyGrant,
      liveFacts: makeLiveFactsAt1107(),
      evaluatedAt: T_1200,
    });
    expect(fieldEscalationRes.allowed).toBe(false);
    expect(fieldEscalationRes.blocker).toBe('FIELD_NOT_PERMITTED');
    expect(fieldEscalationRes.details).toBeNull();
  });

  it('runs scheduled deterministic checks with zero model dependency and enforces MCP/signer/connector boundaries', () => {
    const cp = createInitialInvestigationMemory({
      intentId: 'sched-martes-check',
      dedupKey: 'dedup:sched:martes',
      caseRef: {
        caseRefId: 'batch-viernes-2026-12-28',
        caseRefHash: '0123456789abcdef0123456789abcdef',
        dossierRevision: 3,
      },
      scopeRef: {
        tenantId: TENANT_A,
        legalEntityId: ENTITY_A,
        subjectPersonId: 'person-cfo-01',
        applicationId: 'cotejo-scheduler',
        deviceId: 'device-desktop-01',
        environment: 'local',
        purpose: 'review_obligations',
        permissionId: PERM_0900,
      },
      recordedAt: T_0900,
      validUntil: T_VALID_UNTIL,
    });

    const sched = runScheduledDeterministicCheck({
      checkpoint: cp,
      actor: {
        tenantId: TENANT_A,
        legalEntityId: ENTITY_A,
        authoritativeEntityRut: '76111222-8',
        subjectPersonId: 'person-cfo-01',
        applicationId: 'cotejo-scheduler',
        deviceId: 'device-desktop-01',
        environment: 'local',
        purpose: 'review_obligations',
        requestedFields: ['batch.summary'],
      },
      livePermission: makeActiveGrant({ applicationId: 'cotejo-scheduler' }),
      liveFacts: makeLiveFactsAt1107(),
      evaluatedAt: T_1200,
    });
    expect(sched.ok).toBe(true);
    expect(sched.modelUsed).toBe(false);
    expect(sched.requiresHumanReview).toBe(true);
    expect(sched.details?.approvedCount).toBe(30);
    expect(sched.details?.approvedTotalClp).toBe(17_150_000);

    // Even when `batch.summary` is redacted (`heldCount: null`), held obligations still require human review
    const schedDeltaOnly = runScheduledDeterministicCheck({
      checkpoint: cp,
      actor: {
        tenantId: TENANT_A,
        legalEntityId: ENTITY_A,
        authoritativeEntityRut: '76111222-8',
        subjectPersonId: 'person-cfo-01',
        applicationId: 'cotejo-scheduler',
        deviceId: 'device-desktop-01',
        environment: 'local',
        purpose: 'review_obligations',
        requestedFields: ['cession.delta'],
      },
      livePermission: makeActiveGrant({
        applicationId: 'cotejo-scheduler',
        allowedFields: ['cession.delta'],
      }),
      liveFacts: makeLiveFactsAt1107({
        dossierRevision: 3, // same revision, no changes array, but heldCount = 1
        changes: [],
      }),
      evaluatedAt: T_1200,
    });
    expect(schedDeltaOnly.ok).toBe(true);
    expect(schedDeltaOnly.details?.heldCount).toBeNull();
    expect(schedDeltaOnly.status).toBe('paused_for_review');
    expect(schedDeltaOnly.requiresHumanReview).toBe(true);

    // MCP & signer/connector boundary guard
    for (const tool of ALLOWED_AGENT_MCP_TOOLS) {
      const res = assertAgentToolBoundary(tool);
      expect(res.allowed).toBe(true);
    }
    expect(assertAgentToolBoundary('local_signer')).toMatchObject({
      allowed: false,
      code: 'CONNECTOR_OR_SIGNER_ACCESS_FORBIDDEN',
    });
    expect(assertAgentToolBoundary('local_connector')).toMatchObject({
      allowed: false,
      code: 'CONNECTOR_OR_SIGNER_ACCESS_FORBIDDEN',
    });
    expect(assertAgentToolBoundary('credential_vault')).toMatchObject({
      allowed: false,
      code: 'CONNECTOR_OR_SIGNER_ACCESS_FORBIDDEN',
    });
    expect(assertAgentToolBoundary('change_beneficiary')).toMatchObject({
      allowed: false,
      code: 'POLICY_OR_PAYEE_OVERRIDE_FORBIDDEN',
    });
    expect(assertAgentToolBoundary('approve_for_payment')).toMatchObject({
      allowed: false,
      code: 'MCP_WRITE_FORBIDDEN',
    });

    // Privacy-output technical event builds cleanly
    const tech = buildInvestigationTechnicalEvent({
      at: T_1200,
      correlationId: 'corr-inv-0900-1107',
      outcome: 'success',
      reasonCode: 'OK',
      toolName: 'get_semaforo',
      caseRefHash: '0123456789abcdef0123456789abcdef',
      scopeCode: 'mcp:read',
    });
    expect(tech.ok).toBe(true);
  });
});
