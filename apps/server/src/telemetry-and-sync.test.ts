import crypto from 'node:crypto';
import type pg from 'pg';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import type { CotejoTelemetryEvent, CoverageProof } from '@cotejo/core';
import { FINANCIAL_MUTATION_ROLES } from './app.js';
import {
  DEV_BETTER_AUTH_SECRET,
  DEV_DRAFT_SIGNING_SECRET,
  resolveServerRuntimeConfig,
} from './runtime-config.js';
import {
  emitTelemetryEvent,
  httpTelemetryMiddleware,
  sanitizeRouteTemplate,
} from './telemetry.js';
import {
  discoverStaleSnapshotsFromDb,
  runSyncDispatchCycle,
  type CommitSnapshotInput,
  type RecordSyncRunInput,
  type SyncPullResult,
  type SyncTarget,
} from './sync-worker.js';
import { classifyVaultError, VAULT_NARROW_ROLES } from './vault-routes.js';

describe('Zero-OTel Telemetry Hook (emitTelemetryEvent & httpTelemetryMiddleware)', () => {
  it('sanitizes route templates to strip query strings, tokens, and fragments', () => {
    expect(sanitizeRouteTemplate('/api/drafts/verify?token=SECRET_TOKEN_999')).toBe(
      '/api/drafts/verify',
    );
    expect(sanitizeRouteTemplate('/api/obligations/:id/audit?asOf=2026-12-26#sec')).toBe(
      '/api/obligations/:id/audit',
    );
    expect(sanitizeRouteTemplate('')).toBe('/unmatched');
    expect(sanitizeRouteTemplate(undefined)).toBe('/unmatched');
  });

  it('validates against CotejoTelemetryEventSchema, strips unexpected PII fields, and never leaks tokens', () => {
    const received: CotejoTelemetryEvent[] = [];

    const emitted = emitTelemetryEvent(
      (ev) => {
        received.push(ev);
      },
      {
        v: 1,
        at: '2026-12-26T18:00:00.000Z',
        durationMs: 12.5,
        type: 'http.request',
        route: '/api/drafts/verify?token=TOP_SECRET_HMAC_TOKEN',
        method: 'GET',
        status: 200,
        // Unexpected PII/secret fields that MUST be stripped:
        rut: '76.543.210-K',
        folio: '4002',
        amountClp: 22_900_000,
        tenantId: '11111111-1111-4111-8111-111111111111',
        token: 'TOP_SECRET_HMAC_TOKEN',
        errorMessage: 'should never appear',
      },
    );

    expect(emitted).toBe(true);
    expect(received).toHaveLength(1);
    const event = received[0]!;
    expect(event).toEqual({
      v: 1,
      at: '2026-12-26T18:00:00.000Z',
      durationMs: 12.5,
      type: 'http.request',
      route: '/api/drafts/verify',
      method: 'GET',
      status: 200,
    });
    expect(Object.keys(event).sort()).toEqual([
      'at',
      'durationMs',
      'method',
      'route',
      'status',
      'type',
      'v',
    ]);
    expect(JSON.stringify(event)).not.toContain('TOP_SECRET');
    expect(JSON.stringify(event)).not.toContain('76.543.210-K');
  });

  it('rejects malformed events silently without calling onEvent', () => {
    const spy = vi.fn();
    const emitted = emitTelemetryEvent(spy, {
      v: 1,
      at: 'not-a-timestamp',
      durationMs: -5,
      type: 'http.request',
      route: '/api/health',
      method: 'GET',
      status: 999,
    });
    expect(emitted).toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });

  it('safely swallows synchronous throws and async rejections from onEvent', async () => {
    const syncThrowSink = () => {
      throw new Error('sync sink explosion');
    };
    expect(() =>
      emitTelemetryEvent(syncThrowSink, {
        v: 1,
        at: '2026-12-26T18:00:00.000Z',
        durationMs: 1,
        type: 'credential.access',
        outcome: 'allowed',
        reasonCode: 'AUTHORIZED',
      }),
    ).not.toThrow();

    const asyncRejectSink = async () => {
      throw new Error('async sink rejection');
    };
    const emitted = emitTelemetryEvent(asyncRejectSink, {
      v: 1,
      at: '2026-12-26T18:00:00.000Z',
      durationMs: 2,
      type: 'credential.access',
      outcome: 'denied',
      reasonCode: 'HOST_NOT_ALLOWED',
    });
    expect(emitted).toBe(true);
    // Flush microtask queue to prove no unhandled rejection escapes
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

  it('Hono middleware emits route templates (/api/drafts/verify & /api/obligations/:id/audit) with zero token/UUID leakage and survives crashing sinks', async () => {
    const events: CotejoTelemetryEvent[] = [];
    const app = new Hono();
    app.use(
      '*',
      httpTelemetryMiddleware((ev) => {
        events.push(ev);
      }),
    );
    app.get('/api/drafts/verify', (c) => c.json({ valid: true }));
    app.get('/api/obligations/:id/audit', (c) => c.json({ ok: true }));

    const draftRes = await app.request(
      '/api/drafts/verify?token=SECRET_HMAC_DRAFT_TOKEN_DO_NOT_LEAK',
    );
    expect(draftRes.status).toBe(200);

    const oblId = crypto.randomUUID();
    const auditRes = await app.request(
      `/api/obligations/${oblId}/audit?asOf=2026-12-26T12:00:00.000Z`,
    );
    expect(auditRes.status).toBe(200);

    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      v: 1,
      type: 'http.request',
      route: '/api/drafts/verify',
      method: 'GET',
      status: 200,
    });
    expect(events[1]).toMatchObject({
      v: 1,
      type: 'http.request',
      route: '/api/obligations/:id/audit',
      method: 'GET',
      status: 200,
    });
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain('SECRET_HMAC_DRAFT_TOKEN');
    expect(serialized).not.toContain(oblId);
    expect(serialized).not.toContain('asOf=');

    // Crashing sync & async sinks MUST NOT break HTTP responses
    const syncBoomApp = new Hono();
    syncBoomApp.use(
      '*',
      httpTelemetryMiddleware(() => {
        throw new Error('boom sync');
      }),
    );
    syncBoomApp.get('/api/health', (c) => c.json({ ok: true }));
    expect((await syncBoomApp.request('/api/health')).status).toBe(200);

    const asyncBoomApp = new Hono();
    asyncBoomApp.use(
      '*',
      httpTelemetryMiddleware(async () => {
        throw new Error('boom async');
      }),
    );
    asyncBoomApp.get('/api/health', (c) => c.json({ ok: true }));
    expect((await asyncBoomApp.request('/api/health')).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
});

describe('SyncDispatcher (runSyncDispatchCycle)', () => {
  const tenantId = crypto.randomUUID();
  const legalEntityId = crypto.randomUUID();

  const completeProof: CoverageProof = {
    paginationExhausted: true,
    pagesFetched: 2,
    expectedCount: 5,
    receivedCount: 5,
    rejectedRowCount: 0,
    accountMatched: true,
    currencyMatched: true,
    windowMatched: true,
    windowStart: '2026-12-01T00:00:00.000Z',
    windowEnd: '2026-12-26T00:00:00.000Z',
  };

  it('HARD RULE: fixture_only adapter records ONLY into sync_runs and NEVER writes source_snapshots (even when proof derives complete)', async () => {
    const syncRuns: RecordSyncRunInput[] = [];
    const snapshots: CommitSnapshotInput[] = [];
    const events: CotejoTelemetryEvent[] = [];

    const target: SyncTarget = {
      tenantId,
      legalEntityId,
      provider: 'sii_rpetc_experimental',
      source: 'sii_rpetc',
    };

    const result = await runSyncDispatchCycle({
      discoverTargets: async () => [target],
      runPull: async (): Promise<SyncPullResult> => ({
        manifest: {
          provider: 'sii_rpetc_experimental',
          source: 'sii_rpetc',
          readiness: 'fixture_only',
        },
        proof: completeProof,
      }),
      recordSyncRun: async (input) => {
        syncRuns.push(input);
      },
      commitLiveSnapshot: async (input) => {
        snapshots.push(input);
      },
      onEvent: (ev) => {
        events.push(ev);
      },
      now: () => new Date('2026-12-26T19:00:00.000Z'),
    });

    expect(result.discoveredCount).toBe(1);
    expect(result.processedCount).toBe(1);
    expect(result.outcomes[0]).toMatchObject({
      provider: 'sii_rpetc_experimental',
      readiness: 'fixture_only',
      derived: { status: 'complete', reasonCode: 'COMPLETE_VERIFIED' },
      snapshotWritten: false,
      skippedByLock: false,
    });

    // sync_runs recorded, source_snapshots NEVER touched!
    expect(syncRuns).toHaveLength(1);
    expect(syncRuns[0]).toMatchObject({
      scope: { tenantId, legalEntityId },
      provider: 'sii_rpetc_experimental',
      readiness: 'fixture_only',
      derived: { status: 'complete', reasonCode: 'COMPLETE_VERIFIED' },
    });
    expect(snapshots).toHaveLength(0);

    // Redacted sync.run telemetry event emitted with zero tenant/entity/PII fields
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      v: 1,
      at: '2026-12-26T19:00:00.000Z',
      durationMs: 0,
      type: 'sync.run',
      provider: 'sii_rpetc_experimental',
      coverage: 'complete',
      reasonCode: 'COMPLETE_VERIFIED',
    });
    expect(JSON.stringify(events[0])).not.toContain(tenantId);
    expect(JSON.stringify(events[0])).not.toContain(legalEntityId);
  });

  it('derives honest partial/failed/complete coverage via deriveCoverage and commits live_verified snapshots', async () => {
    const syncRuns: RecordSyncRunInput[] = [];
    const snapshots: CommitSnapshotInput[] = [];
    const events: CotejoTelemetryEvent[] = [];

    const targets: SyncTarget[] = [
      {
        tenantId,
        legalEntityId,
        provider: 'banco_chile',
        source: 'bank_feed',
      },
      {
        tenantId,
        legalEntityId,
        provider: 'banco_chile_partial',
        source: 'bank_feed',
      },
      {
        tenantId,
        legalEntityId,
        provider: 'sii_portal_html',
        source: 'sii_rcv',
      },
    ];

    const proofsByProvider: Record<string, SyncPullResult> = {
      banco_chile: {
        manifest: {
          provider: 'banco_chile',
          source: 'bank_feed',
          readiness: 'live_verified',
        },
        proof: completeProof,
      },
      banco_chile_partial: {
        manifest: {
          provider: 'banco_chile_partial',
          source: 'bank_feed',
          readiness: 'live_verified',
        },
        proof: {
          ...completeProof,
          paginationExhausted: false,
        },
      },
      sii_portal_html: {
        manifest: {
          provider: 'sii_portal_html',
          source: 'sii_rcv',
          readiness: 'fixture_only',
        },
        proof: {
          ...completeProof,
          upstreamError: 'HTML_LOGIN_PAGE',
        },
      },
    };

    const result = await runSyncDispatchCycle({
      discoverTargets: async () => targets,
      runPull: async (t) => proofsByProvider[t.provider]!,
      recordSyncRun: async (input) => {
        syncRuns.push(input);
      },
      commitLiveSnapshot: async (input) => {
        snapshots.push(input);
      },
      onEvent: (ev) => {
        events.push(ev);
      },
      now: () => new Date('2026-12-26T20:00:00.000Z'),
    });

    expect(result.processedCount).toBe(3);
    expect(result.outcomes.map((o) => o.derived)).toEqual([
      { status: 'complete', reasonCode: 'COMPLETE_VERIFIED' },
      { status: 'partial', reasonCode: 'PAGINATION_INCOMPLETE' },
      { status: 'failed', reasonCode: 'HTML_LOGIN_PAGE' },
    ]);
    expect(syncRuns).toHaveLength(3);
    // Only the 2 live_verified adapters invoked commitLiveSnapshot; fixture_only did NOT!
    expect(snapshots).toHaveLength(2);
    expect(snapshots.map((s) => s.result.manifest.provider)).toEqual([
      'banco_chile',
      'banco_chile_partial',
    ]);
    expect(events.map((e) => (e.type === 'sync.run' ? `${e.provider}:${e.coverage}:${e.reasonCode}` : ''))).toEqual([
      'banco_chile:complete:COMPLETE_VERIFIED',
      'banco_chile_partial:partial:PAGINATION_INCOMPLETE',
      'sii_portal_html:failed:HTML_LOGIN_PAGE',
    ]);
  });

  it('fails closed on runPull throws and respects withTargetLock contention', async () => {
    const syncRuns: RecordSyncRunInput[] = [];
    const snapshots: CommitSnapshotInput[] = [];
    const events: CotejoTelemetryEvent[] = [];

    const targets: SyncTarget[] = [
      { tenantId, legalEntityId, provider: 'locked_target', source: 'bank_feed' },
      { tenantId, legalEntityId, provider: 'throwing_provider', source: 'bank_feed' },
    ];

    const result = await runSyncDispatchCycle({
      discoverTargets: async () => targets,
      withTargetLock: async (target, fn) => {
        if (target.provider === 'locked_target') {
          return { acquired: false };
        }
        return { acquired: true, value: await fn() };
      },
      runPull: async () => {
        throw new Error('ECONNRESET secret_token=abc123');
      },
      recordSyncRun: async (input) => {
        syncRuns.push(input);
      },
      commitLiveSnapshot: async (input) => {
        snapshots.push(input);
      },
      onEvent: (ev) => {
        events.push(ev);
      },
      now: () => new Date('2026-12-26T21:00:00.000Z'),
    });

    expect(result.discoveredCount).toBe(2);
    expect(result.skippedCount).toBe(1);
    expect(result.processedCount).toBe(1);
    expect(result.outcomes[0]?.skippedByLock).toBe(true);
    expect(result.outcomes[1]).toMatchObject({
      provider: 'throwing_provider',
      derived: { status: 'failed', reasonCode: 'TRANSPORT_ERROR' },
      snapshotWritten: false,
      skippedByLock: false,
    });
    expect(syncRuns).toHaveLength(1);
    expect(snapshots).toHaveLength(0);
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events[0])).not.toContain('secret_token');
    expect(JSON.stringify(events[0])).not.toContain('ECONNRESET');
  });

  it('isolates per-target recordSyncRun/commitLiveSnapshot errors so 1 failing target NEVER aborts remaining targets', async () => {
    const entity1 = crypto.randomUUID();
    const entity2 = crypto.randomUUID();
    const recordedEntities: string[] = [];
    const committedEntities: string[] = [];
    const events: CotejoTelemetryEvent[] = [];

    const result = await runSyncDispatchCycle({
      discoverTargets: async () => [
        { tenantId, legalEntityId: entity1, provider: 'banco_chile', source: 'bank_feed' },
        { tenantId, legalEntityId: entity2, provider: 'banco_chile', source: 'bank_feed' },
      ],
      runPull: async () => ({
        manifest: {
          provider: 'banco_chile',
          source: 'bank_feed',
          readiness: 'live_verified',
        },
        proof: completeProof,
      }),
      recordSyncRun: async (input) => {
        if (input.scope.legalEntityId === entity1) {
          throw new Error('simulated PG connection drop on entity 1');
        }
        recordedEntities.push(input.scope.legalEntityId);
      },
      commitLiveSnapshot: async (input) => {
        committedEntities.push(input.scope.legalEntityId);
      },
      onEvent: (ev) => {
        events.push(ev);
      },
      now: () => new Date('2026-12-26T22:00:00.000Z'),
    });

    expect(result.discoveredCount).toBe(2);
    expect(result.processedCount).toBe(2);
    expect(result.outcomes[0]).toMatchObject({
      legalEntityId: entity1,
      derived: { status: 'failed', reasonCode: 'TRANSPORT_ERROR' },
      snapshotWritten: false,
    });
    expect(result.outcomes[1]).toMatchObject({
      legalEntityId: entity2,
      derived: { status: 'complete', reasonCode: 'COMPLETE_VERIFIED' },
      snapshotWritten: true,
    });
    expect(recordedEntities).toEqual([entity2]);
    expect(committedEntities).toEqual([entity2]);
    expect(events).toHaveLength(2);
  });

  it('discoverStaleSnapshotsFromDb filters complete-only freshness and unions never-synced vaultTargets', async () => {
    const now = new Date('2026-12-26T22:00:00.000Z');
    const entityFresh = crypto.randomUUID();
    const entityPartialOnly = crypto.randomUUID();
    const entityNeverSynced = crypto.randomUUID();
    const credNeverSynced = crypto.randomUUID();

    const mockPool = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('FROM source_snapshots')) {
          expect(sql).toContain("status = 'complete'");
          return {
            rows: [
              {
                tenant_id: tenantId,
                legal_entity_id: entityFresh,
                max_valid_until: new Date('2026-12-27T10:00:00.000Z'),
              },
              {
                tenant_id: tenantId,
                legal_entity_id: entityPartialOnly,
                max_valid_until: null, // Only partial/failed snapshots exist -> MUST be retried!
              },
            ],
          };
        }
        return { rows: [] };
      }),
    } as unknown as pg.Pool;

    const targets = await discoverStaleSnapshotsFromDb(mockPool, {
      now,
      source: 'bank_feed',
      provider: 'banco_chile',
      verifyRole: false,
      vaultTargets: [
        {
          tenantId,
          legalEntityId: entityFresh,
          id: crypto.randomUUID(),
          provider: 'banco_chile',
        },
        {
          tenantId,
          legalEntityId: entityNeverSynced,
          id: credNeverSynced,
          provider: 'banco_chile',
        },
        {
          tenantId,
          legalEntityId: crypto.randomUUID(),
          id: crypto.randomUUID(),
          provider: 'other_provider',
        },
      ],
    });

    expect(targets.map((t) => t.legalEntityId).sort()).toEqual(
      [entityPartialOnly, entityNeverSynced].sort(),
    );
    const neverSynced = targets.find((t) => t.legalEntityId === entityNeverSynced);
    expect(neverSynced).toMatchObject({
      provider: 'banco_chile',
      source: 'bank_feed',
      credentialId: credNeverSynced,
      lastSnapshotAt: null,
    });
  });
});

