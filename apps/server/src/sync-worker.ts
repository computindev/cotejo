import crypto from 'node:crypto';
import type pg from 'pg';
import {
  deriveCoverage,
  type CoverageProof,
  type DerivedCoverage,
  type ProviderReadiness,
  type SourceSnapshot,
} from '@cotejo/core';
import { assertRuntimeRole, withTenantTx, type TenantScope } from '@cotejo/db';
import { emitTelemetryEvent, type TelemetrySink } from './telemetry.js';

export type SyncSourceKind = SourceSnapshot['source'];

export interface SyncTarget {
  tenantId: string;
  legalEntityId: string;
  provider: string;
  source: SyncSourceKind;
  credentialId?: string;
  lastSnapshotAt?: Date | null;
  lastSyncRunAt?: Date | null;
}

export interface SyncAdapterManifest {
  provider: string;
  source: SyncSourceKind;
  readiness: ProviderReadiness;
}

export interface SyncPullResult<TPayload = unknown> {
  manifest: SyncAdapterManifest;
  proof: CoverageProof;
  payload?: TPayload;
  payloadSha256?: string;
  validForHours?: number;
}

export interface RecordSyncRunInput {
  scope: TenantScope;
  provider: string;
  source: SyncSourceKind;
  readiness: ProviderReadiness;
  derived: DerivedCoverage;
  proof: CoverageProof;
  startedAt: Date;
  completedAt: Date;
}

export interface CommitSnapshotInput<TPayload = unknown> {
  scope: TenantScope;
  target: SyncTarget;
  result: SyncPullResult<TPayload>;
  derived: DerivedCoverage;
  startedAt: Date;
  completedAt: Date;
}

export interface RunSyncDispatchCycleOptions<TPayload = unknown> {
  /**
   * Discovers stale or never-synced `(tenantId, legalEntityId, provider)` targets
   * using a least-privilege `dispatcher_role` read query.
   */
  discoverTargets: (now: Date) => Promise<SyncTarget[]>;
  /**
   * Executes the external pull OUTSIDE any database transaction.
   * Adapters NEVER self-report `'complete'`; they return a `CoverageProof`.
   */
  runPull: (target: SyncTarget, now: Date) => Promise<SyncPullResult<TPayload>>;
  /**
   * Appends the sync run audit record into `sync_runs` (append-only ledger table).
   */
  recordSyncRun: (input: RecordSyncRunInput) => Promise<void>;
  /**
   * Optional callback that persists ledger evidence and a `source_snapshots` row.
   *
   * HARD RULE: ONLY invoked when `result.manifest.readiness === 'live_verified'`.
   * NEVER invoked when `result.manifest.readiness === 'fixture_only'` so fixture
   * adapters can NEVER overwrite a valid manual snapshot.
   */
  commitLiveSnapshot?: (input: CommitSnapshotInput<TPayload>) => Promise<void>;
  /**
   * Optional per-target advisory lock wrapper (e.g., PG session advisory lock
   * per credential) to prevent overlapping pulls for the same target.
   */
  withTargetLock?: <T>(
    target: SyncTarget,
    fn: () => Promise<T>,
  ) => Promise<{ acquired: boolean; value?: T }>;
  /**
   * Optional zero-OTel redacted telemetry sink (`sync.run` events only).
   */
  onEvent?: TelemetrySink;
  /**
   * Injectable clock for deterministic testing.
   */
  now?: () => Date;
}

export interface SyncDispatchItemOutcome {
  tenantId: string;
  legalEntityId: string;
  provider: string;
  source: SyncSourceKind;
  readiness: ProviderReadiness;
  derived: DerivedCoverage;
  snapshotWritten: boolean;
  skippedByLock: boolean;
  durationMs: number;
}

export interface SyncDispatchCycleResult {
  discoveredCount: number;
  processedCount: number;
  skippedCount: number;
  outcomes: SyncDispatchItemOutcome[];
}

const TRANSPORT_FAILURE_PROOF: CoverageProof = {
  paginationExhausted: false,
  pagesFetched: 0,
  expectedCount: null,
  receivedCount: 0,
  rejectedRowCount: 0,
  accountMatched: false,
  currencyMatched: false,
  windowMatched: false,
  upstreamError: 'TRANSPORT_ERROR',
};

