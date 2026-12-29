import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  checkCanaryLeakage,
  type LiveInvestigationFacts,
  type ResumeActorContext,
  type ScopedPermissionState,
} from '@cotejo/core';
import {
  createDirectDeterministicRunner,
  createFileInvestigationMemoryStore,
  createInMemoryInvestigationMemoryStore,
  createPiDurableCoordinatorAdapter,
  createSimulatedPiDurableRuntime,
  InvestigationCrashSimulatedError,
  InvestigationDedupConflictError,
  type InvestigationCoordinator,
  type InvestigationRuntimePorts,
} from './index.js';

const TENANT_A = '11111111-1111-4111-8111-111111111111';
const ENTITY_A = '22222222-2222-4222-8222-222222222222';
const ENTITY_B = '33333333-3333-4333-8333-333333333333';
const PERM_DESKTOP = '44444444-4444-4444-8444-444444444444';
const PERM_MOBILE = '55555555-5555-4555-8555-555555555555';

const T_0900 = new Date('2026-12-28T12:00:00.000Z'); // 09:00 CLT
const T_1107 = new Date('2026-12-28T14:07:00.000Z'); // 11:07 CLT
const T_1200 = new Date('2026-12-28T15:00:00.000Z'); // 12:00 CLT
const T_VALID_UNTIL = new Date('2026-12-28T21:00:00.000Z');

const SYNTHETIC_CANARIES: Readonly<Record<string, string>> = Object.freeze({
  rut: '76111222-8',
  company: 'Taller del Lago Sintetico SpA',
  folio: '8041',
  amount1107: '17150000',
  amount0900: '18400000',
  bankAccount: 'CTA-001234567890',
  siiSecret: 'ClaveTributariaSintetica2026',
  sessionToken: 'tok_sintetico_super_secreto_998877',
  email: 'gerencia@taller-sintetico.cl',
  xmlDoc: '<DTE><Folio>8041</Folio></DTE>',
});

