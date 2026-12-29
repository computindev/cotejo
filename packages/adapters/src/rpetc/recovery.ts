import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  IsoCalendarDateSchema,
  IsoUtcTimestampSchema,
  NormalizedRutSchema,
  RPETC_CONTRACT_VERSION,
  RPETC_MAX_REPORT_WINDOW_DAYS,
  RpetcAccessContextSchema,
  RpetcDownloadReportResponseSchema,
  RpetcEnvironmentSchema,
  RpetcReportStatusResponseSchema,
  calendarDaysInclusive,
  computeRecordsSha256,
  evaluateRpetcAccessReadiness,
  projectRpetcDownloadToCoverage,
  type RpetcAccessBlockCode,
  type RpetcAccessContext,
  type RpetcCoverageProjection,
  type RpetcCreateDebtorReportRequest,
  type RpetcCreateDebtorReportResponse,
  type RpetcDownloadReportRequest,
  type RpetcDownloadReportResponse,
  type RpetcEnvironment,
  type RpetcReportStatusRequest,
  type RpetcReportStatusResponse,
} from './contract.js';
import type { RpetcDebtorSimulator, RpetcSimulatorResult } from './simulator.js';

// ---------------------------------------------------------------------------
// Constants & Schemas (zero wall-clock, zero network)
// ---------------------------------------------------------------------------

export const RPETC_RECOVERY_SCHEMA_VERSION = 'cotejo.rpetc_async_recovery.v1' as const;
export const RPETC_TASK_LIST_EXTRA_SCOPE = 'rpetc:debtor:report:list' as const;
export const RPETC_DEFAULT_FORMAT_VERSION = 'rpetc.debtor_report.v1' as const;

const OpaqueIdSchema = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/, 'Expected opaque identifier');
const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/, 'Expected 64-char lowercase SHA-256 hex');

export const RpetcAsyncIntentInputSchema = z
  .object({
    actorRut: NormalizedRutSchema,
    debtorRut: NormalizedRutSchema,
    authorizationGrantId: OpaqueIdSchema,
    environment: RpetcEnvironmentSchema,
    periodFrom: IsoCalendarDateSchema,
    periodTo: IsoCalendarDateSchema,
    formatVersion: z.literal(RPETC_DEFAULT_FORMAT_VERSION).default(RPETC_DEFAULT_FORMAT_VERSION),
    cycleId: OpaqueIdSchema,
  })
  .strict()
  .superRefine((val, ctx) => {
    const span = calendarDaysInclusive(val.periodFrom, val.periodTo);
    if (span < 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['periodTo'],
        message: 'periodTo must be on or after periodFrom',
      });
    } else if (span > RPETC_MAX_REPORT_WINDOW_DAYS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['periodTo'],
        message: `Report window cannot exceed ${RPETC_MAX_REPORT_WINDOW_DAYS} inclusive days`,
      });
    }
  });
export type RpetcAsyncIntentInput = z.input<typeof RpetcAsyncIntentInputSchema>;
export type RpetcAsyncIntent = z.output<typeof RpetcAsyncIntentInputSchema>;

/**
 * Explicit additional permission required ONLY for listing debtor tasks during
 * ambiguous-create reconciliation. Never bundled into core create/status/download scopes.
 */
export const RpetcTaskListPermissionGrantSchema = z
  .object({
    grantId: OpaqueIdSchema,
    environment: RpetcEnvironmentSchema,
    debtorRut: NormalizedRutSchema,
    actorRut: NormalizedRutSchema,
    scope: z.literal(RPETC_TASK_LIST_EXTRA_SCOPE),
    status: z.enum(['active', 'revoked']),
    grantedAt: IsoUtcTimestampSchema,
    validUntil: IsoUtcTimestampSchema,
    revokedAt: IsoUtcTimestampSchema.nullable(),
  })
  .strict();
export type RpetcTaskListPermissionGrant = z.infer<typeof RpetcTaskListPermissionGrantSchema>;

export const RpetcRecoveryStateSchema = z.enum([
  'reserved',
  'create_in_flight',
  'rate_limited_before_create',
  'ambiguous_create',
  'pending_status',
  'ready_to_download',
  'ready_to_accept_empty',
  'downloaded_pending_acceptance',
  'accepted',
  'rejected_evidence',
  'cancelled',
  'halted_access_denied',
  'halted_create_rejected',
  'halted_expired',
  'halted_task_not_found',
  'halted_poll_limit',
  'halted_timeout',
  'halted_upstream_failure',
  'halted_contract_drift',
]);
export type RpetcRecoveryState = z.infer<typeof RpetcRecoveryStateSchema>;

export const RpetcWorkerLeaseSchema = z
  .object({
    workerId: OpaqueIdSchema,
    acquiredAt: IsoUtcTimestampSchema,
    expiresAt: IsoUtcTimestampSchema,
  })
  .strict();
export type RpetcWorkerLease = z.infer<typeof RpetcWorkerLeaseSchema>;

/**
 * Persisted checkpoint schema.
 *
 * HARD INVARIANT: NEVER persists download tokens, auth tokens, cookies, or secrets.
 * `.strict()` rejects any unexpected property on parse and store persistence.
 */
export const RpetcRecoveryCheckpointSchema = z
  .object({
    schemaVersion: z.literal(RPETC_RECOVERY_SCHEMA_VERSION),
    revision: z.number().int().nonnegative(),
    intentKey: Sha256HexSchema,
    idempotencyKey: OpaqueIdSchema,
    actorRut: NormalizedRutSchema,
    debtorRut: NormalizedRutSchema,
    authorizationGrantId: OpaqueIdSchema,
    environment: RpetcEnvironmentSchema,
    periodFrom: IsoCalendarDateSchema,
    periodTo: IsoCalendarDateSchema,
    formatVersion: z.literal(RPETC_DEFAULT_FORMAT_VERSION),
    cycleId: OpaqueIdSchema,
    state: RpetcRecoveryStateSchema,
    reservedAt: IsoUtcTimestampSchema,
    updatedAt: IsoUtcTimestampSchema,
    createAttempts: z.number().int().nonnegative(),
    createDispatchedAt: IsoUtcTimestampSchema.nullable(),
    taskMayExist: z.boolean(),
    taskId: OpaqueIdSchema.nullable(),
    taskCreatedAt: IsoUtcTimestampSchema.nullable(),
    taskExpiresAt: IsoUtcTimestampSchema.nullable(),
    pollCount: z.number().int().nonnegative(),
    rateLimitHits: z.number().int().nonnegative(),
    nextActionNotBeforeAt: IsoUtcTimestampSchema.nullable(),
    lastUpstreamStatus: z.string().min(1).max(64).nullable(),
    reportCutoffAt: IsoUtcTimestampSchema.nullable(),
    expectedRecordCount: z.number().int().nonnegative().nullable(),
    downloadedAt: IsoUtcTimestampSchema.nullable(),
    downloadedPayloadSha256: Sha256HexSchema.nullable(),
    downloadedRecordCount: z.number().int().nonnegative().nullable(),
    acceptedAt: IsoUtcTimestampSchema.nullable(),
    acceptanceReceiptId: OpaqueIdSchema.nullable(),
    cancelledAt: IsoUtcTimestampSchema.nullable(),
    cancelReason: z.string().min(1).max(200).nullable(),
    lastFailureCode: z.string().min(1).max(120).nullable(),
    lastFailureMessage: z.string().min(1).max(500).nullable(),
    lease: RpetcWorkerLeaseSchema.nullable(),
  })
  .strict();
export type RpetcRecoveryCheckpoint = z.infer<typeof RpetcRecoveryCheckpointSchema>;

export const RpetcBackoffPolicySchema = z
  .object({
    initialDelayMs: z.number().int().positive().max(60_000).default(5_000),
    multiplier: z.number().min(1).max(4).default(2),
    maxDelayMs: z.number().int().positive().max(300_000).default(60_000),
    maxTotalWaitMs: z.number().int().positive().max(3_600_000).default(900_000),
    maxPolls: z.number().int().positive().max(200).default(20),
    maxRateLimitHits: z.number().int().positive().max(50).default(5),
    leaseTtlMs: z.number().int().positive().max(600_000).default(30_000),
  })
  .strict();
export type RpetcBackoffPolicyInput = z.input<typeof RpetcBackoffPolicySchema>;
export type RpetcBackoffPolicy = z.output<typeof RpetcBackoffPolicySchema>;

// ---------------------------------------------------------------------------
// Forbidden token/secret guard for persisted checkpoints
// ---------------------------------------------------------------------------

const FORBIDDEN_CHECKPOINT_KEY_RE =
  /token|secret|password|cookie|bearer|privatekey|passphrase|credential|authheader/i;

export function assertCheckpointHasNoSecrets(value: unknown): void {
  const seen = new Set<unknown>();
  const walk = (node: unknown, pathLabel: string): void => {
    if (node === null || typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        walk(node[i], `${pathLabel}[${i}]`);
      }
      return;
    }
    for (const [key, val] of Object.entries(node as Record<string, unknown>)) {
      if (FORBIDDEN_CHECKPOINT_KEY_RE.test(key)) {
        throw new Error(`Forbidden secret/token field in recovery checkpoint at ${pathLabel}.${key}`);
      }
      walk(val, `${pathLabel}.${key}`);
    }
  };
  walk(value, 'checkpoint');
}

export function computeIntentKey(rawIntent: RpetcAsyncIntentInput): {
  readonly intent: RpetcAsyncIntent;
  readonly intentKey: string;
  readonly idempotencyKey: string;
} {
  const intent = RpetcAsyncIntentInputSchema.parse(rawIntent);
  const canonical = JSON.stringify({
    actorRut: intent.actorRut,
    debtorRut: intent.debtorRut,
    authorizationGrantId: intent.authorizationGrantId,
    environment: intent.environment,
    periodFrom: intent.periodFrom,
    periodTo: intent.periodTo,
    formatVersion: intent.formatVersion,
    cycleId: intent.cycleId,
  });
  const intentKey = crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
  const idempotencyKey = `rpetc-intent-${intentKey.slice(0, 32)}`;
  return { intent, intentKey, idempotencyKey };
}

// ---------------------------------------------------------------------------
// Local Recovery Store abstraction (in-memory & atomic local JSON file)
// ---------------------------------------------------------------------------

export type RpetcStoreReserveResult =
  | { readonly ok: true; readonly checkpoint: RpetcRecoveryCheckpoint }
  | { readonly ok: false; readonly reason: 'ALREADY_EXISTS'; readonly existing: RpetcRecoveryCheckpoint };

export type RpetcStoreLeaseResult =
  | { readonly ok: true; readonly checkpoint: RpetcRecoveryCheckpoint }
  | {
      readonly ok: false;
      readonly reason: 'NOT_FOUND' | 'LEASE_HELD';
      readonly existing: RpetcRecoveryCheckpoint | null;
    };

export type RpetcStoreCasResult =
  | { readonly ok: true; readonly checkpoint: RpetcRecoveryCheckpoint }
  | {
      readonly ok: false;
      readonly reason: 'NOT_FOUND' | 'REVISION_CONFLICT' | 'LEASE_LOST';
      readonly existing: RpetcRecoveryCheckpoint | null;
    };

export interface RpetcRecoveryStore {
  get(intentKey: string): RpetcRecoveryCheckpoint | null;
  listAll(): readonly RpetcRecoveryCheckpoint[];
  reserve(checkpoint: RpetcRecoveryCheckpoint): RpetcStoreReserveResult;
  acquireLease(
    intentKey: string,
    workerId: string,
    now: Date,
    leaseTtlMs: number,
  ): RpetcStoreLeaseResult;
  compareAndSwap(
    intentKey: string,
    expectedRevision: number,
    workerId: string,
    nextCheckpoint: RpetcRecoveryCheckpoint,
  ): RpetcStoreCasResult;
  releaseLease(intentKey: string, workerId: string, now: Date): void;
  /** Raw serialized snapshot for tests proving zero tokens are stored. */
  dumpSerializedSnapshot(): string;
}

function cloneAndValidateCheckpoint(cp: RpetcRecoveryCheckpoint): RpetcRecoveryCheckpoint {
  assertCheckpointHasNoSecrets(cp);
  const parsed = RpetcRecoveryCheckpointSchema.parse(cp);
  return JSON.parse(JSON.stringify(parsed)) as RpetcRecoveryCheckpoint;
}

function isLeaseActive(lease: RpetcWorkerLease | null, now: Date): boolean {
  if (!lease) return false;
  return Date.parse(lease.expiresAt) > now.getTime();
}

export function createInMemoryRpetcRecoveryStore(): RpetcRecoveryStore {
  const records = new Map<string, string>();

  function readParsed(intentKey: string): RpetcRecoveryCheckpoint | null {
    const raw = records.get(intentKey);
    if (!raw) return null;
    return RpetcRecoveryCheckpointSchema.parse(JSON.parse(raw));
  }

  function writeValidated(cp: RpetcRecoveryCheckpoint): RpetcRecoveryCheckpoint {
    const validated = cloneAndValidateCheckpoint(cp);
    records.set(validated.intentKey, JSON.stringify(validated));
    return validated;
  }

  return {
    get(intentKey) {
      return readParsed(intentKey);
    },

    listAll() {
      return [...records.keys()]
        .sort()
        .map((k) => RpetcRecoveryCheckpointSchema.parse(JSON.parse(records.get(k)!)));
    },

    reserve(checkpoint) {
      const existing = readParsed(checkpoint.intentKey);
      if (existing) {
        return { ok: false, reason: 'ALREADY_EXISTS', existing };
      }
      const saved = writeValidated(checkpoint);
      return { ok: true, checkpoint: saved };
    },

    acquireLease(intentKey, workerId, now, leaseTtlMs) {
      const existing = readParsed(intentKey);
      if (!existing) {
        return { ok: false, reason: 'NOT_FOUND', existing: null };
      }
      if (
        existing.lease &&
        existing.lease.workerId !== workerId &&
        isLeaseActive(existing.lease, now)
      ) {
        return { ok: false, reason: 'LEASE_HELD', existing };
      }
      const nowIso = now.toISOString();
      const expiresAt = new Date(now.getTime() + leaseTtlMs).toISOString();
      const next: RpetcRecoveryCheckpoint = {
        ...existing,
        revision: existing.revision + 1,
        updatedAt: nowIso,
        lease: {
          workerId,
          acquiredAt: nowIso,
          expiresAt,
        },
      };
      return { ok: true, checkpoint: writeValidated(next) };
    },

    compareAndSwap(intentKey, expectedRevision, workerId, nextCheckpoint) {
      const existing = readParsed(intentKey);
      if (!existing) {
        return { ok: false, reason: 'NOT_FOUND', existing: null };
      }
      if (existing.revision !== expectedRevision) {
        return { ok: false, reason: 'REVISION_CONFLICT', existing };
      }
      if (!existing.lease || existing.lease.workerId !== workerId) {
        return { ok: false, reason: 'LEASE_LOST', existing };
      }
      const next: RpetcRecoveryCheckpoint = {
        ...nextCheckpoint,
        revision: expectedRevision + 1,
      };
      return { ok: true, checkpoint: writeValidated(next) };
    },

    releaseLease(intentKey, workerId, now) {
      const existing = readParsed(intentKey);
      if (!existing || !existing.lease || existing.lease.workerId !== workerId) {
        return;
      }
      const next: RpetcRecoveryCheckpoint = {
        ...existing,
        revision: existing.revision + 1,
        updatedAt: now.toISOString(),
        lease: null,
      };
      writeValidated(next);
    },

    dumpSerializedSnapshot() {
      const entries: Record<string, unknown> = {};
      for (const k of [...records.keys()].sort()) {
        entries[k] = JSON.parse(records.get(k)!);
      }
      return JSON.stringify(entries);
    },
  };
}

export interface FileRecoveryStoreLockOptions {
  readonly maxLockRetries?: number;
  readonly lockRetryDelayMs?: number;
  readonly emptyLockGraceMs?: number;
}

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(SLEEP_ARRAY, 0, 0, ms);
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

/**
 * Local durable JSON file store using atomic link-based exclusive interprocess
 * locking (never exposing empty lockfiles), serialized stale/empty lock
 * reclamation, and atomic write+rename so concurrent worker processes cannot
 * overwrite checkpoints or unlink a replacement owner's live lock.
 */