/**
 * Executes one complete SyncDispatcher cycle:
 * 1. Discovers stale or never-synced `(tenantId, legalEntityId, provider)` targets via `dispatcher_role`.
 * 2. Pulls externally OUTSIDE any DB transaction.
 * 3. Derives authoritative coverage via pure `deriveCoverage(result.proof)`.
 * 4. Always records an append-only row in `sync_runs`.
 * 5. HARD RULE: When `manifest.readiness === 'fixture_only'`, records ONLY into `sync_runs`
 *    and NEVER writes `source_snapshots` (cannot overwrite a valid manual snapshot).
 * 6. Emits a strictly redacted `sync.run` telemetry event via `onEvent`.
 */
export async function runSyncDispatchCycle<TPayload = unknown>(
  options: RunSyncDispatchCycleOptions<TPayload>,
): Promise<SyncDispatchCycleResult> {
  const clock = options.now ?? (() => new Date());
  const cycleNow = clock();
  const targets = await options.discoverTargets(cycleNow);

  const outcomes: SyncDispatchItemOutcome[] = [];
  let processedCount = 0;
  let skippedCount = 0;

  for (const target of targets) {
    const executeTarget = async (): Promise<SyncDispatchItemOutcome> => {
      const startedAt = clock();
      const scope: TenantScope = {
        tenantId: target.tenantId,
        legalEntityId: target.legalEntityId,
      };

      let result: SyncPullResult<TPayload> | null = null;
      let proof: CoverageProof = TRANSPORT_FAILURE_PROOF;
      let manifest: SyncAdapterManifest = {
        provider: target.provider,
        source: target.source,
        readiness: 'fixture_only',
      };

      try {
        // External pull runs strictly OUTSIDE any DB transaction.
        result = await options.runPull(target, startedAt);
        proof = result.proof;
        manifest = result.manifest;
      } catch {
        // Fail-closed: never crash the dispatch loop; record failed sync_run.
        result = null;
        proof = TRANSPORT_FAILURE_PROOF;
      }

      const derived = deriveCoverage(proof);
      const completedAt = clock();
      const durationMs = Math.max(0, completedAt.getTime() - startedAt.getTime());

      await options.recordSyncRun({
        scope,
        provider: manifest.provider,
        source: manifest.source,
        readiness: manifest.readiness,
        derived,
        proof,
        startedAt,
        completedAt,
      });

      // HARD RULE: fixture_only adapters NEVER write source_snapshots!
      let snapshotWritten = false;
      if (
        result !== null &&
        manifest.readiness === 'live_verified' &&
        options.commitLiveSnapshot
      ) {
        await options.commitLiveSnapshot({
          scope,
          target,
          result,
          derived,
          startedAt,
          completedAt,
        });
        snapshotWritten = true;
      }

      emitTelemetryEvent(options.onEvent, {
        v: 1,
        at: completedAt.toISOString(),
        durationMs,
        type: 'sync.run',
        provider: manifest.provider,
        coverage: derived.status,
        reasonCode: derived.reasonCode,
      });

      return {
        tenantId: target.tenantId,
        legalEntityId: target.legalEntityId,
        provider: manifest.provider,
        source: manifest.source,
        readiness: manifest.readiness,
        derived,
        snapshotWritten,
        skippedByLock: false,
        durationMs,
      };
    };

    try {
      if (options.withTargetLock) {
        const locked = await options.withTargetLock(target, executeTarget);
        if (!locked.acquired || !locked.value) {
          skippedCount += 1;
          outcomes.push({
            tenantId: target.tenantId,
            legalEntityId: target.legalEntityId,
            provider: target.provider,
            source: target.source,
            readiness: 'fixture_only',
            derived: { status: 'failed', reasonCode: 'TRANSPORT_ERROR' },
            snapshotWritten: false,
            skippedByLock: true,
            durationMs: 0,
          });
          continue;
        }
        processedCount += 1;
        outcomes.push(locked.value);
      } else {
        const outcome = await executeTarget();
        processedCount += 1;
        outcomes.push(outcome);
      }
    } catch {
      // Isolate per-target persistence/lock failures so 1 failing target NEVER aborts remaining targets.
      const failedAt = clock();
      const failedDerived: DerivedCoverage = {
        status: 'failed',
        reasonCode: 'TRANSPORT_ERROR',
      };
      emitTelemetryEvent(options.onEvent, {
        v: 1,
        at: failedAt.toISOString(),
        durationMs: 0,
        type: 'sync.run',
        provider: target.provider,
        coverage: failedDerived.status,
        reasonCode: failedDerived.reasonCode,
      });
      processedCount += 1;
      outcomes.push({
        tenantId: target.tenantId,
        legalEntityId: target.legalEntityId,
        provider: target.provider,
        source: target.source,
        readiness: 'fixture_only',
        derived: failedDerived,
        snapshotWritten: false,
        skippedByLock: false,
        durationMs: 0,
      });
    }
  }

  return {
    discoveredCount: targets.length,
    processedCount,
    skippedCount,
    outcomes,
  };
}