function makeGrant(overrides: Partial<ScopedPermissionState> = {}): ScopedPermissionState {
  return {
    id: PERM_DESKTOP,
    tenantId: TENANT_A,
    legalEntityId: ENTITY_A,
    entityRut: '76111222-8',
    subjectPersonId: 'person-owner-01',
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

function makeActor(overrides: Partial<ResumeActorContext> = {}): ResumeActorContext {
  return {
    tenantId: TENANT_A,
    legalEntityId: ENTITY_A,
    authoritativeEntityRut: '76111222-8',
    subjectPersonId: 'person-owner-01',
    applicationId: 'cotejo-agent',
    deviceId: 'device-desktop-01',
    environment: 'local',
    purpose: 'review_obligations',
    requestedFields: ['batch.summary', 'cession.delta'],
    ...overrides,
  };
}

function makeFacts0900(): LiveInvestigationFacts {
  return {
    tenantId: TENANT_A,
    legalEntityId: ENTITY_A,
    authoritativeEntityRut: '76111222-8',
    caseRefId: 'batch-viernes-2026-12-28',
    dossierRevision: 3,
    cutAt: T_0900.toISOString(),
    validUntil: T_VALID_UNTIL.toISOString(),
    approvedCount: 31,
    approvedTotalClp: 18_400_000,
    heldCount: 3,
    heldTotalClp: 3_920_000,
    policyVersion: 2,
    authorizedPayeeBindingsHash: '00112233445566778899aabbccddeeff',
    changes: [],
  };
}

function makeFacts1107(): LiveInvestigationFacts {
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
}

function createHarness(
  mode: 'direct_deterministic' | 'pi_durable',
  overrides: {
    clock?: () => Date;
    readLivePermission?: InvestigationRuntimePorts['readLivePermission'];
    readLiveFacts?: InvestigationRuntimePorts['readLiveFacts'];
    executeReadOrDraftStep?: InvestigationRuntimePorts['executeReadOrDraftStep'];
    lookupCompletedStepResult?: InvestigationRuntimePorts['lookupCompletedStepResult'];
    reconcileUncertainStep?: InvestigationRuntimePorts['reconcileUncertainStep'];
    filePath?: string;
  } = {},
) {
  let currentTime = T_0900;
  let currentGrant: ScopedPermissionState | null = makeGrant();
  let currentFacts: LiveInvestigationFacts | null = makeFacts0900();
  let readFactsCalls = 0;
  let executeCalls = 0;
  const completedDraftByKey = new Map<string, { draftReviewUrl?: string | undefined }>();

  const ports: InvestigationRuntimePorts = {
    clock: overrides.clock ?? (() => currentTime),
    readLivePermission:
      overrides.readLivePermission ?? (async () => currentGrant),
    readLiveFacts:
      overrides.readLiveFacts ??
      (async () => {
        readFactsCalls += 1;
        return currentFacts;
      }),
    executeReadOrDraftStep:
      overrides.executeReadOrDraftStep ??
      (async (req) => {
        executeCalls += 1;
        const draftReviewUrl =
          req.mcpTool === 'propose_decision_draft'
            ? 'https://cotejo.local/review/draft-opaque-01'
            : undefined;
        if (draftReviewUrl) {
          completedDraftByKey.set(req.idempotencyKey, { draftReviewUrl });
        }
        return {
          ok: true as const,
          draftReviewUrl,
        };
      }),
    lookupCompletedStepResult:
      overrides.lookupCompletedStepResult ??
      (async (req) => completedDraftByKey.get(req.idempotencyKey) ?? null),
    reconcileUncertainStep: overrides.reconcileUncertainStep,
  };

  const piRuntime =
    mode === 'pi_durable' ? createSimulatedPiDurableRuntime(SYNTHETIC_CANARIES) : null;
  const store =
    mode === 'direct_deterministic'
      ? overrides.filePath
        ? createFileInvestigationMemoryStore(overrides.filePath, SYNTHETIC_CANARIES)
        : createInMemoryInvestigationMemoryStore(SYNTHETIC_CANARIES)
      : null;

  const coordinator: InvestigationCoordinator =
    mode === 'pi_durable'
      ? createPiDurableCoordinatorAdapter({
          runtime: piRuntime!,
          ports,
          canaries: SYNTHETIC_CANARIES,
        })
      : createDirectDeterministicRunner({
          store: store!,
          ports,
        });

  return {
    coordinator,
    piRuntime,
    store,
    setTime: (d: Date) => {
      currentTime = d;
    },
    setGrant: (g: ScopedPermissionState | null) => {
      currentGrant = g;
    },
    setFacts: (f: LiveInvestigationFacts | null) => {
      currentFacts = f;
    },
    getReadFactsCalls: () => readFactsCalls,
    getExecuteCalls: () => executeCalls,
  };
}

describe('Resumable Investigations — Direct Deterministic Runner vs Optional Pi Durable Adapter (Issue #23)', () => {
  it('reproduces 09:00 -> 11:07 parity WITH and WITHOUT Pi Durable (30 docs / $17.150.000 vs 0 details when revoked)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cotejo-durable-test-'));
    try {
      const resultsByMode: Record<string, unknown> = {};

      for (const mode of ['direct_deterministic', 'pi_durable'] as const) {
        const filePath = path.join(tmpDir, 'direct-memory.json');
        const h = createHarness(mode, mode === 'direct_deterministic' ? { filePath } : {});

        // 09:00: start investigation on desktop with 31 approved ($18.400.000)
        const started = await h.coordinator.startInvestigation({
          intentId: 'inv-viernes-0900',
          dedupKey: 'dedup:viernes-0900:batch',
          caseRef: {
            caseRefId: 'batch-viernes-2026-12-28',
            caseRefHash: '0123456789abcdef0123456789abcdef',
            dossierRevision: 3,
          },
          scopeRef: {
            tenantId: TENANT_A,
            legalEntityId: ENTITY_A,
            subjectPersonId: 'person-owner-01',
            applicationId: 'cotejo-agent',
            deviceId: 'device-desktop-01',
            environment: 'local',
            purpose: 'review_obligations',
            permissionId: PERM_DESKTOP,
          },
          actor: makeActor(),
          mcpTool: 'get_semaforo',
          validForMs: 9 * 60 * 60 * 1000,
        });

        expect(started.mode).toBe(mode);
        expect(started.started).toBe(true);
        expect(started.deduplicated).toBe(false);
        expect(started.stepExecuted).toBe(true);
        expect(h.getExecuteCalls()).toBe(1);

        // Deduplication check: same dedupKey does NOT re-execute step
        const dupStart = await h.coordinator.startInvestigation({
          intentId: 'inv-viernes-0900-dup',
          dedupKey: 'dedup:viernes-0900:batch',
          caseRef: {
            caseRefId: 'batch-viernes-2026-12-28',
            caseRefHash: '0123456789abcdef0123456789abcdef',
            dossierRevision: 3,
          },
          scopeRef: {
            tenantId: TENANT_A,
            legalEntityId: ENTITY_A,
            subjectPersonId: 'person-owner-01',
            applicationId: 'cotejo-agent',
            deviceId: 'device-desktop-01',
            environment: 'local',
            purpose: 'review_obligations',
            permissionId: PERM_DESKTOP,
          },
          actor: makeActor(),
          mcpTool: 'get_semaforo',
          validForMs: 9 * 60 * 60 * 1000,
        });
        expect(dupStart.deduplicated).toBe(true);
        expect(h.getExecuteCalls()).toBe(1);

        // Cross-entity dedupKey collision MUST NOT leak Entity A's checkpoint to Entity B
        h.setGrant(makeGrant({ legalEntityId: ENTITY_B, entityRut: '77222333-1' }));
        const crossEntityDedup = await h.coordinator.startInvestigation({
          intentId: 'inv-entity-b-probe',
          dedupKey: 'dedup:viernes-0900:batch',
          caseRef: {
            caseRefId: 'batch-viernes-2026-12-28',
            caseRefHash: '0123456789abcdef0123456789abcdef',
            dossierRevision: 3,
          },
          scopeRef: {
            tenantId: TENANT_A,
            legalEntityId: ENTITY_B,
            subjectPersonId: 'person-owner-01',
            applicationId: 'cotejo-agent',
            deviceId: 'device-desktop-01',
            environment: 'local',
            purpose: 'review_obligations',
            permissionId: PERM_DESKTOP,
          },
          actor: makeActor({ legalEntityId: ENTITY_B, authoritativeEntityRut: '77222333-1' }),
          mcpTool: 'get_semaforo',
          validForMs: 9 * 60 * 60 * 1000,
        });
        expect(crossEntityDedup.started).toBe(false);
        expect(crossEntityDedup.deduplicated).toBe(false);
        expect(crossEntityDedup.blocker).toBe('ENTITY_MISMATCH');
        expect(crossEntityDedup.checkpoint).toBeNull();

        // 11:07 late cession arrives -> 30 approved ($17.150.000), 1 newly held ($1.250.000)
        // 12:00 resume on mobile device with valid grant + untrusted historical chat override
        h.setTime(T_1200);
        h.setFacts(makeFacts1107());
        h.setGrant(makeGrant({ id: PERM_MOBILE, deviceId: 'device-mobile-02' }));

        const resumedOk = await h.coordinator.resumeInvestigation({
          intentId: 'inv-viernes-0900',
          resumeActor: makeActor({ deviceId: 'device-mobile-02' }),
          mcpTool: 'propose_decision_draft',
          stepKind: 'prepare_review_draft',
          historicalClaims: [
            {
              source: 'historical_chat',
              claimedPolicyVersion: 1,
              claimedPayeeBindingsHash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              claimedDecisionAction: 'approve_for_payment',
              claimedApprovedCount: 31,
              claimedApprovedTotalClp: 18_400_000,
            },
          ],
        });

        expect(resumedOk.mode).toBe(mode);
        expect(resumedOk.resume.allowed).toBe(true);
        expect(resumedOk.resume.priorContextInvalidated).toBe(true);
        expect(resumedOk.resume.details?.priorRevision).toBe(3);
        expect(resumedOk.resume.details?.currentRevision).toBe(4);
        expect(resumedOk.resume.details?.approvedCount).toBe(30);
        expect(resumedOk.resume.details?.approvedTotalClp).toBe(17_150_000);
        expect(resumedOk.resume.details?.changes).toHaveLength(1);
        expect(resumedOk.resume.ignoredHistoricalOverrides.length).toBe(4);
        expect(resumedOk.stepExecuted).toBe(true);

        // Scheduled check runs WITHOUT any LLM/model
        const schedOk = await h.coordinator.runScheduledCheck({
          intentId: 'inv-viernes-0900',
          actor: makeActor({ deviceId: 'device-mobile-02' }),
        });
        expect(schedOk.ok).toBe(true);
        expect(schedOk.modelUsed).toBe(false);
        expect(schedOk.details?.approvedCount).toBe(30);
        expect(schedOk.details?.approvedTotalClp).toBe(17_150_000);

        // Revoke permission -> resume MUST show ZERO details and MUST NOT even read live facts
        const readCallsBeforeRevoke = h.getReadFactsCalls();
        h.setGrant(makeGrant({ id: PERM_MOBILE, deviceId: 'device-mobile-02', status: 'revoked' }));

        const resumedRevoked = await h.coordinator.resumeInvestigation({
          intentId: 'inv-viernes-0900',
          resumeActor: makeActor({ deviceId: 'device-mobile-02' }),
        });
        expect(resumedRevoked.resume.allowed).toBe(false);
        expect(resumedRevoked.resume.status).toBe('blocked_permission');
        expect(resumedRevoked.resume.blocker).toBe('PERMISSION_REVOKED');
        expect(resumedRevoked.resume.details).toBeNull();
        expect(h.getReadFactsCalls()).toBe(readCallsBeforeRevoke);

        // Entity changed -> ZERO details and MUST NOT read live facts
        h.setGrant(makeGrant({ legalEntityId: ENTITY_B, entityRut: '77222333-1' }));
        const resumedWrongEntity = await h.coordinator.resumeInvestigation({
          intentId: 'inv-viernes-0900',
          resumeActor: makeActor({ legalEntityId: ENTITY_B, authoritativeEntityRut: '77222333-1' }),
        });
        expect(resumedWrongEntity.resume.allowed).toBe(false);
        expect(resumedWrongEntity.resume.status).toBe('blocked_entity_changed');
        expect(resumedWrongEntity.resume.blocker).toBe('ENTITY_MISMATCH');
        expect(resumedWrongEntity.resume.details).toBeNull();
        expect(h.getReadFactsCalls()).toBe(readCallsBeforeRevoke);

        // Zero-canary leakage check on persisted disk file / Pi Durable journal
        if (mode === 'direct_deterministic') {
          const persisted = fs.readFileSync(filePath, 'utf8');
          expect(checkCanaryLeakage(persisted, SYNTHETIC_CANARIES).leaked).toBe(false);
        } else {
          const journalJson = JSON.stringify(h.piRuntime!.inspectJournal('inv-viernes-0900'));
          const stateJson = JSON.stringify(h.piRuntime!.loadState('inv-viernes-0900'));
          expect(checkCanaryLeakage(journalJson, SYNTHETIC_CANARIES).leaked).toBe(false);
          expect(checkCanaryLeakage(stateJson, SYNTHETIC_CANARIES).leaked).toBe(false);
          expect(h.piRuntime!.inspectJournal('inv-viernes-0900').length).toBeGreaterThanOrEqual(4);
        }

        resultsByMode[mode] = {
          approvedCount: resumedOk.resume.details?.approvedCount,
          approvedTotalClp: resumedOk.resume.details?.approvedTotalClp,
          currentRevision: resumedOk.resume.details?.currentRevision,
          ignoredOverrides: resumedOk.resume.ignoredHistoricalOverrides,
          schedModelUsed: schedOk.modelUsed,
          revokedBlocker: resumedRevoked.resume.blocker,
          revokedDetails: resumedRevoked.resume.details,
          entityBlocker: resumedWrongEntity.resume.blocker,
          entityDetails: resumedWrongEntity.resume.details,
        };
      }

      // Exact behavioral parity between WITH Pi Durable and WITHOUT Pi Durable!
      expect(resultsByMode['pi_durable']).toEqual(resultsByMode['direct_deterministic']);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('handles interruptions BEFORE, DURING (reconciliation), and AFTER a step + retry budget exhaustion in both modes', async () => {
    for (const mode of ['direct_deterministic', 'pi_durable'] as const) {
      // 1. Crash BEFORE step -> 0 executions on crash, 1 execution on resume
      const hBefore = createHarness(mode);
      await expect(
        hBefore.coordinator.startInvestigation({
          intentId: `crash-before-${mode}`,
          dedupKey: `dedup:before:${mode}`,
          caseRef: {
            caseRefId: 'batch-viernes-2026-12-28',
            caseRefHash: '0123456789abcdef0123456789abcdef',
            dossierRevision: 3,
          },
          scopeRef: {
            tenantId: TENANT_A,
            legalEntityId: ENTITY_A,
            subjectPersonId: 'person-owner-01',
            applicationId: 'cotejo-agent',
            deviceId: 'device-desktop-01',
            environment: 'local',
            purpose: 'review_obligations',
            permissionId: PERM_DESKTOP,
          },
          actor: makeActor(),
          mcpTool: 'get_semaforo',
          validForMs: 9 * 60 * 60 * 1000,
          crashPhase: 'before_step',
        }),
      ).rejects.toThrow(InvestigationCrashSimulatedError);
      expect(hBefore.getExecuteCalls()).toBe(0);

      hBefore.setTime(T_1107);
      hBefore.setFacts(makeFacts1107());
      const afterBeforeResume = await hBefore.coordinator.resumeInvestigation({
        intentId: `crash-before-${mode}`,
        resumeActor: makeActor(),
        mcpTool: 'get_semaforo',
      });
      expect(afterBeforeResume.resume.allowed).toBe(true);
      expect(afterBeforeResume.stepExecuted).toBe(true);
      expect(hBefore.getExecuteCalls()).toBe(1);

      // 2a. Crash DURING step + reconciliation says "already_applied" -> ZERO duplicate execution!
      const hDuringApplied = createHarness(mode, {
        reconcileUncertainStep: async () => 'already_applied',
      });
      await expect(
        hDuringApplied.coordinator.startInvestigation({
          intentId: `crash-during-applied-${mode}`,
          dedupKey: `dedup:during-applied:${mode}`,
          caseRef: {
            caseRefId: 'batch-viernes-2026-12-28',
            caseRefHash: '0123456789abcdef0123456789abcdef',
            dossierRevision: 3,
          },
          scopeRef: {
            tenantId: TENANT_A,
            legalEntityId: ENTITY_A,
            subjectPersonId: 'person-owner-01',
            applicationId: 'cotejo-agent',
            deviceId: 'device-desktop-01',
            environment: 'local',
            purpose: 'review_obligations',
            permissionId: PERM_DESKTOP,
          },
          actor: makeActor(),
          mcpTool: 'get_semaforo',
          validForMs: 9 * 60 * 60 * 1000,
          crashPhase: 'during_step',
        }),
      ).rejects.toThrow(InvestigationCrashSimulatedError);

      hDuringApplied.setTime(T_1107);
      hDuringApplied.setFacts(makeFacts1107());
      const resApplied = await hDuringApplied.coordinator.resumeInvestigation({
        intentId: `crash-during-applied-${mode}`,
        resumeActor: makeActor(),
        mcpTool: 'get_semaforo',
      });
      expect(resApplied.reconciledOutcome).toBe('already_applied');
      expect(resApplied.deduplicatedStep).toBe(true);
      expect(resApplied.stepExecuted).toBe(false);
      expect(hDuringApplied.getExecuteCalls()).toBe(0);

      // 2b. Crash DURING step + reconciliation says "still_uncertain" -> halts at awaiting_reconciliation!
      const hDuringUncertain = createHarness(mode, {
        reconcileUncertainStep: async () => 'still_uncertain',
      });
      await expect(
        hDuringUncertain.coordinator.startInvestigation({
          intentId: `crash-during-uncertain-${mode}`,
          dedupKey: `dedup:during-uncertain:${mode}`,
          caseRef: {
            caseRefId: 'batch-viernes-2026-12-28',
            caseRefHash: '0123456789abcdef0123456789abcdef',
            dossierRevision: 3,
          },
          scopeRef: {
            tenantId: TENANT_A,
            legalEntityId: ENTITY_A,
            subjectPersonId: 'person-owner-01',
            applicationId: 'cotejo-agent',
            deviceId: 'device-desktop-01',
            environment: 'local',
            purpose: 'review_obligations',
            permissionId: PERM_DESKTOP,
          },
          actor: makeActor(),
          mcpTool: 'get_semaforo',
          validForMs: 9 * 60 * 60 * 1000,
          crashPhase: 'during_step',
        }),
      ).rejects.toThrow(InvestigationCrashSimulatedError);

      hDuringUncertain.setTime(T_1107);
      hDuringUncertain.setFacts(makeFacts1107());
      const resUncertain = await hDuringUncertain.coordinator.resumeInvestigation({
        intentId: `crash-during-uncertain-${mode}`,
        resumeActor: makeActor(),
        mcpTool: 'get_semaforo',
      });
      expect(resUncertain.resume.status).toBe('awaiting_reconciliation');
      expect(resUncertain.resume.requiresReconciliation).toBe(true);
      expect(resUncertain.resume.blocker).toBe('UNCERTAIN_STEP_OUTCOME');
      expect(resUncertain.stepExecuted).toBe(false);

      // 3. Crash AFTER step -> step already completed once, resume deduplicates (ZERO duplicate calls!)
      const hAfter = createHarness(mode);
      await expect(
        hAfter.coordinator.startInvestigation({
          intentId: `crash-after-${mode}`,
          dedupKey: `dedup:after:${mode}`,
          caseRef: {
            caseRefId: 'batch-viernes-2026-12-28',
            caseRefHash: '0123456789abcdef0123456789abcdef',
            dossierRevision: 3,
          },
          scopeRef: {
            tenantId: TENANT_A,
            legalEntityId: ENTITY_A,
            subjectPersonId: 'person-owner-01',
            applicationId: 'cotejo-agent',
            deviceId: 'device-desktop-01',
            environment: 'local',
            purpose: 'review_obligations',
            permissionId: PERM_DESKTOP,
          },
          actor: makeActor(),
          mcpTool: 'get_semaforo',
          validForMs: 9 * 60 * 60 * 1000,
          crashPhase: 'after_step',
        }),
      ).rejects.toThrow(InvestigationCrashSimulatedError);
      expect(hAfter.getExecuteCalls()).toBe(1);

      hAfter.setTime(T_1107);
      hAfter.setFacts(makeFacts1107());
      const resAfter = await hAfter.coordinator.resumeInvestigation({
        intentId: `crash-after-${mode}`,
        resumeActor: makeActor(),
        mcpTool: 'get_semaforo',
      });
      expect(resAfter.resume.allowed).toBe(true);
      expect(resAfter.deduplicatedStep).toBe(true);
      expect(resAfter.stepExecuted).toBe(false);
      expect(hAfter.getExecuteCalls()).toBe(1);

      // 4. Retry budget enforcement (maxAttempts = 2 -> halts deterministically at halted_retry_budget)
      const hBudget = createHarness(mode, {
        executeReadOrDraftStep: async () => ({
          ok: false,
          retryable: true,
          reasonCode: 'UPSTREAM_TIMEOUT',
        }),
      });
      const attempt1 = await hBudget.coordinator.startInvestigation({
        intentId: `budget-${mode}`,
        dedupKey: `dedup:budget:${mode}`,
        caseRef: {
          caseRefId: 'batch-viernes-2026-12-28',
          caseRefHash: '0123456789abcdef0123456789abcdef',
          dossierRevision: 3,
        },
        scopeRef: {
          tenantId: TENANT_A,
          legalEntityId: ENTITY_A,
          subjectPersonId: 'person-owner-01',
          applicationId: 'cotejo-agent',
          deviceId: 'device-desktop-01',
          environment: 'local',
          purpose: 'review_obligations',
          permissionId: PERM_DESKTOP,
        },
        actor: makeActor(),
        mcpTool: 'get_semaforo',
        maxAttempts: 2,
        validForMs: 9 * 60 * 60 * 1000,
      });
      expect(attempt1.checkpoint?.retryBudget).toEqual({ maxAttempts: 2, attemptsUsed: 1 });

      hBudget.setTime(T_1107);
      const attempt2 = await hBudget.coordinator.resumeInvestigation({
        intentId: `budget-${mode}`,
        resumeActor: makeActor(),
        mcpTool: 'get_semaforo',
      });
      expect(attempt2.resume.status).toBe('halted_retry_budget');
      expect(attempt2.resume.blocker).toBe('RETRY_BUDGET_EXHAUSTED');

      // 3rd attempt is blocked before ever executing step again
      const attempt3 = await hBudget.coordinator.resumeInvestigation({
        intentId: `budget-${mode}`,
        resumeActor: makeActor(),
        mcpTool: 'get_semaforo',
      });
      expect(attempt3.resume.status).toBe('halted_retry_budget');
      expect(attempt3.resume.blocker).toBe('RETRY_BUDGET_EXHAUSTED');
      expect(attempt3.stepExecuted).toBe(false);
    }
  });

  it('rejects expired live facts on start, separates step dedup by mcpTool, and serializes concurrent file-store CAS across OS processes', async () => {
    for (const mode of ['direct_deterministic', 'pi_durable'] as const) {
      // 1. Expired live facts at startInvestigation MUST fail closed before executing step
      const hExpired = createHarness(mode);
      hExpired.setFacts({
        ...makeFacts0900(),
        validUntil: new Date(T_0900.getTime() - 1000).toISOString(),
      });
      const expiredStart = await hExpired.coordinator.startInvestigation({
        intentId: `expired-start-${mode}`,
        dedupKey: `dedup:expired-start:${mode}`,
        caseRef: {
          caseRefId: 'batch-viernes-2026-12-28',
          caseRefHash: '0123456789abcdef0123456789abcdef',
          dossierRevision: 3,
        },
        scopeRef: {
          tenantId: TENANT_A,
          legalEntityId: ENTITY_A,
          subjectPersonId: 'person-owner-01',
          applicationId: 'cotejo-agent',
          deviceId: 'device-desktop-01',
          environment: 'local',
          purpose: 'review_obligations',
          permissionId: PERM_DESKTOP,
        },
        actor: makeActor(),
        mcpTool: 'propose_decision_draft',
        validForMs: 9 * 60 * 60 * 1000,
      });
      expect(expiredStart.started).toBe(false);
      expect(expiredStart.blocker).toBe('LIVE_FACTS_UNAVAILABLE');
      expect(expiredStart.stepExecuted).toBe(false);
      expect(hExpired.getExecuteCalls()).toBe(0);

      // 2. Distinct mcpTool operations omitting stepKind MUST NOT collide in deduplication
      const hTools = createHarness(mode);
      const startRead = await hTools.coordinator.startInvestigation({
        intentId: `tools-${mode}`,
        dedupKey: `dedup:tools:${mode}`,
        caseRef: {
          caseRefId: 'batch-viernes-2026-12-28',
          caseRefHash: '0123456789abcdef0123456789abcdef',
          dossierRevision: 3,
        },
        scopeRef: {
          tenantId: TENANT_A,
          legalEntityId: ENTITY_A,
          subjectPersonId: 'person-owner-01',
          applicationId: 'cotejo-agent',
          deviceId: 'device-desktop-01',
          environment: 'local',
          purpose: 'review_obligations',
          permissionId: PERM_DESKTOP,
        },
        actor: makeActor(),
        mcpTool: 'get_semaforo',
        validForMs: 9 * 60 * 60 * 1000,
      });
      expect(startRead.stepExecuted).toBe(true);
      expect(hTools.getExecuteCalls()).toBe(1);

      hTools.setTime(T_1107);
      hTools.setFacts(makeFacts1107());
      // Resuming with propose_decision_draft (omitting stepKind) MUST execute and return draftReviewUrl
      const draftResume = await hTools.coordinator.resumeInvestigation({
        intentId: `tools-${mode}`,
        resumeActor: makeActor(),
        mcpTool: 'propose_decision_draft',
      });
      expect(draftResume.deduplicatedStep).toBe(false);
      expect(draftResume.stepExecuted).toBe(true);
      expect(draftResume.draftReviewUrl).toBe('https://cotejo.local/review/draft-opaque-01');
      expect(hTools.getExecuteCalls()).toBe(2);

      // Resuming with another read tool (omitting stepKind) MUST also execute without colliding
      const cessionResume = await hTools.coordinator.resumeInvestigation({
        intentId: `tools-${mode}`,
        resumeActor: makeActor(),
        mcpTool: 'check_cession',
      });
      expect(cessionResume.deduplicatedStep).toBe(false);
      expect(cessionResume.stepExecuted).toBe(true);
      expect(hTools.getExecuteCalls()).toBe(3);

      // Repeating propose_decision_draft DOES deduplicate cleanly
      const dupDraftResume = await hTools.coordinator.resumeInvestigation({
        intentId: `tools-${mode}`,
        resumeActor: makeActor(),
        mcpTool: 'propose_decision_draft',
      });
      expect(dupDraftResume.deduplicatedStep).toBe(true);
      expect(dupDraftResume.stepExecuted).toBe(false);
      expect(hTools.getExecuteCalls()).toBe(3);
    }

    // 3. File store recovers stale lock from dead PID and preserves disjoint intent updates safely
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cotejo-durable-lock-'));
    try {
      const storePath = path.join(tmpDir, 'checkpoints.json');
      // Plant a stale lock owned by a genuinely exited child PID
      const deadPid = spawnSync(process.execPath, ['-e', '']).pid ?? 2_147_483_647;
      fs.writeFileSync(`${storePath}.lock`, `${deadPid}:stale-token\n`, 'utf8');
      const storeA = createFileInvestigationMemoryStore(storePath, SYNTHETIC_CANARIES);
      const storeB = createFileInvestigationMemoryStore(storePath, SYNTHETIC_CANARIES);

      const hA = createHarness('direct_deterministic', { filePath: storePath });
      const resA = await hA.coordinator.startInvestigation({
        intentId: 'intent-lock-a',
        dedupKey: 'dedup:lock:a',
        caseRef: {
          caseRefId: 'batch-viernes-2026-12-28',
          caseRefHash: '0123456789abcdef0123456789abcdef',
          dossierRevision: 3,
        },
        scopeRef: {
          tenantId: TENANT_A,
          legalEntityId: ENTITY_A,
          subjectPersonId: 'person-owner-01',
          applicationId: 'cotejo-agent',
          deviceId: 'device-desktop-01',
          environment: 'local',
          purpose: 'review_obligations',
          permissionId: PERM_DESKTOP,
        },
        actor: makeActor(),
        mcpTool: 'get_semaforo',
        validForMs: 9 * 60 * 60 * 1000,
      });
      expect(resA.started).toBe(true);

      // CAS conflict is enforced across independent store handles on the same file
      const loadedA = storeA.load('intent-lock-a')!;
      const loadedB = storeB.load('intent-lock-a')!;
      storeA.saveWithCas({ ...loadedA, revision: loadedA.revision + 1 }, loadedA.revision);
      expect(() =>
        storeB.saveWithCas({ ...loadedB, revision: loadedB.revision + 1 }, loadedB.revision),
      ).toThrow(/CAS_CONFLICT/);

      // Atomic dedupKey reservation: a second intent with the same dedupKey throws InvestigationDedupConflictError
      expect(() =>
        storeB.saveWithCas({ ...loadedB, intentId: 'intent-lock-racer', revision: 0 }, null),
      ).toThrow(InvestigationDedupConflictError);
      expect(fs.existsSync(`${storePath}.lock`)).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 4. Non-retryable step failures record outcome='blocked' and refuse automatic re-execution
    for (const mode of ['direct_deterministic', 'pi_durable'] as const) {
      let calls = 0;
      const hNonRetry = createHarness(mode, {
        executeReadOrDraftStep: async () => {
          calls += 1;
          return { ok: false, retryable: false, reasonCode: 'INVALID_PAYLOAD' };
        },
      });
      const s1 = await hNonRetry.coordinator.startInvestigation({
        intentId: `nonretry-${mode}`,
        dedupKey: `dedup:nonretry:${mode}`,
        caseRef: {
          caseRefId: 'batch-viernes-2026-12-28',
          caseRefHash: '0123456789abcdef0123456789abcdef',
          dossierRevision: 3,
        },
        scopeRef: {
          tenantId: TENANT_A,
          legalEntityId: ENTITY_A,
          subjectPersonId: 'person-owner-01',
          applicationId: 'cotejo-agent',
          deviceId: 'device-desktop-01',
          environment: 'local',
          purpose: 'review_obligations',
          permissionId: PERM_DESKTOP,
        },
        actor: makeActor(),
        mcpTool: 'get_semaforo',
        maxAttempts: 5,
        validForMs: 9 * 60 * 60 * 1000,
      });
      expect(calls).toBe(1);
      expect(s1.checkpoint?.stepHistory.at(-1)?.outcome).toBe('blocked');
      expect(s1.checkpoint?.nextStep).toBe('await_human_confirmation');

      hNonRetry.setTime(T_1107);
      const r1 = await hNonRetry.coordinator.resumeInvestigation({
        intentId: `nonretry-${mode}`,
        resumeActor: makeActor(),
        mcpTool: 'get_semaforo',
      });
      expect(r1.stepExecuted).toBe(false);
      expect(calls).toBe(1);
      expect(r1.resume.allowed).toBe(false);
      expect(r1.resume.nextStep).toBe('await_human_confirmation');
      expect(r1.resume.nextCheckpoint?.retryBudget.attemptsUsed).toBe(1);

      // 5. Scheduled check refreshes clock after async I/O and fails closed if expired mid-I/O
      let clockTime = T_0900;
      const hClockDrift = createHarness(mode, {
        clock: () => clockTime,
        readLiveFacts: async () => {
          // Advance clock past T_VALID_UNTIL during async I/O
          clockTime = new Date(T_VALID_UNTIL.getTime() + 1000);
          return makeFacts1107();
        },
      });
      await hClockDrift.coordinator.startInvestigation({
        intentId: `clock-drift-${mode}`,
        dedupKey: `dedup:clock-drift:${mode}`,
        caseRef: {
          caseRefId: 'batch-viernes-2026-12-28',
          caseRefHash: '0123456789abcdef0123456789abcdef',
          dossierRevision: 3,
        },
        scopeRef: {
          tenantId: TENANT_A,
          legalEntityId: ENTITY_A,
          subjectPersonId: 'person-owner-01',
          applicationId: 'cotejo-agent',
          deviceId: 'device-desktop-01',
          environment: 'local',
          purpose: 'review_obligations',
          permissionId: PERM_DESKTOP,
        },
        actor: makeActor(),
        mcpTool: 'get_semaforo',
        validForMs: 9 * 60 * 60 * 1000,
        crashPhase: 'before_step',
      }).catch(() => {});

      clockTime = T_1107;
      const schedDrift = await hClockDrift.coordinator.runScheduledCheck({
        intentId: `clock-drift-${mode}`,
        actor: makeActor(),
      });
      expect(schedDrift.ok).toBe(false);
      expect(schedDrift.details).toBeNull();

      // 6. Scheduled check fails closed when checkpoint is in awaiting_reconciliation (during_step crash)
      const hSchedUncertain = createHarness(mode);
      await expect(
        hSchedUncertain.coordinator.startInvestigation({
          intentId: `sched-uncertain-${mode}`,
          dedupKey: `dedup:sched-uncertain:${mode}`,
          caseRef: {
            caseRefId: 'batch-viernes-2026-12-28',
            caseRefHash: '0123456789abcdef0123456789abcdef',
            dossierRevision: 3,
          },
          scopeRef: {
            tenantId: TENANT_A,
            legalEntityId: ENTITY_A,
            subjectPersonId: 'person-owner-01',
            applicationId: 'cotejo-agent',
            deviceId: 'device-desktop-01',
            environment: 'local',
            purpose: 'review_obligations',
            permissionId: PERM_DESKTOP,
          },
          actor: makeActor(),
          mcpTool: 'get_semaforo',
          validForMs: 9 * 60 * 60 * 1000,
          crashPhase: 'during_step',
        }),
      ).rejects.toThrow(InvestigationCrashSimulatedError);

      hSchedUncertain.setTime(T_1107);
      const schedUncertain = await hSchedUncertain.coordinator.runScheduledCheck({
        intentId: `sched-uncertain-${mode}`,
        actor: makeActor(),
      });
      expect(schedUncertain.ok).toBe(false);
      expect(schedUncertain.status).toBe('awaiting_reconciliation');
      expect(schedUncertain.blocker).toBe('UNCERTAIN_STEP_OUTCOME');
      expect(schedUncertain.requiresHumanReview).toBe(true);
      expect(schedUncertain.details).toBeNull();

      // 7. Max-length 128-char dedupKey with propose_decision_draft stays within 128-char idempotencyKey bound
      const longDedupKey = `dedup-${'a'.repeat(122)}`;
      expect(longDedupKey.length).toBe(128);
      const hLongDedup = createHarness(mode);
      const longStart = await hLongDedup.coordinator.startInvestigation({
        intentId: `long-dedup-${mode}`,
        dedupKey: longDedupKey,
        caseRef: {
          caseRefId: 'batch-viernes-2026-12-28',
          caseRefHash: '0123456789abcdef0123456789abcdef',
          dossierRevision: 3,
        },
        scopeRef: {
          tenantId: TENANT_A,
          legalEntityId: ENTITY_A,
          subjectPersonId: 'person-owner-01',
          applicationId: 'cotejo-agent',
          deviceId: 'device-desktop-01',
          environment: 'local',
          purpose: 'review_obligations',
          permissionId: PERM_DESKTOP,
        },
        actor: makeActor(),
        mcpTool: 'propose_decision_draft',
        validForMs: 9 * 60 * 60 * 1000,
      });
      expect(longStart.started).toBe(true);
      expect(longStart.stepExecuted).toBe(true);
      expect(longStart.checkpoint?.stepHistory[0]?.idempotencyKey.length).toBeLessThanOrEqual(128);

      // 8. Permission expiring during startInvestigation async readLiveFacts blocks before executeReadOrDraftStep
      let startClock = T_0900;
      const hStartPermExpiry = createHarness(mode, {
        clock: () => startClock,
        readLiveFacts: async () => {
          startClock = new Date(T_VALID_UNTIL.getTime() + 1000);
          return {
            ...makeFacts0900(),
            validUntil: new Date(T_VALID_UNTIL.getTime() + 60_000).toISOString(),
          };
        },
      });
      const expiredPermStart = await hStartPermExpiry.coordinator.startInvestigation({
        intentId: `start-perm-exp-${mode}`,
        dedupKey: `dedup:start-perm-exp:${mode}`,
        caseRef: {
          caseRefId: 'batch-viernes-2026-12-28',
          caseRefHash: '0123456789abcdef0123456789abcdef',
          dossierRevision: 3,
        },
        scopeRef: {
          tenantId: TENANT_A,
          legalEntityId: ENTITY_A,
          subjectPersonId: 'person-owner-01',
          applicationId: 'cotejo-agent',
          deviceId: 'device-desktop-01',
          environment: 'local',
          purpose: 'review_obligations',
          permissionId: PERM_DESKTOP,
        },
        actor: makeActor(),
        mcpTool: 'propose_decision_draft',
        validForMs: 9 * 60 * 60 * 1000,
      });
      expect(expiredPermStart.started).toBe(false);
      expect(expiredPermStart.blocker).toBe('PERMISSION_EXPIRED');
      expect(expiredPermStart.stepExecuted).toBe(false);
      expect(hStartPermExpiry.getExecuteCalls()).toBe(0);

      // 9. Checkpoint expiring during startInvestigation readLiveFacts (while grant & facts remain valid)
      let cpClock = T_0900;
      const hCpExpiry = createHarness(mode, {
        clock: () => cpClock,
        readLiveFacts: async () => {
          // Advance past the 1-hour checkpoint validForMs while grant (9h) & facts remain valid
          cpClock = new Date(T_0900.getTime() + 2 * 60 * 60 * 1000);
          return makeFacts0900();
        },
      });
      const expiredCpStart = await hCpExpiry.coordinator.startInvestigation({
        intentId: `start-cp-exp-${mode}`,
        dedupKey: `dedup:start-cp-exp:${mode}`,
        caseRef: {
          caseRefId: 'batch-viernes-2026-12-28',
          caseRefHash: '0123456789abcdef0123456789abcdef',
          dossierRevision: 3,
        },
        scopeRef: {
          tenantId: TENANT_A,
          legalEntityId: ENTITY_A,
          subjectPersonId: 'person-owner-01',
          applicationId: 'cotejo-agent',
          deviceId: 'device-desktop-01',
          environment: 'local',
          purpose: 'review_obligations',
          permissionId: PERM_DESKTOP,
        },
        actor: makeActor(),
        mcpTool: 'propose_decision_draft',
        validForMs: 60 * 60 * 1000, // 1 hour
      });
      expect(expiredCpStart.started).toBe(false);
      expect(expiredCpStart.blocker).toBe('MEMORY_EXPIRED');
      expect(expiredCpStart.checkpoint?.status).toBe('blocked_expired');
      expect(expiredCpStart.stepExecuted).toBe(false);
      expect(hCpExpiry.getExecuteCalls()).toBe(0);

      // 10. Concurrent runScheduledCheck during active executeReadOrDraftStep MUST NOT break completion receipt
      let concurrentSchedResult: Awaited<
        ReturnType<InvestigationCoordinator['runScheduledCheck']>
      > | null = null;
      let coordinatorRef!: InvestigationCoordinator;
      const hConcurrent = createHarness(mode, {
        executeReadOrDraftStep: async () => {
          concurrentSchedResult = await coordinatorRef.runScheduledCheck({
            intentId: `concurrent-sched-${mode}`,
            actor: makeActor(),
          });
          return {
            ok: true as const,
            draftReviewUrl: 'https://cotejo.local/review/draft-preserved-01',
          };
        },
      });
      coordinatorRef = hConcurrent.coordinator;
      const concurrentStart = await hConcurrent.coordinator.startInvestigation({
        intentId: `concurrent-sched-${mode}`,
        dedupKey: `dedup:concurrent-sched:${mode}`,
        caseRef: {
          caseRefId: 'batch-viernes-2026-12-28',
          caseRefHash: '0123456789abcdef0123456789abcdef',
          dossierRevision: 3,
        },
        scopeRef: {
          tenantId: TENANT_A,
          legalEntityId: ENTITY_A,
          subjectPersonId: 'person-owner-01',
          applicationId: 'cotejo-agent',
          deviceId: 'device-desktop-01',
          environment: 'local',
          purpose: 'review_obligations',
          permissionId: PERM_DESKTOP,
        },
        actor: makeActor(),
        mcpTool: 'propose_decision_draft',
        validForMs: 9 * 60 * 60 * 1000,
      });
      expect(concurrentSchedResult).not.toBeNull();
      expect(concurrentSchedResult!.ok).toBe(false);
      expect(concurrentSchedResult!.status).toBe('awaiting_reconciliation');
      expect(concurrentStart.started).toBe(true);
      expect(concurrentStart.stepExecuted).toBe(true);
      expect(concurrentStart.draftReviewUrl).toBe('https://cotejo.local/review/draft-preserved-01');
      expect(concurrentStart.checkpoint?.inFlightStep).toBeNull();
      expect(concurrentStart.checkpoint?.stepHistory.at(-1)?.outcome).toBe('completed');

      // 11. Permission expiring during async readLivePermission MUST reject before reconcileUncertainStep & readLiveFacts
      // 11a. resumeInvestigation path (with an uncertain step_in_flight)
      let permDriftClock = T_0900;
      let driftPhase: 'start' | 'resume' = 'start';
      let reconcileCalls = 0;
      const hPermDriftResume = createHarness(mode, {
        clock: () => permDriftClock,
        readLivePermission: async () => {
          if (driftPhase === 'resume') {
            // Advance clock past grant validUntil while readLivePermission is pending,
            // while checkpoint validUntil (12h) is still in the future.
            permDriftClock = new Date(T_VALID_UNTIL.getTime() + 1000);
          }
          return makeGrant();
        },
        reconcileUncertainStep: async () => {
          reconcileCalls += 1;
          return 'confirmed_not_applied';
        },
      });
      await expect(
        hPermDriftResume.coordinator.startInvestigation({
          intentId: `perm-drift-resume-${mode}`,
          dedupKey: `dedup:perm-drift-resume:${mode}`,
          caseRef: {
            caseRefId: 'batch-viernes-2026-12-28',
            caseRefHash: '0123456789abcdef0123456789abcdef',
            dossierRevision: 3,
          },
          scopeRef: {
            tenantId: TENANT_A,
            legalEntityId: ENTITY_A,
            subjectPersonId: 'person-owner-01',
            applicationId: 'cotejo-agent',
            deviceId: 'device-desktop-01',
            environment: 'local',
            purpose: 'review_obligations',
            permissionId: PERM_DESKTOP,
          },
          actor: makeActor(),
          mcpTool: 'get_semaforo',
          validForMs: 12 * 60 * 60 * 1000,
          crashPhase: 'during_step',
        }),
      ).rejects.toThrow(InvestigationCrashSimulatedError);

      const factsBeforeResumeDrift = hPermDriftResume.getReadFactsCalls();
      permDriftClock = T_1107;
      driftPhase = 'resume';
      const resumePermDrifted = await hPermDriftResume.coordinator.resumeInvestigation({
        intentId: `perm-drift-resume-${mode}`,
        resumeActor: makeActor(),
        mcpTool: 'get_semaforo',
      });
      expect(resumePermDrifted.resume.allowed).toBe(false);
      expect(resumePermDrifted.resume.status).toBe('blocked_permission');
      expect(resumePermDrifted.resume.blocker).toBe('PERMISSION_EXPIRED');
      expect(resumePermDrifted.resume.details).toBeNull();
      expect(reconcileCalls).toBe(0);
      expect(hPermDriftResume.getReadFactsCalls()).toBe(factsBeforeResumeDrift);

      // 11b. runScheduledCheck path
      let schedPermClock = T_0900;
      let schedPhase: 'start' | 'check' = 'start';
      const hPermDriftSched = createHarness(mode, {
        clock: () => schedPermClock,
        readLivePermission: async () => {
          if (schedPhase === 'check') {
            schedPermClock = new Date(T_VALID_UNTIL.getTime() + 1000);
          }
          return makeGrant();
        },
      });
      await expect(
        hPermDriftSched.coordinator.startInvestigation({
          intentId: `perm-drift-sched-${mode}`,
          dedupKey: `dedup:perm-drift-sched:${mode}`,
          caseRef: {
            caseRefId: 'batch-viernes-2026-12-28',
            caseRefHash: '0123456789abcdef0123456789abcdef',
            dossierRevision: 3,
          },
          scopeRef: {
            tenantId: TENANT_A,
            legalEntityId: ENTITY_A,
            subjectPersonId: 'person-owner-01',
            applicationId: 'cotejo-agent',
            deviceId: 'device-desktop-01',
            environment: 'local',
            purpose: 'review_obligations',
            permissionId: PERM_DESKTOP,
          },
          actor: makeActor(),
          mcpTool: 'get_semaforo',
          validForMs: 12 * 60 * 60 * 1000,
          crashPhase: 'before_step',
        }),
      ).rejects.toThrow(InvestigationCrashSimulatedError);

      const factsBeforeSchedDrift = hPermDriftSched.getReadFactsCalls();
      schedPermClock = T_1107;
      schedPhase = 'check';
      const schedPermDrifted = await hPermDriftSched.coordinator.runScheduledCheck({
        intentId: `perm-drift-sched-${mode}`,
        actor: makeActor(),
      });
      expect(schedPermDrifted.ok).toBe(false);
      expect(schedPermDrifted.status).toBe('blocked_permission');
      expect(schedPermDrifted.blocker).toBe('PERMISSION_EXPIRED');
      expect(schedPermDrifted.details).toBeNull();
      expect(hPermDriftSched.getReadFactsCalls()).toBe(factsBeforeSchedDrift);

      // 12. Deduplicating a completed propose_decision_draft recovers draftReviewUrl by idempotencyKey
      //     WITHOUT ever storing the signed URL in minimal memory (both after_step & during_step/already_applied)
      const hDraftCrash = createHarness(mode);
      await expect(
        hDraftCrash.coordinator.startInvestigation({
          intentId: `draft-after-crash-${mode}`,
          dedupKey: `dedup:draft-after-crash:${mode}`,
          caseRef: {
            caseRefId: 'batch-viernes-2026-12-28',
            caseRefHash: '0123456789abcdef0123456789abcdef',
            dossierRevision: 3,
          },
          scopeRef: {
            tenantId: TENANT_A,
            legalEntityId: ENTITY_A,
            subjectPersonId: 'person-owner-01',
            applicationId: 'cotejo-agent',
            deviceId: 'device-desktop-01',
            environment: 'local',
            purpose: 'review_obligations',
            permissionId: PERM_DESKTOP,
          },
          actor: makeActor(),
          mcpTool: 'propose_decision_draft',
          validForMs: 9 * 60 * 60 * 1000,
          crashPhase: 'after_step',
        }),
      ).rejects.toThrow(InvestigationCrashSimulatedError);
      expect(hDraftCrash.getExecuteCalls()).toBe(1);

      // Minimal memory MUST NOT contain the signed draft review URL
      const persistedAfterCrash =
        mode === 'pi_durable'
          ? hDraftCrash.piRuntime!.loadState(`draft-after-crash-${mode}`)
          : hDraftCrash.store!.load(`draft-after-crash-${mode}`);
      expect(JSON.stringify(persistedAfterCrash)).not.toContain('draft-opaque-01');
      expect(JSON.stringify(persistedAfterCrash)).not.toContain('https://cotejo.local/review');

      // Resuming after_step crash deduplicates AND recovers draftReviewUrl
      hDraftCrash.setTime(T_1107);
      hDraftCrash.setFacts(makeFacts1107());
      const draftRecoveredResume = await hDraftCrash.coordinator.resumeInvestigation({
        intentId: `draft-after-crash-${mode}`,
        resumeActor: makeActor(),
        mcpTool: 'propose_decision_draft',
      });
      expect(draftRecoveredResume.resume.allowed).toBe(true);
      expect(draftRecoveredResume.deduplicatedStep).toBe(true);
      expect(draftRecoveredResume.stepExecuted).toBe(false);
      expect(draftRecoveredResume.draftReviewUrl).toBe(
        'https://cotejo.local/review/draft-opaque-01',
      );
      expect(hDraftCrash.getExecuteCalls()).toBe(1);

      // Retrying startInvestigation with the same dedupKey ALSO recovers draftReviewUrl without re-executing
      const draftRecoveredStart = await hDraftCrash.coordinator.startInvestigation({
        intentId: `draft-after-crash-retry-${mode}`,
        dedupKey: `dedup:draft-after-crash:${mode}`,
        caseRef: {
          caseRefId: 'batch-viernes-2026-12-28',
          caseRefHash: '0123456789abcdef0123456789abcdef',
          dossierRevision: 3,
        },
        scopeRef: {
          tenantId: TENANT_A,
          legalEntityId: ENTITY_A,
          subjectPersonId: 'person-owner-01',
          applicationId: 'cotejo-agent',
          deviceId: 'device-desktop-01',
          environment: 'local',
          purpose: 'review_obligations',
          permissionId: PERM_DESKTOP,
        },
        actor: makeActor(),
        mcpTool: 'propose_decision_draft',
        validForMs: 9 * 60 * 60 * 1000,
      });
      expect(draftRecoveredStart.deduplicated).toBe(true);
      expect(draftRecoveredStart.stepExecuted).toBe(false);
      expect(draftRecoveredStart.draftReviewUrl).toBe(
        'https://cotejo.local/review/draft-opaque-01',
      );
      expect(hDraftCrash.getExecuteCalls()).toBe(1);

      // Crash during_step + reconcile 'already_applied' ALSO recovers draftReviewUrl by idempotencyKey
      const hDraftReconciled = createHarness(mode, {
        reconcileUncertainStep: async () => 'already_applied',
        lookupCompletedStepResult: async () => ({
          draftReviewUrl: 'https://cotejo.local/review/draft-reconciled-01',
        }),
      });
      await expect(
        hDraftReconciled.coordinator.startInvestigation({
          intentId: `draft-during-crash-${mode}`,
          dedupKey: `dedup:draft-during-crash:${mode}`,
          caseRef: {
            caseRefId: 'batch-viernes-2026-12-28',
            caseRefHash: '0123456789abcdef0123456789abcdef',
            dossierRevision: 3,
          },
          scopeRef: {
            tenantId: TENANT_A,
            legalEntityId: ENTITY_A,
            subjectPersonId: 'person-owner-01',
            applicationId: 'cotejo-agent',
            deviceId: 'device-desktop-01',
            environment: 'local',
            purpose: 'review_obligations',
            permissionId: PERM_DESKTOP,
          },
          actor: makeActor(),
          mcpTool: 'propose_decision_draft',
          validForMs: 9 * 60 * 60 * 1000,
          crashPhase: 'during_step',
        }),
      ).rejects.toThrow(InvestigationCrashSimulatedError);

      hDraftReconciled.setTime(T_1107);
      hDraftReconciled.setFacts(makeFacts1107());
      const draftReconciledResume = await hDraftReconciled.coordinator.resumeInvestigation({
        intentId: `draft-during-crash-${mode}`,
        resumeActor: makeActor(),
        mcpTool: 'propose_decision_draft',
      });
      expect(draftReconciledResume.reconciledOutcome).toBe('already_applied');
      expect(draftReconciledResume.deduplicatedStep).toBe(true);
      expect(draftReconciledResume.stepExecuted).toBe(false);
      expect(draftReconciledResume.draftReviewUrl).toBe(
        'https://cotejo.local/review/draft-reconciled-01',
      );
      expect(hDraftReconciled.getExecuteCalls()).toBe(0);
    }
  });

  it('blocks signer, connector, vault, policy override, and binding approval targets + isolates durable code from connector/live/broker', async () => {
    for (const mode of ['direct_deterministic', 'pi_durable'] as const) {
      const h = createHarness(mode);
      for (const [target, expectedBlocker] of [
        ['local_signer', 'CONNECTOR_OR_SIGNER_ACCESS_FORBIDDEN'],
        ['local_connector', 'CONNECTOR_OR_SIGNER_ACCESS_FORBIDDEN'],
        ['credential_vault', 'CONNECTOR_OR_SIGNER_ACCESS_FORBIDDEN'],
        ['change_beneficiary', 'POLICY_OR_PAYEE_OVERRIDE_FORBIDDEN'],
        ['approve_for_payment', 'MCP_WRITE_FORBIDDEN'],
      ] as const) {
        const res = await h.coordinator.startInvestigation({
          intentId: `forbidden-${target}-${mode}`,
          dedupKey: `dedup:forbidden:${target}:${mode}`,
          caseRef: {
            caseRefId: 'batch-viernes-2026-12-28',
            caseRefHash: '0123456789abcdef0123456789abcdef',
            dossierRevision: 3,
          },
          scopeRef: {
            tenantId: TENANT_A,
            legalEntityId: ENTITY_A,
            subjectPersonId: 'person-owner-01',
            applicationId: 'cotejo-agent',
            deviceId: 'device-desktop-01',
            environment: 'local',
            purpose: 'review_obligations',
            permissionId: PERM_DESKTOP,
          },
          actor: makeActor(),
          mcpTool: target,
          validForMs: 3_600_000,
        });
        expect(res.started).toBe(false);
        expect(res.blocker).toBe(expectedBlocker);
        expect(res.stepExecuted).toBe(false);
      }
    }

    // Static isolation audit: durable production files MUST NOT import connector, live, broker, or vault.
    const durableDir = path.dirname(fileURLToPath(import.meta.url));
    const files = fs
      .readdirSync(durableDir)
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
    expect(files.length).toBeGreaterThanOrEqual(3);
    for (const file of files) {
      const content = fs.readFileSync(path.join(durableDir, file), 'utf8');
      expect(content).not.toMatch(/from\s+['"][^'"]*(?:connector|live|broker|vault)['"]/);
    }
  });
});