export function createFileRpetcRecoveryStore(
  filePath: string,
  lockOptions: FileRecoveryStoreLockOptions = {},
): RpetcRecoveryStore {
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
      // Ignore ENOENT if already removed.
    }
  }

  function tryReclaimStaleOrEmptyLock(): void {
    const reclaimToken = `${process.pid}:${crypto.randomBytes(8).toString('hex')}\n`;
    let acquiredReclaim = tryPublishAtomicLock(reclaimPath, reclaimToken);
    if (!acquiredReclaim) {
      // Recover an abandoned reclaim lock only if its recorded owner PID is dead.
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
        return; // Lock already released cleanly.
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

      // Empty or truncated lockfile from an interrupted acquisition: confirm the exact same
      // inode remains uninitialized across the grace window before reclaiming it.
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
    const dir = path.dirname(resolvedPath);
    fs.mkdirSync(dir, { recursive: true });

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
      throw new Error(`RECOVERY_STORE_LOCK_TIMEOUT: could not acquire lock ${lockPath}`);
    }

    try {
      return fn();
    } finally {
      unlinkIfOwned(lockPath, ownerContent);
    }
  }

  function loadMap(): Record<string, RpetcRecoveryCheckpoint> {
    if (!fs.existsSync(resolvedPath)) {
      return {};
    }
    const rawText = fs.readFileSync(resolvedPath, 'utf8');
    if (rawText.trim().length === 0) return {};
    const parsed = JSON.parse(rawText) as Record<string, unknown>;
    const out: Record<string, RpetcRecoveryCheckpoint> = {};
    for (const [key, val] of Object.entries(parsed)) {
      assertCheckpointHasNoSecrets(val);
      out[key] = RpetcRecoveryCheckpointSchema.parse(val);
    }
    return out;
  }

  function persistMap(map: Record<string, RpetcRecoveryCheckpoint>): void {
    const dir = path.dirname(resolvedPath);
    fs.mkdirSync(dir, { recursive: true });
    const sorted: Record<string, RpetcRecoveryCheckpoint> = {};
    for (const key of Object.keys(map).sort()) {
      sorted[key] = cloneAndValidateCheckpoint(map[key]!);
    }
    const serialized = JSON.stringify(sorted, null, 2);
    const tmpPath = `${resolvedPath}.tmp.${crypto.randomBytes(6).toString('hex')}`;
    const fd = fs.openSync(tmpPath, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, serialized, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmpPath, resolvedPath);
    try {
      const dirFd = fs.openSync(dir, 'r');
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // Only ignore on platforms/filesystems where directory fsync is unsupported (e.g. Windows).
      if (code !== 'EISDIR' && code !== 'EINVAL' && code !== 'EPERM' && code !== 'EBADF') {
        throw err;
      }
    }
  }

  return {
    get(intentKey) {
      const map = loadMap();
      return map[intentKey] ?? null;
    },

    listAll() {
      const map = loadMap();
      return Object.keys(map)
        .sort()
        .map((k) => map[k]!);
    },

    reserve(checkpoint) {
      return withFileLock(() => {
        const map = loadMap();
        const existing = map[checkpoint.intentKey];
        if (existing) {
          return { ok: false, reason: 'ALREADY_EXISTS', existing };
        }
        const validated = cloneAndValidateCheckpoint(checkpoint);
        map[validated.intentKey] = validated;
        persistMap(map);
        return { ok: true, checkpoint: validated };
      });
    },

    acquireLease(intentKey, workerId, now, leaseTtlMs) {
      return withFileLock(() => {
        const map = loadMap();
        const existing = map[intentKey];
        if (!existing) {
          return { ok: false, reason: 'NOT_FOUND', existing: null };
        }
        if (
          existing.lease &&
          existing.lease.workerId !== workerId &&
          isLeaseActive(existing.lease, now)
        ) {
          return { ok: false, reason: 'LEASE_HELD', existing };
        }
        const nowIso = now.toISOString();
        const expiresAt = new Date(now.getTime() + leaseTtlMs).toISOString();
        const next: RpetcRecoveryCheckpoint = cloneAndValidateCheckpoint({
          ...existing,
          revision: existing.revision + 1,
          updatedAt: nowIso,
          lease: { workerId, acquiredAt: nowIso, expiresAt },
        });
        map[intentKey] = next;
        persistMap(map);
        return { ok: true, checkpoint: next };
      });
    },

    compareAndSwap(intentKey, expectedRevision, workerId, nextCheckpoint) {
      return withFileLock(() => {
        const map = loadMap();
        const existing = map[intentKey];
        if (!existing) {
          return { ok: false, reason: 'NOT_FOUND', existing: null };
        }
        if (existing.revision !== expectedRevision) {
          return { ok: false, reason: 'REVISION_CONFLICT', existing };
        }
        if (!existing.lease || existing.lease.workerId !== workerId) {
          return { ok: false, reason: 'LEASE_LOST', existing };
        }
        const next = cloneAndValidateCheckpoint({
          ...nextCheckpoint,
          revision: expectedRevision + 1,
        });
        map[intentKey] = next;
        persistMap(map);
        return { ok: true, checkpoint: next };
      });
    },

    releaseLease(intentKey, workerId, now) {
      withFileLock(() => {
        const map = loadMap();
        const existing = map[intentKey];
        if (!existing || !existing.lease || existing.lease.workerId !== workerId) {
          return;
        }
        map[intentKey] = cloneAndValidateCheckpoint({
          ...existing,
          revision: existing.revision + 1,
          updatedAt: now.toISOString(),
          lease: null,
        });
        persistMap(map);
      });
    },

    dumpSerializedSnapshot() {
      if (!fs.existsSync(resolvedPath)) return '{}';
      return fs.readFileSync(resolvedPath, 'utf8');
    },
  };
}

// ---------------------------------------------------------------------------
// Simulated Transport Port & Task Listing Reconciliation Types (zero network)
// ---------------------------------------------------------------------------

export interface RpetcListedTaskSummary {
  readonly taskId: string;
  readonly idempotencyKey: string;
  readonly environment: RpetcEnvironment;
  readonly debtorRut: string;
  readonly actorRut: string;
  readonly periodFrom: string;
  readonly periodTo: string;
  readonly taskCreatedAt: string;
  readonly expiresAt: string;
  readonly statusLabel: 'CREADA' | 'EN_PROCESO' | 'TERMINADO' | 'EXPIRADA' | 'ERROR';
}

export type RpetcAsyncPortCreateResult =
  | { readonly ok: true; readonly data: RpetcCreateDebtorReportResponse }
  | {
      readonly ok: false;
      readonly failureKind:
        | 'access_denied'
        | 'invalid_request'
        | 'idempotency_conflict'
        | 'future_period'
        | 'lost_response'
        | 'rate_limited'
        | 'upstream_error';
      readonly message: string;
      readonly retryable: boolean;
      readonly taskMayExist: boolean;
      readonly retryAfterSeconds?: number;
      readonly accessBlockers?: readonly RpetcAccessBlockCode[];
    };

export type RpetcAsyncPortStatusResult =
  | {
      readonly ok: true;
      readonly data: RpetcReportStatusResponse;
      /** Optional raw SII status label + OK indicator (proves "Creada/En proceso + OK" stays pending). */
      readonly upstreamLabel?: 'CREADA' | 'EN_PROCESO' | 'TERMINADO' | 'EXPIRADA' | 'ERROR';
      readonly upstreamOk?: boolean;
    }
  | {
      readonly ok: false;
      readonly failureKind:
        | 'access_denied'
        | 'invalid_request'
        | 'lost_response'
        | 'rate_limited'
        | 'task_not_found'
        | 'contract_drift'
        | 'upstream_error';
      readonly message: string;
      readonly retryable: boolean;
      readonly retryAfterSeconds?: number;
      readonly requiresReview?: boolean;
      readonly accessBlockers?: readonly RpetcAccessBlockCode[];
    };

export type RpetcAsyncPortDownloadResult =
  | { readonly ok: true; readonly data: RpetcDownloadReportResponse }
  | {
      readonly ok: false;
      readonly failureKind:
        | 'access_denied'
        | 'invalid_request'
        | 'lost_response'
        | 'rate_limited'
        | 'task_not_found'
        | 'task_not_ready'
        | 'task_expired'
        | 'invalid_download_token'
        | 'contract_drift'
        | 'upstream_error';
      readonly message: string;
      readonly retryable: boolean;
      readonly retryAfterSeconds?: number;
      readonly requiresReview?: boolean;
      readonly accessBlockers?: readonly RpetcAccessBlockCode[];
    };

export type RpetcAsyncPortListResult =
  | { readonly ok: true; readonly tasks: readonly RpetcListedTaskSummary[] }
  | {
      readonly ok: false;
      readonly failureKind: 'access_denied' | 'rate_limited' | 'upstream_error';
      readonly message: string;
      readonly retryable: boolean;
      readonly retryAfterSeconds?: number;
    };

export interface RpetcAsyncTransportPort {
  readonly environment: RpetcEnvironment;
  createDebtorReport(
    access: RpetcAccessContext,
    request: RpetcCreateDebtorReportRequest,
  ): RpetcAsyncPortCreateResult;
  getReportStatus(
    access: RpetcAccessContext,
    request: RpetcReportStatusRequest,
  ): RpetcAsyncPortStatusResult;
  downloadReport(
    access: RpetcAccessContext,
    request: RpetcDownloadReportRequest,
  ): RpetcAsyncPortDownloadResult;
  listDebtorTasks?(
    access: RpetcAccessContext,
    taskListGrant: RpetcTaskListPermissionGrant,
    query: {
      readonly environment: RpetcEnvironment;
      readonly debtorRut: string;
      readonly actorRut: string;
    },
  ): RpetcAsyncPortListResult;
}

export interface RpetcEvidenceAcceptor {
  /**
   * Optional idempotent lookup: returns the previously committed receiptId for
   * this exact `acceptanceIdempotencyKey` if acceptance already succeeded before
   * a checkpoint write failure or process crash.
   */
  findExistingReceipt?(acceptanceIdempotencyKey: string): string | null;
  accept(input: {
    readonly acceptanceIdempotencyKey: string;
    readonly checkpoint: RpetcRecoveryCheckpoint;
    readonly coverage: RpetcCoverageProjection;
    readonly report: RpetcDownloadReportResponse | null;
    readonly acceptedAt: Date;
  }):
    | { readonly accepted: true; readonly receiptId: string }
    | { readonly accepted: false; readonly reason: string };
}

export function computeAcceptanceIdempotencyKey(
  checkpoint: Pick<
    RpetcRecoveryCheckpoint,
    'intentKey' | 'taskId' | 'reportCutoffAt' | 'downloadedPayloadSha256'
  >,
): string {
  return crypto
    .createHash('sha256')
    .update(
      JSON.stringify({
        intentKey: checkpoint.intentKey,
        taskId: checkpoint.taskId,
        reportCutoffAt: checkpoint.reportCutoffAt,
        downloadedPayloadSha256: checkpoint.downloadedPayloadSha256,
      }),
      'utf8',
    )
    .digest('hex');
}

/**
 * Wraps an evidence acceptor with deterministic in-process deduplication keyed
 * by `acceptanceIdempotencyKey`, ensuring retries after a checkpoint persistence
 * crash return the exact original receipt without duplicating writes.
 */
export function createIdempotentEvidenceAcceptor(
  inner: RpetcEvidenceAcceptor,
): RpetcEvidenceAcceptor {
  const committedReceipts = new Map<string, string>();
  return {
    findExistingReceipt(acceptanceIdempotencyKey) {
      return (
        committedReceipts.get(acceptanceIdempotencyKey) ??
        inner.findExistingReceipt?.(acceptanceIdempotencyKey) ??
        null
      );
    },
    accept(input) {
      const existing =
        committedReceipts.get(input.acceptanceIdempotencyKey) ??
        inner.findExistingReceipt?.(input.acceptanceIdempotencyKey) ??
        null;
      if (existing) {
        committedReceipts.set(input.acceptanceIdempotencyKey, existing);
        return { accepted: true, receiptId: existing };
      }
      const res = inner.accept(input);
      if (res.accepted) {
        committedReceipts.set(input.acceptanceIdempotencyKey, res.receiptId);
      }
      return res;
    },
  };
}

export interface RpetcSimulatedPortFaults {
  /** Number of initial create calls that return 429 RATE_LIMITED before task creation (`taskMayExist: false`). */
  rateLimitCreateRemaining?: number;
  /** Number of initial status calls that return 429 RATE_LIMITED. */
  rateLimitStatusRemaining?: number;
  /** Number of initial download calls that return 429 RATE_LIMITED. */
  rateLimitDownloadRemaining?: number;
  /** Number of initial task-list reconciliation calls that return 429 RATE_LIMITED. */
  rateLimitListRemaining?: number;
  /** Retry-After header seconds to emit on simulated 429 responses (default 10). */
  rateLimitRetryAfterSeconds?: number;
  /** Force status poll to return HTTP 404 / `task_not_found`. */
  forceStatusNotFound?: boolean;
  /** Force download to return HTTP 404 / `task_not_found`. */
  forceDownloadNotFound?: boolean;
  /** Optional extra candidate tasks returned by `listDebtorTasks` (for ambiguity tests). */
  extraListedTasks?: readonly RpetcListedTaskSummary[];
  /** Disable `listDebtorTasks` support on this simulated port. */
  disableTaskListing?: boolean;
  /** Force create to lose response AFTER creating the task in simulator, while recording it in listing. */
  loseCreateAfterRealTask?: boolean;
}

export interface RpetcSimulatedPortMetrics {
  createCalls: number;
  statusCalls: number;
  downloadCalls: number;
  listCalls: number;
  readonly createCallsByIdempotencyKey: Record<string, number>;
}

/**
 * Wraps the deterministic network-free `RpetcDebtorSimulator` from #7 with
 * explicit transport call counting, simulated HTTP 429 / 404 / lost-response
 * fault injection, and optional permission-gated task listing.
 */