/**
 * Persists an append-only row into `sync_runs` under `app_runtime` + FORCE RLS,
 * serialized per legal entity via `pg_advisory_xact_lock`.
 */
export async function recordSyncRunToDb(
  pool: pg.Pool,
  input: RecordSyncRunInput,
): Promise<{ id: string }> {
  const id = crypto.randomUUID();
  await withTenantTx(
    pool,
    input.scope,
    async (client) => {
      await client.query(
        `INSERT INTO sync_runs
           (tenant_id, legal_entity_id, id, provider, source, readiness, status, coverage_proof, reason_code, started_at, completed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11)`,
        [
          input.scope.tenantId,
          input.scope.legalEntityId,
          id,
          input.provider,
          input.source,
          input.readiness,
          input.derived.status,
          JSON.stringify(input.proof),
          input.derived.reasonCode,
          input.startedAt,
          input.completedAt,
        ],
      );
    },
    { serializeEntityWrites: true },
  );
  return { id };
}

export interface VaultDiscoveryTarget {
  tenantId: string;
  legalEntityId: string;
  id: string;
  provider: string;
}

/**
 * Discovers stale or never-synced `(tenant_id, legal_entity_id, source)` targets
 * using the least-privilege `dispatcher_role` pool (no financial payload access).
 *
 * - Only `status = 'complete'` snapshots satisfy freshness so 24h `failed`/`partial`
 *   snapshots never block automatic retries.
 * - Unions optional `vaultTargets` (e.g., from `listVaultCredentialsForDispatcher`)
 *   so newly onboarded entities with vaulted credentials are discovered immediately.
 */
export async function discoverStaleSnapshotsFromDb(
  dispatcherPool: pg.Pool,
  options: {
    now: Date;
    source: SyncSourceKind;
    provider: string;
    leadTimeMinutes?: number;
    vaultTargets?: readonly VaultDiscoveryTarget[];
    verifyRole?: boolean;
  },
): Promise<SyncTarget[]> {
  if (options.verifyRole !== false) {
    await assertRuntimeRole(dispatcherPool, 'dispatcher_role');
  }

  const leadMs = (options.leadTimeMinutes ?? 30) * 60 * 1000;
  const threshold = new Date(options.now.getTime() + leadMs);

  const res = await dispatcherPool.query<{
    tenant_id: string;
    legal_entity_id: string;
    max_valid_until: Date | null;
  }>(
    `SELECT tenant_id,
            legal_entity_id,
            MAX(valid_until) FILTER (WHERE status = 'complete') AS max_valid_until
       FROM source_snapshots
      WHERE source = $1
      GROUP BY tenant_id, legal_entity_id
      ORDER BY tenant_id, legal_entity_id`,
    [options.source],
  );

  const freshCompleteKeys = new Set<string>();
  const targetsByKey = new Map<string, SyncTarget>();

  for (const row of res.rows) {
    const key = `${row.tenant_id}:${row.legal_entity_id}`;
    if (
      row.max_valid_until !== null &&
      row.max_valid_until.getTime() > threshold.getTime()
    ) {
      freshCompleteKeys.add(key);
      continue;
    }

    targetsByKey.set(key, {
      tenantId: row.tenant_id,
      legalEntityId: row.legal_entity_id,
      provider: options.provider,
      source: options.source,
      lastSnapshotAt: row.max_valid_until,
    });
  }

  if (options.vaultTargets && options.vaultTargets.length > 0) {
    for (const vt of options.vaultTargets) {
      if (vt.provider !== options.provider) {
        continue;
      }
      const key = `${vt.tenantId}:${vt.legalEntityId}`;
      if (freshCompleteKeys.has(key)) {
        continue;
      }
      const existing = targetsByKey.get(key);
      if (existing) {
        if (!existing.credentialId) {
          existing.credentialId = vt.id;
        }
      } else {
        targetsByKey.set(key, {
          tenantId: vt.tenantId,
          legalEntityId: vt.legalEntityId,
          provider: options.provider,
          source: options.source,
          credentialId: vt.id,
          lastSnapshotAt: null,
        });
      }
    }
  }

  return Array.from(targetsByKey.values()).sort((a, b) =>
    `${a.tenantId}:${a.legalEntityId}`.localeCompare(
      `${b.tenantId}:${b.legalEntityId}`,
    ),
  );
}
