import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertAgentToolBoundary,
  createInitialInvestigationMemory,
  evaluateInvestigationResume,
  evaluateScopedPermission,
  LiveInvestigationFactsSchema,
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

export class InvestigationDedupConflictError extends Error {
  readonly dedupKey: string;
  readonly existing: InvestigationMemoryCheckpoint;
  constructor(dedupKey: string, existing: InvestigationMemoryCheckpoint) {
    super(`DEDUP_CONFLICT for dedupKey "${dedupKey}": already owned by intent "${existing.intentId}"`);
    this.name = 'InvestigationDedupConflictError';
    this.dedupKey = dedupKey;
    this.existing = structuredClone(existing);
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
      if (expectedRevision === null) {
        const existingIntentId = byDedup.get(validated.dedupKey);
        if (existingIntentId && existingIntentId !== validated.intentId) {
          const existing = byIntent.get(existingIntentId)!;
          throw new InvestigationDedupConflictError(validated.dedupKey, existing);
        }
      }
      const cloned = structuredClone(validated);
      byIntent.set(cloned.intentId, cloned);
      byDedup.set(cloned.dedupKey, cloned.intentId);
      return structuredClone(cloned);
    },
  };
}

function isPidDead(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

function sleepSyncMs(ms: number): void {
  if (ms <= 0) return;
  const sab = new SharedArrayBuffer(4);
  const view = new Int32Array(sab);
  Atomics.wait(view, 0, 0, ms);
}

export interface FileInvestigationStoreLockOptions {
  readonly maxLockRetries?: number | undefined;
  readonly lockRetryDelayMs?: number | undefined;
  readonly emptyLockGraceMs?: number | undefined;
}

/**
 * Atomic, interprocess-locked file-backed minimal checkpoint store.
 * Uses link-based exclusive lockfiles + serialized stale-lock reclamation + atomic
 * write/fsync/rename so concurrent OS processes cannot race on read-compare-write CAS.
 * Rejects any conversation, document, secret, RUT, or bank data before touching disk.
 */
export function createFileInvestigationMemoryStore(
  filePath: string,
  canaries?: Readonly<Record<string, string>>,
  lockOptions: FileInvestigationStoreLockOptions = {},
): InvestigationMemoryStore {
  const resolvedPath = path.resolve(filePath);
  const lockPath = `${resolvedPath}.lock`;
  const reclaimPath = `${resolvedPath}.lock.reclaim`;
  const maxLockRetries = lockOptions.maxLockRetries ?? 500;
  const lockRetryDelayMs = lockOptions.lockRetryDelayMs ?? 10;
  const emptyLockGraceMs = lockOptions.emptyLockGraceMs ?? 25;

  function parseLockOwner(raw: string): { readonly pid: number; readonly token: string } | null {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return null;
    const [pidPart, tokenPart = ''] = trimmed.split(':');
    const pid = Number.parseInt(pidPart ?? '', 10);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    return { pid, token: tokenPart };
  }

  function tryPublishAtomicLock(targetPath: string, ownerContent: string): boolean {
    const initPath = `${targetPath}.init.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
    const fd = fs.openSync(initPath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, ownerContent, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.linkSync(initPath, targetPath);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        return false;
      }
      throw err;
    } finally {
      try {
        fs.unlinkSync(initPath);
      } catch {
        // Ignore ENOENT.
      }
    }
  }

  function unlinkIfOwned(targetPath: string, expectedContent: string): void {
    try {
      if (fs.readFileSync(targetPath, 'utf8') === expectedContent) {
        fs.unlinkSync(targetPath);
      }
    } catch {
      // Ignore ENOENT.
    }
  }

  function tryReclaimStaleOrEmptyLock(): void {
    const reclaimToken = `${process.pid}:${crypto.randomBytes(8).toString('hex')}\n`;
    let acquiredReclaim = tryPublishAtomicLock(reclaimPath, reclaimToken);
    if (!acquiredReclaim) {
      try {
        const reclaimOwner = parseLockOwner(fs.readFileSync(reclaimPath, 'utf8'));
        if (reclaimOwner && isPidDead(reclaimOwner.pid)) {
          fs.unlinkSync(reclaimPath);
          acquiredReclaim = tryPublishAtomicLock(reclaimPath, reclaimToken);
        }
      } catch {
        // Reclaim lock released concurrently.
      }
    }
    if (!acquiredReclaim) return;

    try {
      let statBefore: fs.Stats;
      let rawBefore: string;
      try {
        statBefore = fs.statSync(lockPath);
        rawBefore = fs.readFileSync(lockPath, 'utf8');
      } catch {
        return;
      }
      const owner = parseLockOwner(rawBefore);
      if (owner) {
        if (isPidDead(owner.pid)) {
          try {
            fs.unlinkSync(lockPath);
          } catch {
            // Ignore ENOENT.
          }
        }
        return;
      }
      sleepSyncMs(emptyLockGraceMs);
      try {
        const statAfter = fs.statSync(lockPath);
        const rawAfter = fs.readFileSync(lockPath, 'utf8');
        if (statAfter.ino === statBefore.ino && parseLockOwner(rawAfter) === null) {
          fs.unlinkSync(lockPath);
        }
      } catch {
        // Released concurrently.
      }
    } finally {
      unlinkIfOwned(reclaimPath, reclaimToken);
    }
  }

  function withFileLock<T>(fn: () => T): T {
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
    const ownerContent = `${process.pid}:${crypto.randomBytes(8).toString('hex')}\n`;
    let acquired = false;
    for (let attempt = 0; attempt <= maxLockRetries; attempt += 1) {
      if (tryPublishAtomicLock(lockPath, ownerContent)) {
        acquired = true;
        break;
      }
      tryReclaimStaleOrEmptyLock();
      if (tryPublishAtomicLock(lockPath, ownerContent)) {
        acquired = true;
        break;
      }
      if (attempt < maxLockRetries) {
        sleepSyncMs(lockRetryDelayMs);
      }
    }
    if (!acquired) {
      throw new Error(`INVESTIGATION_STORE_LOCK_TIMEOUT: could not acquire lock ${lockPath}`);
    }
    try {
      return fn();
    } finally {
      unlinkIfOwned(lockPath, ownerContent);
    }
  }

  const loadMap = (): Record<string, InvestigationMemoryCheckpoint> => {
    if (!fs.existsSync(resolvedPath)) return {};
    const raw = JSON.parse(fs.readFileSync(resolvedPath, 'utf8')) as Record<string, unknown>;
    const out: Record<string, InvestigationMemoryCheckpoint> = {};
    for (const [k, v] of Object.entries(raw)) {
      out[k] = assertValidMinimalCheckpointOrThrow(v, canaries);
    }
    return out;
  };

  const persistMap = (map: Record<string, InvestigationMemoryCheckpoint>): void => {
    fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });
    const tmpPath = `${resolvedPath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
    const serialized = `${JSON.stringify(map, null, 2)}\n`;
    const fd = fs.openSync(tmpPath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, serialized, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, resolvedPath);
  };

  return {
    load(intentId) {
      return withFileLock(() => {
        const map = loadMap();
        const found = map[intentId];
        return found ? structuredClone(found) : null;
      });
    },
    findByDedupKey(dedupKey) {
      return withFileLock(() => {
        const map = loadMap();
        for (const cp of Object.values(map)) {
          if (cp.dedupKey === dedupKey) {
            return structuredClone(cp);
          }
        }
        return null;
      });
    },
    saveWithCas(checkpoint, expectedRevision) {
      const validated = assertValidMinimalCheckpointOrThrow(checkpoint, canaries);
      return withFileLock(() => {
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
        if (expectedRevision === null) {
          for (const existing of Object.values(map)) {
            if (
              existing.dedupKey === validated.dedupKey &&
              existing.intentId !== validated.intentId
            ) {
              throw new InvestigationDedupConflictError(validated.dedupKey, existing);
            }
          }
        }
        map[validated.intentId] = structuredClone(validated);
        persistMap(map);
        return structuredClone(validated);
      });
    },
  };
}

function safeRecordedAt(cp: InvestigationMemoryCheckpoint, now: Date): string {
  return now.getTime() < Date.parse(cp.validUntil) ? now.toISOString() : cp.recordedAt;
}

function saveStepCompletionWithCas(
  store: InvestigationMemoryStore,
  cp: InvestigationMemoryCheckpoint,
  stepId: string,
  idempotencyKey: string,
  buildNext: (base: InvestigationMemoryCheckpoint) => InvestigationMemoryCheckpoint,
): InvestigationMemoryCheckpoint {
  try {
    return store.saveWithCas(buildNext(cp), cp.revision);
  } catch (err) {
    if (!(err instanceof InvestigationCasConflictError)) {
      throw err;
    }
    const latest = store.load(cp.intentId);
    if (
      latest &&
      latest.inFlightStep?.stepId === stepId &&
      latest.inFlightStep?.idempotencyKey === idempotencyKey
    ) {
      return store.saveWithCas(buildNext(latest), latest.revision);
    }
    throw err;
  }
}

function resolveStepIdentity(
  dedupKey: string,
  mcpTool: string,
  explicitStepKind?: InvestigationStepKind | undefined,
): { stepKind: InvestigationStepKind; stepId: string; idempotencyKey: string } {
  const stepKind: InvestigationStepKind =
    explicitStepKind ??
    (mcpTool === 'propose_decision_draft' ? 'prepare_review_draft' : 'fetch_live_facts');
  const safeTool = mcpTool.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48);
  const stepId = `step-${stepKind}-${safeTool}-1`;
  const digest = crypto
    .createHash('sha256')
    .update(`${dedupKey}\x00${stepKind}\x00${safeTool}\x001`, 'utf8')
    .digest('hex');
  // Fixed 67-char bounded key — never exceeds the 128-char OpaqueIdSchema limit even for 128-char dedupKey.
  const idempotencyKey = `ik-${digest}`;
  return { stepKind, stepId, idempotencyKey };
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

export interface CompletedStepResultLookupRequest {
  readonly stepId: string;
  readonly stepKind: InvestigationStepKind;
  readonly mcpTool: string;
  readonly idempotencyKey: string;
  readonly actor: ResumeActorContext;
}

export interface CompletedStepResult {
  readonly draftReviewUrl?: string | undefined;
}

export interface InvestigationRuntimePorts {
  readonly clock: () => Date;
  readonly readLivePermission: (actor: ResumeActorContext) => Promise<ScopedPermissionState | null>;
  readonly readLiveFacts: (
    actor: ResumeActorContext,
    caseRefId: string,
  ) => Promise<LiveInvestigationFacts | null>;
  readonly executeReadOrDraftStep?: ((req: StepExecutionRequest) => Promise<StepExecutionOutcome>) | undefined;
  readonly lookupCompletedStepResult?: ((
    req: CompletedStepResultLookupRequest,
  ) => Promise<CompletedStepResult | null>) | undefined;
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

      // 3. Revalidate live permission at checkpoint="start" using a fresh clock after async retrieval.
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
      const startPermRequest = {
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
        checkpoint: 'start' as const,
        operation: 'start_review' as const,
        requestedFields: req.actor.requestedFields,
      };
      const now = ports.clock();
      const permEval = evaluateScopedPermission(livePermission, startPermRequest, now);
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

      const resolveDedupMatch = async (
        existing: InvestigationMemoryCheckpoint,
      ): Promise<StartInvestigationOutcome> => {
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
        if (existing.scopeRef.purpose !== req.actor.purpose) {
          return {
            mode: 'direct_deterministic',
            started: false,
            deduplicated: false,
            blocker: 'PURPOSE_MISMATCH',
            checkpoint: null,
            stepExecuted: false,
          };
        }
        let recoveredDraftReviewUrl: string | undefined;
        if (
          ports.lookupCompletedStepResult &&
          existing.blocker === 'NONE' &&
          Date.parse(existing.validUntil) > now.getTime()
        ) {
          const { stepKind, stepId, idempotencyKey } = resolveStepIdentity(
            req.dedupKey,
            req.mcpTool,
            req.stepKind,
          );
          const alreadyCompleted = existing.stepHistory.some(
            (h) => h.idempotencyKey === idempotencyKey && h.outcome === 'completed',
          );
          if (alreadyCompleted) {
            const recovered = await ports.lookupCompletedStepResult({
              stepId,
              stepKind,
              mcpTool: req.mcpTool,
              idempotencyKey,
              actor: req.actor,
            });
            recoveredDraftReviewUrl = recovered?.draftReviewUrl;
          }
        }
        return {
          mode: 'direct_deterministic',
          started: true,
          deduplicated: true,
          blocker: existing.blocker,
          checkpoint: existing,
          stepExecuted: false,
          draftReviewUrl: recoveredDraftReviewUrl,
        };
      };

      // 4. Fast-path dedup check within same scope, followed by atomic reservation on saveWithCas(..., null).
      const existing = store.findByDedupKey(req.dedupKey);
      if (existing) {
        return await resolveDedupMatch(existing);
      }

      // 5. Atomically reserve dedupKey and persist initial minimal checkpoint BEFORE any step runs.
      const validUntil = new Date(now.getTime() + req.validForMs);
      let cp: InvestigationMemoryCheckpoint;
      try {
        cp = store.saveWithCas(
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
      } catch (err) {
        if (err instanceof InvestigationDedupConflictError) {
          return await resolveDedupMatch(err.existing);
        }
        throw err;
      }

      // Crash BEFORE step: checkpoint is persisted as `planned`, zero step executions occurred.
      if (req.crashPhase === 'before_step') {
        throw new InvestigationCrashSimulatedError('before_step');
      }

      const { stepKind, stepId, idempotencyKey } = resolveStepIdentity(
        req.dedupKey,
        req.mcpTool,
        req.stepKind,
      );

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

      const rawLiveFacts = await ports.readLiveFacts(req.actor, req.caseRef.caseRefId);
      const afterFactsNow = ports.clock();

      // Re-check permission validity with a fresh clock after async facts retrieval before executing any step.
      const postFactsPermEval = evaluateScopedPermission(
        livePermission,
        startPermRequest,
        afterFactsNow,
      );
      if (!postFactsPermEval.allowed) {
        const permBlocker: InvestigationBlocker = postFactsPermEval.blockers.includes(
          'PERMISSION_REVOKED',
        )
          ? 'PERMISSION_REVOKED'
          : postFactsPermEval.blockers.includes('PERMISSION_EXPIRED')
            ? 'PERMISSION_EXPIRED'
            : 'PERMISSION_MISSING';
        cp = store.saveWithCas(
          {
            ...cp,
            revision: cp.revision + 1,
            status: 'blocked_permission',
            blocker: permBlocker,
            nextStep: 'none',
            inFlightStep: null,
            recordedAt: safeRecordedAt(cp, afterFactsNow),
          },
          cp.revision,
        );
        return {
          mode: 'direct_deterministic',
          started: false,
          deduplicated: false,
          blocker: permBlocker,
          checkpoint: cp,
          stepExecuted: false,
        };
      }

      // Recheck checkpoint expiry before executing any step so completion never violates validUntil.
      if (afterFactsNow.getTime() >= Date.parse(cp.validUntil)) {
        cp = store.saveWithCas(
          {
            ...cp,
            revision: cp.revision + 1,
            status: 'blocked_expired',
            blocker: 'MEMORY_EXPIRED',
            nextStep: 'none',
            inFlightStep: null,
            recordedAt: safeRecordedAt(cp, afterFactsNow),
          },
          cp.revision,
        );
        return {
          mode: 'direct_deterministic',
          started: false,
          deduplicated: false,
          blocker: 'MEMORY_EXPIRED',
          checkpoint: cp,
          stepExecuted: false,
        };
      }

      const parsedFacts = rawLiveFacts ? LiveInvestigationFactsSchema.safeParse(rawLiveFacts) : null;
      const liveFacts = parsedFacts?.success ? parsedFacts.data : null;
      const scopeMismatch = Boolean(
        liveFacts &&
          (liveFacts.tenantId !== req.actor.tenantId ||
            liveFacts.legalEntityId !== req.actor.legalEntityId ||
            liveFacts.caseRefId !== req.caseRef.caseRefId),
      );
      const factsExpired = Boolean(
        liveFacts && Date.parse(liveFacts.validUntil) <= afterFactsNow.getTime(),
      );
      if (!liveFacts || scopeMismatch || factsExpired) {
        cp = store.saveWithCas(
          {
            ...cp,
            revision: cp.revision + 1,
            status: scopeMismatch ? 'blocked_entity_changed' : 'paused_for_review',
            blocker: scopeMismatch ? 'LIVE_FACTS_SCOPE_MISMATCH' : 'LIVE_FACTS_UNAVAILABLE',
            nextStep: scopeMismatch ? 'none' : 'fetch_live_facts',
            inFlightStep: null,
            recordedAt: safeRecordedAt(cp, ports.clock()),
          },
          cp.revision,
        );
        return {
          mode: 'direct_deterministic',
          started: false,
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
          const nonRetryable = !execRes.retryable;
          const exhausted = !nonRetryable && cp.retryBudget.attemptsUsed >= cp.retryBudget.maxAttempts;
          const failNow = ports.clock();
          cp = saveStepCompletionWithCas(store, cp, stepId, idempotencyKey, (base) => ({
            ...base,
            revision: base.revision + 1,
            status: exhausted ? 'halted_retry_budget' : 'paused_for_review',
            blocker: exhausted ? 'RETRY_BUDGET_EXHAUSTED' : 'LIVE_FACTS_UNAVAILABLE',
            nextStep: nonRetryable
              ? 'await_human_confirmation'
              : exhausted
                ? 'none'
                : 'fetch_live_facts',
            inFlightStep: null,
            stepHistory: [
              ...base.stepHistory,
              {
                stepId,
                stepKind,
                attempt: 1,
                idempotencyKey,
                outcome: nonRetryable ? 'blocked' : 'failed_retryable',
                recordedAt: failNow.toISOString(),
              },
            ],
            recordedAt: safeRecordedAt(base, failNow),
          }));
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

      const completeNow = ports.clock();
      cp = saveStepCompletionWithCas(store, cp, stepId, idempotencyKey, (base) => ({
        ...base,
        revision: base.revision + 1,
        caseRef: {
          ...base.caseRef,
          dossierRevision: liveFacts.dossierRevision,
        },
        status: liveFacts.heldCount > 0 ? 'paused_for_review' : 'completed',
        blocker: 'NONE',
        nextStep: liveFacts.heldCount > 0 ? 'await_human_confirmation' : 'none',
        inFlightStep: null,
        stepHistory: [
          ...base.stepHistory,
          {
            stepId,
            stepKind,
            attempt: 1,
            idempotencyKey,
            outcome: 'completed',
            recordedAt: completeNow.toISOString(),
          },
        ],
        recordedAt: safeRecordedAt(base, completeNow),
      }));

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

      // Revalidate live permission FIRST with a fresh clock after async retrieval;
      // never invoke reconciliation or fetch live financial facts when revoked/expired/changed.
      const livePermission = await ports.readLivePermission(req.resumeActor);
      const afterPermNow = ports.clock();
      const preCheck = evaluateInvestigationResume({
        checkpoint: cp,
        resumeActor: req.resumeActor,
        livePermission,
        liveFacts: null,
        evaluatedAt: afterPermNow,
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

      if (req.mcpTool && (ports.executeReadOrDraftStep || ports.lookupCompletedStepResult)) {
        const { stepKind, stepId, idempotencyKey } = resolveStepIdentity(
          cp.dedupKey,
          req.mcpTool,
          req.stepKind,
        );

        const alreadyCompleted = cp.stepHistory.some(
          (h) => h.idempotencyKey === idempotencyKey && h.outcome === 'completed',
        );
        const alreadyBlockedNonRetryable = cp.stepHistory.some(
          (h) => h.idempotencyKey === idempotencyKey && h.outcome === 'blocked',
        );

        if (alreadyCompleted) {
          deduplicatedStep = true;
          if (ports.lookupCompletedStepResult) {
            const recovered = await ports.lookupCompletedStepResult({
              stepId,
              stepKind,
              mcpTool: req.mcpTool,
              idempotencyKey,
              actor: req.resumeActor,
            });
            draftReviewUrl = recovered?.draftReviewUrl;
          }
        } else if (alreadyBlockedNonRetryable) {
          resumed = {
            ...resumed,
            allowed: false,
            status: 'paused_for_review',
            blocker: 'LIVE_FACTS_UNAVAILABLE',
            nextStep: 'await_human_confirmation',
            nextCheckpoint: cp,
          };
        } else if (ports.executeReadOrDraftStep) {
          if (cp.retryBudget.attemptsUsed >= cp.retryBudget.maxAttempts) {
            cp = store.saveWithCas(
              {
                ...cp,
                revision: cp.revision + 1,
                status: 'halted_retry_budget',
                blocker: 'RETRY_BUDGET_EXHAUSTED',
                nextStep: 'none',
                recordedAt: safeRecordedAt(cp, ports.clock()),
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
            const stepStartNow = ports.clock();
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
                  startedAt: stepStartNow.toISOString(),
                },
                retryBudget: {
                  ...cp.retryBudget,
                  attemptsUsed: nextAttempt,
                },
                recordedAt: safeRecordedAt(cp, stepStartNow),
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
              const nonRetryable = !execRes.retryable;
              const exhausted =
                !nonRetryable && cp.retryBudget.attemptsUsed >= cp.retryBudget.maxAttempts;
              const failNow = ports.clock();
              cp = saveStepCompletionWithCas(store, cp, stepId, idempotencyKey, (base) => ({
                ...base,
                revision: base.revision + 1,
                status: exhausted ? 'halted_retry_budget' : 'paused_for_review',
                blocker: exhausted ? 'RETRY_BUDGET_EXHAUSTED' : 'LIVE_FACTS_UNAVAILABLE',
                nextStep: nonRetryable
                  ? 'await_human_confirmation'
                  : exhausted
                    ? 'none'
                    : 'fetch_live_facts',
                inFlightStep: null,
                stepHistory: [
                  ...base.stepHistory,
                  {
                    stepId,
                    stepKind,
                    attempt: nextAttempt,
                    idempotencyKey,
                    outcome: nonRetryable ? 'blocked' : 'failed_retryable',
                    recordedAt: failNow.toISOString(),
                  },
                ],
                recordedAt: safeRecordedAt(base, failNow),
              }));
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
              const completeNow = ports.clock();
              cp = saveStepCompletionWithCas(store, cp, stepId, idempotencyKey, (base) => ({
                ...base,
                revision: base.revision + 1,
                status: resumed.status,
                blocker: 'NONE',
                nextStep: resumed.nextStep,
                inFlightStep: null,
                stepHistory: [
                  ...base.stepHistory,
                  {
                    stepId,
                    stepKind,
                    attempt: nextAttempt,
                    idempotencyKey,
                    outcome: 'completed',
                    recordedAt: completeNow.toISOString(),
                  },
                ],
                recordedAt: safeRecordedAt(base, completeNow),
              }));
              resumed = { ...resumed, nextCheckpoint: cp };
            }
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
      const isStepActivelyInFlight = cp.status === 'step_in_flight' || cp.inFlightStep !== null;
      const livePermission = await ports.readLivePermission(actor);
      const afterPermNow = ports.clock();
      // Pre-check permission with a fresh clock after async retrieval before ever fetching live facts.
      const permPreCheck = evaluateInvestigationResume({
        checkpoint: cp,
        resumeActor: actor,
        livePermission,
        liveFacts: null,
        evaluatedAt: afterPermNow,
      });
      if (
        permPreCheck.status === 'blocked_permission' ||
        permPreCheck.status === 'blocked_entity_changed' ||
        permPreCheck.status === 'blocked_expired'
      ) {
        if (permPreCheck.nextCheckpoint && !isStepActivelyInFlight) {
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
        evaluatedAt: ports.clock(),
      });
      // Do NOT overwrite an actively executing step_in_flight checkpoint so the running worker's
      // completion receipt and draftReviewUrl are never displaced by a concurrent scheduled check.
      if (res.nextCheckpoint && !isStepActivelyInFlight) {
        store.saveWithCas(res.nextCheckpoint, cp.revision);
      }
      return {
        mode: 'direct_deterministic',
        ...res,
      };
    },
  };
}
