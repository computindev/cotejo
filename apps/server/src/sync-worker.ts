import crypto from 'node:crypto';
import type pg from 'pg';
import {
  deriveCoverage,
  type CoverageProof,
  type DerivedCoverage,
  type ProviderReadiness,
  type SourceSnapshot,
} from '@cotejo/core';
import { withTenantTx, type TenantScope } from '@cotejo/db';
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
  }

  return {
    discoveredCount: targets.length,
    processedCount,
    skippedCount,
    outcomes,
  };
}

/**
 * Persists an append-only row into `sync_runs` under `app_runtime` + FORCE RLS.
 */
export async function recordSyncRunToDb(
  pool: pg.Pool,
  input: RecordSyncRunInput,
): Promise<{ id: string }> {
  const id = crypto.randomUUID();
  await withTenantTx(pool, input.scope, async (client) => {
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
  });
  return { id };
}

/**
 * Discovers stale `(tenant_id, legal_entity_id, source)` targets using the
 * least-privilege `dispatcher_role` pool (no financial payload access).
 */
export async function discoverStaleSnapshotsFromDb(
  dispatcherPool: pg.Pool,
  options: {
    now: Date;
    source: SyncSourceKind;
    provider: string;
    leadTimeMinutes?: number;
  },
): Promise<SyncTarget[]> {
  const leadMs = (options.leadTimeMinutes ?? 30) * 60 * 1000;
  const threshold = new Date(options.now.getTime() + leadMs);

  const res = await dispatcherPool.query<{
    tenant_id: string;
    legal_entity_id: string;
    max_valid_until: Date | null;
  }>(
    `SELECT tenant_id, legal_entity_id, MAX(valid_until) AS max_valid_until
       FROM source_snapshots
      WHERE source = $1
      GROUP BY tenant_id, legal_entity_id
     HAVING MAX(valid_until) IS NULL OR MAX(valid_until) <= $2
      ORDER BY tenant_id, legal_entity_id`,
    [options.source, threshold],
  );

  return res.rows.map((row) => ({
    tenantId: row.tenant_id,
    legalEntityId: row.legal_entity_id,
    provider: options.provider,
    source: options.source,
    lastSnapshotAt: row.max_valid_until,
  }));
}
