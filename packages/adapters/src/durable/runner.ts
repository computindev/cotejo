import fs from 'node:fs';
import path from 'node:path';
import {
  assertAgentToolBoundary,
  createInitialInvestigationMemory,
  evaluateInvestigationResume,
  evaluateScopedPermission,
  runScheduledDeterministicCheck,
  validateMinimalMemoryCheckpoint,
  type AgentBoundaryCheckResult,
  type HistoricalContextClaim,
  type InvestigationBlocker,
  type InvestigationCaseRef,
  type InvestigationMemoryCheckpoint,
  type InvestigationResumeResult,
  type InvestigationScopeRef,
  type InvestigationStepKind,
  type LiveInvestigationFacts,
  type ResumeActorContext,
  type ScheduledDeterministicCheckResult,
  type ScopedPermissionState,
  type StepReconciliationReceipt,
} from '@cotejo/core';

export type CrashInjectionPhase = 'none' | 'before_step' | 'during_step' | 'after_step';

export interface InvestigationMemoryStore {
  load(intentId: string): InvestigationMemoryCheckpoint | null;
  findByDedupKey(dedupKey: string): InvestigationMemoryCheckpoint | null;
  saveWithCas(
    checkpoint: InvestigationMemoryCheckpoint,
    expectedRevision: number | null,
  ): InvestigationMemoryCheckpoint;
}

export class InvestigationCasConflictError extends Error {
  constructor(intentId: string, expectedRevision: number | null, actualRevision: number | null) {
    super(
      `CAS_CONFLICT for intent "${intentId}": expected revision ${String(expectedRevision)}, found ${String(actualRevision)}`,
    );
    this.name = 'InvestigationCasConflictError';
  }
}

export class InvestigationCrashSimulatedError extends Error {
  readonly phase: Exclude<CrashInjectionPhase, 'none'>;
  constructor(phase: Exclude<CrashInjectionPhase, 'none'>) {
    super(`SIMULATED_CRASH_${phase.toUpperCase()}`);
    this.name = 'InvestigationCrashSimulatedError';
    this.phase = phase;
  }
}

function assertValidMinimalCheckpointOrThrow(
  checkpoint: unknown,
  canaries?: Readonly<Record<string, string>>,
): InvestigationMemoryCheckpoint {
  const checked = validateMinimalMemoryCheckpoint(checkpoint, canaries);
  if (!checked.ok || !checked.checkpoint) {
    throw new Error(
      `MINIMAL_MEMORY_VIOLATION (${checked.blocker}): ${checked.violations.join('; ')}`,
    );
  }
  return checked.checkpoint;
}

/**
 * In-memory minimal checkpoint store with CAS revision lock and strict forbidden-content check.
 */
export function createInMemoryInvestigationMemoryStore(
  canaries?: Readonly<Record<string, string>>,
): InvestigationMemoryStore {
  const byIntent = new Map<string, InvestigationMemoryCheckpoint>();
  const byDedup = new Map<string, string>();

  return {
    load(intentId) {
      const existing = byIntent.get(intentId);
      if (!existing) return null;
      return structuredClone(assertValidMinimalCheckpointOrThrow(existing, canaries));
    },
    findByDedupKey(dedupKey) {
      const intentId = byDedup.get(dedupKey);
      if (!intentId) return null;
      const existing = byIntent.get(intentId);
      if (!existing) return null;
      return structuredClone(assertValidMinimalCheckpointOrThrow(existing, canaries));
    },
    saveWithCas(checkpoint, expectedRevision) {
      const validated = assertValidMinimalCheckpointOrThrow(checkpoint, canaries);
      const current = byIntent.get(validated.intentId) ?? null;
      const actualRevision = current ? current.revision : null;
      if (actualRevision !== expectedRevision) {
        throw new InvestigationCasConflictError(
          validated.intentId,
          expectedRevision,
          actualRevision,
        );
      }
      const cloned = structuredClone(validated);
      byIntent.set(cloned.intentId, cloned);
      byDedup.set(cloned.dedupKey, cloned.intentId);
      return structuredClone(cloned);
    },
  };
}