export function createSimulatedRpetcAsyncPort(
  simulator: RpetcDebtorSimulator,
  options: {
    readonly clock: () => Date;
    readonly faults?: RpetcSimulatedPortFaults;
  },
): RpetcAsyncTransportPort & { readonly metrics: RpetcSimulatedPortMetrics } {
  const faults: RpetcSimulatedPortFaults = { ...(options.faults ?? {}) };
  const metrics: RpetcSimulatedPortMetrics = {
    createCalls: 0,
    statusCalls: 0,
    downloadCalls: 0,
    listCalls: 0,
    createCallsByIdempotencyKey: {},
  };
  const listedTasks: RpetcListedTaskSummary[] = [];

  function mapUpstreamLabel(
    status: RpetcReportStatusResponse['status'],
  ): 'CREADA' | 'EN_PROCESO' | 'TERMINADO' | 'EXPIRADA' | 'ERROR' {
    switch (status) {
      case 'queued':
        return 'CREADA';
      case 'processing':
        return 'EN_PROCESO';
      case 'ready':
      case 'empty':
        return 'TERMINADO';
      case 'expired':
        return 'EXPIRADA';
      case 'failed':
        return 'ERROR';
    }
  }

  const basePort: RpetcAsyncTransportPort & { readonly metrics: RpetcSimulatedPortMetrics } = {
    environment: simulator.environment,
    metrics,

    createDebtorReport(access, request): RpetcAsyncPortCreateResult {
      metrics.createCalls += 1;
      metrics.createCallsByIdempotencyKey[request.idempotencyKey] =
        (metrics.createCallsByIdempotencyKey[request.idempotencyKey] ?? 0) + 1;

      if ((faults.rateLimitCreateRemaining ?? 0) > 0) {
        faults.rateLimitCreateRemaining = (faults.rateLimitCreateRemaining ?? 0) - 1;
        return {
          ok: false,
          failureKind: 'rate_limited',
          message: 'Simulated HTTP 429 Too Many Requests before task creation',
          retryable: true,
          taskMayExist: false,
          retryAfterSeconds: faults.rateLimitRetryAfterSeconds ?? 10,
        };
      }

      const res: RpetcSimulatorResult<RpetcCreateDebtorReportResponse> =
        simulator.createDebtorReport(access, request);
      if (res.ok) {
        const entry: RpetcListedTaskSummary = {
          taskId: res.data.taskId,
          idempotencyKey: request.idempotencyKey,
          environment: res.data.environment,
          debtorRut: res.data.debtorRut,
          actorRut: request.actorRut,
          periodFrom: res.data.periodFrom,
          periodTo: res.data.periodTo,
          taskCreatedAt: res.data.taskCreatedAt,
          expiresAt: res.data.expiresAt,
          statusLabel: res.data.status === 'queued' ? 'CREADA' : 'EN_PROCESO',
        };
        if (!listedTasks.some((t) => t.taskId === entry.taskId)) {
          listedTasks.push(entry);
        }
        if (faults.loseCreateAfterRealTask) {
          faults.loseCreateAfterRealTask = false;
          return {
            ok: false,
            failureKind: 'lost_response',
            message: 'Simulated response loss after upstream accepted task creation',
            retryable: false,
            taskMayExist: true,
          };
        }
        return { ok: true, data: res.data };
      }

      if (res.failureKind === 'lost_response') {
        return {
          ok: false,
          failureKind: 'lost_response',
          message: res.message,
          retryable: false,
          taskMayExist: true,
        };
      }
      if (
        res.failureKind === 'access_denied' ||
        res.failureKind === 'invalid_request' ||
        res.failureKind === 'idempotency_conflict' ||
        res.failureKind === 'future_period'
      ) {
        return {
          ok: false,
          failureKind: res.failureKind,
          message: res.message,
          retryable: false,
          taskMayExist: false,
          ...(res.accessBlockers ? { accessBlockers: res.accessBlockers } : {}),
        };
      }
      return {
        ok: false,
        failureKind: 'upstream_error',
        message: res.message,
        retryable: res.retryable,
        taskMayExist: res.taskMayExist ?? true,
      };
    },

    getReportStatus(access, request): RpetcAsyncPortStatusResult {
      metrics.statusCalls += 1;

      if ((faults.rateLimitStatusRemaining ?? 0) > 0) {
        faults.rateLimitStatusRemaining = (faults.rateLimitStatusRemaining ?? 0) - 1;
        return {
          ok: false,
          failureKind: 'rate_limited',
          message: 'Simulated HTTP 429 Too Many Requests on status poll',
          retryable: true,
          retryAfterSeconds: faults.rateLimitRetryAfterSeconds ?? 10,
        };
      }
      if (faults.forceStatusNotFound) {
        return {
          ok: false,
          failureKind: 'task_not_found',
          message: 'Simulated HTTP 404 task_not_found on status poll',
          retryable: false,
        };
      }

      const res = simulator.getReportStatus(access, request);
      if (res.ok) {
        const label = mapUpstreamLabel(res.data.status);
        // SII status responses return OK even while CREADA or EN_PROCESO!
        const upstreamOk = res.data.status !== 'failed' && res.data.status !== 'expired';
        return {
          ok: true,
          data: res.data,
          upstreamLabel: label,
          upstreamOk,
        };
      }

      if (
        res.failureKind === 'access_denied' ||
        res.failureKind === 'invalid_request' ||
        res.failureKind === 'lost_response' ||
        res.failureKind === 'task_not_found' ||
        res.failureKind === 'contract_drift'
      ) {
        return {
          ok: false,
          failureKind: res.failureKind,
          message: res.message,
          retryable: res.retryable,
          ...(res.requiresReview !== undefined ? { requiresReview: res.requiresReview } : {}),
          ...(res.accessBlockers ? { accessBlockers: res.accessBlockers } : {}),
        };
      }
      return {
        ok: false,
        failureKind: 'upstream_error',
        message: res.message,
        retryable: res.retryable,
      };
    },

    downloadReport(access, request): RpetcAsyncPortDownloadResult {
      metrics.downloadCalls += 1;

      if ((faults.rateLimitDownloadRemaining ?? 0) > 0) {
        faults.rateLimitDownloadRemaining = (faults.rateLimitDownloadRemaining ?? 0) - 1;
        return {
          ok: false,
          failureKind: 'rate_limited',
          message: 'Simulated HTTP 429 Too Many Requests on report download',
          retryable: true,
          retryAfterSeconds: faults.rateLimitRetryAfterSeconds ?? 10,
        };
      }
      if (faults.forceDownloadNotFound) {
        return {
          ok: false,
          failureKind: 'task_not_found',
          message: 'Simulated HTTP 404 task_not_found on report download',
          retryable: false,
        };
      }

      const res = simulator.downloadReport(access, request);
      if (res.ok) {
        return { ok: true, data: res.data };
      }

      if (
        res.failureKind === 'access_denied' ||
        res.failureKind === 'invalid_request' ||
        res.failureKind === 'lost_response' ||
        res.failureKind === 'task_not_found' ||
        res.failureKind === 'task_not_ready' ||
        res.failureKind === 'task_expired' ||
        res.failureKind === 'invalid_download_token' ||
        res.failureKind === 'contract_drift'
      ) {
        return {
          ok: false,
          failureKind: res.failureKind,
          message: res.message,
          retryable: res.retryable,
          ...(res.requiresReview !== undefined ? { requiresReview: res.requiresReview } : {}),
          ...(res.accessBlockers ? { accessBlockers: res.accessBlockers } : {}),
        };
      }
      return {
        ok: false,
        failureKind: 'upstream_error',
        message: res.message,
        retryable: res.retryable,
      };
    },
  };

  if (!faults.disableTaskListing) {
    basePort.listDebtorTasks = (access, taskListGrant, query): RpetcAsyncPortListResult => {
      metrics.listCalls += 1;
      if ((faults.rateLimitListRemaining ?? 0) > 0) {
        faults.rateLimitListRemaining = (faults.rateLimitListRemaining ?? 0) - 1;
        return {
          ok: false,
          failureKind: 'rate_limited',
          message: 'Simulated HTTP 429 Too Many Requests on task listing',
          retryable: true,
          retryAfterSeconds: faults.rateLimitRetryAfterSeconds ?? 10,
        };
      }
      const now = options.clock();
      const parsedGrant = RpetcTaskListPermissionGrantSchema.safeParse(taskListGrant);
      const parsedAccess = RpetcAccessContextSchema.safeParse(access);
      if (!parsedGrant.success || !parsedAccess.success) {
        return {
          ok: false,
          failureKind: 'access_denied',
          message: 'Invalid access context or task-list permission grant',
          retryable: false,
        };
      }
      const g = parsedGrant.data;
      const a = parsedAccess.data;
      if (
        g.status !== 'active' ||
        g.revokedAt !== null ||
        Date.parse(g.grantedAt) > now.getTime() ||
        Date.parse(g.validUntil) <= now.getTime() ||
        g.environment !== query.environment ||
        g.debtorRut !== query.debtorRut ||
        g.actorRut !== query.actorRut ||
        a.certificateActor.actorRut !== query.actorRut ||
        a.debtorEntity.debtorRut !== query.debtorRut
      ) {
        return {
          ok: false,
          failureKind: 'access_denied',
          message: 'Task-list permission grant denied by simulated upstream',
          retryable: false,
        };
      }

      const all = [...listedTasks, ...(faults.extraListedTasks ?? [])];
      const matched = all.filter(
        (t) =>
          t.environment === query.environment &&
          t.debtorRut === query.debtorRut &&
          t.actorRut === query.actorRut,
      );
      return { ok: true, tasks: matched };
    };
  }

  return basePort;
}

// ---------------------------------------------------------------------------
// Explicit Task-List Permission Gate (Criterion 3)
// ---------------------------------------------------------------------------

export type RpetcTaskListPermissionBlock =
  | 'LIST_PERMISSION_MISSING'
  | 'LIST_PERMISSION_INVALID'
  | 'LIST_PERMISSION_REVOKED'
  | 'LIST_PERMISSION_EXPIRED'
  | 'LIST_PERMISSION_NOT_YET_VALID'
  | 'LIST_PERMISSION_ENVIRONMENT_MISMATCH'
  | 'LIST_PERMISSION_DEBTOR_MISMATCH'
  | 'LIST_PERMISSION_ACTOR_MISMATCH';

export function evaluateRpetcTaskListPermission(
  rawGrant: unknown,
  checkpoint: Pick<RpetcRecoveryCheckpoint, 'environment' | 'debtorRut' | 'actorRut'>,
  evaluatedAt: Date,
): { readonly allowed: boolean; readonly blockers: readonly RpetcTaskListPermissionBlock[] } {
  if (rawGrant === undefined || rawGrant === null) {
    return { allowed: false, blockers: ['LIST_PERMISSION_MISSING'] };
  }
  const parsed = RpetcTaskListPermissionGrantSchema.safeParse(rawGrant);
  if (!parsed.success || Number.isNaN(evaluatedAt.getTime())) {
    return { allowed: false, blockers: ['LIST_PERMISSION_INVALID'] };
  }
  const grant = parsed.data;
  const blockers: RpetcTaskListPermissionBlock[] = [];
  if (grant.status !== 'active' || grant.revokedAt !== null) {
    blockers.push('LIST_PERMISSION_REVOKED');
  }
  if (Date.parse(grant.grantedAt) > evaluatedAt.getTime()) {
    blockers.push('LIST_PERMISSION_NOT_YET_VALID');
  }
  if (Date.parse(grant.validUntil) <= evaluatedAt.getTime()) {
    blockers.push('LIST_PERMISSION_EXPIRED');
  }
  if (grant.environment !== checkpoint.environment) {
    blockers.push('LIST_PERMISSION_ENVIRONMENT_MISMATCH');
  }
  if (grant.debtorRut !== checkpoint.debtorRut) {
    blockers.push('LIST_PERMISSION_DEBTOR_MISMATCH');
  }
  if (grant.actorRut !== checkpoint.actorRut) {
    blockers.push('LIST_PERMISSION_ACTOR_MISMATCH');
  }
  return { allowed: blockers.length === 0, blockers };
}

// ---------------------------------------------------------------------------
// Pure Offline Explainability (Resultado esperado: explicable sin conexión)
// ---------------------------------------------------------------------------

export interface RpetcIntervalExplanation {
  readonly intentKey: string;
  readonly actorRut: string;
  readonly debtorRut: string;
  readonly environment: RpetcEnvironment;
  readonly periodFrom: string;
  readonly periodTo: string;
  readonly formatVersion: string;
  readonly cycleId: string;
  readonly state: RpetcRecoveryState;
  readonly taskId: string | null;
  readonly isTerminal: boolean;
  readonly canResume: boolean;
  readonly requiresManualReview: boolean;
  readonly taskMayExist: boolean;
  readonly coverageStatus: 'complete' | 'missing';
  readonly summaryCode: string;
  readonly explanation: string;
  readonly nextAllowedAction:
    | 'dispatch_create'
    | 'wait_backoff'
    | 'poll_status'
    | 'download_report'
    | 're_poll_for_ephemeral_token'
    | 'accept_evidence'
    | 'reconcile_with_unequivocal_reference_or_stop'
    | 'create_new_cycle_if_authorized'
    | 'none';
}

export function explainIntentState(
  checkpoint: RpetcRecoveryCheckpoint,
  evaluatedAt: Date,
): RpetcIntervalExplanation {
  const base = {
    intentKey: checkpoint.intentKey,
    actorRut: checkpoint.actorRut,
    debtorRut: checkpoint.debtorRut,
    environment: checkpoint.environment,
    periodFrom: checkpoint.periodFrom,
    periodTo: checkpoint.periodTo,
    formatVersion: checkpoint.formatVersion,
    cycleId: checkpoint.cycleId,
    state: checkpoint.state,
    taskId: checkpoint.taskId,
    taskMayExist: checkpoint.taskMayExist,
  };

  const waitingBackoff =
    checkpoint.nextActionNotBeforeAt !== null &&
    Date.parse(checkpoint.nextActionNotBeforeAt) > evaluatedAt.getTime();

  switch (checkpoint.state) {
    case 'reserved':
      return {
        ...base,
        isTerminal: false,
        canResume: true,
        requiresManualReview: false,
        coverageStatus: 'missing',
        summaryCode: 'INTENT_RESERVED_BEFORE_CREATE',
        explanation:
          'Intención reservada localmente antes de emitir creación; seguro reanudar sin riesgo de duplicado.',
        nextAllowedAction: 'dispatch_create',
      };
    case 'rate_limited_before_create':
      return {
        ...base,
        isTerminal: false,
        canResume: true,
        requiresManualReview: false,
        coverageStatus: 'missing',
        summaryCode: 'RATE_LIMITED_BEFORE_CREATE',
        explanation:
          'El servicio respondió 429 antes de crear la tarea; esperar ventana acotada antes de reanudar.',
        nextAllowedAction: waitingBackoff ? 'wait_backoff' : 'dispatch_create',
      };
    case 'create_in_flight':
    case 'ambiguous_create':
      return {
        ...base,
        isTerminal: false,
        canResume: false,
        requiresManualReview: true,
        coverageStatus: 'missing',
        summaryCode: 'AMBIGUOUS_CREATE_NEVER_REPEAT',
        explanation:
          'La creación quedó en estado incierto o sin respuesta confirmada. Se prohíbe crear otra tarea automáticamente; conciliar por referencia inequívoca o detenerse.',
        nextAllowedAction: 'reconcile_with_unequivocal_reference_or_stop',
      };
    case 'pending_status':
      return {
        ...base,
        isTerminal: false,
        canResume: true,
        requiresManualReview: false,
        coverageStatus: 'missing',
        summaryCode: 'TASK_PENDING_STATUS',
        explanation:
          'Tarea registrada con idTarea; sigue pendiente (Creada o En proceso) hasta confirmar TERMINADO, OK y metadatos coherentes.',
        nextAllowedAction: waitingBackoff ? 'wait_backoff' : 'poll_status',
      };
    case 'ready_to_download':
      return {
        ...base,
        isTerminal: false,
        canResume: true,
        requiresManualReview: false,
        coverageStatus: 'missing',
        summaryCode: 'TASK_READY_FOR_DOWNLOAD',
        explanation:
          'Tarea terminada con metadatos coherentes lista para descarga; si tras reinicio falta el token efímero en memoria, reconsultar estado por el mismo idTarea.',
        nextAllowedAction: 'download_report',
      };
    case 'ready_to_accept_empty':
      return {
        ...base,
        isTerminal: false,
        canResume: true,
        requiresManualReview: false,
        coverageStatus: 'missing',
        summaryCode: 'EMPTY_REPORT_PENDING_ACCEPTANCE',
        explanation:
          'Informe confirmado explícitamente vacío (TERMINADO + OK + 0 registros); pendiente de aceptación de evidencia.',
        nextAllowedAction: 'accept_evidence',
      };
    case 'downloaded_pending_acceptance':
      return {
        ...base,
        isTerminal: false,
        canResume: true,
        requiresManualReview: false,
        coverageStatus: 'missing',
        summaryCode: 'DOWNLOADED_PENDING_ACCEPTANCE',
        explanation:
          'Descarga verificada localmente (SHA-256 y metadatos coherentes); pendiente de aceptación explícita de evidencia.',
        nextAllowedAction: 'accept_evidence',
      };
    case 'accepted':
      return {
        ...base,
        isTerminal: true,
        canResume: false,
        requiresManualReview: false,
        coverageStatus: 'complete',
        summaryCode: 'EVIDENCE_ACCEPTED',
        explanation:
          'Evidencia aceptada con metadatos coherentes y fecha de corte válida.',
        nextAllowedAction: 'none',
      };
    case 'cancelled':
      return {
        ...base,
        isTerminal: true,
        canResume: false,
        requiresManualReview: false,
        coverageStatus: 'missing',
        summaryCode: 'INTENT_CANCELLED',
        explanation:
          'Intención cancelada explícitamente; no se emitirán más consultas ni descargas para este ciclo.',
        nextAllowedAction: 'create_new_cycle_if_authorized',
      };
    case 'halted_task_not_found':
      return {
        ...base,
        isTerminal: true,
        canResume: false,
        requiresManualReview: true,
        coverageStatus: 'missing',
        summaryCode: 'TASK_NOT_FOUND_404_NEVER_EMPTY',
        explanation:
          'El servicio respondió 404 (tarea no encontrada). Nunca se interpreta como ausencia de cesiones; cobertura sigue ausente.',
        nextAllowedAction: 'create_new_cycle_if_authorized',
      };
    case 'halted_expired':
      return {
        ...base,
        isTerminal: true,
        canResume: false,
        requiresManualReview: false,
        coverageStatus: 'missing',
        summaryCode: 'TASK_EXPIRED',
        explanation:
          'La tarea asíncrona expiró antes de completarse o descargarse; iniciar un nuevo ciclo explícito si sigue autorizado.',
        nextAllowedAction: 'create_new_cycle_if_authorized',
      };
    case 'halted_access_denied':
      return {
        ...base,
        isTerminal: true,
        canResume: false,
        requiresManualReview: true,
        coverageStatus: 'missing',
        summaryCode: 'ACCESS_BLOCKED_OR_REVOKED',
        explanation:
          'Permiso revocado, expirado o fuera de alcance para el actor original; operación detenida en modo seguro.',
        nextAllowedAction: 'none',
      };
    case 'halted_contract_drift':
    case 'rejected_evidence':
      return {
        ...base,
        isTerminal: true,
        canResume: false,
        requiresManualReview: true,
        coverageStatus: 'missing',
        summaryCode:
          checkpoint.state === 'halted_contract_drift'
            ? 'CONTRACT_DRIFT_REVIEW_REQUIRED'
            : 'EVIDENCE_REJECTED_INCOHERENT',
        explanation:
          'Desvío de contrato o metadatos incoherentes; evidencia rechazada y cobertura permanece ausente.',
        nextAllowedAction: 'none',
      };
    case 'halted_poll_limit':
    case 'halted_timeout':
    case 'halted_create_rejected':
    case 'halted_upstream_failure':
      return {
        ...base,
        isTerminal: true,
        canResume: false,
        requiresManualReview: true,
        coverageStatus: 'missing',
        summaryCode: checkpoint.lastFailureCode ?? checkpoint.state.toUpperCase(),
        explanation:
          checkpoint.lastFailureMessage ??
          'Ejecución detenida de forma segura sin completar evidencia.',
        nextAllowedAction: 'create_new_cycle_if_authorized',
      };
  }
}

