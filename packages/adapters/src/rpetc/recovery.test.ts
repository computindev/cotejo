import { execFile } from 'node:child_process';
import fs, { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  RPETC_DEFAULT_FORMAT_VERSION,
  RPETC_TASK_LIST_EXTRA_SCOPE,
  RpetcDebtorCessionRecordSchema,
  assertCheckpointHasNoSecrets,
  computeIntentKey,
  createFileRpetcRecoveryStore,
  createIdempotentEvidenceAcceptor,
  createInMemoryRpetcRecoveryStore,
  createRpetcAsyncRecoveryRunner,
  createRpetcDebtorSimulator,
  createSimulatedRpetcAsyncPort,
  explainIntentState,
  type RpetcAccessContext,
  type RpetcAsyncIntentInput,
  type RpetcAsyncTransportPort,
  type RpetcDebtorCessionRecord,
  type RpetcEvidenceAcceptor,
  type RpetcRecoveryHookStage,
  type RpetcTaskListPermissionGrant,
} from './index.js';

const SYNTHETIC_CERT_HASH =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function createFakeClock(initialIso = '2026-12-01T12:00:00.000Z') {
  let currentMs = Date.parse(initialIso);
  return {
    now: () => new Date(currentMs),
    advanceMs: (ms: number) => {
      currentMs += ms;
    },
    advanceSeconds: (seconds: number) => {
      currentMs += seconds * 1000;
    },
    setIso: (iso: string) => {
      currentMs = Date.parse(iso);
    },
  };
}

function makeAccess(overrides: Partial<RpetcAccessContext> = {}): RpetcAccessContext {
  return {
    certificateActor: {
      actorRut: '11111111-1',
      certificateSerialHash: SYNTHETIC_CERT_HASH,
      certificateEnvironment: 'certification',
    },
    debtorEntity: {
      legalEntityId: 'entity-debtor-01',
      debtorRut: '76000001-9',
    },
    representation: {
      kind: 'authorized_user',
      verificationStatus: 'verified_official',
      verifiedAt: '2026-11-01T00:00:00.000Z',
      evidenceRef: 'sii-auth-evidence-001',
      revocationChannel: 'sii_portal_authorized_users',
    },
    permission: {
      grantId: 'grant-rpetc-001',
      environment: 'certification',
      debtorRut: '76000001-9',
      actorRut: '11111111-1',
      scopes: [
        'rpetc:debtor:report:create',
        'rpetc:debtor:report:status',
        'rpetc:debtor:report:download',
      ],
      status: 'active',
      grantedAt: '2026-11-01T00:00:00.000Z',
      validUntil: '2026-12-31T23:59:59.000Z',
      revokedAt: null,
    },
    executionMode: 'offline_simulator',
    ...overrides,
  };
}

function makeTaskListGrant(
  overrides: Partial<RpetcTaskListPermissionGrant> = {},
): RpetcTaskListPermissionGrant {
  return {
    grantId: 'grant-rpetc-list-001',
    environment: 'certification',
    debtorRut: '76000001-9',
    actorRut: '11111111-1',
    scope: RPETC_TASK_LIST_EXTRA_SCOPE,
    status: 'active',
    grantedAt: '2026-11-01T00:00:00.000Z',
    validUntil: '2026-12-31T23:59:59.000Z',
    revokedAt: null,
    ...overrides,
  };
}

function makeIntent(overrides: Partial<RpetcAsyncIntentInput> = {}): RpetcAsyncIntentInput {
  return {
    actorRut: '11.111.111-1',
    debtorRut: '76.000.001-9',
    authorizationGrantId: 'grant-rpetc-001',
    environment: 'certification',
    periodFrom: '2026-11-01',
    periodTo: '2026-11-30',
    formatVersion: RPETC_DEFAULT_FORMAT_VERSION,
    cycleId: 'cycle-2026-12-01-a',
    ...overrides,
  };
}

function makeSyntheticCession(): RpetcDebtorCessionRecord {
  return RpetcDebtorCessionRecordSchema.parse({
    issuerRut: '76000002-7',
    debtorRut: '76000001-9',
    documentType: 'dte_33',
    folio: '004002',
    amountClp: 1_250_000,
    cedentRut: '76000002-7',
    cessionaireRut: '76000003-5',
    cessionaireName: 'Factoring Sintético S.A.',
    dteIssuedOn: '2026-11-10',
    cessionExecutedAt: '2026-11-14T15:30:00.000Z',
    inscribedAt: '2026-11-14T16:05:12.000Z',
    inscriptionStatus: 'inscribed',
  });
}

function makeRecordingAcceptor() {
  const acceptedCalls: Array<{
    acceptanceIdempotencyKey: string;
    intentKey: string;
    taskId: string | null;
    recordCount: number;
    coverageStatus: string;
    receiptId: string;
  }> = [];
  const acceptor = createIdempotentEvidenceAcceptor({
    accept({ acceptanceIdempotencyKey, checkpoint, coverage }) {
      const receiptId = `receipt-${checkpoint.taskId ?? 'none'}-${acceptedCalls.length + 1}`;
      acceptedCalls.push({
        acceptanceIdempotencyKey,
        intentKey: checkpoint.intentKey,
        taskId: checkpoint.taskId,
        recordCount: coverage.recordCount,
        coverageStatus: coverage.coverageStatus,
        receiptId,
      });
      return {
        accepted: true,
        receiptId,
      };
    },
  });
  return { acceptor, acceptedCalls };
}

function makeTempStorePath(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'cotejo-rpetc-recovery-'));
  tempDirs.push(dir);
  return path.join(dir, 'recovery-checkpoints.json');
}

// ---------------------------------------------------------------------------
// 1. Static offline & determinism boundaries
// ---------------------------------------------------------------------------