/**
 * Atomic file-backed minimal checkpoint store (temp file + fsync + rename).
 * Rejects any conversation, document, secret, RUT, or bank data before touching disk.
 */
export function createFileInvestigationMemoryStore(
  filePath: string,
  canaries?: Readonly<Record<string, string>>,
): InvestigationMemoryStore {
  const loadMap = (): Record<string, InvestigationMemoryCheckpoint> => {
    if (!fs.existsSync(filePath)) return {};
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Record<string, unknown>;
    const out: Record<string, InvestigationMemoryCheckpoint> = {};
    for (const [k, v] of Object.entries(raw)) {
      out[k] = assertValidMinimalCheckpointOrThrow(v, canaries);
    }
    return out;
  };

  const persistMap = (map: Record<string, InvestigationMemoryCheckpoint>): void => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.tmp-${process.pid}`;
    const serialized = `${JSON.stringify(map, null, 2)}\n`;
    const fd = fs.openSync(tmpPath, 'w', 0o600);
    try {
      fs.writeFileSync(fd, serialized, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, filePath);
  };

  return {
    load(intentId) {
      const map = loadMap();
      const found = map[intentId];
      return found ? structuredClone(found) : null;
    },
    findByDedupKey(dedupKey) {
      const map = loadMap();
      for (const cp of Object.values(map)) {
        if (cp.dedupKey === dedupKey) {
          return structuredClone(cp);
        }
      }
      return null;
    },
    saveWithCas(checkpoint, expectedRevision) {
      const validated = assertValidMinimalCheckpointOrThrow(checkpoint, canaries);
      const map = loadMap();
      const current = map[validated.intentId] ?? null;
      const actualRevision = current ? current.revision : null;
      if (actualRevision !== expectedRevision) {
        throw new InvestigationCasConflictError(
          validated.intentId,
          expectedRevision,
          actualRevision,
        );
      }
      map[validated.intentId] = structuredClone(validated);
      persistMap(map);
      return structuredClone(validated);
    },
  };
}

// ---------------------------------------------------------------------------
// Shared Coordinator Contract (Direct Deterministic Runner & Pi Durable Adapter)
// ---------------------------------------------------------------------------

export interface StepExecutionRequest {
  readonly stepId: string;
  readonly stepKind: InvestigationStepKind;
  readonly mcpTool: string;
  readonly idempotencyKey: string;
  readonly actor: ResumeActorContext;
  readonly liveFacts: LiveInvestigationFacts;
}

export type StepExecutionOutcome =
  | { readonly ok: true; readonly draftReviewUrl?: string | undefined }
  | { readonly ok: false; readonly retryable: boolean; readonly reasonCode: string };

export interface InvestigationRuntimePorts {
  readonly clock: () => Date;
  readonly readLivePermission: (actor: ResumeActorContext) => Promise<ScopedPermissionState | null>;
  readonly readLiveFacts: (
    actor: ResumeActorContext,
    caseRefId: string,
  ) => Promise<LiveInvestigationFacts | null>;
  readonly executeReadOrDraftStep?: ((req: StepExecutionRequest) => Promise<StepExecutionOutcome>) | undefined;
  readonly reconcileUncertainStep?: ((req: {
    readonly stepId: string;
    readonly stepKind: InvestigationStepKind;
    readonly idempotencyKey: string;
    readonly actor: ResumeActorContext;
  }) => Promise<'already_applied' | 'confirmed_not_applied' | 'still_uncertain'>) | undefined;
}

export interface StartInvestigationRequest {
  readonly intentId: string;
  readonly dedupKey: string;
  readonly caseRef: InvestigationCaseRef;
  readonly scopeRef: InvestigationScopeRef;
  readonly actor: ResumeActorContext;
  readonly mcpTool: string;
  readonly stepKind?: InvestigationStepKind | undefined;
  readonly maxAttempts?: number | undefined;
  readonly validForMs: number;
  readonly crashPhase?: CrashInjectionPhase | undefined;
}

export interface StartInvestigationOutcome {
  readonly mode: 'direct_deterministic' | 'pi_durable';
  readonly started: boolean;
  readonly deduplicated: boolean;
  readonly blocker: InvestigationBlocker;
  readonly boundaryCheck?: AgentBoundaryCheckResult | undefined;
  readonly checkpoint: InvestigationMemoryCheckpoint | null;
  readonly stepExecuted: boolean;
  readonly draftReviewUrl?: string | undefined;
}

export interface ResumeInvestigationRequest {
  readonly intentId: string;
  readonly resumeActor: ResumeActorContext;
  readonly mcpTool?: string | undefined;
  readonly stepKind?: InvestigationStepKind | undefined;
  readonly historicalClaims?: readonly HistoricalContextClaim[] | undefined;
  readonly crashPhase?: CrashInjectionPhase | undefined;
}

export interface ResumeInvestigationOutcome {
  readonly mode: 'direct_deterministic' | 'pi_durable';
  readonly resume: InvestigationResumeResult;
  readonly stepExecuted: boolean;
  readonly deduplicatedStep: boolean;
  readonly reconciledOutcome?: 'already_applied' | 'confirmed_not_applied' | 'still_uncertain' | undefined;
  readonly boundaryCheck?: AgentBoundaryCheckResult | undefined;
  readonly draftReviewUrl?: string | undefined;
}

export interface InvestigationCoordinator {
  readonly mode: 'direct_deterministic' | 'pi_durable';
  startInvestigation(req: StartInvestigationRequest): Promise<StartInvestigationOutcome>;
  resumeInvestigation(req: ResumeInvestigationRequest): Promise<ResumeInvestigationOutcome>;
  runScheduledCheck(input: {
    readonly intentId: string;
    readonly actor: ResumeActorContext;
  }): Promise<ScheduledDeterministicCheckResult & { readonly mode: 'direct_deterministic' | 'pi_durable' }>;
}

/**
 * Standalone deterministic coordinator WITHOUT Pi Durable.
 * Runs entirely on Cotejo's pure core + local minimal-memory store.
 */
export function createDirectDeterministicRunner(options: {
  store: InvestigationMemoryStore;
  ports: InvestigationRuntimePorts;
}): InvestigationCoordinator {
  const { store, ports } = options;

  return {
    mode: 'direct_deterministic',

    async startInvestigation(req) {
      // 1. Enforce strict MCP/signer/connector boundary before any action.
      const boundary = assertAgentToolBoundary(req.mcpTool);
      if (!boundary.allowed) {
        return {
          mode: 'direct_deterministic',
          started: false,
          deduplicated: false,
          blocker:
            boundary.code === 'CONNECTOR_OR_SIGNER_ACCESS_FORBIDDEN'
              ? 'CONNECTOR_OR_SIGNER_ACCESS_FORBIDDEN'
              : boundary.code === 'POLICY_OR_PAYEE_OVERRIDE_FORBIDDEN'
                ? 'POLICY_OR_PAYEE_OVERRIDE_FORBIDDEN'
                : 'MCP_WRITE_FORBIDDEN',
          boundaryCheck: boundary,
          checkpoint: null,
          stepExecuted: false,
        };
      }

      // 2. Validate scopeRef matches actor before touching store or ports.
      if (
        req.actor.tenantId !== req.scopeRef.tenantId ||
        req.actor.legalEntityId !== req.scopeRef.legalEntityId
      ) {
        return {
          mode: 'direct_deterministic',
          started: false,
          deduplicated: false,
          blocker:
            req.actor.tenantId !== req.scopeRef.tenantId
              ? 'TENANT_MISMATCH'
              : 'ENTITY_MISMATCH',
          checkpoint: null,
          stepExecuted: false,
        };
      }
      if (
        req.actor.subjectPersonId !== req.scopeRef.subjectPersonId ||
        req.actor.deviceId !== req.scopeRef.deviceId ||
        req.actor.applicationId !== req.scopeRef.applicationId ||
        req.actor.environment !== req.scopeRef.environment ||
        req.actor.purpose !== req.scopeRef.purpose
      ) {
        return {
          mode: 'direct_deterministic',
          started: false,
          deduplicated: false,
          blocker:
            req.actor.purpose !== req.scopeRef.purpose
              ? 'PURPOSE_MISMATCH'
              : 'IDENTITY_OR_DEVICE_MISMATCH',
          checkpoint: null,
          stepExecuted: false,
        };
      }

      const now = ports.clock();

      // 3. Revalidate live permission at checkpoint="start" BEFORE consulting dedup index or facts.
      const livePermission = await ports.readLivePermission(req.actor);
      if (!livePermission) {
        return {
          mode: 'direct_deterministic',
          started: false,
          deduplicated: false,
          blocker: 'PERMISSION_MISSING',
          checkpoint: null,
          stepExecuted: false,
        };
      }
      const permEval = evaluateScopedPermission(
        livePermission,
        {
          tenantId: req.actor.tenantId,
          legalEntityId: req.actor.legalEntityId,
          authoritativeEntityRut: req.actor.authoritativeEntityRut,
          ...(req.actor.claimedEntityRut !== undefined
            ? { claimedEntityRut: req.actor.claimedEntityRut }
            : {}),
          subjectPersonId: req.actor.subjectPersonId,
          applicationId: req.actor.applicationId,
          deviceId: req.actor.deviceId,
          environment: req.actor.environment,
          purpose: req.actor.purpose,
          checkpoint: 'start',
          operation: 'start_review',
          requestedFields: req.actor.requestedFields,
        },
        now,
      );
      if (!permEval.allowed) {
        return {
          mode: 'direct_deterministic',
          started: false,
          deduplicated: false,
          blocker: permEval.blockers.includes('PERMISSION_REVOKED')
            ? 'PERMISSION_REVOKED'
            : permEval.blockers.includes('PERMISSION_EXPIRED')
              ? 'PERMISSION_EXPIRED'
              : 'PERMISSION_MISSING',
          checkpoint: null,
          stepExecuted: false,
        };
      }

      // 4. Deduplicate by dedupKey ONLY within the same tenant, legal entity, and person.
      const existing = store.findByDedupKey(req.dedupKey);
      if (existing) {
        if (
          existing.scopeRef.tenantId !== req.actor.tenantId ||
          existing.scopeRef.legalEntityId !== req.actor.legalEntityId
        ) {
          return {
            mode: 'direct_deterministic',
            started: false,
            deduplicated: false,
            blocker:
              existing.scopeRef.tenantId !== req.actor.tenantId
                ? 'TENANT_MISMATCH'
                : 'ENTITY_MISMATCH',
            checkpoint: null,
            stepExecuted: false,
          };
        }
        if (existing.scopeRef.subjectPersonId !== req.actor.subjectPersonId) {
          return {
            mode: 'direct_deterministic',
            started: false,
            deduplicated: false,
            blocker: 'IDENTITY_OR_DEVICE_MISMATCH',
            checkpoint: null,
            stepExecuted: false,
          };
        }
        return {
          mode: 'direct_deterministic',
          started: true,
          deduplicated: true,
          blocker: existing.blocker,
          checkpoint: existing,
          stepExecuted: false,
        };
      }

      // 5. Persist initial minimal checkpoint BEFORE any step runs.
      const validUntil = new Date(now.getTime() + req.validForMs);
      let cp = store.saveWithCas(
        createInitialInvestigationMemory({
          intentId: req.intentId,
          dedupKey: req.dedupKey,
          caseRef: req.caseRef,
          scopeRef: {
            ...req.scopeRef,
            permissionId: livePermission.id,
          },
          maxAttempts: req.maxAttempts,
          recordedAt: now,
          validUntil,
        }),
        null,
      );

      // Crash BEFORE step: checkpoint is persisted as `planned`, zero step executions occurred.
      if (req.crashPhase === 'before_step') {
        throw new InvestigationCrashSimulatedError('before_step');
      }

      const stepKind: InvestigationStepKind = req.stepKind ?? 'fetch_live_facts';
      const stepId = `step-${stepKind}-1`;
      const idempotencyKey = `${req.dedupKey}:${stepId}`;

      // Mark step_in_flight BEFORE invoking the step so a crash mid-step is always detectable.
      cp = store.saveWithCas(
        {
          ...cp,
          revision: cp.revision + 1,
          status: 'step_in_flight',
          inFlightStep: {
            stepId,
            stepKind,
            attempt: 1,
            idempotencyKey,
            startedAt: ports.clock().toISOString(),
          },
          retryBudget: {
            ...cp.retryBudget,
            attemptsUsed: cp.retryBudget.attemptsUsed + 1,
          },
          recordedAt: ports.clock().toISOString(),
        },
        cp.revision,
      );

      // Crash DURING step: checkpoint remains `step_in_flight`, outcome is uncertain.
      if (req.crashPhase === 'during_step') {
        throw new InvestigationCrashSimulatedError('during_step');
      }

      const liveFacts = await ports.readLiveFacts(req.actor, req.caseRef.caseRefId);
      if (
        !liveFacts ||
        liveFacts.tenantId !== req.actor.tenantId ||
        liveFacts.legalEntityId !== req.actor.legalEntityId ||
        liveFacts.caseRefId !== req.caseRef.caseRefId
      ) {
        const scopeMismatch = Boolean(liveFacts);
        cp = store.saveWithCas(
          {
            ...cp,
            revision: cp.revision + 1,
            status: scopeMismatch ? 'blocked_entity_changed' : 'paused_for_review',
            blocker: scopeMismatch ? 'LIVE_FACTS_SCOPE_MISMATCH' : 'LIVE_FACTS_UNAVAILABLE',
            nextStep: scopeMismatch ? 'none' : 'fetch_live_facts',
            inFlightStep: null,
            recordedAt: ports.clock().toISOString(),
          },
          cp.revision,
        );
        return {
          mode: 'direct_deterministic',
          started: !scopeMismatch,
          deduplicated: false,
          blocker: cp.blocker,
          checkpoint: scopeMismatch ? null : cp,
          stepExecuted: false,
        };
      }

      let draftReviewUrl: string | undefined;
      let stepExecuted = false;
      if (ports.executeReadOrDraftStep) {
        const execRes = await ports.executeReadOrDraftStep({
          stepId,
          stepKind,
          mcpTool: req.mcpTool,
          idempotencyKey,
          actor: req.actor,
          liveFacts,
        });
        stepExecuted = true;
        if (!execRes.ok) {
          const exhausted = cp.retryBudget.attemptsUsed >= cp.retryBudget.maxAttempts;
          cp = store.saveWithCas(
            {
              ...cp,
              revision: cp.revision + 1,
              status: exhausted ? 'halted_retry_budget' : 'paused_for_review',
              blocker: exhausted ? 'RETRY_BUDGET_EXHAUSTED' : 'LIVE_FACTS_UNAVAILABLE',
              nextStep: exhausted ? 'none' : 'fetch_live_facts',
              inFlightStep: null,
              stepHistory: [
                ...cp.stepHistory,
                {
                  stepId,
                  stepKind,
                  attempt: 1,
                  idempotencyKey,
                  outcome: 'failed_retryable',
                  recordedAt: ports.clock().toISOString(),
                },
              ],
              recordedAt: ports.clock().toISOString(),
            },
            cp.revision,
          );
          return {
            mode: 'direct_deterministic',
            started: true,
            deduplicated: false,
            blocker: cp.blocker,
            checkpoint: cp,
            stepExecuted,
          };
        }
        draftReviewUrl = execRes.draftReviewUrl;
      }

      cp = store.saveWithCas(
        {
          ...cp,
          revision: cp.revision + 1,
          caseRef: {
            ...cp.caseRef,
            dossierRevision: liveFacts.dossierRevision,
          },
          status: liveFacts.heldCount > 0 ? 'paused_for_review' : 'completed',
          blocker: 'NONE',
          nextStep: liveFacts.heldCount > 0 ? 'await_human_confirmation' : 'none',
          inFlightStep: null,
          stepHistory: [
            ...cp.stepHistory,
            {
              stepId,
              stepKind,
              attempt: 1,
              idempotencyKey,
              outcome: 'completed',
              recordedAt: ports.clock().toISOString(),
            },
          ],
          recordedAt: ports.clock().toISOString(),
        },
        cp.revision,
      );

      // Crash AFTER step: step receipt is already persisted; next resume deduplicates cleanly.
      if (req.crashPhase === 'after_step') {
        throw new InvestigationCrashSimulatedError('after_step');
      }

      return {
        mode: 'direct_deterministic',
        started: true,
        deduplicated: false,
        blocker: 'NONE',
        checkpoint: cp,
        stepExecuted,
        draftReviewUrl,
      };
    },

    async resumeInvestigation(req) {
      if (req.mcpTool) {
        const boundary = assertAgentToolBoundary(req.mcpTool);
        if (!boundary.allowed) {
          const blocker: InvestigationBlocker =
            boundary.code === 'CONNECTOR_OR_SIGNER_ACCESS_FORBIDDEN'
              ? 'CONNECTOR_OR_SIGNER_ACCESS_FORBIDDEN'
              : boundary.code === 'POLICY_OR_PAYEE_OVERRIDE_FORBIDDEN'
                ? 'POLICY_OR_PAYEE_OVERRIDE_FORBIDDEN'
                : 'MCP_WRITE_FORBIDDEN';
          return {
            mode: 'direct_deterministic',
            resume: {
              allowed: false,
              status: 'blocked_permission',
              blocker,
              permissionBlockers: [],
              priorContextInvalidated: true,
              requiresReconciliation: false,
              ignoredHistoricalOverrides: [],
              details: null,
              nextStep: 'none',
              nextCheckpoint: null,
            },
            stepExecuted: false,
            deduplicatedStep: false,
            boundaryCheck: boundary,
          };
        }
      }

      let cp = store.load(req.intentId);
      const now = ports.clock();
      if (!cp) {
        return {
          mode: 'direct_deterministic',
          resume: {
            allowed: false,
            status: 'blocked_permission',
            blocker: 'INVALID_CHECKPOINT',
            permissionBlockers: [],
            priorContextInvalidated: true,
            requiresReconciliation: false,
            ignoredHistoricalOverrides: [],
            details: null,
            nextStep: 'none',
            nextCheckpoint: null,
          },
          stepExecuted: false,
          deduplicatedStep: false,
        };
      }

      // Revalidate live permission FIRST; never fetch live financial facts when revoked/changed.
      const livePermission = await ports.readLivePermission(req.resumeActor);
      const preCheck = evaluateInvestigationResume({
        checkpoint: cp,
        resumeActor: req.resumeActor,
        livePermission,
        liveFacts: null,
        evaluatedAt: now,
        historicalClaims: req.historicalClaims,
      });

      if (
        preCheck.status === 'blocked_permission' ||
        preCheck.status === 'blocked_entity_changed' ||
        preCheck.status === 'blocked_expired'
      ) {
        if (preCheck.nextCheckpoint) {
          store.saveWithCas(preCheck.nextCheckpoint, cp.revision);
        }
        return {
          mode: 'direct_deterministic',
          resume: preCheck,
          stepExecuted: false,
          deduplicatedStep: false,
        };
      }

      // Handle uncertain in-flight step via explicit reconciliation (never blind-repeat!).
      let reconciliationReceipt: StepReconciliationReceipt | null = null;
      let reconciledOutcome: 'already_applied' | 'confirmed_not_applied' | 'still_uncertain' | undefined;

      if (cp.inFlightStep) {
        if (ports.reconcileUncertainStep) {
          reconciledOutcome = await ports.reconcileUncertainStep({
            stepId: cp.inFlightStep.stepId,
            stepKind: cp.inFlightStep.stepKind,
            idempotencyKey: cp.inFlightStep.idempotencyKey,
            actor: req.resumeActor,
          });
          if (reconciledOutcome !== 'still_uncertain') {
            reconciliationReceipt = {
              stepId: cp.inFlightStep.stepId,
              idempotencyKey: cp.inFlightStep.idempotencyKey,
              resolvedOutcome: reconciledOutcome,
              reconciledAt: ports.clock().toISOString(),
            };
          }
        } else {
          reconciledOutcome = 'still_uncertain';
        }
      }

      // Fetch fresh authoritative facts from Cotejo (invalidating any prior cached view).
      const liveFacts = await ports.readLiveFacts(req.resumeActor, cp.caseRef.caseRefId);

      let resumed = evaluateInvestigationResume({
        checkpoint: cp,
        resumeActor: req.resumeActor,
        livePermission,
        liveFacts,
        evaluatedAt: ports.clock(),
        reconciliationReceipt,
        historicalClaims: req.historicalClaims,
      });

      if (resumed.nextCheckpoint) {
        cp = store.saveWithCas(resumed.nextCheckpoint, cp.revision);
      }

      if (!resumed.allowed || !resumed.details || !liveFacts) {
        return {
          mode: 'direct_deterministic',
          resume: resumed,
          stepExecuted: false,
          deduplicatedStep: false,
          reconciledOutcome,
        };
      }

      // If caller requested a step (or resuming after before_step / confirmed_not_applied), apply dedup + retry budget.
      let stepExecuted = false;
      let deduplicatedStep = false;
      let draftReviewUrl: string | undefined;

      if (req.mcpTool && ports.executeReadOrDraftStep) {
        const stepKind: InvestigationStepKind = req.stepKind ?? 'fetch_live_facts';
        const stepId = `step-${stepKind}-1`;
        const idempotencyKey = `${cp.dedupKey}:${stepId}`;

        const alreadyCompleted = cp.stepHistory.some(
          (h) => h.idempotencyKey === idempotencyKey && h.outcome === 'completed',
        );

        if (alreadyCompleted) {
          deduplicatedStep = true;
        } else if (cp.retryBudget.attemptsUsed >= cp.retryBudget.maxAttempts) {
          cp = store.saveWithCas(
            {
              ...cp,
              revision: cp.revision + 1,
              status: 'halted_retry_budget',
              blocker: 'RETRY_BUDGET_EXHAUSTED',
              nextStep: 'none',
              recordedAt: ports.clock().toISOString(),
            },
            cp.revision,
          );
          resumed = {
            ...resumed,
            allowed: false,
            status: 'halted_retry_budget',
            blocker: 'RETRY_BUDGET_EXHAUSTED',
            nextStep: 'none',
            nextCheckpoint: cp,
          };
        } else {
          const nextAttempt = cp.retryBudget.attemptsUsed + 1;
          cp = store.saveWithCas(
            {
              ...cp,
              revision: cp.revision + 1,
              status: 'step_in_flight',
              inFlightStep: {
                stepId,
                stepKind,
                attempt: nextAttempt,
                idempotencyKey,
                startedAt: ports.clock().toISOString(),
              },
              retryBudget: {
                ...cp.retryBudget,
                attemptsUsed: nextAttempt,
              },
              recordedAt: ports.clock().toISOString(),
            },
            cp.revision,
          );

          if (req.crashPhase === 'during_step') {
            throw new InvestigationCrashSimulatedError('during_step');
          }

          const execRes = await ports.executeReadOrDraftStep({
            stepId,
            stepKind,
            mcpTool: req.mcpTool,
            idempotencyKey,
            actor: req.resumeActor,
            liveFacts,
          });
          stepExecuted = true;

          if (!execRes.ok) {
            const exhausted = cp.retryBudget.attemptsUsed >= cp.retryBudget.maxAttempts;
            cp = store.saveWithCas(
              {
                ...cp,
                revision: cp.revision + 1,
                status: exhausted ? 'halted_retry_budget' : 'paused_for_review',
                blocker: exhausted ? 'RETRY_BUDGET_EXHAUSTED' : 'LIVE_FACTS_UNAVAILABLE',
                nextStep: exhausted ? 'none' : 'fetch_live_facts',
                inFlightStep: null,
                stepHistory: [
                  ...cp.stepHistory,
                  {
                    stepId,
                    stepKind,
                    attempt: nextAttempt,
                    idempotencyKey,
                    outcome: 'failed_retryable',
                    recordedAt: ports.clock().toISOString(),
                  },
                ],
                recordedAt: ports.clock().toISOString(),
              },
              cp.revision,
            );
            resumed = {
              ...resumed,
              allowed: false,
              status: cp.status,
              blocker: cp.blocker,
              nextStep: cp.nextStep,
              nextCheckpoint: cp,
            };
          } else {
            draftReviewUrl = execRes.draftReviewUrl;
            cp = store.saveWithCas(
              {
                ...cp,
                revision: cp.revision + 1,
                status: resumed.status,
                blocker: 'NONE',
                nextStep: resumed.nextStep,
                inFlightStep: null,
                stepHistory: [
                  ...cp.stepHistory,
                  {
                    stepId,
                    stepKind,
                    attempt: nextAttempt,
                    idempotencyKey,
                    outcome: 'completed',
                    recordedAt: ports.clock().toISOString(),
                  },
                ],
                recordedAt: ports.clock().toISOString(),
              },
              cp.revision,
            );
            resumed = { ...resumed, nextCheckpoint: cp };
          }
        }
      }

      return {
        mode: 'direct_deterministic',
        resume: resumed,
        stepExecuted,
        deduplicatedStep,
        reconciledOutcome,
        draftReviewUrl,
      };
    },

    async runScheduledCheck({ intentId, actor }) {
      const cp = store.load(intentId);
      const now = ports.clock();
      if (!cp) {
        return {
          mode: 'direct_deterministic',
          ok: false,
          modelUsed: false,
          status: 'blocked_permission',
          blocker: 'INVALID_CHECKPOINT',
          requiresHumanReview: false,
          details: null,
          nextCheckpoint: null,
        };
      }
      const livePermission = await ports.readLivePermission(actor);
      // Pre-check permission before ever fetching live facts.
      const permPreCheck = evaluateInvestigationResume({
        checkpoint: cp,
        resumeActor: actor,
        livePermission,
        liveFacts: null,
        evaluatedAt: now,
      });
      if (
        permPreCheck.status === 'blocked_permission' ||
        permPreCheck.status === 'blocked_entity_changed' ||
        permPreCheck.status === 'blocked_expired'
      ) {
        if (permPreCheck.nextCheckpoint) {
          store.saveWithCas(permPreCheck.nextCheckpoint, cp.revision);
        }
        return {
          mode: 'direct_deterministic',
          ok: false,
          modelUsed: false,
          status: permPreCheck.status,
          blocker: permPreCheck.blocker,
          requiresHumanReview: false,
          details: null,
          nextCheckpoint: permPreCheck.nextCheckpoint,
        };
      }

      const liveFacts = await ports.readLiveFacts(actor, cp.caseRef.caseRefId);
      const res = runScheduledDeterministicCheck({
        checkpoint: cp,
        actor,
        livePermission,
        liveFacts,
        evaluatedAt: now,
      });
      if (res.nextCheckpoint) {
        store.saveWithCas(res.nextCheckpoint, cp.revision);
      }
      return {
        mode: 'direct_deterministic',
        ...res,
      };
    },
  };
}