// ---------------------------------------------------------------------------
// State Machine Runner (4 separated stages, zero automatic transport retries)
// ---------------------------------------------------------------------------

export type RpetcRecoveryHookStage =
  | 'before_reserve'
  | 'after_reserve'
  | 'before_create_in_flight'
  | 'after_create_in_flight'
  | 'before_create_transport'
  | 'after_create_transport'
  | 'after_create_persisted'
  | 'before_status_transport'
  | 'after_status_transport'
  | 'after_status_persisted'
  | 'before_download_transport'
  | 'after_download_transport'
  | 'after_download_persisted'
  | 'before_accept_evidence'
  | 'after_accept_evidence'
  | 'after_accept_persisted';

export interface RpetcRecoveryHooks {
  /** Optional fault-injection hook for tests: throw to simulate process crash at exact boundary. */
  onPoint?(stage: RpetcRecoveryHookStage, checkpoint: RpetcRecoveryCheckpoint | null): void;
}

export interface RpetcAsyncRecoveryRunnerOptions {
  readonly store: RpetcRecoveryStore;
  readonly port: RpetcAsyncTransportPort;
  readonly clock: () => Date;
  readonly workerId: string;
  readonly policy?: RpetcBackoffPolicyInput;
  readonly hooks?: RpetcRecoveryHooks;
}

export interface RpetcStepOutcome<TExtra = Record<string, never>> {
  readonly ok: boolean;
  readonly code: string;
  readonly checkpoint: RpetcRecoveryCheckpoint | null;
  readonly explanation: RpetcIntervalExplanation | null;
  readonly data?: TExtra;
}

export interface RpetcStatusStepExtra {
  /** Ephemeral in-memory download token (NEVER persisted to checkpoint/store). */
  readonly ephemeralDownloadToken?: string;
  readonly waitRemainingMs?: number;
  readonly upstreamLabel?: string;
}

export interface RpetcDownloadStepExtra {
  readonly report?: RpetcDownloadReportResponse;
  readonly waitRemainingMs?: number;
}

export interface RpetcAcceptStepExtra {
  readonly coverage?: RpetcCoverageProjection;
  readonly receiptId?: string;
}

function computeBoundedBackoffMs(
  policy: RpetcBackoffPolicy,
  attemptIndex: number,
  retryAfterSeconds?: number,
): number {
  const expDelay = Math.round(
    policy.initialDelayMs * Math.pow(policy.multiplier, Math.max(0, attemptIndex)),
  );
  // Cap ONLY the local exponential backoff component; never shorten an explicit server Retry-After hint.
  const cappedExp = Math.min(policy.maxDelayMs, Math.max(policy.initialDelayMs, expDelay));
  const serverHintMs =
    retryAfterSeconds !== undefined && retryAfterSeconds > 0
      ? retryAfterSeconds * 1000
      : 0;
  return Math.max(cappedExp, serverHintMs);
}

function exceedsMaxTotalWait(
  checkpoint: Pick<RpetcRecoveryCheckpoint, 'reservedAt'>,
  afterTime: Date,
  delayMs: number,
  policy: RpetcBackoffPolicy,
): boolean {
  return afterTime.getTime() + delayMs - Date.parse(checkpoint.reservedAt) > policy.maxTotalWaitMs;
}

function normalizeAccessForCheck(rawAccess: RpetcAccessContext): RpetcAccessContext | null {
  const parsed = RpetcAccessContextSchema.safeParse(rawAccess);
  return parsed.success ? parsed.data : null;
}

function isTerminalState(state: RpetcRecoveryState): boolean {
  return (
    state === 'accepted' ||
    state === 'rejected_evidence' ||
    state === 'cancelled' ||
    state === 'halted_access_denied' ||
    state === 'halted_create_rejected' ||
    state === 'halted_expired' ||
    state === 'halted_task_not_found' ||
    state === 'halted_poll_limit' ||
    state === 'halted_timeout' ||
    state === 'halted_upstream_failure' ||
    state === 'halted_contract_drift'
  );
}