describe('RPETC async recovery boundaries (zero real network, zero wall clock, zero persisted tokens)', () => {
  it('contains zero network imports, zero fetch calls, and zero wall-clock reads in recovery.ts', () => {
    const source = readFileSync(fileURLToPath(new URL('./recovery.ts', import.meta.url)), 'utf8');
    expect(source).not.toMatch(/\bfrom\s+['"](?:node:)?(?:http|https|http2|net|tls|dns|dgram)['"]/);
    expect(source).not.toMatch(/\bfetch\s*\(/);
    expect(source).not.toMatch(/\bDate\.now\s*\(/);
    expect(source).not.toMatch(/\bnew\s+Date\s*\(\s*\)/);
  });

  it('rejects any secret/token property on checkpoints via assertCheckpointHasNoSecrets', () => {
    expect(() => assertCheckpointHasNoSecrets({ downloadToken: 'abc123' })).toThrow(
      /Forbidden secret\/token field/,
    );
    expect(() => assertCheckpointHasNoSecrets({ nested: { bearerToken: 'xyz' } })).toThrow(
      /Forbidden secret\/token field/,
    );
    expect(() =>
      assertCheckpointHasNoSecrets({ authorizationGrantId: 'grant-rpetc-001' }),
    ).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// 2. Reservation uniqueness, new_refresh vs resume, and 4 separated stages
// ---------------------------------------------------------------------------

describe('RPETC async recovery reservation, stage separation and zero token persistence', () => {
  it('persists unique reservation by full 8-tuple before create, distinguishes new_refresh from resume, keeps Creada/En proceso+OK pending, and never persists downloadToken', () => {
    const clock = createFakeClock();
    const storePath = makeTempStorePath();
    const store = createFileRpetcRecoveryStore(storePath);
    const cession = makeSyntheticCession();
    const simulator = createRpetcDebtorSimulator({
      environment: 'certification',
      clock: clock.now,
      defaultScript: {
        queuedPolls: 1,
        processingPolls: 1,
        terminalState: 'ready',
        records: [cession],
      },
    });
    const port = createSimulatedRpetcAsyncPort(simulator, { clock: clock.now });
    const runner = createRpetcAsyncRecoveryRunner({
      store,
      port,
      clock: clock.now,
      workerId: 'worker-alpha',
    });
    const access = makeAccess();

    // Normalized RUT equivalence: formatted and canonical RUT produce the exact same intentKey.
    const k1 = computeIntentKey(makeIntent({ debtorRut: '76.000.001-9', actorRut: '11.111.111-1' }));
    const k2 = computeIntentKey(makeIntent({ debtorRut: '76000001-9', actorRut: '11111111-1' }));
    expect(k1.intentKey).toBe(k2.intentKey);
    expect(k1.idempotencyKey).toBe(k2.idempotencyKey);

    // Different cycleId creates a distinct reservation key.
    const kNextCycle = computeIntentKey(makeIntent({ cycleId: 'cycle-2026-12-01-b' }));
    expect(kNextCycle.intentKey).not.toBe(k1.intentKey);

    // Stage 1A: reserve BEFORE create transport call.
    const reserve = runner.reserveNewRefresh(access, makeIntent());
    expect(reserve.ok).toBe(true);
    expect(reserve.checkpoint?.state).toBe('reserved');
    expect(port.metrics.createCalls).toBe(0);
    expect(simulator.getInternalTaskCount()).toBe(0);

    // Repeating new_refresh for the same tuple must fail with INTENT_ALREADY_EXISTS.
    const dupRefresh = runner.reserveNewRefresh(access, makeIntent());
    expect(dupRefresh.ok).toBe(false);
    expect(dupRefresh.code).toBe('INTENT_ALREADY_EXISTS');
    expect(port.metrics.createCalls).toBe(0);

    // Stage 1B: dispatch create (strictly 1 call, zero automatic retries).
    const created = runner.dispatchCreateTask(access, k1.intentKey, 'new_refresh');
    expect(created.ok).toBe(true);
    expect(created.checkpoint?.state).toBe('pending_status');
    expect(created.checkpoint?.taskId).toBeTruthy();
    expect(port.metrics.createCalls).toBe(1);
    expect(simulator.getInternalTaskCount()).toBe(1);

    // Calling dispatchCreateTask again on an already-created intent never creates a second task.
    const repeatCreate = runner.dispatchCreateTask(access, k1.intentKey, 'resume');
    expect(repeatCreate.ok).toBe(false);
    expect(repeatCreate.code).toBe('TASK_ALREADY_CREATED_RESUME_STATUS');
    expect(port.metrics.createCalls).toBe(1);

    // Stage 2: poll #1 -> CREADA + OK MUST remain pending_status (never complete!).
    const poll1 = runner.pollTaskStatus(access, k1.intentKey);
    expect(poll1.ok).toBe(true);
    expect(poll1.code).toBe('STILL_PENDING_QUEUED');
    expect(poll1.data?.upstreamLabel).toBe('CREADA');
    expect(poll1.checkpoint?.state).toBe('pending_status');
    expect(poll1.explanation?.coverageStatus).toBe('missing');

    // Polling before bounded backoff elapses is blocked locally without hitting upstream.
    const tooEarly = runner.pollTaskStatus(access, k1.intentKey);
    expect(tooEarly.ok).toBe(false);
    expect(tooEarly.code).toBe('WAITING_BACKOFF');
    expect(port.metrics.statusCalls).toBe(1);

    // Advance fake clock past backoff -> poll #2 -> EN_PROCESO + OK MUST remain pending_status.
    clock.advanceSeconds(10);
    const poll2 = runner.pollTaskStatus(access, k1.intentKey);
    expect(poll2.ok).toBe(true);
    expect(poll2.code).toBe('STILL_PENDING_PROCESSING');
    expect(poll2.data?.upstreamLabel).toBe('EN_PROCESO');
    expect(poll2.checkpoint?.state).toBe('pending_status');

    // Advance fake clock -> poll #3 -> TERMINADO + OK + coherent metadata -> ready_to_download.
    clock.advanceSeconds(15);
    const poll3 = runner.pollTaskStatus(access, k1.intentKey);
    expect(poll3.ok).toBe(true);
    expect(poll3.code).toBe('READY_TO_DOWNLOAD');
    expect(poll3.checkpoint?.state).toBe('ready_to_download');
    const ephemeralToken = poll3.data?.ephemeralDownloadToken;
    expect(ephemeralToken).toBeTruthy();

    // HARD INVARIANT: ephemeral download token NEVER appears in persisted checkpoint on disk!
    const rawDiskSnapshot = store.dumpSerializedSnapshot();
    expect(rawDiskSnapshot).not.toContain(ephemeralToken!);
    expect(rawDiskSnapshot).not.toContain('downloadToken');

    // Stage 3: download (separated from status and acceptance).
    const downloaded = runner.downloadTaskReport(access, k1.intentKey, ephemeralToken);
    expect(downloaded.ok).toBe(true);
    expect(downloaded.code).toBe('DOWNLOADED_PENDING_ACCEPTANCE');
    expect(downloaded.checkpoint?.state).toBe('downloaded_pending_acceptance');
    expect(downloaded.explanation?.coverageStatus).toBe('missing');
    expect(downloaded.data?.report?.records).toHaveLength(1);
    expect(store.dumpSerializedSnapshot()).not.toContain(ephemeralToken!);

    // Stage 4: evidence acceptance (separated from download).
    const { acceptor, acceptedCalls } = makeRecordingAcceptor();
    const accepted = runner.acceptTaskEvidence(access, k1.intentKey, {
      report: downloaded.data?.report ?? null,
      acceptor,
    });
    expect(accepted.ok).toBe(true);
    expect(accepted.code).toBe('EVIDENCE_ACCEPTED');
    expect(accepted.checkpoint?.state).toBe('accepted');
    expect(accepted.explanation?.coverageStatus).toBe('complete');
    expect(acceptedCalls).toHaveLength(1);
    expect(port.metrics.createCalls).toBe(1);
    expect(simulator.getInternalTaskCount()).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 3. Crash / interruption BEFORE and AFTER EVERY transition + restart from disk
// ---------------------------------------------------------------------------

describe('RPETC async recovery crash-before-and-after every transition with fake clock and disk restart', () => {
  const crashStages: readonly RpetcRecoveryHookStage[] = [
    'before_reserve',
    'after_reserve',
    'before_create_in_flight',
    'after_create_in_flight',
    'before_create_transport',
    'after_create_transport',
    'after_create_persisted',
    'before_status_transport',
    'after_status_transport',
    'after_status_persisted',
    'before_download_transport',
    'after_download_transport',
    'after_download_persisted',
    'before_accept_evidence',
    'after_accept_evidence',
    'after_accept_persisted',
  ];

  for (const crashStage of crashStages) {
    it(`recovers cleanly after simulated crash at "${crashStage}" without ever creating >1 task`, () => {
      const clock = createFakeClock();
      const storePath = makeTempStorePath();
      const cession = makeSyntheticCession();
      const simulator = createRpetcDebtorSimulator({
        environment: 'certification',
        clock: clock.now,
        defaultScript: {
          queuedPolls: 0,
          processingPolls: 0,
          terminalState: 'ready',
          records: [cession],
        },
      });
      const port = createSimulatedRpetcAsyncPort(simulator, { clock: clock.now });
      const access = makeAccess();
      const listGrant = makeTaskListGrant();
      const intentInput = makeIntent({ cycleId: `crash-${crashStage}` });
      const { intentKey } = computeIntentKey(intentInput);
      const { acceptor } = makeRecordingAcceptor();

      // Process 1: crashes deterministically at the exact hook stage.
      let crashed = false;
      const store1 = createFileRpetcRecoveryStore(storePath);
      const worker1 = createRpetcAsyncRecoveryRunner({
        store: store1,
        port,
        clock: clock.now,
        workerId: 'worker-crashed',
        hooks: {
          onPoint(stage) {
            if (stage === crashStage && !crashed) {
              crashed = true;
              throw new Error(`SIMULATED_CRASH:${stage}`);
            }
          },
        },
      });

      let cachedReport = null as ReturnType<typeof worker1.downloadTaskReport>['data'] extends
        | { readonly report?: infer R }
        | undefined
        ? R | null
        : null;

      try {
        const r = worker1.reserveNewRefresh(access, intentInput);
        expect(r.ok).toBe(true);
        const c = worker1.dispatchCreateTask(access, intentKey, 'new_refresh');
        expect(c.ok).toBe(true);
        const s = worker1.pollTaskStatus(access, intentKey);
        expect(s.ok).toBe(true);
        const d = worker1.downloadTaskReport(access, intentKey, s.data?.ephemeralDownloadToken);
        expect(d.ok).toBe(true);
        cachedReport = d.data?.report ?? null;
        const a = worker1.acceptTaskEvidence(access, intentKey, { report: cachedReport, acceptor });
        expect(a.ok).toBe(true);
      } catch (err) {
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toBe(`SIMULATED_CRASH:${crashStage}`);
      }
      expect(crashed).toBe(true);

      // Simulate restart with a NEW store instance reading the same file on disk and a NEW worker
      // after lease TTL expires on the fake clock.
      clock.advanceSeconds(35);
      const store2 = createFileRpetcRecoveryStore(storePath);
      const worker2 = createRpetcAsyncRecoveryRunner({
        store: store2,
        port,
        clock: clock.now,
        workerId: 'worker-recovered',
      });

      const persisted = store2.get(intentKey);

      // Verify offline explanation works before doing anything.
      if (persisted) {
        const offline = explainIntentState(persisted, clock.now());
        expect(offline.intentKey).toBe(intentKey);
        if (persisted.state !== 'accepted') {
          expect(offline.coverageStatus).toBe('missing');
        }
      }

      if (!persisted) {
        // Crashed before_reserve: reserve & run from scratch.
        expect(crashStage).toBe('before_reserve');
        expect(worker2.reserveNewRefresh(access, intentInput).ok).toBe(true);
      }

      const stateAfterCrash = store2.get(intentKey)!.state;

      // Crashes after_create_in_flight / before_create_transport / after_create_transport leave
      // state = create_in_flight, which MUST fail-closed to ambiguous_create (NEVER repeat create!).
      if (stateAfterCrash === 'create_in_flight') {
        const attemptResumeCreate = worker2.dispatchCreateTask(access, intentKey, 'resume');
        expect(attemptResumeCreate.ok).toBe(false);
        expect(attemptResumeCreate.code).toBe('AMBIGUOUS_CREATE_STOPPED');
        expect(attemptResumeCreate.checkpoint?.state).toBe('ambiguous_create');

        if (crashStage === 'after_create_transport') {
          // Server actually created the task before we crashed: reconcile via explicit list permission!
          const rec = worker2.reconcileAmbiguousIntent(access, intentKey, {
            taskListGrant: listGrant,
          });
          expect(rec.ok).toBe(true);
          expect(rec.checkpoint?.state).toBe('pending_status');
        } else {
          // Crashed before transport ran: listing returns 0 matches -> MUST STOP, never repeat!
          const rec = worker2.reconcileAmbiguousIntent(access, intentKey, {
            taskListGrant: listGrant,
          });
          expect(rec.ok).toBe(false);
          expect(rec.code).toBe('NO_UNEQUIVOCAL_MATCH_STOPPED');
          expect(port.metrics.createCalls).toBe(0);
          expect(simulator.getInternalTaskCount()).toBe(0);
          return;
        }
      } else if (stateAfterCrash === 'reserved') {
        expect(worker2.dispatchCreateTask(access, intentKey, 'resume').ok).toBe(true);
      }

      // Continue from whatever stage was persisted after crash.
      let cp = store2.get(intentKey)!;
      let ephemeralToken: string | undefined;

      if (cp.state === 'pending_status') {
        const poll = worker2.pollTaskStatus(access, intentKey);
        expect(poll.ok).toBe(true);
        ephemeralToken = poll.data?.ephemeralDownloadToken;
        cp = store2.get(intentKey)!;
      }

      if (cp.state === 'ready_to_download') {
        if (!ephemeralToken) {
          // Restart lost the in-memory ephemeral token (never persisted): confirm download refuses
          // without token, then re-poll by same idTarea to re-obtain fresh ephemeral token.
          const noTok = worker2.downloadTaskReport(access, intentKey, null);
          expect(noTok.ok).toBe(false);
          expect(noTok.code).toBe('EPHEMERAL_TOKEN_REQUIRED');
          const rePoll = worker2.pollTaskStatus(access, intentKey);
          expect(rePoll.ok).toBe(true);
          ephemeralToken = rePoll.data?.ephemeralDownloadToken;
        }
        const dl = worker2.downloadTaskReport(access, intentKey, ephemeralToken);
        expect(dl.ok).toBe(true);
        cachedReport = dl.data?.report ?? null;
        cp = store2.get(intentKey)!;
      }

      if (cp.state === 'downloaded_pending_acceptance') {
        if (!cachedReport) {
          // Process crashed right after persisting downloaded_pending_acceptance before returning
          // the in-memory report: recover by re-acquiring ephemeral token & re-downloading the
          // same taskId (verifying SHA-256 matches persisted downloadedPayloadSha256).
          const rePoll = worker2.pollTaskStatus(access, intentKey);
          expect(rePoll.ok).toBe(true);
          const reDl = worker2.downloadTaskReport(
            access,
            intentKey,
            rePoll.data?.ephemeralDownloadToken,
          );
          expect(reDl.ok).toBe(true);
          cachedReport = reDl.data?.report ?? null;
        }
        expect(cachedReport).not.toBeNull();
        const acc = worker2.acceptTaskEvidence(access, intentKey, {
          report: cachedReport,
          acceptor,
        });
        expect(acc.ok).toBe(true);
        cp = store2.get(intentKey)!;
      }

      expect(cp.state).toBe('accepted');
      expect(port.metrics.createCalls).toBe(1);
      expect(simulator.getInternalTaskCount()).toBe(1);
    });
  }
});

// ---------------------------------------------------------------------------
// 4. Double-worker concurrency, ambiguous lost responses & explicit list permission
// ---------------------------------------------------------------------------

describe('RPETC async recovery double-worker concurrency and ambiguous reconciliation', () => {
  it('prevents two workers from duplicating reservation or create under contention and honors lease TTL', () => {
    const clock = createFakeClock();
    const store = createInMemoryRpetcRecoveryStore();
    const simulator = createRpetcDebtorSimulator({
      environment: 'certification',
      clock: clock.now,
    });
    const port = createSimulatedRpetcAsyncPort(simulator, { clock: clock.now });
    const access = makeAccess();
    const intent = makeIntent({ cycleId: 'double-worker-01' });
    const { intentKey } = computeIntentKey(intent);

    const workerA = createRpetcAsyncRecoveryRunner({
      store,
      port,
      clock: clock.now,
      workerId: 'worker-A',
      policy: { leaseTtlMs: 20_000 },
    });
    const workerB = createRpetcAsyncRecoveryRunner({
      store,
      port,
      clock: clock.now,
      workerId: 'worker-B',
      policy: { leaseTtlMs: 20_000 },
    });

    // Both workers attempt new_refresh for the exact same intent.
    const rA = workerA.reserveNewRefresh(access, intent);
    const rB = workerB.reserveNewRefresh(access, intent);
    expect(rA.ok).toBe(true);
    expect(rB.ok).toBe(false);
    expect(rB.code).toBe('INTENT_ALREADY_EXISTS');

    // Simulate Worker A crashing mid-dispatch while holding active lease before create transport!
    const crashingWorkerA = createRpetcAsyncRecoveryRunner({
      store,
      port,
      clock: clock.now,
      workerId: 'worker-A',
      policy: { leaseTtlMs: 20_000 },
      hooks: {
        onPoint(stage) {
          if (stage === 'before_create_in_flight') {
            throw new Error('WORKER_A_STALLED');
          }
        },
      },
    });
    expect(() => crashingWorkerA.dispatchCreateTask(access, intentKey, 'new_refresh')).toThrow(
      'WORKER_A_STALLED',
    );
    expect(port.metrics.createCalls).toBe(0);

    // While Worker A's lease is still active (t+5s < 20s), Worker B MUST be blocked.
    clock.advanceSeconds(5);
    const blockedB = workerB.dispatchCreateTask(access, intentKey, 'resume');
    expect(blockedB.ok).toBe(false);
    expect(blockedB.code).toBe('WORKER_LEASE_HELD');
    expect(port.metrics.createCalls).toBe(0);

    // Once lease expires (t+25s > 20s), Worker B safely acquires lease and creates strictly 1 task.
    clock.advanceSeconds(20);
    const createdB = workerB.dispatchCreateTask(access, intentKey, 'resume');
    expect(createdB.ok).toBe(true);
    expect(createdB.checkpoint?.state).toBe('pending_status');
    expect(port.metrics.createCalls).toBe(1);
    expect(simulator.getInternalTaskCount()).toBe(1);
  });

  it('never repeats an ambiguous create, requires explicit additional rpetc:debtor:report:list permission, and halts on 0 or >1 candidates', () => {
    const clock = createFakeClock();
    const store = createInMemoryRpetcRecoveryStore();
    const simulator = createRpetcDebtorSimulator({
      environment: 'certification',
      clock: clock.now,
      defaultScript: { queuedPolls: 0, processingPolls: 0, terminalState: 'empty' },
    });
    const port = createSimulatedRpetcAsyncPort(simulator, {
      clock: clock.now,
      faults: { loseCreateAfterRealTask: true },
    });
    const runner = createRpetcAsyncRecoveryRunner({
      store,
      port,
      clock: clock.now,
      workerId: 'worker-ambig',
    });
    const access = makeAccess();
    const intent = makeIntent({ cycleId: 'ambig-lost-create-01' });
    const { intentKey, idempotencyKey } = computeIntentKey(intent);

    // Smuggling list scope into core permission scopes is rejected by contract gate!
    const badAccess = makeAccess({
      permission: {
        ...access.permission,
        scopes: [...access.permission.scopes, RPETC_TASK_LIST_EXTRA_SCOPE],
      },
    });
    const badReserve = runner.reserveNewRefresh(badAccess, intent);
    expect(badReserve.ok).toBe(false);
    expect(badReserve.code).toBe('ACCESS_DENIED:FORBIDDEN_SCOPE');

    // Reserve and dispatch -> response is lost after upstream accepted task creation.
    expect(runner.reserveNewRefresh(access, intent).ok).toBe(true);
    const createRes = runner.dispatchCreateTask(access, intentKey, 'new_refresh');
    expect(createRes.ok).toBe(false);
    expect(createRes.code).toBe('AMBIGUOUS_CREATE_STOPPED');
    expect(createRes.checkpoint?.state).toBe('ambiguous_create');
    expect(createRes.checkpoint?.taskMayExist).toBe(true);
    expect(port.metrics.createCalls).toBe(1);
    expect(simulator.getInternalTaskCount()).toBe(1);

    // Attempting to repeat create on an ambiguous intent is strictly forbidden!
    const repeat1 = runner.dispatchCreateTask(access, intentKey, 'resume');
    const repeat2 = runner.dispatchCreateTask(access, intentKey, 'new_refresh');
    expect(repeat1.ok).toBe(false);
    expect(repeat1.code).toBe('AMBIGUOUS_CREATE_STOPPED');
    expect(repeat2.ok).toBe(false);
    expect(repeat2.code).toBe('AMBIGUOUS_CREATE_STOPPED');
    expect(port.metrics.createCalls).toBe(1);

    // Reconciling WITHOUT explicit additional list permission MUST fail without calling listDebtorTasks.
    const noPerm = runner.reconcileAmbiguousIntent(access, intentKey);
    expect(noPerm.ok).toBe(false);
    expect(noPerm.code).toBe('LIST_PERMISSION_MISSING');
    expect(port.metrics.listCalls).toBe(0);

    // Revoked, expired, or wrong-actor list grant MUST also be rejected before calling upstream.
    const revokedGrant = makeTaskListGrant({
      status: 'revoked',
      revokedAt: '2026-12-01T11:00:00.000Z',
    });
    expect(
      runner.reconcileAmbiguousIntent(access, intentKey, { taskListGrant: revokedGrant }).code,
    ).toBe('LIST_PERMISSION_REVOKED');

    const expiredGrant = makeTaskListGrant({ validUntil: '2026-12-01T11:59:59.000Z' });
    expect(
      runner.reconcileAmbiguousIntent(access, intentKey, { taskListGrant: expiredGrant }).code,
    ).toBe('LIST_PERMISSION_EXPIRED');

    const wrongActorGrant = makeTaskListGrant({ actorRut: '22222222-2' });
    expect(
      runner.reconcileAmbiguousIntent(access, intentKey, { taskListGrant: wrongActorGrant }).code,
    ).toBe('LIST_PERMISSION_ACTOR_MISMATCH');
    expect(port.metrics.listCalls).toBe(0);

    // Valid explicit additional list permission reconciles the unique task and completes cleanly!
    const validListGrant = makeTaskListGrant();
    const reconciled = runner.reconcileAmbiguousIntent(access, intentKey, {
      taskListGrant: validListGrant,
    });
    expect(reconciled.ok).toBe(true);
    expect(reconciled.code).toBe('RECONCILED_BY_TASK_LIST');
    expect(reconciled.checkpoint?.state).toBe('pending_status');
    expect(reconciled.checkpoint?.taskId).toBeTruthy();
    expect(port.metrics.listCalls).toBe(1);
    expect(port.metrics.createCalls).toBe(1);

    // Finish polling confirmed-empty task and accept evidence with strictly 1 task ever created.
    const poll = runner.pollTaskStatus(access, intentKey);
    expect(poll.ok).toBe(true);
    expect(poll.code).toBe('READY_TO_ACCEPT_EMPTY');
    const { acceptor } = makeRecordingAcceptor();
    const acc = runner.acceptTaskEvidence(access, intentKey, { report: null, acceptor });
    expect(acc.ok).toBe(true);
    expect(acc.explanation?.coverageStatus).toBe('complete');
    expect(port.metrics.createCalls).toBe(1);
    expect(simulator.getInternalTaskCount()).toBe(1);

    // Multiple candidate tasks with same idempotencyKey MUST stop (never guess!).
    const ambigStore = createInMemoryRpetcRecoveryStore();
    const ambigSim = createRpetcDebtorSimulator({ environment: 'certification', clock: clock.now });
    const ambigPort = createSimulatedRpetcAsyncPort(ambigSim, {
      clock: clock.now,
      faults: {
        loseCreateAfterRealTask: true,
        extraListedTasks: [
          {
            taskId: 'rpetc-duplicate-candidate-9999',
            idempotencyKey,
            environment: 'certification',
            debtorRut: '76000001-9',
            actorRut: '11111111-1',
            periodFrom: '2026-11-01',
            periodTo: '2026-11-30',
            taskCreatedAt: clock.now().toISOString(),
            expiresAt: new Date(clock.now().getTime() + 600_000).toISOString(),
            statusLabel: 'CREADA',
          },
        ],
      },
    });
    const ambigRunner = createRpetcAsyncRecoveryRunner({
      store: ambigStore,
      port: ambigPort,
      clock: clock.now,
      workerId: 'worker-multi',
    });
    expect(ambigRunner.reserveNewRefresh(access, intent).ok).toBe(true);
    expect(ambigRunner.dispatchCreateTask(access, intentKey, 'new_refresh').code).toBe(
      'AMBIGUOUS_CREATE_STOPPED',
    );
    const multiRec = ambigRunner.reconcileAmbiguousIntent(access, intentKey, {
      taskListGrant: validListGrant,
    });
    expect(multiRec.ok).toBe(false);
    expect(multiRec.code).toBe('MULTIPLE_CANDIDATE_TASKS_STOPPED');
    expect(ambigStore.get(intentKey)?.state).toBe('ambiguous_create');
    expect(ambigPort.metrics.createCalls).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 5. 429 rate limits, 404 never-empty, expiry, revocation, actor mismatch, limits & cancellation
// ---------------------------------------------------------------------------

describe('RPETC async recovery 429, 404, expiry, revocation, actor isolation, limits and cancellation', () => {
  it('handles HTTP 429 on create, status, and download with bounded backoff and zero automatic transport retries', () => {
    const clock = createFakeClock();
    const store = createInMemoryRpetcRecoveryStore();
    const simulator = createRpetcDebtorSimulator({
      environment: 'certification',
      clock: clock.now,
      defaultScript: {
        queuedPolls: 0,
        processingPolls: 0,
        terminalState: 'ready',
        records: [makeSyntheticCession()],
      },
    });
    const port = createSimulatedRpetcAsyncPort(simulator, {
      clock: clock.now,
      faults: {
        rateLimitCreateRemaining: 1,
        rateLimitStatusRemaining: 1,
        rateLimitDownloadRemaining: 1,
        rateLimitRetryAfterSeconds: 12,
      },
    });
    const runner = createRpetcAsyncRecoveryRunner({
      store,
      port,
      clock: clock.now,
      workerId: 'worker-429',
      policy: { initialDelayMs: 5_000, maxDelayMs: 30_000, maxRateLimitHits: 5 },
    });
    const access = makeAccess();
    const intent = makeIntent({ cycleId: 'rate-limit-429' });
    const { intentKey } = computeIntentKey(intent);

    expect(runner.reserveNewRefresh(access, intent).ok).toBe(true);

    // Create hits 429 before creation (`taskMayExist: false`) -> bounded backoff, NO auto retry!
    const c1 = runner.dispatchCreateTask(access, intentKey, 'new_refresh');
    expect(c1.ok).toBe(false);
    expect(c1.code).toBe('RATE_LIMITED_BEFORE_CREATE');
    expect(c1.checkpoint?.taskMayExist).toBe(false);
    expect(port.metrics.createCalls).toBe(1);
    expect(simulator.getInternalTaskCount()).toBe(0);

    // Retrying before Retry-After elapses is refused locally.
    clock.advanceSeconds(5);
    expect(runner.dispatchCreateTask(access, intentKey, 'resume').code).toBe('WAITING_BACKOFF');
    expect(port.metrics.createCalls).toBe(1);

    // Advance past 12s Retry-After -> create succeeds (1 real task created).
    clock.advanceSeconds(10);
    const c2 = runner.dispatchCreateTask(access, intentKey, 'resume');
    expect(c2.ok).toBe(true);
    expect(simulator.getInternalTaskCount()).toBe(1);

    // Status hits 429 -> stays pending_status with bounded backoff.
    const s1 = runner.pollTaskStatus(access, intentKey);
    expect(s1.ok).toBe(false);
    expect(s1.code).toBe('RATE_LIMITED_BACKOFF');
    expect(s1.checkpoint?.state).toBe('pending_status');

    clock.advanceSeconds(15);
    const s2 = runner.pollTaskStatus(access, intentKey);
    expect(s2.ok).toBe(true);
    expect(s2.code).toBe('READY_TO_DOWNLOAD');
    const token = s2.data?.ephemeralDownloadToken;

    // Download hits 429 -> stays ready_to_download with bounded backoff.
    const d1 = runner.downloadTaskReport(access, intentKey, token);
    expect(d1.ok).toBe(false);
    expect(d1.code).toBe('RATE_LIMITED_BACKOFF');
    expect(d1.checkpoint?.state).toBe('ready_to_download');

    clock.advanceSeconds(25);
    const d2 = runner.downloadTaskReport(access, intentKey, token);
    expect(d2.ok).toBe(true);
    expect(d2.code).toBe('DOWNLOADED_PENDING_ACCEPTANCE');

    const { acceptor } = makeRecordingAcceptor();
    expect(
      runner.acceptTaskEvidence(access, intentKey, { report: d2.data?.report ?? null, acceptor }).ok,
    ).toBe(true);
    expect(simulator.getInternalTaskCount()).toBe(1);
  });

  it('NEVER treats HTTP 404 (task_not_found) on status or download as absence of cessions', () => {
    const clock = createFakeClock();
    const store = createInMemoryRpetcRecoveryStore();
    const simulator = createRpetcDebtorSimulator({
      environment: 'certification',
      clock: clock.now,
    });
    const port = createSimulatedRpetcAsyncPort(simulator, {
      clock: clock.now,
      faults: { forceStatusNotFound: true },
    });
    const runner = createRpetcAsyncRecoveryRunner({
      store,
      port,
      clock: clock.now,
      workerId: 'worker-404',
    });
    const access = makeAccess();
    const intent = makeIntent({ cycleId: 'not-found-404' });
    const { intentKey } = computeIntentKey(intent);

    expect(runner.reserveNewRefresh(access, intent).ok).toBe(true);
    expect(runner.dispatchCreateTask(access, intentKey, 'new_refresh').ok).toBe(true);

    const status404 = runner.pollTaskStatus(access, intentKey);
    expect(status404.ok).toBe(false);
    expect(status404.code).toBe('TASK_NOT_FOUND_404');
    expect(status404.checkpoint?.state).toBe('halted_task_not_found');
    expect(status404.explanation?.coverageStatus).toBe('missing');
    expect(status404.explanation?.summaryCode).toBe('TASK_NOT_FOUND_404_NEVER_EMPTY');

    const { acceptor, acceptedCalls } = makeRecordingAcceptor();
    const acc = runner.acceptTaskEvidence(access, intentKey, { report: null, acceptor });
    expect(acc.ok).toBe(false);
    expect(acceptedCalls).toHaveLength(0);
  });

  it('enforces original actor on recovery, blocks mid-flight revocation and expiry, and honors maxPolls & cancellation', () => {
    const clock = createFakeClock();
    const store = createInMemoryRpetcRecoveryStore();
    const simulator = createRpetcDebtorSimulator({
      environment: 'certification',
      clock: clock.now,
      defaultScript: {
        queuedPolls: 5,
        processingPolls: 5,
        taskTtlMs: 60_000,
      },
    });
    const port = createSimulatedRpetcAsyncPort(simulator, { clock: clock.now });
    const runner = createRpetcAsyncRecoveryRunner({
      store,
      port,
      clock: clock.now,
      workerId: 'worker-guards',
      policy: { initialDelayMs: 1_000, maxDelayMs: 2_000, maxPolls: 3 },
    });
    const access = makeAccess();

    // Case A: actor mismatch + mid-flight revocation.
    const intentA = makeIntent({ cycleId: 'guard-revocation' });
    const { intentKey: keyA } = computeIntentKey(intentA);
    expect(runner.reserveNewRefresh(access, intentA).ok).toBe(true);
    expect(runner.dispatchCreateTask(access, keyA, 'new_refresh').ok).toBe(true);

    const otherActorAccess = makeAccess({
      certificateActor: { ...access.certificateActor, actorRut: '22222222-2' },
      permission: { ...access.permission, actorRut: '22222222-2' },
    });
    const wrongActorPoll = runner.pollTaskStatus(otherActorAccess, keyA);
    expect(wrongActorPoll.ok).toBe(false);
    expect(wrongActorPoll.code).toBe('ACTOR_MISMATCH');
    expect(port.metrics.statusCalls).toBe(0);

    const revokedAccess = makeAccess({
      permission: {
        ...access.permission,
        status: 'revoked',
        revokedAt: clock.now().toISOString(),
      },
    });
    const revokedPoll = runner.pollTaskStatus(revokedAccess, keyA);
    expect(revokedPoll.ok).toBe(false);
    expect(revokedPoll.code).toBe('ACCESS_DENIED:PERMISSION_REVOKED');
    expect(revokedPoll.checkpoint?.state).toBe('halted_access_denied');
    expect(port.metrics.statusCalls).toBe(0);

    // Case B: task expiry before completion.
    const intentB = makeIntent({ cycleId: 'guard-expiry' });
    const { intentKey: keyB } = computeIntentKey(intentB);
    expect(runner.reserveNewRefresh(access, intentB).ok).toBe(true);
    expect(runner.dispatchCreateTask(access, keyB, 'new_refresh').ok).toBe(true);
    clock.advanceSeconds(65);
    const expiredPoll = runner.pollTaskStatus(access, keyB);
    expect(expiredPoll.ok).toBe(false);
    expect(expiredPoll.code).toBe('TASK_EXPIRED');
    expect(expiredPoll.checkpoint?.state).toBe('halted_expired');
    expect(expiredPoll.explanation?.coverageStatus).toBe('missing');

    // Case C: maxPolls bound stops polling when task stays queued.
    const intentC = makeIntent({ cycleId: 'guard-max-polls' });
    const { intentKey: keyC } = computeIntentKey(intentC);
    expect(runner.reserveNewRefresh(access, intentC).ok).toBe(true);
    expect(runner.dispatchCreateTask(access, keyC, 'new_refresh').ok).toBe(true);
    expect(runner.pollTaskStatus(access, keyC).code).toBe('STILL_PENDING_QUEUED');
    clock.advanceSeconds(6);
    expect(runner.pollTaskStatus(access, keyC).code).toBe('STILL_PENDING_QUEUED');
    clock.advanceSeconds(6);
    const hitLimit = runner.pollTaskStatus(access, keyC);
    expect(hitLimit.ok).toBe(false);
    expect(hitLimit.code).toBe('MAX_POLLS_EXCEEDED');
    expect(hitLimit.checkpoint?.state).toBe('halted_poll_limit');

    // Case D: explicit cancellation blocks subsequent polls.
    const intentD = makeIntent({ cycleId: 'guard-cancel' });
    const { intentKey: keyD } = computeIntentKey(intentD);
    expect(runner.reserveNewRefresh(access, intentD).ok).toBe(true);
    expect(runner.dispatchCreateTask(access, keyD, 'new_refresh').ok).toBe(true);
    const cancelRes = runner.cancelIntent(access, keyD, 'operator_cancelled_window');
    expect(cancelRes.ok).toBe(true);
    expect(cancelRes.checkpoint?.state).toBe('cancelled');
    const afterCancel = runner.pollTaskStatus(access, keyD);
    expect(afterCancel.ok).toBe(false);
    expect(afterCancel.code).toBe('INTENT_CANCELLED');
  });

  it('rejects terminal TERMINADO without OK or incoherent download digest/metadata', () => {
    const clock = createFakeClock();
    const store = createInMemoryRpetcRecoveryStore();
    const simulator = createRpetcDebtorSimulator({
      environment: 'certification',
      clock: clock.now,
      defaultScript: { queuedPolls: 0, processingPolls: 0, terminalState: 'empty' },
    });
    const basePort = createSimulatedRpetcAsyncPort(simulator, { clock: clock.now });

    // Custom simulated port returning TERMINADO with upstreamOk: false (must NOT complete!).
    const portNotOk: RpetcAsyncTransportPort = {
      environment: basePort.environment,
      createDebtorReport: (a, r) => basePort.createDebtorReport(a, r),
      getReportStatus: (a, r) => {
        const res = basePort.getReportStatus(a, r);
        if (res.ok) {
          return { ...res, upstreamLabel: 'TERMINADO', upstreamOk: false };
        }
        return res;
      },
      downloadReport: (a, r) => basePort.downloadReport(a, r),
    };

    const runner = createRpetcAsyncRecoveryRunner({
      store,
      port: portNotOk,
      clock: clock.now,
      workerId: 'worker-incoherent',
    });
    const access = makeAccess();
    const intent = makeIntent({ cycleId: 'terminal-not-ok' });
    const { intentKey } = computeIntentKey(intent);

    expect(runner.reserveNewRefresh(access, intent).ok).toBe(true);
    expect(runner.dispatchCreateTask(access, intentKey, 'new_refresh').ok).toBe(true);
    const statusRes = runner.pollTaskStatus(access, intentKey);
    expect(statusRes.ok).toBe(false);
    expect(statusRes.code).toBe('TERMINAL_WITHOUT_OK');
    expect(statusRes.checkpoint?.state).toBe('rejected_evidence');
    expect(statusRes.explanation?.coverageStatus).toBe('missing');
  });

  it('rejects contradictory empty status on re-poll after ready_to_download or downloaded_pending_acceptance confirmed records', () => {
    const clock = createFakeClock();
    const store = createInMemoryRpetcRecoveryStore();
    const cession = makeSyntheticCession();
    const simulator = createRpetcDebtorSimulator({
      environment: 'certification',
      clock: clock.now,
      defaultScript: {
        queuedPolls: 0,
        processingPolls: 0,
        terminalState: 'ready',
        records: [cession],
      },
    });
    const basePort = createSimulatedRpetcAsyncPort(simulator, { clock: clock.now });
    let flipToEmpty = false;

    const driftingPort: RpetcAsyncTransportPort = {
      environment: basePort.environment,
      createDebtorReport: (a, r) => basePort.createDebtorReport(a, r),
      getReportStatus: (a, r) => {
        const res = basePort.getReportStatus(a, r);
        if (flipToEmpty && res.ok && res.data.status === 'ready') {
          return {
            ok: true,
            upstreamLabel: 'TERMINADO',
            upstreamOk: true,
            data: {
              contractVersion: res.data.contractVersion,
              environment: res.data.environment,
              taskId: res.data.taskId,
              debtorRut: res.data.debtorRut,
              taskCreatedAt: res.data.taskCreatedAt,
              checkedAt: res.data.checkedAt,
              status: 'empty',
              reportCutoffAt: res.data.reportCutoffAt,
              expiresAt: res.data.expiresAt,
              recordCount: 0,
            },
          };
        }
        return res;
      },
      downloadReport: (a, r) => basePort.downloadReport(a, r),
    };

    const runner = createRpetcAsyncRecoveryRunner({
      store,
      port: driftingPort,
      clock: clock.now,
      workerId: 'worker-drift-empty',
    });
    const access = makeAccess();
    const intent = makeIntent({ cycleId: 'drift-ready-to-empty' });
    const { intentKey } = computeIntentKey(intent);

    expect(runner.reserveNewRefresh(access, intent).ok).toBe(true);
    expect(runner.dispatchCreateTask(access, intentKey, 'new_refresh').ok).toBe(true);
    const readyPoll = runner.pollTaskStatus(access, intentKey);
    expect(readyPoll.ok).toBe(true);
    expect(readyPoll.checkpoint?.expectedRecordCount).toBe(1);

    // Download succeeds, moving to downloaded_pending_acceptance with digest & 1 record.
    const dl = runner.downloadTaskReport(access, intentKey, readyPoll.data?.ephemeralDownloadToken);
    expect(dl.ok).toBe(true);
    expect(dl.checkpoint?.state).toBe('downloaded_pending_acceptance');

    // Now upstream contradicts itself on re-poll by claiming `empty` -> MUST fail closed!
    flipToEmpty = true;
    const contradicted = runner.pollTaskStatus(access, intentKey);
    expect(contradicted.ok).toBe(false);
    expect(contradicted.code).toBe('STATUS_REPOLL_METADATA_DRIFT');
    expect(contradicted.checkpoint?.state).toBe('halted_contract_drift');
    expect(contradicted.checkpoint?.expectedRecordCount).toBe(1);
    expect(contradicted.explanation?.coverageStatus).toBe('missing');

    const { acceptor, acceptedCalls } = makeRecordingAcceptor();
    expect(runner.acceptTaskEvidence(access, intentKey, { report: null, acceptor }).ok).toBe(false);
    expect(acceptedCalls).toHaveLength(0);
  });

  it('preserves Retry-After longer than maxDelayMs and halts cleanly when Retry-After exceeds maxTotalWaitMs', () => {
    const clock = createFakeClock();
    const store = createInMemoryRpetcRecoveryStore();
    const simulator = createRpetcDebtorSimulator({
      environment: 'certification',
      clock: clock.now,
      defaultScript: { queuedPolls: 0, processingPolls: 0, terminalState: 'empty' },
    });
    const port = createSimulatedRpetcAsyncPort(simulator, {
      clock: clock.now,
      faults: { rateLimitStatusRemaining: 1, rateLimitRetryAfterSeconds: 120 },
    });
    const access = makeAccess();

    // Case 1: Retry-After (120s) > maxDelayMs (60s) but <= maxTotalWaitMs (900s) -> preserve full 120s!
    const runnerPreserve = createRpetcAsyncRecoveryRunner({
      store,
      port,
      clock: clock.now,
      workerId: 'worker-retry-after',
      policy: { initialDelayMs: 5_000, maxDelayMs: 60_000, maxTotalWaitMs: 900_000 },
    });
    const intent1 = makeIntent({ cycleId: 'retry-after-120s' });
    const { intentKey: k1 } = computeIntentKey(intent1);
    expect(runnerPreserve.reserveNewRefresh(access, intent1).ok).toBe(true);
    expect(runnerPreserve.dispatchCreateTask(access, k1, 'new_refresh').ok).toBe(true);

    const rl = runnerPreserve.pollTaskStatus(access, k1);
    expect(rl.ok).toBe(false);
    expect(rl.code).toBe('RATE_LIMITED_BACKOFF');
    expect(rl.data?.waitRemainingMs).toBe(120_000);

    // At +65s (past 60s maxDelayMs, before 120s Retry-After), must STILL wait without hitting upstream!
    clock.advanceSeconds(65);
    const stillWaiting = runnerPreserve.pollTaskStatus(access, k1);
    expect(stillWaiting.ok).toBe(false);
    expect(stillWaiting.code).toBe('WAITING_BACKOFF');
    expect(port.metrics.statusCalls).toBe(1);

    // At +121s total, retry proceeds cleanly.
    clock.advanceSeconds(56);
    const okAfter120 = runnerPreserve.pollTaskStatus(access, k1);
    expect(okAfter120.ok).toBe(true);
    expect(okAfter120.code).toBe('READY_TO_ACCEPT_EMPTY');

    // Case 2: Retry-After (120s) exceeds maxTotalWaitMs (90s) -> halt immediately in halted_timeout!
    const portExceed = createSimulatedRpetcAsyncPort(simulator, {
      clock: clock.now,
      faults: { rateLimitCreateRemaining: 1, rateLimitRetryAfterSeconds: 120 },
    });
    const runnerTightBudget = createRpetcAsyncRecoveryRunner({
      store,
      port: portExceed,
      clock: clock.now,
      workerId: 'worker-tight-budget',
      policy: { initialDelayMs: 5_000, maxDelayMs: 60_000, maxTotalWaitMs: 90_000 },
    });
    const intent2 = makeIntent({ cycleId: 'retry-after-exceeds-budget' });
    const { intentKey: k2 } = computeIntentKey(intent2);
    expect(runnerTightBudget.reserveNewRefresh(access, intent2).ok).toBe(true);
    const haltedBudget = runnerTightBudget.dispatchCreateTask(access, k2, 'new_refresh');
    expect(haltedBudget.ok).toBe(false);
    expect(haltedBudget.code).toBe('RETRY_AFTER_EXCEEDS_MAX_WAIT');
    expect(haltedBudget.checkpoint?.state).toBe('halted_timeout');
  });

  it('serializes concurrent file-store mutations across separate OS processes and recovers stale locks', async () => {
    const storePath = makeTempStorePath();
    const lockPath = `${storePath}.lock`;

    // Verify stale lock from a dead PID is recovered cleanly, while active PID lock times out.
    writeFileSync(lockPath, '99999999\n', 'utf8');
    const storeStale = createFileRpetcRecoveryStore(storePath, {
      maxLockRetries: 2,
      lockRetryDelayMs: 5,
      emptyLockGraceMs: 10,
    });
    const clock = createFakeClock();
    const access = makeAccess();
    const sim = createRpetcDebtorSimulator({ environment: 'certification', clock: clock.now });
    const port = createSimulatedRpetcAsyncPort(sim, { clock: clock.now });
    const runner = createRpetcAsyncRecoveryRunner({
      store: storeStale,
      port,
      clock: clock.now,
      workerId: 'worker-stale',
    });
    expect(runner.reserveNewRefresh(access, makeIntent({ cycleId: 'stale-lock-recovery' })).ok).toBe(
      true,
    );

    // Verify an empty 0-byte lockfile left by an interrupted acquisition is also recovered cleanly!
    writeFileSync(lockPath, '', 'utf8');
    expect(runner.reserveNewRefresh(access, makeIntent({ cycleId: 'empty-lock-recovery' })).ok).toBe(
      true,
    );

    // Active lock held by current live PID must block concurrent acquirer cleanly.
    writeFileSync(lockPath, `${process.pid}:live-token\n`, 'utf8');
    expect(() =>
      runner.reserveNewRefresh(access, makeIntent({ cycleId: 'blocked-by-live-lock' })),
    ).toThrow(/RECOVERY_STORE_LOCK_TIMEOUT/);
    rmSync(lockPath, { force: true });

    // Seed a dead-PID stale lockfile BEFORE spawning two concurrent processes so BOTH processes
    // race through serialized stale-lock reclamation without removing each other's live lock!
    writeFileSync(lockPath, '99999999:dead-owner\n', 'utf8');

    // Real cross-process concurrency test: two child processes race against the SAME checkpoint
    // file — both attempting to reserve the SAME shared intent AND 10 disjoint intents each!
    const recoveryModuleUrl = new URL('./recovery.ts', import.meta.url).href;
    const childScript = `
      import {
        createFileRpetcRecoveryStore,
        computeIntentKey,
        RPETC_RECOVERY_SCHEMA_VERSION,
        RPETC_DEFAULT_FORMAT_VERSION,
      } from ${JSON.stringify(recoveryModuleUrl)};

      const storePath = process.env.COTEJO_TEST_STORE_PATH;
      const workerId = process.env.COTEJO_TEST_WORKER_ID;
      const store = createFileRpetcRecoveryStore(storePath, { maxLockRetries: 500, lockRetryDelayMs: 5 });
      const nowIso = '2026-12-01T12:00:00.000Z';

      function makeCp(cycleId) {
        const { intent, intentKey, idempotencyKey } = computeIntentKey({
          actorRut: '11111111-1',
          debtorRut: '76000001-9',
          authorizationGrantId: 'grant-rpetc-001',
          environment: 'certification',
          periodFrom: '2026-11-01',
          periodTo: '2026-11-30',
          formatVersion: RPETC_DEFAULT_FORMAT_VERSION,
          cycleId,
        });
        return {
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
          reservedAt: nowIso,
          updatedAt: nowIso,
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
        };
      }

      const sharedCp = makeCp('shared-cross-proc-intent');
      const sharedRes = store.reserve(sharedCp);
      const leaseRes = store.acquireLease(sharedCp.intentKey, workerId, new Date(nowIso), 30000);
      let ownReserved = 0;
      for (let i = 0; i < 10; i += 1) {
        const r = store.reserve(makeCp(workerId + '-item-' + i));
        if (r.ok) ownReserved += 1;
      }
      process.stdout.write(JSON.stringify({
        workerId,
        sharedReserved: sharedRes.ok,
        leaseWon: leaseRes.ok,
        ownReserved,
      }));
    `;

    const execFileAsync = promisify(execFile);
    const tsxBin = fileURLToPath(
      new URL('../../../../apps/server/node_modules/.bin/tsx', import.meta.url),
    );
    const adaptersRoot = fileURLToPath(new URL('../..', import.meta.url));
    const runChild = async (workerId: string) => {
      const { stdout } = await execFileAsync(tsxBin, ['-e', childScript], {
        cwd: adaptersRoot,
        env: {
          ...process.env,
          COTEJO_TEST_STORE_PATH: storePath,
          COTEJO_TEST_WORKER_ID: workerId,
        },
      });
      return JSON.parse(stdout) as {
        workerId: string;
        sharedReserved: boolean;
        leaseWon: boolean;
        ownReserved: number;
      };
    };

    const [resA, resB] = await Promise.all([runChild('proc-A'), runChild('proc-B')]);

    // Strictly ONE process won the shared reservation, strictly ONE won the active lease,
    // and ZERO disjoint checkpoints were lost (1 stale + 1 empty + 1 shared + 10 A + 10 B = 23 total)!
    expect([resA.sharedReserved, resB.sharedReserved].filter(Boolean)).toHaveLength(1);
    expect([resA.leaseWon, resB.leaseWon].filter(Boolean)).toHaveLength(1);
    expect(resA.ownReserved).toBe(10);
    expect(resB.ownReserved).toBe(10);
    expect(storeStale.listAll()).toHaveLength(23);
  });

  it('enforces maxTotalWaitMs on repeated lost download responses even when task TTL is much longer', () => {
    const clock = createFakeClock();
    const store = createInMemoryRpetcRecoveryStore();
    const simulator = createRpetcDebtorSimulator({
      environment: 'certification',
      clock: clock.now,
      defaultScript: {
        queuedPolls: 0,
        processingPolls: 0,
        terminalState: 'ready',
        taskTtlMs: 15 * 60 * 1000,
        records: [makeSyntheticCession()],
      },
    });
    const basePort = createSimulatedRpetcAsyncPort(simulator, { clock: clock.now });
    const alwaysLoseDownloadPort: RpetcAsyncTransportPort = {
      environment: basePort.environment,
      createDebtorReport: (a, r) => basePort.createDebtorReport(a, r),
      getReportStatus: (a, r) => basePort.getReportStatus(a, r),
      downloadReport: () => ({
        ok: false,
        failureKind: 'lost_response',
        message: 'Simulated persistent download transport drop',
        retryable: true,
      }),
    };

    const runner = createRpetcAsyncRecoveryRunner({
      store,
      port: alwaysLoseDownloadPort,
      clock: clock.now,
      workerId: 'worker-lost-dl-budget',
      policy: {
        initialDelayMs: 10_000,
        multiplier: 2,
        maxDelayMs: 30_000,
        maxTotalWaitMs: 30_000,
        maxPolls: 20,
      },
    });
    const access = makeAccess();
    const intent = makeIntent({ cycleId: 'lost-download-budget-01' });
    const { intentKey } = computeIntentKey(intent);

    expect(runner.reserveNewRefresh(access, intent).ok).toBe(true);
    expect(runner.dispatchCreateTask(access, intentKey, 'new_refresh').ok).toBe(true);
    const poll = runner.pollTaskStatus(access, intentKey);
    expect(poll.ok).toBe(true);
    const token = poll.data?.ephemeralDownloadToken;

    // 1st lost download at t=0s schedules 20s backoff (pollCount=2 -> 10s*2^1 = 20s <= 30s budget).
    const dl1 = runner.downloadTaskReport(access, intentKey, token);
    expect(dl1.ok).toBe(false);
    expect(dl1.code).toBe('DOWNLOAD_TRANSIENT_BACKOFF');

    // Advance to t=21s: 2nd lost download would require 30s backoff (21s + 30s = 51s > 30s budget)
    // -> MUST halt immediately in halted_timeout instead of retrying up to the 15-minute task TTL!
    clock.advanceSeconds(21);
    const dl2 = runner.downloadTaskReport(access, intentKey, token);
    expect(dl2.ok).toBe(false);
    expect(dl2.code).toBe('MAX_TOTAL_WAIT_EXCEEDED');
    expect(dl2.checkpoint?.state).toBe('halted_timeout');
    expect(dl2.explanation?.coverageStatus).toBe('missing');
  });

  it('fsyncs the parent directory after atomic rename before acknowledging file-store persistence', () => {
    const storePath = makeTempStorePath();
    const store = createFileRpetcRecoveryStore(storePath);
    const clock = createFakeClock();
    const sim = createRpetcDebtorSimulator({ environment: 'certification', clock: clock.now });
    const port = createSimulatedRpetcAsyncPort(sim, { clock: clock.now });
    const runner = createRpetcAsyncRecoveryRunner({
      store,
      port,
      clock: clock.now,
      workerId: 'worker-fsync-dir',
    });

    const events: string[] = [];
    const origRename = fs.renameSync;
    const origOpen = fs.openSync;
    const origFsync = fs.fsyncSync;
    const dir = path.dirname(storePath);
    let dirFd: number | null = null;
    let fsyncedDirAfterRename = false;

    const spyRename = vi.spyOn(fs, 'renameSync').mockImplementation((oldPath, newPath) => {
      events.push('rename');
      return origRename(oldPath, newPath);
    });
    const spyOpen = vi.spyOn(fs, 'openSync').mockImplementation((p, flags, mode) => {
      const fd = origOpen(p, flags as fs.PathLike as never, mode as never);
      if (String(p) === dir) {
        dirFd = fd;
      }
      return fd;
    });
    const spyFsync = vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
      if (dirFd !== null && fd === dirFd && events.includes('rename')) {
        fsyncedDirAfterRename = true;
      }
      return origFsync(fd);
    });

    try {
      const res = runner.reserveNewRefresh(makeAccess(), makeIntent({ cycleId: 'fsync-dir-test' }));
      expect(res.ok).toBe(true);
      expect(fsyncedDirAfterRename).toBe(true);
    } finally {
      spyRename.mockRestore();
      spyOpen.mockRestore();
      spyFsync.mockRestore();
    }
  });

  it('enforces Retry-After backoff, rateLimitHits and maxTotalWaitMs during task-list reconciliation', () => {
    const clock = createFakeClock();
    const store = createInMemoryRpetcRecoveryStore();
    const simulator = createRpetcDebtorSimulator({
      environment: 'certification',
      clock: clock.now,
      defaultScript: { queuedPolls: 0, processingPolls: 0, terminalState: 'empty' },
    });
    const port = createSimulatedRpetcAsyncPort(simulator, {
      clock: clock.now,
      faults: {
        loseCreateAfterRealTask: true,
        rateLimitListRemaining: 1,
        rateLimitRetryAfterSeconds: 45,
      },
    });
    const runner = createRpetcAsyncRecoveryRunner({
      store,
      port,
      clock: clock.now,
      workerId: 'worker-list-429',
      policy: { initialDelayMs: 5_000, maxDelayMs: 30_000, maxTotalWaitMs: 300_000, maxRateLimitHits: 2 },
    });
    const access = makeAccess();
    const listGrant = makeTaskListGrant();
    const intent = makeIntent({ cycleId: 'reconcile-list-429' });
    const { intentKey } = computeIntentKey(intent);

    expect(runner.reserveNewRefresh(access, intent).ok).toBe(true);
    expect(runner.dispatchCreateTask(access, intentKey, 'new_refresh').code).toBe(
      'AMBIGUOUS_CREATE_STOPPED',
    );

    // 1st list call hits 429 with Retry-After=45s -> schedules 45s wait (preserving >30s maxDelayMs).
    const rl = runner.reconcileAmbiguousIntent(access, intentKey, { taskListGrant: listGrant });
    expect(rl.ok).toBe(false);
    expect(rl.code).toBe('RATE_LIMITED_BACKOFF');
    expect(rl.checkpoint?.rateLimitHits).toBe(1);
    expect(port.metrics.listCalls).toBe(1);

    // Retrying before 45s elapses is blocked locally without hitting upstream!
    clock.advanceSeconds(35);
    const tooEarly = runner.reconcileAmbiguousIntent(access, intentKey, { taskListGrant: listGrant });
    expect(tooEarly.ok).toBe(false);
    expect(tooEarly.code).toBe('WAITING_BACKOFF');
    expect(port.metrics.listCalls).toBe(1);

    // After 45s elapses, reconciliation succeeds and adopts the unique task!
    clock.advanceSeconds(11);
    const ok = runner.reconcileAmbiguousIntent(access, intentKey, { taskListGrant: listGrant });
    expect(ok.ok).toBe(true);
    expect(ok.code).toBe('RECONCILED_BY_TASK_LIST');
    expect(port.metrics.listCalls).toBe(2);
    expect(port.metrics.createCalls).toBe(1);
  });

  it('deduplicates evidence acceptance and recovers original receipt when crashing between acceptor.accept and checkpoint commit', () => {
    const clock = createFakeClock();
    const storePath = makeTempStorePath();
    const store1 = createFileRpetcRecoveryStore(storePath);
    const simulator = createRpetcDebtorSimulator({
      environment: 'certification',
      clock: clock.now,
      defaultScript: { queuedPolls: 0, processingPolls: 0, terminalState: 'empty' },
    });
    const port = createSimulatedRpetcAsyncPort(simulator, { clock: clock.now });
    const access = makeAccess();
    const intent = makeIntent({ cycleId: 'idempotent-accept-crash' });
    const { intentKey } = computeIntentKey(intent);
    const { acceptor, acceptedCalls } = makeRecordingAcceptor();

    const worker1 = createRpetcAsyncRecoveryRunner({
      store: store1,
      port,
      clock: clock.now,
      workerId: 'worker-accept-crash-1',
      hooks: {
        onPoint(stage) {
          if (stage === 'after_accept_evidence') {
            throw new Error('CRASH_AFTER_ACCEPT_BEFORE_CHECKPOINT');
          }
        },
      },
    });

    expect(worker1.reserveNewRefresh(access, intent).ok).toBe(true);
    expect(worker1.dispatchCreateTask(access, intentKey, 'new_refresh').ok).toBe(true);
    expect(worker1.pollTaskStatus(access, intentKey).code).toBe('READY_TO_ACCEPT_EMPTY');
    expect(() => worker1.acceptTaskEvidence(access, intentKey, { report: null, acceptor })).toThrow(
      'CRASH_AFTER_ACCEPT_BEFORE_CHECKPOINT',
    );
    expect(acceptedCalls).toHaveLength(1);
    const originalReceiptId = acceptedCalls[0]!.receiptId;
    expect(store1.get(intentKey)?.state).toBe('ready_to_accept_empty');

    // Restart after lease TTL expires: worker2 reconciles via findExistingReceipt without duplicating accept!
    clock.advanceSeconds(35);
    const store2 = createFileRpetcRecoveryStore(storePath);
    const worker2 = createRpetcAsyncRecoveryRunner({
      store: store2,
      port,
      clock: clock.now,
      workerId: 'worker-accept-crash-2',
    });
    const recovered = worker2.acceptTaskEvidence(access, intentKey, { report: null, acceptor });
    expect(recovered.ok).toBe(true);
    expect(recovered.code).toBe('EVIDENCE_ACCEPTED');
    expect(recovered.checkpoint?.state).toBe('accepted');
    expect(recovered.checkpoint?.acceptanceReceiptId).toBe(originalReceiptId);
    expect(acceptedCalls).toHaveLength(1);
  });
});