describe('M8 Runtime Config, RBAC Role Alignment & Vault Error Mapping', () => {
  it('fails closed in NODE_ENV=production on unset/default secrets and excludes localhost origins', () => {
    expect(() =>
      resolveServerRuntimeConfig({
        NODE_ENV: 'production',
        WEB_BASE_URL: 'https://cotejo.example.com',
      }),
    ).toThrow(/PROD_SECRET_MISCONFIGURED/);

    expect(() =>
      resolveServerRuntimeConfig({
        NODE_ENV: 'production',
        BETTER_AUTH_SECRET: DEV_BETTER_AUTH_SECRET,
        DRAFT_SIGNING_SECRET: 'real-prod-draft-secret-0123456789abcdef',
      }),
    ).toThrow(/PROD_SECRET_MISCONFIGURED/);

    expect(() =>
      resolveServerRuntimeConfig({
        NODE_ENV: 'production',
        BETTER_AUTH_SECRET: 'real-prod-auth-secret-0123456789abcdef',
        DRAFT_SIGNING_SECRET: DEV_DRAFT_SIGNING_SECRET,
      }),
    ).toThrow(/PROD_SECRET_MISCONFIGURED/);

    expect(() =>
      resolveServerRuntimeConfig({
        NODE_ENV: 'production',
        BETTER_AUTH_SECRET: 'CHANGE_ME_MIN_32_CHARS_BETTER_AUTH_SECRET',
        DRAFT_SIGNING_SECRET: 'real-prod-draft-secret-0123456789abcdef',
      }),
    ).toThrow(/PROD_SECRET_MISCONFIGURED/);

    const prod = resolveServerRuntimeConfig({
      NODE_ENV: 'production',
      PORT: '4100',
      WEB_BASE_URL: 'https://cotejo.example.com/',
      BETTER_AUTH_URL: 'https://cotejo.example.com/',
      BETTER_AUTH_SECRET: 'real-prod-auth-secret-0123456789abcdef',
      DRAFT_SIGNING_SECRET: 'real-prod-draft-secret-0123456789abcdef',
    });
    expect(prod.allowedOrigins).toEqual(['https://cotejo.example.com']);
    expect(prod.allowedOrigins.some((o) => o.includes('localhost') || o.includes('127.0.0.1'))).toBe(
      false,
    );

    const dev = resolveServerRuntimeConfig({
      NODE_ENV: 'development',
      PORT: '4100',
      WEB_BASE_URL: 'http://localhost:5173',
    });
    expect(dev.allowedOrigins).toContain('http://localhost:4100');
    expect(dev.allowedOrigins).toContain('http://127.0.0.1:4100');
  });

  it('aligns RBAC roles with 002_auth_sessions.sql (no forbidden approver role) and maps PG17 vault trigger codes', () => {
    expect([...FINANCIAL_MUTATION_ROLES]).toEqual(['owner', 'admin', 'cfo', 'controller']);
    expect([...VAULT_NARROW_ROLES]).toEqual(['owner', 'admin', 'cfo', 'controller']);

    expect(classifyVaultError(new Error('VAULT_STALE_WIDEN_CAS: stale'))).toMatchObject({
      status: 409,
      error: 'VAULT_STALE_WIDEN_CAS',
    });
    expect(
      classifyVaultError(new Error('VAULT_LOCK_STALE_WIDEN_CONFIRM: base_seq mismatch')),
    ).toMatchObject({
      status: 409,
      error: 'VAULT_STALE_WIDEN_CAS',
    });
    expect(
      classifyVaultError(new Error('VAULT_INVALID_NARROW_POLICY: widening attempt')),
    ).toMatchObject({
      status: 400,
      error: 'VAULT_INVALID_NARROW_POLICY',
    });
    expect(
      classifyVaultError(new Error('VAULT_LOCK_NARROW_VIOLATION: hosts not a subset')),
    ).toMatchObject({
      status: 400,
      error: 'VAULT_INVALID_NARROW_POLICY',
    });
    expect(
      classifyVaultError(new Error('VAULT_CREDENTIAL_REVOKED: terminal')),
    ).toMatchObject({
      status: 409,
      error: 'VAULT_CREDENTIAL_REVOKED',
    });
    expect(
      classifyVaultError(new Error('VAULT_LOCK_SEQ_MISMATCH: expected seq 2, got 3')),
    ).toMatchObject({
      status: 409,
      error: 'VAULT_CONFLICT',
    });
  });
});