export function createRpetcAsyncRecoveryRunner(options: RpetcAsyncRecoveryRunnerOptions) {
  const { store, port, clock, workerId, hooks } = options;
  const policy = RpetcBackoffPolicySchema.parse(options.policy ?? {});

  function hook(stage: RpetcRecoveryHookStage, cp: RpetcRecoveryCheckpoint | null): void {
    hooks?.onPoint?.(stage, cp);
  }

  function validateActorAndIdentityBinding(
    access: RpetcAccessContext,
    checkpoint: Pick<
      RpetcRecoveryCheckpoint,
      'actorRut' | 'debtorRut' | 'authorizationGrantId' | 'environment'
    >,
  ): { readonly ok: true; readonly normalized: RpetcAccessContext } | { readonly ok: false; readonly code: string } {
    const norm = normalizeAccessForCheck(access);
    if (!norm) {
      return { ok: false, code: 'INVALID_ACCESS_CONTEXT' };
    }
    if (norm.certificateActor.actorRut !== checkpoint.actorRut) {
      return { ok: false, code: 'ACTOR_MISMATCH' };
    }
    if (norm.debtorEntity.debtorRut !== checkpoint.debtorRut) {
      return { ok: false, code: 'DEBTOR_MISMATCH' };
    }
    if (norm.permission.grantId !== checkpoint.authorizationGrantId) {
      return { ok: false, code: 'AUTHORIZATION_GRANT_MISMATCH' };
    }
    if (norm.permission.environment !== checkpoint.environment) {
      return { ok: false, code: 'ENVIRONMENT_MISMATCH' };
    }
    return { ok: true, normalized: norm };
  }

  function withLease<T>(
    intentKey: string,
    fn: (leased: RpetcRecoveryCheckpoint, now: Date) => RpetcStepOutcome<T>,
  ): RpetcStepOutcome<T> {
    const now = clock();
    const leaseRes = store.acquireLease(intentKey, workerId, now, policy.leaseTtlMs);
    if (!leaseRes.ok) {
      return {
        ok: false,
        code: leaseRes.reason === 'NOT_FOUND' ? 'INTENT_NOT_FOUND' : 'WORKER_LEASE_HELD',
        checkpoint: leaseRes.existing,
        explanation: leaseRes.existing ? explainIntentState(leaseRes.existing, now) : null,
      };
    }
    try {
      return fn(leaseRes.checkpoint, now);
    } finally {
      // Note: if `fn` throws (simulated crash), releaseLease runs ONLY if we want normal cleanup.
      // Wait — on a simulated crash exception, a real crashed process does NOT release its lease!
      // So we release explicitly on normal returns below instead of swallowing crashes.
    }
  }

  function runWithLeaseRelease<T>(
    intentKey: string,
    fn: (leased: RpetcRecoveryCheckpoint, now: Date) => RpetcStepOutcome<T>,
  ): RpetcStepOutcome<T> {
    const res = withLease(intentKey, fn);
    // Only reached if fn returned cleanly (not if a crash hook threw).
    if (res.code !== 'INTENT_NOT_FOUND' && res.code !== 'WORKER_LEASE_HELD') {
      store.releaseLease(intentKey, workerId, clock());
      const latest = store.get(intentKey);
      return {
        ...res,
        checkpoint: latest ?? res.checkpoint,
        explanation: latest ? explainIntentState(latest, clock()) : res.explanation,
      };
    }
    return res;
  }

  function commitUpdate(
    current: RpetcRecoveryCheckpoint,
    patch: Partial<RpetcRecoveryCheckpoint>,
    now: Date,
  ): RpetcRecoveryCheckpoint {
    const next: RpetcRecoveryCheckpoint = {
      ...current,
      ...patch,
      updatedAt: now.toISOString(),
    };
    const cas = store.compareAndSwap(current.intentKey, current.revision, workerId, next);
    if (!cas.ok) {
      throw new Error(`Recovery store CAS failed (${cas.reason}) for intent ${current.intentKey}`);
    }
    return cas.checkpoint;
  }

  // -------------------------------------------------------------------------
  // STAGE 1A: Reserve unique intent BEFORE any create call (new_refresh only)
  // -------------------------------------------------------------------------

  function reserveNewRefresh(
    access: RpetcAccessContext,
    rawIntent: RpetcAsyncIntentInput,
  ): RpetcStepOutcome {
    const now = clock();
    const { intent, intentKey, idempotencyKey } = computeIntentKey(rawIntent);

    // Fail-closed: verify actor/debtor/grant/environment binding & access BEFORE reserving.
    const binding = validateActorAndIdentityBinding(access, intent);
    if (!binding.ok) {
      return {
        ok: false,
        code: binding.code,
        checkpoint: store.get(intentKey),
        explanation: null,
      };
    }
    if (intent.environment !== port.environment) {
      return {
        ok: false,
        code: 'PORT_ENVIRONMENT_MISMATCH',
        checkpoint: null,
        explanation: null,
      };
    }
    const readiness = evaluateRpetcAccessReadiness(
      binding.normalized,
      intent.environment,
      'create_debtor_report',
      now,
    );
    if (!readiness.allowed) {
      return {
        ok: false,
        code: `ACCESS_DENIED:${readiness.blockers[0] ?? 'UNKNOWN'}`,
        checkpoint: null,
        explanation: null,
      };
    }

    hook('before_reserve', null);

    const initial: RpetcRecoveryCheckpoint = RpetcRecoveryCheckpointSchema.parse({
      schemaVersion: RPETC_RECOVERY_SCHEMA_VERSION,
      revision: 0,
      intentKey,
      idempotencyKey,
      actorRut: intent.actorRut,
      debtorRut: intent.debtorRut,
      authorizationGrantId: intent.authorizationGrantId,
      environment: intent.environment,
      periodFrom: intent.periodFrom,
      periodTo: intent.periodTo,
      formatVersion: intent.formatVersion,
      cycleId: intent.cycleId,
      state: 'reserved',
      reservedAt: now.toISOString(),
      updatedAt: now.toISOString(),
      createAttempts: 0,
      createDispatchedAt: null,
      taskMayExist: false,
      taskId: null,
      taskCreatedAt: null,
      taskExpiresAt: null,
      pollCount: 0,
      rateLimitHits: 0,
      nextActionNotBeforeAt: null,
      lastUpstreamStatus: null,
      reportCutoffAt: null,
      expectedRecordCount: null,
      downloadedAt: null,
      downloadedPayloadSha256: null,
      downloadedRecordCount: null,
      acceptedAt: null,
      acceptanceReceiptId: null,
      cancelledAt: null,
      cancelReason: null,
      lastFailureCode: null,
      lastFailureMessage: null,
      lease: null,
    });

    const reserveRes = store.reserve(initial);
    if (!reserveRes.ok) {
      // Distinguish new_refresh from resume: never overwrite or silently re-create an existing intent!
      return {
        ok: false,
        code: 'INTENT_ALREADY_EXISTS',
        checkpoint: reserveRes.existing,
        explanation: explainIntentState(reserveRes.existing, now),
      };
    }

    hook('after_reserve', reserveRes.checkpoint);

    return {
      ok: true,
      code: 'INTENT_RESERVED',
      checkpoint: reserveRes.checkpoint,
      explanation: explainIntentState(reserveRes.checkpoint, now),
    };
  }

  // -------------------------------------------------------------------------
  // STAGE 1B: Dispatch create request (at most ONE transport call, zero retry)
  // -------------------------------------------------------------------------

  function dispatchCreateTask(
    access: RpetcAccessContext,
    intentKey: string,
    mode: 'new_refresh' | 'resume',
  ): RpetcStepOutcome {
    return runWithLeaseRelease(intentKey, (current, now) => {
      const binding = validateActorAndIdentityBinding(access, current);
      if (!binding.ok) {
        return {
          ok: false,
          code: binding.code,
          checkpoint: current,
          explanation: explainIntentState(current, now),
        };
      }

      if (current.state === 'cancelled') {
        return {
          ok: false,
          code: 'INTENT_CANCELLED',
          checkpoint: current,
          explanation: explainIntentState(current, now),
        };
      }

      // If a previous process crashed while create was in flight, NEVER blindly repeat create!
      if (current.state === 'create_in_flight') {
        const ambiguous = commitUpdate(
          current,
          {
            state: 'ambiguous_create',
            taskMayExist: true,
            lastFailureCode: 'INTERRUPTED_DURING_CREATE',
            lastFailureMessage:
              'Process interrupted while create_debtor_report was in flight; reconcile by unequivocal reference or stop',
          },
          now,
        );
        return {
          ok: false,
          code: 'AMBIGUOUS_CREATE_STOPPED',
          checkpoint: ambiguous,
          explanation: explainIntentState(ambiguous, now),
        };
      }

      if (current.state === 'ambiguous_create') {
        return {
          ok: false,
          code: 'AMBIGUOUS_CREATE_STOPPED',
          checkpoint: current,
          explanation: explainIntentState(current, now),
        };
      }

      if (current.taskId !== null) {
        return {
          ok: false,
          code: mode === 'new_refresh' ? 'INTENT_ALREADY_HAS_TASK' : 'TASK_ALREADY_CREATED_RESUME_STATUS',
          checkpoint: current,
          explanation: explainIntentState(current, now),
        };
      }

      if (current.state !== 'reserved' && current.state !== 'rate_limited_before_create') {
        return {
          ok: false,
          code: `INVALID_STATE_FOR_CREATE:${current.state}`,
          checkpoint: current,
          explanation: explainIntentState(current, now),
        };
      }

      if (
        current.state === 'rate_limited_before_create' &&
        current.nextActionNotBeforeAt !== null &&
        Date.parse(current.nextActionNotBeforeAt) > now.getTime()
      ) {
        return {
          ok: false,
          code: 'WAITING_BACKOFF',
          checkpoint: current,
          explanation: explainIntentState(current, now),
        };
      }

      if (now.getTime() - Date.parse(current.reservedAt) > policy.maxTotalWaitMs) {
        const timedOut = commitUpdate(
          current,
          {
            state: 'halted_timeout',
            lastFailureCode: 'MAX_TOTAL_WAIT_EXCEEDED',
            lastFailureMessage: 'Bounded total wait budget exceeded before task creation',
          },
          now,
        );
        return {
          ok: false,
          code: 'MAX_TOTAL_WAIT_EXCEEDED',
          checkpoint: timedOut,
          explanation: explainIntentState(timedOut, now),
        };
      }

      // Re-check access right before dispatching create (catches revocation/expiry after reserve).
      const readiness = evaluateRpetcAccessReadiness(
        binding.normalized,
        current.environment,
        'create_debtor_report',
        now,
      );
      if (!readiness.allowed) {
        const blocked = commitUpdate(
          current,
          {
            state: 'halted_access_denied',
            lastFailureCode: `ACCESS_DENIED:${readiness.blockers[0] ?? 'UNKNOWN'}`,
            lastFailureMessage: `Access blocked before create: ${readiness.blockers.join(', ')}`,
          },
          now,
        );
        return {
          ok: false,
          code: blocked.lastFailureCode!,
          checkpoint: blocked,
          explanation: explainIntentState(blocked, now),
        };
      }

      // Persist `create_in_flight` BEFORE touching the transport so a crash during or right
      // after the transport call is always recovered as `ambiguous_create`, never repeated.
      hook('before_create_in_flight', current);
      const inFlight = commitUpdate(
        current,
        {
          state: 'create_in_flight',
          createAttempts: current.createAttempts + 1,
          createDispatchedAt: now.toISOString(),
          taskMayExist: true,
        },
        now,
      );
      hook('after_create_in_flight', inFlight);

      const request: RpetcCreateDebtorReportRequest = {
        contractVersion: RPETC_CONTRACT_VERSION,
        operation: 'create_debtor_report',
        environment: inFlight.environment,
        role: 'debtor',
        debtorRut: inFlight.debtorRut,
        actorRut: inFlight.actorRut,
        periodFrom: inFlight.periodFrom,
        periodTo: inFlight.periodTo,
        idempotencyKey: inFlight.idempotencyKey,
      };

      hook('before_create_transport', inFlight);
      let transportRes: RpetcAsyncPortCreateResult;
      try {
        transportRes = port.createDebtorReport(binding.normalized, request);
      } catch (err) {
        const message = err instanceof Error ? err.message : 'Unknown transport exception during create';
        const ambiguous = commitUpdate(
          inFlight,
          {
            state: 'ambiguous_create',
            taskMayExist: true,
            lastFailureCode: 'CREATE_TRANSPORT_EXCEPTION',
            lastFailureMessage: message,
          },
          clock(),
        );
        return {
          ok: false,
          code: 'AMBIGUOUS_CREATE_STOPPED',
          checkpoint: ambiguous,
          explanation: explainIntentState(ambiguous, clock()),
        };
      }
      hook('after_create_transport', inFlight);

      const afterTime = clock();
      if (transportRes.ok) {
        const data = transportRes.data;
        if (
          data.environment !== inFlight.environment ||
          data.debtorRut !== inFlight.debtorRut ||
          data.periodFrom !== inFlight.periodFrom ||
          data.periodTo !== inFlight.periodTo
        ) {
          const drift = commitUpdate(
            inFlight,
            {
              state: 'halted_contract_drift',
              taskId: data.taskId,
              taskMayExist: true,
              lastFailureCode: 'CREATE_RESPONSE_METADATA_MISMATCH',
              lastFailureMessage:
                'Upstream create response metadata did not match reserved intent tuple',
            },
            afterTime,
          );
          return {
            ok: false,
            code: 'CREATE_RESPONSE_METADATA_MISMATCH',
            checkpoint: drift,
            explanation: explainIntentState(drift, afterTime),
          };
        }

        const pending = commitUpdate(
          inFlight,
          {
            state: 'pending_status',
            taskMayExist: true,
            taskId: data.taskId,
            taskCreatedAt: data.taskCreatedAt,
            taskExpiresAt: data.expiresAt,
            lastUpstreamStatus: data.status,
            nextActionNotBeforeAt: afterTime.toISOString(),
            lastFailureCode: null,
            lastFailureMessage: null,
          },
          afterTime,
        );
        hook('after_create_persisted', pending);
        return {
          ok: true,
          code: 'TASK_CREATED_PENDING_STATUS',
          checkpoint: pending,
          explanation: explainIntentState(pending, afterTime),
        };
      }

      // Definite 429 BEFORE task creation (`taskMayExist === false`): bounded wait, NO auto retry!
      if (transportRes.failureKind === 'rate_limited' && !transportRes.taskMayExist) {
        const hits = inFlight.rateLimitHits + 1;
        if (hits > policy.maxRateLimitHits) {
          const halted = commitUpdate(
            inFlight,
            {
              state: 'halted_poll_limit',
              taskMayExist: false,
              rateLimitHits: hits,
              lastFailureCode: 'RATE_LIMIT_BUDGET_EXCEEDED',
              lastFailureMessage: transportRes.message,
            },
            afterTime,
          );
          return {
            ok: false,
            code: 'RATE_LIMIT_BUDGET_EXCEEDED',
            checkpoint: halted,
            explanation: explainIntentState(halted, afterTime),
          };
        }
        const delayMs = computeBoundedBackoffMs(policy, hits - 1, transportRes.retryAfterSeconds);
        if (exceedsMaxTotalWait(inFlight, afterTime, delayMs, policy)) {
          const timedOut = commitUpdate(
            inFlight,
            {
              state: 'halted_timeout',
              taskMayExist: false,
              rateLimitHits: hits,
              lastFailureCode: 'RETRY_AFTER_EXCEEDS_MAX_WAIT',
              lastFailureMessage: `Server Retry-After (${delayMs}ms) exceeds maxTotalWaitMs budget`,
            },
            afterTime,
          );
          return {
            ok: false,
            code: 'RETRY_AFTER_EXCEEDS_MAX_WAIT',
            checkpoint: timedOut,
            explanation: explainIntentState(timedOut, afterTime),
          };
        }
        const retryAt = new Date(afterTime.getTime() + delayMs).toISOString();
        const rateLimited = commitUpdate(
          inFlight,
          {
            state: 'rate_limited_before_create',
            taskMayExist: false,
            rateLimitHits: hits,
            nextActionNotBeforeAt: retryAt,
            lastFailureCode: 'RATE_LIMITED_429',
            lastFailureMessage: transportRes.message,
          },
          afterTime,
        );
        return {
          ok: false,
          code: 'RATE_LIMITED_BEFORE_CREATE',
          checkpoint: rateLimited,
          explanation: explainIntentState(rateLimited, afterTime),
        };
      }

      // Lost response or any error where taskMayExist is true -> fail-closed to ambiguous_create!
      if (transportRes.failureKind === 'lost_response' || transportRes.taskMayExist) {
        const ambiguous = commitUpdate(
          inFlight,
          {
            state: 'ambiguous_create',
            taskMayExist: true,
            lastFailureCode:
              transportRes.failureKind === 'lost_response'
                ? 'LOST_CREATE_RESPONSE'
                : `AMBIGUOUS_${transportRes.failureKind.toUpperCase()}`,
            lastFailureMessage: transportRes.message,
          },
          afterTime,
        );
        return {
          ok: false,
          code: 'AMBIGUOUS_CREATE_STOPPED',
          checkpoint: ambiguous,
          explanation: explainIntentState(ambiguous, afterTime),
        };
      }

      // Definite pre-creation rejection (access_denied / invalid_request / future_period / idempotency_conflict).
      const targetState: RpetcRecoveryState =
        transportRes.failureKind === 'access_denied'
          ? 'halted_access_denied'
          : 'halted_create_rejected';
      const rejected = commitUpdate(
        inFlight,
        {
          state: targetState,
          taskMayExist: false,
          lastFailureCode: transportRes.failureKind.toUpperCase(),
          lastFailureMessage: transportRes.message,
        },
        afterTime,
      );
      return {
        ok: false,
        code: rejected.lastFailureCode!,
        checkpoint: rejected,
        explanation: explainIntentState(rejected, afterTime),
      };
    });
  }

  // -------------------------------------------------------------------------
  // STAGE 1C: Reconcile ambiguous_create via unequivocal reference or stop
  // -------------------------------------------------------------------------

  function reconcileAmbiguousIntent(
    access: RpetcAccessContext,
    intentKey: string,
    reconciliation: {
      /** Explicit additional permission grant (`rpetc:debtor:report:list`) required to list tasks. */
      readonly taskListGrant?: RpetcTaskListPermissionGrant;
      /** Optional out-of-band unequivocal task reference verified for this exact intent. */
      readonly explicitTaskReference?: {
        readonly taskId: string;
        readonly idempotencyKey: string;
        readonly taskCreatedAt: string;
        readonly expiresAt: string;
      };
    } = {},
  ): RpetcStepOutcome {
    return runWithLeaseRelease(intentKey, (current, now) => {
      const binding = validateActorAndIdentityBinding(access, current);
      if (!binding.ok) {
        return {
          ok: false,
          code: binding.code,
          checkpoint: current,
          explanation: explainIntentState(current, now),
        };
      }

      let working = current;
      if (working.state === 'create_in_flight') {
        working = commitUpdate(
          working,
          {
            state: 'ambiguous_create',
            taskMayExist: true,
            lastFailureCode: 'INTERRUPTED_DURING_CREATE',
            lastFailureMessage: 'Interrupted during create; entered ambiguous reconciliation',
          },
          now,
        );
      }
      if (working.state !== 'ambiguous_create') {
        return {
          ok: false,
          code: `NOT_AMBIGUOUS:${working.state}`,
          checkpoint: working,
          explanation: explainIntentState(working, now),
        };
      }

      const readiness = evaluateRpetcAccessReadiness(
        binding.normalized,
        working.environment,
        'get_report_status',
        now,
      );
      if (!readiness.allowed) {
        const blocked = commitUpdate(
          working,
          {
            state: 'halted_access_denied',
            lastFailureCode: `ACCESS_DENIED:${readiness.blockers[0] ?? 'UNKNOWN'}`,
            lastFailureMessage: `Access blocked during reconciliation: ${readiness.blockers.join(', ')}`,
          },
          now,
        );
        return {
          ok: false,
          code: blocked.lastFailureCode!,
          checkpoint: blocked,
          explanation: explainIntentState(blocked, now),
        };
      }

      // Path A: Unequivocal explicit reference matching exact idempotencyKey.
      if (reconciliation.explicitTaskReference) {
        const ref = reconciliation.explicitTaskReference;
        if (
          ref.idempotencyKey !== working.idempotencyKey ||
          !OpaqueIdSchema.safeParse(ref.taskId).success ||
          !IsoUtcTimestampSchema.safeParse(ref.taskCreatedAt).success ||
          !IsoUtcTimestampSchema.safeParse(ref.expiresAt).success ||
          Date.parse(ref.expiresAt) <= Date.parse(ref.taskCreatedAt)
        ) {
          return {
            ok: false,
            code: 'INVALID_EXPLICIT_REFERENCE_STOPPED',
            checkpoint: working,
            explanation: explainIntentState(working, now),
          };
        }
        const reconciled = commitUpdate(
          working,
          {
            state: 'pending_status',
            taskId: ref.taskId,
            taskCreatedAt: ref.taskCreatedAt,
            taskExpiresAt: ref.expiresAt,
            nextActionNotBeforeAt: now.toISOString(),
            lastFailureCode: null,
            lastFailureMessage: null,
          },
          now,
        );
        return {
          ok: true,
          code: 'RECONCILED_BY_EXPLICIT_REFERENCE',
          checkpoint: reconciled,
          explanation: explainIntentState(reconciled, now),
        };
      }

      // Path B: Task listing reconciliation — strictly requires explicit additional list permission!
      const listGate = evaluateRpetcTaskListPermission(reconciliation.taskListGrant, working, now);
      if (!listGate.allowed) {
        return {
          ok: false,
          code: listGate.blockers[0] ?? 'LIST_PERMISSION_MISSING',
          checkpoint: working,
          explanation: explainIntentState(working, now),
        };
      }
      if (!port.listDebtorTasks) {
        return {
          ok: false,
          code: 'TASK_LISTING_UNSUPPORTED_STOPPED',
          checkpoint: working,
          explanation: explainIntentState(working, now),
        };
      }

      if (now.getTime() - Date.parse(working.reservedAt) > policy.maxTotalWaitMs) {
        const timedOut = commitUpdate(
          working,
          {
            state: 'halted_timeout',
            lastFailureCode: 'MAX_TOTAL_WAIT_EXCEEDED',
            lastFailureMessage: 'Bounded total wait budget exceeded before task-list reconciliation',
          },
          now,
        );
        return {
          ok: false,
          code: 'MAX_TOTAL_WAIT_EXCEEDED',
          checkpoint: timedOut,
          explanation: explainIntentState(timedOut, now),
        };
      }

      if (
        working.nextActionNotBeforeAt !== null &&
        Date.parse(working.nextActionNotBeforeAt) > now.getTime()
      ) {
        return {
          ok: false,
          code: 'WAITING_BACKOFF',
          checkpoint: working,
          explanation: explainIntentState(working, now),
        };
      }

      if (working.pollCount >= policy.maxPolls) {
        const limited = commitUpdate(
          working,
          {
            state: 'halted_poll_limit',
            lastFailureCode: 'MAX_POLLS_EXCEEDED',
            lastFailureMessage: `Reached maximum allowed reconciliation attempts (${policy.maxPolls})`,
          },
          now,
        );
        return {
          ok: false,
          code: 'MAX_POLLS_EXCEEDED',
          checkpoint: limited,
          explanation: explainIntentState(limited, now),
        };
      }

      const listRes = port.listDebtorTasks(binding.normalized, reconciliation.taskListGrant!, {
        environment: working.environment,
        debtorRut: working.debtorRut,
        actorRut: working.actorRut,
      });
      const afterTime = clock();
      if (!listRes.ok) {
        const nextPollCount = working.pollCount + 1;
        if (listRes.failureKind === 'rate_limited') {
          const hits = working.rateLimitHits + 1;
          if (hits > policy.maxRateLimitHits || nextPollCount >= policy.maxPolls) {
            const halted = commitUpdate(
              working,
              {
                state: 'halted_poll_limit',
                pollCount: nextPollCount,
                rateLimitHits: hits,
                lastFailureCode: 'RATE_LIMIT_BUDGET_EXCEEDED',
                lastFailureMessage: listRes.message,
              },
              afterTime,
            );
            return {
              ok: false,
              code: 'RATE_LIMIT_BUDGET_EXCEEDED',
              checkpoint: halted,
              explanation: explainIntentState(halted, afterTime),
            };
          }
          const delayMs = computeBoundedBackoffMs(policy, hits - 1, listRes.retryAfterSeconds);
          if (exceedsMaxTotalWait(working, afterTime, delayMs, policy)) {
            const timedOut = commitUpdate(
              working,
              {
                state: 'halted_timeout',
                pollCount: nextPollCount,
                rateLimitHits: hits,
                lastFailureCode: 'RETRY_AFTER_EXCEEDS_MAX_WAIT',
                lastFailureMessage: `Task-list Retry-After (${delayMs}ms) exceeds maxTotalWaitMs budget`,
              },
              afterTime,
            );
            return {
              ok: false,
              code: 'RETRY_AFTER_EXCEEDS_MAX_WAIT',
              checkpoint: timedOut,
              explanation: explainIntentState(timedOut, afterTime),
            };
          }
          const nextAt = new Date(afterTime.getTime() + delayMs).toISOString();
          const waited = commitUpdate(
            working,
            {
              pollCount: nextPollCount,
              rateLimitHits: hits,
              nextActionNotBeforeAt: nextAt,
              lastFailureCode: 'RATE_LIMITED_429',
              lastFailureMessage: listRes.message,
            },
            afterTime,
          );
          return {
            ok: false,
            code: 'RATE_LIMITED_BACKOFF',
            checkpoint: waited,
            explanation: explainIntentState(waited, afterTime),
          };
        }

        if (listRes.retryable) {
          if (nextPollCount >= policy.maxPolls) {
            const limited = commitUpdate(
              working,
              {
                state: 'halted_poll_limit',
                pollCount: nextPollCount,
                lastFailureCode: 'MAX_POLLS_EXCEEDED',
                lastFailureMessage: listRes.message,
              },
              afterTime,
            );
            return {
              ok: false,
              code: 'MAX_POLLS_EXCEEDED',
              checkpoint: limited,
              explanation: explainIntentState(limited, afterTime),
            };
          }
          const delayMs = computeBoundedBackoffMs(policy, nextPollCount - 1, listRes.retryAfterSeconds);
          if (exceedsMaxTotalWait(working, afterTime, delayMs, policy)) {
            const timedOut = commitUpdate(
              working,
              {
                state: 'halted_timeout',
                pollCount: nextPollCount,
                lastFailureCode: 'MAX_TOTAL_WAIT_EXCEEDED',
                lastFailureMessage: `Task-list retry delay (${delayMs}ms) exceeds maxTotalWaitMs budget`,
              },
              afterTime,
            );
            return {
              ok: false,
              code: 'MAX_TOTAL_WAIT_EXCEEDED',
              checkpoint: timedOut,
              explanation: explainIntentState(timedOut, afterTime),
            };
          }
          const nextAt = new Date(afterTime.getTime() + delayMs).toISOString();
          const waited = commitUpdate(
            working,
            {
              pollCount: nextPollCount,
              nextActionNotBeforeAt: nextAt,
              lastFailureCode: `TASK_LIST_FAILED:${listRes.failureKind.toUpperCase()}`,
              lastFailureMessage: listRes.message,
            },
            afterTime,
          );
          return {
            ok: false,
            code: `TASK_LIST_FAILED:${listRes.failureKind.toUpperCase()}`,
            checkpoint: waited,
            explanation: explainIntentState(waited, afterTime),
          };
        }

        return {
          ok: false,
          code: `TASK_LIST_FAILED:${listRes.failureKind.toUpperCase()}`,
          checkpoint: working,
          explanation: explainIntentState(working, afterTime),
        };
      }

      const exactMatches = listRes.tasks.filter(
        (t) =>
          t.idempotencyKey === working.idempotencyKey &&
          t.environment === working.environment &&
          t.debtorRut === working.debtorRut &&
          t.actorRut === working.actorRut &&
          t.periodFrom === working.periodFrom &&
          t.periodTo === working.periodTo,
      );

      if (exactMatches.length !== 1) {
        return {
          ok: false,
          code:
            exactMatches.length === 0
              ? 'NO_UNEQUIVOCAL_MATCH_STOPPED'
              : 'MULTIPLE_CANDIDATE_TASKS_STOPPED',
          checkpoint: working,
          explanation: explainIntentState(working, now),
        };
      }

      const matched = exactMatches[0]!;
      const reconciled = commitUpdate(
        working,
        {
          state: 'pending_status',
          taskId: matched.taskId,
          taskCreatedAt: matched.taskCreatedAt,
          taskExpiresAt: matched.expiresAt,
          lastUpstreamStatus: matched.statusLabel,
          nextActionNotBeforeAt: now.toISOString(),
          lastFailureCode: null,
          lastFailureMessage: null,
        },
        now,
      );
      return {
        ok: true,
        code: 'RECONCILED_BY_TASK_LIST',
        checkpoint: reconciled,
        explanation: explainIntentState(reconciled, now),
      };
    });
  }

  // -------------------------------------------------------------------------
  // STAGE 2: Status Polling (by idTarea under original actor; never trusts OK on Creada/En proceso)
  // -------------------------------------------------------------------------

  function pollTaskStatus(
    access: RpetcAccessContext,
    intentKey: string,
  ): RpetcStepOutcome<RpetcStatusStepExtra> {
    return runWithLeaseRelease<RpetcStatusStepExtra>(intentKey, (current, now) => {
      const binding = validateActorAndIdentityBinding(access, current);
      if (!binding.ok) {
        return {
          ok: false,
          code: binding.code,
          checkpoint: current,
          explanation: explainIntentState(current, now),
        };
      }

      if (current.state === 'cancelled') {
        return {
          ok: false,
          code: 'INTENT_CANCELLED',
          checkpoint: current,
          explanation: explainIntentState(current, now),
        };
      }
      if (isTerminalState(current.state)) {
        return {
          ok: false,
          code: `INTENT_TERMINAL:${current.state}`,
          checkpoint: current,
          explanation: explainIntentState(current, now),
        };
      }
      if (
        current.state !== 'pending_status' &&
        current.state !== 'ready_to_download' &&
        current.state !== 'downloaded_pending_acceptance'
      ) {
        return {
          ok: false,
          code: `INVALID_STATE_FOR_STATUS:${current.state}`,
          checkpoint: current,
          explanation: explainIntentState(current, now),
        };
      }
      if (!current.taskId) {
        return {
          ok: false,
          code: 'MISSING_TASK_ID',
          checkpoint: current,
          explanation: explainIntentState(current, now),
        };
      }

      // Re-check access on every poll (catches revocation or permission expiry mid-flight).
      const readiness = evaluateRpetcAccessReadiness(
        binding.normalized,
        current.environment,
        'get_report_status',
        now,
      );
      if (!readiness.allowed) {
        const blocked = commitUpdate(
          current,
          {
            state: 'halted_access_denied',
            lastFailureCode: `ACCESS_DENIED:${readiness.blockers[0] ?? 'UNKNOWN'}`,
            lastFailureMessage: `Access blocked during status poll: ${readiness.blockers.join(', ')}`,
          },
          now,
        );
        return {
          ok: false,
          code: blocked.lastFailureCode!,
          checkpoint: blocked,
          explanation: explainIntentState(blocked, now),
        };
      }

      // Check local task expiry before polling.
      if (current.taskExpiresAt && now.getTime() >= Date.parse(current.taskExpiresAt)) {
        const expired = commitUpdate(
          current,
          {
            state: 'halted_expired',
            lastFailureCode: 'TASK_EXPIRED',
            lastFailureMessage: 'Task expired before completion',
          },
          now,
        );
        return {
          ok: false,
          code: 'TASK_EXPIRED',
          checkpoint: expired,
          explanation: explainIntentState(expired, now),
        };
      }

      // Check bounded total wait and bounded backoff.
      if (now.getTime() - Date.parse(current.reservedAt) > policy.maxTotalWaitMs) {
        const timedOut = commitUpdate(
          current,
          {
            state: 'halted_timeout',
            lastFailureCode: 'MAX_TOTAL_WAIT_EXCEEDED',
            lastFailureMessage: 'Bounded total wait budget exceeded while polling status',
          },
          now,
        );
        return {
          ok: false,
          code: 'MAX_TOTAL_WAIT_EXCEEDED',
          checkpoint: timedOut,
          explanation: explainIntentState(timedOut, now),
        };
      }

      if (
        current.nextActionNotBeforeAt !== null &&
        Date.parse(current.nextActionNotBeforeAt) > now.getTime()
      ) {
        const waitRemainingMs = Date.parse(current.nextActionNotBeforeAt) - now.getTime();
        return {
          ok: false,
          code: 'WAITING_BACKOFF',
          checkpoint: current,
          explanation: explainIntentState(current, now),
          data: { waitRemainingMs },
        };
      }

      if (current.pollCount >= policy.maxPolls) {
        const limited = commitUpdate(
          current,
          {
            state: 'halted_poll_limit',
            lastFailureCode: 'MAX_POLLS_EXCEEDED',
            lastFailureMessage: `Reached maximum allowed status polls (${policy.maxPolls})`,
          },
          now,
        );
        return {
          ok: false,
          code: 'MAX_POLLS_EXCEEDED',
          checkpoint: limited,
          explanation: explainIntentState(limited, now),
        };
      }

      const request: RpetcReportStatusRequest = {
        contractVersion: RPETC_CONTRACT_VERSION,
        operation: 'get_report_status',
        environment: current.environment,
        debtorRut: current.debtorRut,
        taskId: current.taskId,
      };

      hook('before_status_transport', current);
      const statusRes = port.getReportStatus(binding.normalized, request);
      hook('after_status_transport', current);

      const afterTime = clock();
      const nextPollCount = current.pollCount + 1;

      if (!statusRes.ok) {
        // NEVER treat HTTP 404 / task_not_found as absence of cessions!
        if (statusRes.failureKind === 'task_not_found') {
          const notFound = commitUpdate(
            current,
            {
              state: 'halted_task_not_found',
              pollCount: nextPollCount,
              lastFailureCode: 'TASK_NOT_FOUND_404',
              lastFailureMessage: statusRes.message,
            },
            afterTime,
          );
          hook('after_status_persisted', notFound);
          return {
            ok: false,
            code: 'TASK_NOT_FOUND_404',
            checkpoint: notFound,
            explanation: explainIntentState(notFound, afterTime),
          };
        }

        if (statusRes.failureKind === 'access_denied') {
          const blocked = commitUpdate(
            current,
            {
              state: 'halted_access_denied',
              pollCount: nextPollCount,
              lastFailureCode: 'UPSTREAM_ACCESS_DENIED',
              lastFailureMessage: statusRes.message,
            },
            afterTime,
          );
          hook('after_status_persisted', blocked);
          return {
            ok: false,
            code: 'UPSTREAM_ACCESS_DENIED',
            checkpoint: blocked,
            explanation: explainIntentState(blocked, afterTime),
          };
        }

        if (statusRes.failureKind === 'contract_drift') {
          const drift = commitUpdate(
            current,
            {
              state: 'halted_contract_drift',
              pollCount: nextPollCount,
              lastFailureCode: 'STATUS_CONTRACT_DRIFT',
              lastFailureMessage: statusRes.message,
            },
            afterTime,
          );
          hook('after_status_persisted', drift);
          return {
            ok: false,
            code: 'STATUS_CONTRACT_DRIFT',
            checkpoint: drift,
            explanation: explainIntentState(drift, afterTime),
          };
        }

        if (statusRes.failureKind === 'rate_limited') {
          const hits = current.rateLimitHits + 1;
          if (hits > policy.maxRateLimitHits || nextPollCount >= policy.maxPolls) {
            const halted = commitUpdate(
              current,
              {
                state: 'halted_poll_limit',
                pollCount: nextPollCount,
                rateLimitHits: hits,
                lastFailureCode: 'RATE_LIMIT_BUDGET_EXCEEDED',
                lastFailureMessage: statusRes.message,
              },
              afterTime,
            );
            hook('after_status_persisted', halted);
            return {
              ok: false,
              code: 'RATE_LIMIT_BUDGET_EXCEEDED',
              checkpoint: halted,
              explanation: explainIntentState(halted, afterTime),
            };
          }
          const delayMs = computeBoundedBackoffMs(policy, hits - 1, statusRes.retryAfterSeconds);
          if (exceedsMaxTotalWait(current, afterTime, delayMs, policy)) {
            const timedOut = commitUpdate(
              current,
              {
                state: 'halted_timeout',
                pollCount: nextPollCount,
                rateLimitHits: hits,
                lastFailureCode: 'RETRY_AFTER_EXCEEDS_MAX_WAIT',
                lastFailureMessage: `Server Retry-After (${delayMs}ms) exceeds maxTotalWaitMs budget`,
              },
              afterTime,
            );
            hook('after_status_persisted', timedOut);
            return {
              ok: false,
              code: 'RETRY_AFTER_EXCEEDS_MAX_WAIT',
              checkpoint: timedOut,
              explanation: explainIntentState(timedOut, afterTime),
            };
          }
          const nextAt = new Date(afterTime.getTime() + delayMs).toISOString();
          const waited = commitUpdate(
            current,
            {
              pollCount: nextPollCount,
              rateLimitHits: hits,
              nextActionNotBeforeAt: nextAt,
              lastFailureCode: 'RATE_LIMITED_429',
              lastFailureMessage: statusRes.message,
            },
            afterTime,
          );
          hook('after_status_persisted', waited);
          return {
            ok: false,
            code: 'RATE_LIMITED_BACKOFF',
            checkpoint: waited,
            explanation: explainIntentState(waited, afterTime),
            data: { waitRemainingMs: delayMs },
          };
        }

        if (statusRes.failureKind === 'lost_response' || statusRes.retryable) {
          if (nextPollCount >= policy.maxPolls) {
            const limited = commitUpdate(
              current,
              {
                state: 'halted_poll_limit',
                pollCount: nextPollCount,
                lastFailureCode: 'MAX_POLLS_EXCEEDED',
                lastFailureMessage: statusRes.message,
              },
              afterTime,
            );
            hook('after_status_persisted', limited);
            return {
              ok: false,
              code: 'MAX_POLLS_EXCEEDED',
              checkpoint: limited,
              explanation: explainIntentState(limited, afterTime),
            };
          }
          const delayMs = computeBoundedBackoffMs(policy, nextPollCount - 1);
          if (exceedsMaxTotalWait(current, afterTime, delayMs, policy)) {
            const timedOut = commitUpdate(
              current,
              {
                state: 'halted_timeout',
                pollCount: nextPollCount,
                lastFailureCode: 'MAX_TOTAL_WAIT_EXCEEDED',
                lastFailureMessage: `Next retry delay (${delayMs}ms) exceeds maxTotalWaitMs budget`,
              },
              afterTime,
            );
            hook('after_status_persisted', timedOut);
            return {
              ok: false,
              code: 'MAX_TOTAL_WAIT_EXCEEDED',
              checkpoint: timedOut,
              explanation: explainIntentState(timedOut, afterTime),
            };
          }
          const nextAt = new Date(afterTime.getTime() + delayMs).toISOString();
          const retryLater = commitUpdate(
            current,
            {
              pollCount: nextPollCount,
              nextActionNotBeforeAt: nextAt,
              lastFailureCode: statusRes.failureKind.toUpperCase(),
              lastFailureMessage: statusRes.message,
            },
            afterTime,
          );
          hook('after_status_persisted', retryLater);
          return {
            ok: false,
            code: 'STATUS_TRANSIENT_BACKOFF',
            checkpoint: retryLater,
            explanation: explainIntentState(retryLater, afterTime),
            data: { waitRemainingMs: delayMs },
          };
        }

        const failed = commitUpdate(
          current,
          {
            state: 'halted_upstream_failure',
            pollCount: nextPollCount,
            lastFailureCode: statusRes.failureKind.toUpperCase(),
            lastFailureMessage: statusRes.message,
          },
          afterTime,
        );
        hook('after_status_persisted', failed);
        return {
          ok: false,
          code: failed.lastFailureCode!,
          checkpoint: failed,
          explanation: explainIntentState(failed, afterTime),
        };
      }

      // Strict schema validation & metadata coherence check on status response.
      const parsedStatus = RpetcReportStatusResponseSchema.safeParse(statusRes.data);
      if (!parsedStatus.success) {
        const drift = commitUpdate(
          current,
          {
            state: 'halted_contract_drift',
            pollCount: nextPollCount,
            lastFailureCode: 'STATUS_SCHEMA_INVALID',
            lastFailureMessage: 'Status payload failed strict v1 schema validation',
          },
          afterTime,
        );
        hook('after_status_persisted', drift);
        return {
          ok: false,
          code: 'STATUS_SCHEMA_INVALID',
          checkpoint: drift,
          explanation: explainIntentState(drift, afterTime),
        };
      }

      const st = parsedStatus.data;
      const metadataMismatch =
        st.taskId !== current.taskId ||
        st.debtorRut !== current.debtorRut ||
        st.environment !== current.environment ||
        (current.taskCreatedAt !== null && st.taskCreatedAt !== current.taskCreatedAt);

      if (metadataMismatch) {
        const drift = commitUpdate(
          current,
          {
            state: 'halted_contract_drift',
            pollCount: nextPollCount,
            lastFailureCode: 'STATUS_METADATA_MISMATCH',
            lastFailureMessage: 'Status metadata (taskId/debtorRut/environment/taskCreatedAt) incoherent',
          },
          afterTime,
        );
        hook('after_status_persisted', drift);
        return {
          ok: false,
          code: 'STATUS_METADATA_MISMATCH',
          checkpoint: drift,
          explanation: explainIntentState(drift, afterTime),
        };
      }

      // "Creada" (`queued`) or "En proceso" (`processing`) MUST remain pending even when upstreamOk === true!
      if (st.status === 'queued' || st.status === 'processing') {
        if (nextPollCount >= policy.maxPolls) {
          const limited = commitUpdate(
            current,
            {
              state: 'halted_poll_limit',
              pollCount: nextPollCount,
              lastUpstreamStatus: statusRes.upstreamLabel ?? st.status,
              lastFailureCode: 'MAX_POLLS_EXCEEDED',
              lastFailureMessage: 'Task still pending after maxPolls limit',
            },
            afterTime,
          );
          hook('after_status_persisted', limited);
          return {
            ok: false,
            code: 'MAX_POLLS_EXCEEDED',
            checkpoint: limited,
            explanation: explainIntentState(limited, afterTime),
          };
        }
        const delayMs = computeBoundedBackoffMs(policy, nextPollCount - 1, st.retryAfterSeconds);
        if (exceedsMaxTotalWait(current, afterTime, delayMs, policy)) {
          const timedOut = commitUpdate(
            current,
            {
              state: 'halted_timeout',
              pollCount: nextPollCount,
              lastUpstreamStatus: statusRes.upstreamLabel ?? st.status,
              lastFailureCode: 'RETRY_AFTER_EXCEEDS_MAX_WAIT',
              lastFailureMessage: `Next poll delay (${delayMs}ms) exceeds maxTotalWaitMs budget`,
            },
            afterTime,
          );
          hook('after_status_persisted', timedOut);
          return {
            ok: false,
            code: 'RETRY_AFTER_EXCEEDS_MAX_WAIT',
            checkpoint: timedOut,
            explanation: explainIntentState(timedOut, afterTime),
          };
        }
        const nextAt = new Date(afterTime.getTime() + delayMs).toISOString();
        const stillPending = commitUpdate(
          current,
          {
            state: 'pending_status',
            pollCount: nextPollCount,
            taskExpiresAt: st.expiresAt,
            nextActionNotBeforeAt: nextAt,
            lastUpstreamStatus: statusRes.upstreamLabel ?? st.status,
            lastFailureCode: null,
            lastFailureMessage: null,
          },
          afterTime,
        );
        hook('after_status_persisted', stillPending);
        return {
          ok: true,
          code: st.status === 'queued' ? 'STILL_PENDING_QUEUED' : 'STILL_PENDING_PROCESSING',
          checkpoint: stillPending,
          explanation: explainIntentState(stillPending, afterTime),
          data: {
            waitRemainingMs: delayMs,
            upstreamLabel: statusRes.upstreamLabel ?? (st.status === 'queued' ? 'CREADA' : 'EN_PROCESO'),
          },
        };
      }

      if (st.status === 'expired') {
        const expired = commitUpdate(
          current,
          {
            state: 'halted_expired',
            pollCount: nextPollCount,
            lastUpstreamStatus: statusRes.upstreamLabel ?? 'EXPIRADA',
            lastFailureCode: 'TASK_EXPIRED',
            lastFailureMessage: `Task expired at ${st.expiredAt}`,
          },
          afterTime,
        );
        hook('after_status_persisted', expired);
        return {
          ok: false,
          code: 'TASK_EXPIRED',
          checkpoint: expired,
          explanation: explainIntentState(expired, afterTime),
        };
      }

      if (st.status === 'failed') {
        if (st.errorCode === 'RATE_LIMITED') {
          const hits = current.rateLimitHits + 1;
          if (hits > policy.maxRateLimitHits || nextPollCount >= policy.maxPolls) {
            const halted = commitUpdate(
              current,
              {
                state: 'halted_poll_limit',
                pollCount: nextPollCount,
                rateLimitHits: hits,
                lastUpstreamStatus: 'ERROR',
                lastFailureCode: 'RATE_LIMIT_BUDGET_EXCEEDED',
                lastFailureMessage: 'Upstream status reported RATE_LIMITED beyond budget',
              },
              afterTime,
            );
            hook('after_status_persisted', halted);
            return {
              ok: false,
              code: 'RATE_LIMIT_BUDGET_EXCEEDED',
              checkpoint: halted,
              explanation: explainIntentState(halted, afterTime),
            };
          }
          const delayMs = computeBoundedBackoffMs(policy, hits - 1);
          if (exceedsMaxTotalWait(current, afterTime, delayMs, policy)) {
            const timedOut = commitUpdate(
              current,
              {
                state: 'halted_timeout',
                pollCount: nextPollCount,
                rateLimitHits: hits,
                lastUpstreamStatus: 'ERROR',
                lastFailureCode: 'RETRY_AFTER_EXCEEDS_MAX_WAIT',
                lastFailureMessage: `Backoff delay (${delayMs}ms) exceeds maxTotalWaitMs budget`,
              },
              afterTime,
            );
            hook('after_status_persisted', timedOut);
            return {
              ok: false,
              code: 'RETRY_AFTER_EXCEEDS_MAX_WAIT',
              checkpoint: timedOut,
              explanation: explainIntentState(timedOut, afterTime),
            };
          }
          const nextAt = new Date(afterTime.getTime() + delayMs).toISOString();
          const backedOff = commitUpdate(
            current,
            {
              pollCount: nextPollCount,
              rateLimitHits: hits,
              nextActionNotBeforeAt: nextAt,
              lastUpstreamStatus: 'ERROR',
              lastFailureCode: 'RATE_LIMITED_429',
              lastFailureMessage: 'Upstream status reported RATE_LIMITED',
            },
            afterTime,
          );
          hook('after_status_persisted', backedOff);
          return {
            ok: false,
            code: 'RATE_LIMITED_BACKOFF',
            checkpoint: backedOff,
            explanation: explainIntentState(backedOff, afterTime),
            data: { waitRemainingMs: delayMs },
          };
        }
        const failed = commitUpdate(
          current,
          {
            state: st.errorCode === 'DEBTOR_ACCESS_DENIED' ? 'halted_access_denied' : 'halted_upstream_failure',
            pollCount: nextPollCount,
            lastUpstreamStatus: 'ERROR',
            lastFailureCode: st.errorCode,
            lastFailureMessage: `Upstream task failed with ${st.errorCode}`,
          },
          afterTime,
        );
        hook('after_status_persisted', failed);
        return {
          ok: false,
          code: st.errorCode,
          checkpoint: failed,
          explanation: explainIntentState(failed, afterTime),
        };
      }

      // Terminal TERMINADO (`ready` or `empty`): verify upstreamOk !== false & coherent cutoff <= now!
      if (statusRes.upstreamOk === false || Date.parse(st.reportCutoffAt) > afterTime.getTime()) {
        const incoherent = commitUpdate(
          current,
          {
            state: 'rejected_evidence',
            pollCount: nextPollCount,
            lastUpstreamStatus: statusRes.upstreamLabel ?? 'TERMINADO',
            lastFailureCode:
              statusRes.upstreamOk === false
                ? 'TERMINAL_WITHOUT_OK'
                : 'FUTURE_REPORT_CUTOFF',
            lastFailureMessage:
              'Terminal status lacked OK confirmation or reported a future reportCutoffAt',
          },
          afterTime,
        );
        hook('after_status_persisted', incoherent);
        return {
          ok: false,
          code: incoherent.lastFailureCode!,
          checkpoint: incoherent,
          explanation: explainIntentState(incoherent, afterTime),
        };
      }

      if (st.status === 'empty') {
        if (
          current.state === 'downloaded_pending_acceptance' ||
          current.downloadedPayloadSha256 !== null ||
          (current.expectedRecordCount !== null && current.expectedRecordCount !== 0) ||
          (current.reportCutoffAt !== null && st.reportCutoffAt !== current.reportCutoffAt)
        ) {
          const drift = commitUpdate(
            current,
            {
              state: 'halted_contract_drift',
              pollCount: nextPollCount,
              lastFailureCode: 'STATUS_REPOLL_METADATA_DRIFT',
              lastFailureMessage:
                'Re-polled empty status contradicted previously confirmed records, digest, or reportCutoffAt',
            },
            afterTime,
          );
          hook('after_status_persisted', drift);
          return {
            ok: false,
            code: 'STATUS_REPOLL_METADATA_DRIFT',
            checkpoint: drift,
            explanation: explainIntentState(drift, afterTime),
          };
        }
        const readyEmpty = commitUpdate(
          current,
          {
            state: 'ready_to_accept_empty',
            pollCount: nextPollCount,
            taskExpiresAt: st.expiresAt,
            reportCutoffAt: st.reportCutoffAt,
            expectedRecordCount: 0,
            lastUpstreamStatus: statusRes.upstreamLabel ?? 'TERMINADO',
            nextActionNotBeforeAt: null,
            lastFailureCode: null,
            lastFailureMessage: null,
          },
          afterTime,
        );
        hook('after_status_persisted', readyEmpty);
        return {
          ok: true,
          code: 'READY_TO_ACCEPT_EMPTY',
          checkpoint: readyEmpty,
          explanation: explainIntentState(readyEmpty, afterTime),
          data: { upstreamLabel: statusRes.upstreamLabel ?? 'TERMINADO' },
        };
      }

      // `st.status === 'ready'`: verify coherence with any previously recorded terminal metadata,
      // and persist metadata ONLY — NEVER persist `st.downloadToken`!
      if (
        (current.reportCutoffAt !== null && st.reportCutoffAt !== current.reportCutoffAt) ||
        (current.expectedRecordCount !== null && st.recordCount !== current.expectedRecordCount)
      ) {
        const drift = commitUpdate(
          current,
          {
            state: 'halted_contract_drift',
            pollCount: nextPollCount,
            lastFailureCode: 'STATUS_REPOLL_METADATA_DRIFT',
            lastFailureMessage: 'Re-polled ready status changed reportCutoffAt or recordCount',
          },
          afterTime,
        );
        hook('after_status_persisted', drift);
        return {
          ok: false,
          code: 'STATUS_REPOLL_METADATA_DRIFT',
          checkpoint: drift,
          explanation: explainIntentState(drift, afterTime),
        };
      }

      const nextStateForReady: RpetcRecoveryState =
        current.state === 'downloaded_pending_acceptance'
          ? 'downloaded_pending_acceptance'
          : 'ready_to_download';
      const readyToDownload = commitUpdate(
        current,
        {
          state: nextStateForReady,
          pollCount: nextPollCount,
          taskExpiresAt: st.expiresAt,
          reportCutoffAt: st.reportCutoffAt,
          expectedRecordCount: st.recordCount,
          lastUpstreamStatus: statusRes.upstreamLabel ?? 'TERMINADO',
          nextActionNotBeforeAt: null,
          lastFailureCode: null,
          lastFailureMessage: null,
        },
        afterTime,
      );
      hook('after_status_persisted', readyToDownload);
      return {
        ok: true,
        code: 'READY_TO_DOWNLOAD',
        checkpoint: readyToDownload,
        explanation: explainIntentState(readyToDownload, afterTime),
        data: {
          ephemeralDownloadToken: st.downloadToken,
          upstreamLabel: statusRes.upstreamLabel ?? 'TERMINADO',
        },
      };
    });
  }

  // -------------------------------------------------------------------------
  // STAGE 3: Download (ephemeral token in memory ONLY, verifies SHA-256 & metadata)
  // -------------------------------------------------------------------------

  function downloadTaskReport(
    access: RpetcAccessContext,
    intentKey: string,
    ephemeralDownloadToken: string | null | undefined,
  ): RpetcStepOutcome<RpetcDownloadStepExtra> {
    return runWithLeaseRelease<RpetcDownloadStepExtra>(intentKey, (current, now) => {
      const binding = validateActorAndIdentityBinding(access, current);
      if (!binding.ok) {
        return {
          ok: false,
          code: binding.code,
          checkpoint: current,
          explanation: explainIntentState(current, now),
        };
      }

      if (current.state === 'cancelled') {
        return {
          ok: false,
          code: 'INTENT_CANCELLED',
          checkpoint: current,
          explanation: explainIntentState(current, now),
        };
      }
      if (
        (current.state !== 'ready_to_download' &&
          current.state !== 'downloaded_pending_acceptance') ||
        !current.taskId
      ) {
        return {
          ok: false,
          code: `INVALID_STATE_FOR_DOWNLOAD:${current.state}`,
          checkpoint: current,
          explanation: explainIntentState(current, now),
        };
      }

      const readiness = evaluateRpetcAccessReadiness(
        binding.normalized,
        current.environment,
        'download_report',
        now,
      );
      if (!readiness.allowed) {
        const blocked = commitUpdate(
          current,
          {
            state: 'halted_access_denied',
            lastFailureCode: `ACCESS_DENIED:${readiness.blockers[0] ?? 'UNKNOWN'}`,
            lastFailureMessage: `Access blocked before download: ${readiness.blockers.join(', ')}`,
          },
          now,
        );
        return {
          ok: false,
          code: blocked.lastFailureCode!,
          checkpoint: blocked,
          explanation: explainIntentState(blocked, now),
        };
      }

      if (current.taskExpiresAt && now.getTime() >= Date.parse(current.taskExpiresAt)) {
        const expired = commitUpdate(
          current,
          {
            state: 'halted_expired',
            lastFailureCode: 'TASK_EXPIRED',
            lastFailureMessage: 'Task expired before report download',
          },
          now,
        );
        return {
          ok: false,
          code: 'TASK_EXPIRED',
          checkpoint: expired,
          explanation: explainIntentState(expired, now),
        };
      }

      if (now.getTime() - Date.parse(current.reservedAt) > policy.maxTotalWaitMs) {
        const timedOut = commitUpdate(
          current,
          {
            state: 'halted_timeout',
            lastFailureCode: 'MAX_TOTAL_WAIT_EXCEEDED',
            lastFailureMessage: 'Bounded total wait budget exceeded before report download',
          },
          now,
        );
        return {
          ok: false,
          code: 'MAX_TOTAL_WAIT_EXCEEDED',
          checkpoint: timedOut,
          explanation: explainIntentState(timedOut, now),
        };
      }

      if (
        current.nextActionNotBeforeAt !== null &&
        Date.parse(current.nextActionNotBeforeAt) > now.getTime()
      ) {
        return {
          ok: false,
          code: 'WAITING_BACKOFF',
          checkpoint: current,
          explanation: explainIntentState(current, now),
          data: {
            waitRemainingMs: Date.parse(current.nextActionNotBeforeAt) - now.getTime(),
          },
        };
      }

      if (!ephemeralDownloadToken || ephemeralDownloadToken.trim().length === 0) {
        return {
          ok: false,
          code: 'EPHEMERAL_TOKEN_REQUIRED',
          checkpoint: current,
          explanation: {
            ...explainIntentState(current, now),
            nextAllowedAction: 're_poll_for_ephemeral_token',
          },
        };
      }

      const request: RpetcDownloadReportRequest = {
        contractVersion: RPETC_CONTRACT_VERSION,
        operation: 'download_report',
        environment: current.environment,
        debtorRut: current.debtorRut,
        taskId: current.taskId,
        downloadToken: ephemeralDownloadToken,
      };

      hook('before_download_transport', current);
      const downloadRes = port.downloadReport(binding.normalized, request);
      hook('after_download_transport', current);

      const afterTime = clock();
      if (!downloadRes.ok) {
        if (downloadRes.failureKind === 'task_not_found') {
          const notFound = commitUpdate(
            current,
            {
              state: 'halted_task_not_found',
              lastFailureCode: 'TASK_NOT_FOUND_404',
              lastFailureMessage: downloadRes.message,
            },
            afterTime,
          );
          hook('after_download_persisted', notFound);
          return {
            ok: false,
            code: 'TASK_NOT_FOUND_404',
            checkpoint: notFound,
            explanation: explainIntentState(notFound, afterTime),
          };
        }
        if (downloadRes.failureKind === 'task_expired') {
          const expired = commitUpdate(
            current,
            {
              state: 'halted_expired',
              lastFailureCode: 'TASK_EXPIRED',
              lastFailureMessage: downloadRes.message,
            },
            afterTime,
          );
          hook('after_download_persisted', expired);
          return {
            ok: false,
            code: 'TASK_EXPIRED',
            checkpoint: expired,
            explanation: explainIntentState(expired, afterTime),
          };
        }
        if (downloadRes.failureKind === 'access_denied') {
          const blocked = commitUpdate(
            current,
            {
              state: 'halted_access_denied',
              lastFailureCode: 'UPSTREAM_ACCESS_DENIED',
              lastFailureMessage: downloadRes.message,
            },
            afterTime,
          );
          hook('after_download_persisted', blocked);
          return {
            ok: false,
            code: 'UPSTREAM_ACCESS_DENIED',
            checkpoint: blocked,
            explanation: explainIntentState(blocked, afterTime),
          };
        }
        if (downloadRes.failureKind === 'contract_drift') {
          const drift = commitUpdate(
            current,
            {
              state: 'halted_contract_drift',
              lastFailureCode: 'DOWNLOAD_CONTRACT_DRIFT',
              lastFailureMessage: downloadRes.message,
            },
            afterTime,
          );
          hook('after_download_persisted', drift);
          return {
            ok: false,
            code: 'DOWNLOAD_CONTRACT_DRIFT',
            checkpoint: drift,
            explanation: explainIntentState(drift, afterTime),
          };
        }
        if (downloadRes.failureKind === 'rate_limited') {
          const hits = current.rateLimitHits + 1;
          if (hits > policy.maxRateLimitHits) {
            const halted = commitUpdate(
              current,
              {
                state: 'halted_poll_limit',
                rateLimitHits: hits,
                lastFailureCode: 'RATE_LIMIT_BUDGET_EXCEEDED',
                lastFailureMessage: downloadRes.message,
              },
              afterTime,
            );
            hook('after_download_persisted', halted);
            return {
              ok: false,
              code: 'RATE_LIMIT_BUDGET_EXCEEDED',
              checkpoint: halted,
              explanation: explainIntentState(halted, afterTime),
            };
          }
          const delayMs = computeBoundedBackoffMs(policy, hits - 1, downloadRes.retryAfterSeconds);
          if (exceedsMaxTotalWait(current, afterTime, delayMs, policy)) {
            const timedOut = commitUpdate(
              current,
              {
                state: 'halted_timeout',
                rateLimitHits: hits,
                lastFailureCode: 'RETRY_AFTER_EXCEEDS_MAX_WAIT',
                lastFailureMessage: `Server Retry-After (${delayMs}ms) exceeds maxTotalWaitMs budget`,
              },
              afterTime,
            );
            hook('after_download_persisted', timedOut);
            return {
              ok: false,
              code: 'RETRY_AFTER_EXCEEDS_MAX_WAIT',
              checkpoint: timedOut,
              explanation: explainIntentState(timedOut, afterTime),
            };
          }
          const nextAt = new Date(afterTime.getTime() + delayMs).toISOString();
          const waited = commitUpdate(
            current,
            {
              rateLimitHits: hits,
              nextActionNotBeforeAt: nextAt,
              lastFailureCode: 'RATE_LIMITED_429',
              lastFailureMessage: downloadRes.message,
            },
            afterTime,
          );
          hook('after_download_persisted', waited);
          return {
            ok: false,
            code: 'RATE_LIMITED_BACKOFF',
            checkpoint: waited,
            explanation: explainIntentState(waited, afterTime),
            data: { waitRemainingMs: delayMs },
          };
        }
        if (downloadRes.failureKind === 'lost_response') {
          const nextPollCount = current.pollCount + 1;
          if (nextPollCount >= policy.maxPolls) {
            const limited = commitUpdate(
              current,
              {
                state: 'halted_poll_limit',
                pollCount: nextPollCount,
                lastFailureCode: 'MAX_POLLS_EXCEEDED',
                lastFailureMessage: downloadRes.message,
              },
              afterTime,
            );
            hook('after_download_persisted', limited);
            return {
              ok: false,
              code: 'MAX_POLLS_EXCEEDED',
              checkpoint: limited,
              explanation: explainIntentState(limited, afterTime),
            };
          }
          const delayMs = computeBoundedBackoffMs(policy, nextPollCount - 1);
          if (exceedsMaxTotalWait(current, afterTime, delayMs, policy)) {
            const timedOut = commitUpdate(
              current,
              {
                state: 'halted_timeout',
                pollCount: nextPollCount,
                lastFailureCode: 'MAX_TOTAL_WAIT_EXCEEDED',
                lastFailureMessage: `Lost download backoff (${delayMs}ms) exceeds maxTotalWaitMs budget`,
              },
              afterTime,
            );
            hook('after_download_persisted', timedOut);
            return {
              ok: false,
              code: 'MAX_TOTAL_WAIT_EXCEEDED',
              checkpoint: timedOut,
              explanation: explainIntentState(timedOut, afterTime),
            };
          }
          const nextAt = new Date(afterTime.getTime() + delayMs).toISOString();
          const retryable = commitUpdate(
            current,
            {
              pollCount: nextPollCount,
              nextActionNotBeforeAt: nextAt,
              lastFailureCode: 'LOST_DOWNLOAD_RESPONSE',
              lastFailureMessage: downloadRes.message,
            },
            afterTime,
          );
          hook('after_download_persisted', retryable);
          return {
            ok: false,
            code: 'DOWNLOAD_TRANSIENT_BACKOFF',
            checkpoint: retryable,
            explanation: explainIntentState(retryable, afterTime),
            data: { waitRemainingMs: delayMs },
          };
        }
        if (downloadRes.failureKind === 'invalid_download_token') {
          return {
            ok: false,
            code: 'INVALID_EPHEMERAL_TOKEN_REPOLL_STATUS',
            checkpoint: current,
            explanation: {
              ...explainIntentState(current, afterTime),
              nextAllowedAction: 're_poll_for_ephemeral_token',
            },
          };
        }
        const failed = commitUpdate(
          current,
          {
            state: 'halted_upstream_failure',
            lastFailureCode: downloadRes.failureKind.toUpperCase(),
            lastFailureMessage: downloadRes.message,
          },
          afterTime,
        );
        hook('after_download_persisted', failed);
        return {
          ok: false,
          code: failed.lastFailureCode!,
          checkpoint: failed,
          explanation: explainIntentState(failed, afterTime),
        };
      }

      // Strict download schema + SHA-256 + metadata coherence against reserved intent & status.
      const parsedReport = RpetcDownloadReportResponseSchema.safeParse(downloadRes.data);
      if (!parsedReport.success) {
        const drift = commitUpdate(
          current,
          {
            state: 'halted_contract_drift',
            lastFailureCode: 'DOWNLOAD_SCHEMA_INVALID',
            lastFailureMessage: 'Downloaded report failed strict v1 contract validation',
          },
          afterTime,
        );
        hook('after_download_persisted', drift);
        return {
          ok: false,
          code: 'DOWNLOAD_SCHEMA_INVALID',
          checkpoint: drift,
          explanation: explainIntentState(drift, afterTime),
        };
      }

      const report = parsedReport.data;
      const actualSha256 = computeRecordsSha256(report.records);
      const incoherent =
        report.taskId !== current.taskId ||
        report.debtorRut !== current.debtorRut ||
        report.environment !== current.environment ||
        report.periodFrom !== current.periodFrom ||
        report.periodTo !== current.periodTo ||
        report.formatVersion !== current.formatVersion ||
        (current.reportCutoffAt !== null && report.reportCutoffAt !== current.reportCutoffAt) ||
        (current.expectedRecordCount !== null && report.records.length !== current.expectedRecordCount) ||
        (current.downloadedPayloadSha256 !== null &&
          report.payloadSha256 !== current.downloadedPayloadSha256) ||
        report.payloadSha256 !== actualSha256 ||
        Date.parse(report.reportCutoffAt) > afterTime.getTime();

      if (incoherent) {
        const rejected = commitUpdate(
          current,
          {
            state: 'rejected_evidence',
            lastFailureCode: 'DOWNLOAD_METADATA_OR_DIGEST_MISMATCH',
            lastFailureMessage:
              'Downloaded report metadata, record count, cutoff, or SHA-256 digest was incoherent',
          },
          afterTime,
        );
        hook('after_download_persisted', rejected);
        return {
          ok: false,
          code: 'DOWNLOAD_METADATA_OR_DIGEST_MISMATCH',
          checkpoint: rejected,
          explanation: explainIntentState(rejected, afterTime),
        };
      }

      const downloaded = commitUpdate(
        current,
        {
          state: 'downloaded_pending_acceptance',
          downloadedAt: report.downloadedAt,
          downloadedPayloadSha256: report.payloadSha256,
          downloadedRecordCount: report.records.length,
          nextActionNotBeforeAt: null,
          lastFailureCode: null,
          lastFailureMessage: null,
        },
        afterTime,
      );
      hook('after_download_persisted', downloaded);

      return {
        ok: true,
        code: 'DOWNLOADED_PENDING_ACCEPTANCE',
        checkpoint: downloaded,
        explanation: explainIntentState(downloaded, afterTime),
        data: { report },
      };
    });
  }

  // -------------------------------------------------------------------------
  // STAGE 4: Evidence Acceptance (decoupled from download; fail-closed coverage)
  // -------------------------------------------------------------------------

  function acceptTaskEvidence(
    access: RpetcAccessContext,
    intentKey: string,
    input: {
      readonly report: RpetcDownloadReportResponse | null;
      readonly acceptor: RpetcEvidenceAcceptor;
    },
  ): RpetcStepOutcome<RpetcAcceptStepExtra> {
    return runWithLeaseRelease<RpetcAcceptStepExtra>(intentKey, (current, now) => {
      const binding = validateActorAndIdentityBinding(access, current);
      if (!binding.ok) {
        return {
          ok: false,
          code: binding.code,
          checkpoint: current,
          explanation: explainIntentState(current, now),
        };
      }

      if (current.state === 'cancelled') {
        return {
          ok: false,
          code: 'INTENT_CANCELLED',
          checkpoint: current,
          explanation: explainIntentState(current, now),
        };
      }
      if (current.state === 'accepted') {
        return {
          ok: true,
          code: 'ALREADY_ACCEPTED',
          checkpoint: current,
          explanation: explainIntentState(current, now),
          data: current.acceptanceReceiptId ? { receiptId: current.acceptanceReceiptId } : {},
        };
      }
      if (
        current.state !== 'downloaded_pending_acceptance' &&
        current.state !== 'ready_to_accept_empty'
      ) {
        return {
          ok: false,
          code: `INVALID_STATE_FOR_ACCEPTANCE:${current.state}`,
          checkpoint: current,
          explanation: explainIntentState(current, now),
        };
      }

      // Re-verify active permission before accepting evidence (catches revocation before acceptance).
      const requiredOp =
        current.state === 'ready_to_accept_empty' ? 'get_report_status' : 'download_report';
      const readiness = evaluateRpetcAccessReadiness(
        binding.normalized,
        current.environment,
        requiredOp,
        now,
      );
      if (!readiness.allowed) {
        const blocked = commitUpdate(
          current,
          {
            state: 'halted_access_denied',
            lastFailureCode: `ACCESS_DENIED:${readiness.blockers[0] ?? 'UNKNOWN'}`,
            lastFailureMessage: `Access blocked before evidence acceptance: ${readiness.blockers.join(', ')}`,
          },
          now,
        );
        return {
          ok: false,
          code: blocked.lastFailureCode!,
          checkpoint: blocked,
          explanation: explainIntentState(blocked, now),
        };
      }

      let statusForProjection: RpetcReportStatusResponse;
      let verifiedReport: RpetcDownloadReportResponse | null = null;

      if (current.state === 'ready_to_accept_empty') {
        if (!current.taskId || !current.taskCreatedAt || !current.reportCutoffAt || !current.taskExpiresAt) {
          const rejected = commitUpdate(
            current,
            {
              state: 'rejected_evidence',
              lastFailureCode: 'INCOMPLETE_EMPTY_METADATA',
              lastFailureMessage: 'Missing required metadata to accept confirmed empty report',
            },
            now,
          );
          return {
            ok: false,
            code: 'INCOMPLETE_EMPTY_METADATA',
            checkpoint: rejected,
            explanation: explainIntentState(rejected, now),
          };
        }
        statusForProjection = {
          contractVersion: RPETC_CONTRACT_VERSION,
          environment: current.environment,
          taskId: current.taskId,
          debtorRut: current.debtorRut,
          taskCreatedAt: current.taskCreatedAt,
          checkedAt: now.toISOString(),
          status: 'empty',
          reportCutoffAt: current.reportCutoffAt,
          expiresAt: current.taskExpiresAt,
          recordCount: 0,
        };
      } else {
        if (!input.report) {
          return {
            ok: false,
            code: 'REPORT_PAYLOAD_REQUIRED_FOR_ACCEPTANCE',
            checkpoint: current,
            explanation: explainIntentState(current, now),
          };
        }
        const parsed = RpetcDownloadReportResponseSchema.safeParse(input.report);
        if (!parsed.success) {
          const rejected = commitUpdate(
            current,
            {
              state: 'rejected_evidence',
              lastFailureCode: 'ACCEPTANCE_SCHEMA_INVALID',
              lastFailureMessage: 'Report failed schema check during evidence acceptance',
            },
            now,
          );
          return {
            ok: false,
            code: 'ACCEPTANCE_SCHEMA_INVALID',
            checkpoint: rejected,
            explanation: explainIntentState(rejected, now),
          };
        }
        verifiedReport = parsed.data;
        const sha = computeRecordsSha256(verifiedReport.records);
        const mismatch =
          verifiedReport.taskId !== current.taskId ||
          verifiedReport.debtorRut !== current.debtorRut ||
          verifiedReport.environment !== current.environment ||
          verifiedReport.periodFrom !== current.periodFrom ||
          verifiedReport.periodTo !== current.periodTo ||
          verifiedReport.payloadSha256 !== current.downloadedPayloadSha256 ||
          verifiedReport.payloadSha256 !== sha ||
          verifiedReport.records.length !== current.downloadedRecordCount ||
          verifiedReport.reportCutoffAt !== current.reportCutoffAt;

        if (mismatch || !current.taskId || !current.taskCreatedAt || !current.reportCutoffAt || !current.taskExpiresAt) {
          const rejected = commitUpdate(
            current,
            {
              state: 'rejected_evidence',
              lastFailureCode: 'ACCEPTANCE_DIGEST_OR_METADATA_MISMATCH',
              lastFailureMessage: 'Report did not match downloaded checkpoint digest/metadata',
            },
            now,
          );
          return {
            ok: false,
            code: 'ACCEPTANCE_DIGEST_OR_METADATA_MISMATCH',
            checkpoint: rejected,
            explanation: explainIntentState(rejected, now),
          };
        }

        // Ephemeral synthetic placeholder solely for pure projection check (never persisted).
        statusForProjection = {
          contractVersion: RPETC_CONTRACT_VERSION,
          environment: current.environment,
          taskId: current.taskId,
          debtorRut: current.debtorRut,
          taskCreatedAt: current.taskCreatedAt,
          checkedAt: now.toISOString(),
          status: 'ready',
          reportCutoffAt: current.reportCutoffAt,
          expiresAt: current.taskExpiresAt,
          downloadToken: 'ephemeral-projection-check',
          recordCount: verifiedReport.records.length,
        };
      }

      const coverage = projectRpetcDownloadToCoverage(verifiedReport, statusForProjection, now);
      if (coverage.coverageStatus !== 'complete' || coverage.effectiveAt === null) {
        const rejected = commitUpdate(
          current,
          {
            state: 'rejected_evidence',
            lastFailureCode: `COVERAGE_REJECTED:${coverage.reason}`,
            lastFailureMessage: `Fail-closed coverage projection refused acceptance: ${coverage.reason}`,
          },
          now,
        );
        return {
          ok: false,
          code: rejected.lastFailureCode!,
          checkpoint: rejected,
          explanation: explainIntentState(rejected, now),
          data: { coverage },
        };
      }

      const acceptanceIdempotencyKey = computeAcceptanceIdempotencyKey(current);
      const existingReceiptId =
        input.acceptor.findExistingReceipt?.(acceptanceIdempotencyKey) ?? null;

      let finalReceiptId: string;
      if (existingReceiptId) {
        finalReceiptId = existingReceiptId;
      } else {
        hook('before_accept_evidence', current);
        const acceptRes = input.acceptor.accept({
          acceptanceIdempotencyKey,
          checkpoint: current,
          coverage,
          report: verifiedReport,
          acceptedAt: now,
        });

        if (!acceptRes.accepted) {
          const rejected = commitUpdate(
            current,
            {
              state: 'rejected_evidence',
              lastFailureCode: 'EVIDENCE_ACCEPTOR_REJECTED',
              lastFailureMessage: acceptRes.reason,
            },
            now,
          );
          return {
            ok: false,
            code: 'EVIDENCE_ACCEPTOR_REJECTED',
            checkpoint: rejected,
            explanation: explainIntentState(rejected, now),
            data: { coverage },
          };
        }
        finalReceiptId = acceptRes.receiptId;
        hook('after_accept_evidence', current);
      }

      const accepted = commitUpdate(
        current,
        {
          state: 'accepted',
          acceptedAt: now.toISOString(),
          acceptanceReceiptId: finalReceiptId,
          lastFailureCode: null,
          lastFailureMessage: null,
        },
        now,
      );
      hook('after_accept_persisted', accepted);

      return {
        ok: true,
        code: 'EVIDENCE_ACCEPTED',
        checkpoint: accepted,
        explanation: explainIntentState(accepted, now),
        data: { coverage, receiptId: finalReceiptId },
      };
    });
  }

  // -------------------------------------------------------------------------
  // Explicit Cancellation (Criterion 3)
  // -------------------------------------------------------------------------

  function cancelIntent(
    access: RpetcAccessContext,
    intentKey: string,
    reason: string,
  ): RpetcStepOutcome {
    return runWithLeaseRelease(intentKey, (current, now) => {
      const binding = validateActorAndIdentityBinding(access, current);
      if (!binding.ok) {
        return {
          ok: false,
          code: binding.code,
          checkpoint: current,
          explanation: explainIntentState(current, now),
        };
      }
      if (current.state === 'accepted') {
        return {
          ok: false,
          code: 'CANNOT_CANCEL_ACCEPTED_INTENT',
          checkpoint: current,
          explanation: explainIntentState(current, now),
        };
      }
      const cancelled = commitUpdate(
        current,
        {
          state: 'cancelled',
          cancelledAt: now.toISOString(),
          cancelReason: reason.trim().slice(0, 200) || 'explicit_cancellation',
        },
        now,
      );
      return {
        ok: true,
        code: 'INTENT_CANCELLED',
        checkpoint: cancelled,
        explanation: explainIntentState(cancelled, now),
      };
    });
  }

  return {
    policy,
    workerId,
    reserveNewRefresh,
    dispatchCreateTask,
    reconcileAmbiguousIntent,
    pollTaskStatus,
    downloadTaskReport,
    acceptTaskEvidence,
    cancelIntent,
    explain(intentKey: string): RpetcIntervalExplanation | null {
      const cp = store.get(intentKey);
      return cp ? explainIntentState(cp, clock()) : null;
    },
  };
}
