import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  RPETC_CONTRACT_MANIFEST,
  RPETC_CONTRACT_VERSION,
  RPETC_OPEN_UNKNOWNS,
  RpetcCreateDebtorReportRequestSchema,
  RpetcDebtorCessionRecordSchema,
  computeRpetcContractFingerprint,
  evaluateRpetcAccessReadiness,
  projectRpetcDownloadToCoverage,
  type RpetcAccessContext,
  type RpetcDebtorCessionRecord,
  type RpetcFormatDriftMode,
  createRpetcDebtorSimulator,
} from './index.js';

// Pinned SHA-256 of the v1 contract descriptor. Any intentional contract change must
// update this lock and undergo explicit review.
const PINNED_RPETC_CONTRACT_FINGERPRINT =
  '59d34377a7dc943d66705f64d6102326936c6f6a4632816955c5a41d4b73ce2e';

const SYNTHETIC_CERT_HASH =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

const BASE_TIME = new Date('2026-12-01T12:00:00.000Z');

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

function makeCreateRequest(overrides: Record<string, unknown> = {}) {
  return {
    contractVersion: RPETC_CONTRACT_VERSION,
    operation: 'create_debtor_report',
    environment: 'certification',
    role: 'debtor',
    debtorRut: '76.000.001-9',
    actorRut: '11.111.111-1',
    periodFrom: '2026-11-01',
    periodTo: '2026-11-30',
    idempotencyKey: 'sim-req-202611-001',
    ...overrides,
  };
}

describe('RPETC debtor contract metadata, boundaries and review lock', () => {
  it('keeps manual file upload as default, disables automatic channel, and pins contract fingerprint', () => {
    expect(RPETC_CONTRACT_MANIFEST.defaultChannel).toBe('manual_file_upload');
    expect(RPETC_CONTRACT_MANIFEST.automaticChannelEnabled).toBe(false);
    expect(RPETC_CONTRACT_MANIFEST.requiresManualReviewOnChange).toBe(true);
    expect(RPETC_OPEN_UNKNOWNS.some((u) => u.blocksAutomaticChannel)).toBe(true);
    expect(computeRpetcContractFingerprint()).toBe(PINNED_RPETC_CONTRACT_FINGERPRINT);
  });

  it('contains zero network imports or wall-clock reads in contract.ts and simulator.ts', () => {
    for (const file of ['./contract.ts', './simulator.ts']) {
      const source = readFileSync(fileURLToPath(new URL(file, import.meta.url)), 'utf8');
      expect(source).not.toMatch(/\bfrom\s+['"](?:node:)?(?:http|https|http2|net|tls|dns|dgram)['"]/);
      expect(source).not.toMatch(/\bfetch\s*\(/);
      expect(source).not.toMatch(/\bDate\.now\s*\(/);
      expect(source).not.toMatch(/\bnew\s+Date\s*\(\s*\)/);
    }
  });
});

describe('RPETC identity, representation, environment and permission separation', () => {
  it('blocks live automatic mode, cross-environment use, unverified representation, revocation, expiry, and forbidden scopes', () => {
    const valid = makeAccess();
    expect(
      evaluateRpetcAccessReadiness(valid, 'certification', 'create_debtor_report', BASE_TIME),
    ).toEqual({ allowed: true, blockers: [] });

    // Live automatic channel remains fail-closed while unknowns are open.
    expect(
      evaluateRpetcAccessReadiness(
        makeAccess({ executionMode: 'live_automatic' }),
        'certification',
        'create_debtor_report',
        BASE_TIME,
      ),
    ).toMatchObject({ allowed: false, blockers: ['AUTOMATIC_CHANNEL_DISABLED'] });

    // Certification credential/permission cannot be used in production.
    expect(
      evaluateRpetcAccessReadiness(valid, 'production', 'create_debtor_report', BASE_TIME),
    ).toMatchObject({
      allowed: false,
      blockers: expect.arrayContaining(['ENVIRONMENT_MISMATCH', 'CERTIFICATE_ENVIRONMENT_MISMATCH']),
    });

    // Unverified representation blocks access.
    expect(
      evaluateRpetcAccessReadiness(
        makeAccess({
          representation: { ...valid.representation, verificationStatus: 'unverified' },
        }),
        'certification',
        'create_debtor_report',
        BASE_TIME,
      ),
    ).toMatchObject({ allowed: false, blockers: ['REPRESENTATION_UNVERIFIED'] });

    // Self natural-person representation requires actorRut === debtorRut.
    expect(
      evaluateRpetcAccessReadiness(
        makeAccess({
          representation: { ...valid.representation, kind: 'self_natural_person' },
        }),
        'certification',
        'create_debtor_report',
        BASE_TIME,
      ),
    ).toMatchObject({ allowed: false, blockers: ['REPRESENTATION_SELF_MISMATCH'] });

    // Revoked permission blocks immediately.
    expect(
      evaluateRpetcAccessReadiness(
        makeAccess({
          permission: { ...valid.permission, status: 'revoked', revokedAt: '2026-12-01T11:59:59.000Z' },
        }),
        'certification',
        'get_report_status',
        BASE_TIME,
      ),
    ).toMatchObject({ allowed: false, blockers: ['PERMISSION_REVOKED'] });

    // Exact expiration boundary: -1 ms allowed, 0 ms blocked.
    const expiry = new Date(valid.permission.validUntil);
    expect(
      evaluateRpetcAccessReadiness(valid, 'certification', 'download_report', new Date(expiry.getTime() - 1)).allowed,
    ).toBe(true);
    expect(
      evaluateRpetcAccessReadiness(valid, 'certification', 'download_report', expiry),
    ).toMatchObject({ allowed: false, blockers: ['PERMISSION_EXPIRED'] });

    // Forbidden RCV or AEC write scopes are rejected even if debtor scopes are present.
    for (const badScope of ['sii:rcv:read', 'rpetc:aec:submit', 'rpetc:folio:lookup']) {
      expect(
        evaluateRpetcAccessReadiness(
          makeAccess({
            permission: { ...valid.permission, scopes: [...valid.permission.scopes, badScope] },
          }),
          'certification',
          'create_debtor_report',
          BASE_TIME,
        ),
      ).toMatchObject({ allowed: false, blockers: ['FORBIDDEN_SCOPE'] });
    }
  });
});

describe('RPETC strict debtor schemas, date separation and boundary dates', () => {
  it('rejects RCV attributes, point-by-folio queries, non-debtor roles, and temporal inversions', () => {
    for (const bad of [
      makeCreateRequest({ role: 'cedent' }),
      makeCreateRequest({ folio: '4002' }),
      makeCreateRequest({ documentType: 'dte_33' }),
      makeCreateRequest({ rcvPeriod: '202611' }),
      makeCreateRequest({ purchaseLedger: true }),
      makeCreateRequest({ debtorRut: '76000001-0' }), // bad Modulo-11 DV
    ]) {
      expect(RpetcCreateDebtorReportRequestSchema.safeParse(bad).success).toBe(false);
    }

    // Temporal inversion: cession executed before DTE issue date or inscribed before cession.
    const validRec = makeSyntheticCession();
    expect(
      RpetcDebtorCessionRecordSchema.safeParse({
        ...validRec,
        dteIssuedOn: '2026-11-15',
        cessionExecutedAt: '2026-11-14T15:30:00.000Z',
      }).success,
    ).toBe(false);
    expect(
      RpetcDebtorCessionRecordSchema.safeParse({
        ...validRec,
        cessionExecutedAt: '2026-11-14T16:10:00.000Z',
        inscribedAt: '2026-11-14T16:05:00.000Z',
      }).success,
    ).toBe(false);
  });

  it('validates leap years, invalid calendar dates, 31 vs 32 day windows, inverted ranges and future dates', () => {
    // Leap year valid (2024-02-29), non-leap invalid (2026-02-29), impossible dates invalid.
    expect(
      RpetcCreateDebtorReportRequestSchema.safeParse(
        makeCreateRequest({ periodFrom: '2024-02-01', periodTo: '2024-02-29' }),
      ).success,
    ).toBe(true);
    for (const [periodFrom, periodTo] of [
      ['2026-02-01', '2026-02-29'],
      ['2026-02-01', '2026-02-30'],
      ['2026-04-01', '2026-04-31'],
      ['2026-11-10', '2026-11-09'], // inverted
      ['2026-01-01', '2026-02-01'], // 32 inclusive days (> 31 max)
    ]) {
      expect(
        RpetcCreateDebtorReportRequestSchema.safeParse(makeCreateRequest({ periodFrom, periodTo })).success,
      ).toBe(false);
    }

    // Exact 31 inclusive days valid (2026-01-01 .. 2026-01-31).
    expect(
      RpetcCreateDebtorReportRequestSchema.safeParse(
        makeCreateRequest({ periodFrom: '2026-01-01', periodTo: '2026-01-31' }),
      ).success,
    ).toBe(true);

    // Future period rejected by simulator relative to injected clock.
    const sim = createRpetcDebtorSimulator({
      environment: 'certification',
      clock: () => new Date('2026-11-15T23:59:59.000Z'),
    });
    const futureRes = sim.createDebtorReport(
      makeAccess(),
      makeCreateRequest({ periodFrom: '2026-11-01', periodTo: '2026-11-16' }),
    );
    expect(futureRes).toMatchObject({ ok: false, failureKind: 'future_period' });
  });
});

describe('RPETC network-free simulator scenarios', () => {
  it('drives intermediate (queued -> processing) to terminal ready, downloads with separated 5 dates, and isolates cross-debtor access', () => {
    let nowMs = BASE_TIME.getTime();
    const record = makeSyntheticCession();
    const sim = createRpetcDebtorSimulator({
      environment: 'certification',
      clock: () => new Date(nowMs),
      defaultScript: {
        queuedPolls: 1,
        processingPolls: 1,
        terminalState: 'ready',
        reportCutoffAt: '2026-12-01T12:00:08.000Z',
        records: [record],
      },
    });
    const access = makeAccess();

    const created = sim.createDebtorReport(access, makeCreateRequest());
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.data.taskCreatedAt).toBe('2026-12-01T12:00:00.000Z');

    // Poll 1: queued (cannot download yet; never complete coverage).
    nowMs += 3_000;
    const poll1 = sim.getReportStatus(access, {
      contractVersion: RPETC_CONTRACT_VERSION,
      operation: 'get_report_status',
      environment: 'certification',
      debtorRut: '76000001-9',
      taskId: created.data.taskId,
    });
    expect(poll1).toMatchObject({ ok: true, data: { status: 'queued' } });
    if (poll1.ok) {
      expect(projectRpetcDownloadToCoverage(null, poll1.data, new Date(nowMs)).coverageStatus).toBe('missing');
    }

    // Poll 2: processing.
    nowMs += 3_000;
    const poll2 = sim.getReportStatus(access, {
      contractVersion: RPETC_CONTRACT_VERSION,
      operation: 'get_report_status',
      environment: 'certification',
      debtorRut: '76000001-9',
      taskId: created.data.taskId,
    });
    expect(poll2).toMatchObject({ ok: true, data: { status: 'processing' } });

    // Poll 3: ready.
    nowMs += 4_000; // 12:00:10.000Z (after reportCutoffAt 12:00:08.000Z)
    const poll3 = sim.getReportStatus(access, {
      contractVersion: RPETC_CONTRACT_VERSION,
      operation: 'get_report_status',
      environment: 'certification',
      debtorRut: '76000001-9',
      taskId: created.data.taskId,
    });
    expect(poll3.ok).toBe(true);
    if (!poll3.ok || poll3.data.status !== 'ready') return;
    expect(poll3.data.reportCutoffAt).toBe('2026-12-01T12:00:08.000Z');
    expect(poll3.data.recordCount).toBe(1);

    // Different debtor cannot inspect or download this task.
    const otherDebtor = makeAccess({
      debtorEntity: { legalEntityId: 'entity-debtor-02', debtorRut: '76000004-3' },
      permission: { ...makeAccess().permission, debtorRut: '76000004-3' },
    });
    expect(
      sim.getReportStatus(otherDebtor, {
        contractVersion: RPETC_CONTRACT_VERSION,
        operation: 'get_report_status',
        environment: 'certification',
        debtorRut: '76000004-3',
        taskId: created.data.taskId,
      }),
    ).toMatchObject({ ok: false, failureKind: 'task_not_found' });

    // Download succeeds and preserves all 5 separated dates.
    nowMs += 2_000;
    const downloaded = sim.downloadReport(access, {
      contractVersion: RPETC_CONTRACT_VERSION,
      operation: 'download_report',
      environment: 'certification',
      debtorRut: '76000001-9',
      taskId: created.data.taskId,
      downloadToken: poll3.data.downloadToken,
    });
    expect(downloaded.ok).toBe(true);
    if (!downloaded.ok) return;
    const rec = downloaded.data.records[0]!;
    expect(rec.folio).toBe('4002');
    expect(rec.dteIssuedOn).toBe('2026-11-10');
    expect(rec.cessionExecutedAt).toBe('2026-11-14T15:30:00.000Z');
    expect(rec.inscribedAt).toBe('2026-11-14T16:05:12.000Z');
    expect(downloaded.data.taskCreatedAt).toBe('2026-12-01T12:00:00.000Z');
    expect(downloaded.data.reportCutoffAt).toBe('2026-12-01T12:00:08.000Z');

    // Coverage projection anchors effectiveAt to reportCutoffAt (NOT taskCreatedAt).
    const coverage = projectRpetcDownloadToCoverage(downloaded.data, poll3.data, new Date(nowMs));
    expect(coverage).toEqual({
      coverageStatus: 'complete',
      effectiveAt: new Date('2026-12-01T12:00:08.000Z'),
      recordCount: 1,
      reason: 'DEBTOR_REPORT_DOWNLOADED',
    });
  });

  it('distinguishes confirmed empty result from failed or expired tasks', () => {
    let nowMs = BASE_TIME.getTime();
    const sim = createRpetcDebtorSimulator({
      environment: 'certification',
      clock: () => new Date(nowMs),
      scriptsByIdempotencyKey: {
        'empty-key': { queuedPolls: 0, processingPolls: 0, terminalState: 'empty' },
        'failed-key': {
          queuedPolls: 0,
          processingPolls: 0,
          terminalState: 'failed',
          failedErrorCode: 'UPSTREAM_UNAVAILABLE',
          failedRetryable: true,
        },
      },
    });
    const access = makeAccess();

    const emptyCreated = sim.createDebtorReport(access, makeCreateRequest({ idempotencyKey: 'empty-key' }));
    expect(emptyCreated.ok).toBe(true);
    if (!emptyCreated.ok) return;
    nowMs += 2_000;
    const emptyStatus = sim.getReportStatus(access, {
      contractVersion: RPETC_CONTRACT_VERSION,
      operation: 'get_report_status',
      environment: 'certification',
      debtorRut: '76000001-9',
      taskId: emptyCreated.data.taskId,
    });
    expect(emptyStatus).toMatchObject({ ok: true, data: { status: 'empty', recordCount: 0 } });
    if (emptyStatus.ok) {
      expect(projectRpetcDownloadToCoverage(null, emptyStatus.data, new Date(nowMs))).toMatchObject({
        coverageStatus: 'complete',
        recordCount: 0,
        reason: 'CONFIRMED_EMPTY_DEBTOR_REPORT',
      });
    }

    const failedCreated = sim.createDebtorReport(access, makeCreateRequest({ idempotencyKey: 'failed-key' }));
    expect(failedCreated.ok).toBe(true);
    if (!failedCreated.ok) return;
    const failedStatus = sim.getReportStatus(access, {
      contractVersion: RPETC_CONTRACT_VERSION,
      operation: 'get_report_status',
      environment: 'certification',
      debtorRut: '76000001-9',
      taskId: failedCreated.data.taskId,
    });
    expect(failedStatus).toMatchObject({
      ok: true,
      data: { status: 'failed', errorCode: 'UPSTREAM_UNAVAILABLE', retryable: true },
    });
    if (failedStatus.ok) {
      expect(projectRpetcDownloadToCoverage(null, failedStatus.data, new Date(nowMs)).coverageStatus).toBe('missing');
    }
  });

  it('simulates lost responses on create (with idempotent recovery), status, and download', () => {
    let nowMs = BASE_TIME.getTime();
    const sim = createRpetcDebtorSimulator({
      environment: 'certification',
      clock: () => new Date(nowMs),
      defaultScript: {
        queuedPolls: 0,
        processingPolls: 0,
        terminalState: 'ready',
        records: [makeSyntheticCession()],
        loseCreateResponseOnce: true,
        loseStatusResponseOnPoll: 1,
        loseDownloadResponseOnce: true,
      },
    });
    const access = makeAccess();
    const req = makeCreateRequest({ idempotencyKey: 'idemp-lost-01' });

    const firstCreate = sim.createDebtorReport(access, req);
    expect(firstCreate).toMatchObject({ ok: false, failureKind: 'lost_response', taskMayExist: true, retryable: true });
    expect(sim.getInternalTaskCount()).toBe(1);

    // Replaying with the same idempotencyKey recovers the same task without creating a duplicate.
    const retryCreate = sim.createDebtorReport(access, req);
    expect(retryCreate.ok).toBe(true);
    expect(sim.getInternalTaskCount()).toBe(1);
    if (!retryCreate.ok) return;

    const statusReq = {
      contractVersion: RPETC_CONTRACT_VERSION,
      operation: 'get_report_status' as const,
      environment: 'certification' as const,
      debtorRut: '76000001-9',
      taskId: retryCreate.data.taskId,
    };
    expect(sim.getReportStatus(access, statusReq)).toMatchObject({ ok: false, failureKind: 'lost_response' });
    nowMs += 1_000;
    const recoveredStatus = sim.getReportStatus(access, statusReq);
    expect(recoveredStatus.ok).toBe(true);
    if (!recoveredStatus.ok || recoveredStatus.data.status !== 'ready') return;

    const dlReq = {
      contractVersion: RPETC_CONTRACT_VERSION,
      operation: 'download_report' as const,
      environment: 'certification' as const,
      debtorRut: '76000001-9',
      taskId: retryCreate.data.taskId,
      downloadToken: recoveredStatus.data.downloadToken,
    };
    expect(sim.downloadReport(access, dlReq)).toMatchObject({ ok: false, failureKind: 'lost_response' });
    expect(sim.downloadReport(access, dlReq)).toMatchObject({ ok: true, data: { taskId: retryCreate.data.taskId } });
  });

  it('enforces exact expiration boundary (-1 ms valid, 0 ms expired) on both status and download', () => {
    let nowMs = BASE_TIME.getTime();
    const sim = createRpetcDebtorSimulator({
      environment: 'certification',
      clock: () => new Date(nowMs),
      defaultScript: {
        queuedPolls: 0,
        processingPolls: 0,
        terminalState: 'ready',
        taskTtlMs: 60_000,
        records: [makeSyntheticCession()],
      },
    });
    const access = makeAccess();

    const created = sim.createDebtorReport(access, makeCreateRequest({ idempotencyKey: 'expiry-edge' }));
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    // 1 ms before expiry -> ready and downloadable.
    nowMs = BASE_TIME.getTime() + 59_999;
    const statusBefore = sim.getReportStatus(access, {
      contractVersion: RPETC_CONTRACT_VERSION,
      operation: 'get_report_status',
      environment: 'certification',
      debtorRut: '76000001-9',
      taskId: created.data.taskId,
    });
    expect(statusBefore.ok).toBe(true);
    if (!statusBefore.ok || statusBefore.data.status !== 'ready') return;
    expect(
      sim.downloadReport(access, {
        contractVersion: RPETC_CONTRACT_VERSION,
        operation: 'download_report',
        environment: 'certification',
        debtorRut: '76000001-9',
        taskId: created.data.taskId,
        downloadToken: statusBefore.data.downloadToken,
      }).ok,
    ).toBe(true);

    // At exact expiry (0 ms remaining) -> status is expired and download fails closed.
    nowMs = BASE_TIME.getTime() + 60_000;
    const statusAtExpiry = sim.getReportStatus(access, {
      contractVersion: RPETC_CONTRACT_VERSION,
      operation: 'get_report_status',
      environment: 'certification',
      debtorRut: '76000001-9',
      taskId: created.data.taskId,
    });
    expect(statusAtExpiry).toMatchObject({ ok: true, data: { status: 'expired' } });
    if (statusAtExpiry.ok) {
      expect(projectRpetcDownloadToCoverage(null, statusAtExpiry.data, new Date(nowMs)).coverageStatus).toBe('missing');
    }
    expect(
      sim.downloadReport(access, {
        contractVersion: RPETC_CONTRACT_VERSION,
        operation: 'download_report',
        environment: 'certification',
        debtorRut: '76000001-9',
        taskId: created.data.taskId,
        downloadToken: statusBefore.data.downloadToken,
      }),
    ).toMatchObject({ ok: false, failureKind: 'task_expired' });
  });

  it('fails closed with contract_drift + requiresReview on every upstream format change', () => {
    const statusDriftModes: RpetcFormatDriftMode[] = [
      'extra_unexpected_field',
      'renamed_cutoff_field',
      'missing_cutoff_field',
      'html_error_page',
      'unknown_status_enum',
    ];
    for (const mode of statusDriftModes) {
      const sim = createRpetcDebtorSimulator({
        environment: 'certification',
        clock: () => BASE_TIME,
        defaultScript: { queuedPolls: 0, processingPolls: 0, terminalState: 'ready', statusDrift: mode },
      });
      const created = sim.createDebtorReport(makeAccess(), makeCreateRequest({ idempotencyKey: `s-${mode}` }));
      expect(created.ok).toBe(true);
      if (!created.ok) continue;
      expect(
        sim.getReportStatus(makeAccess(), {
          contractVersion: RPETC_CONTRACT_VERSION,
          operation: 'get_report_status',
          environment: 'certification',
          debtorRut: '76000001-9',
          taskId: created.data.taskId,
        }),
      ).toMatchObject({ ok: false, failureKind: 'contract_drift', requiresReview: true });
    }

    const downloadDriftModes: RpetcFormatDriftMode[] = [
      'extra_unexpected_field',
      'renamed_cutoff_field',
      'missing_cutoff_field',
      'html_error_page',
      'wrong_debtor_rut_in_record',
      'temporal_inversion_in_record',
    ];
    for (const mode of downloadDriftModes) {
      const sim = createRpetcDebtorSimulator({
        environment: 'certification',
        clock: () => BASE_TIME,
        defaultScript: {
          queuedPolls: 0,
          processingPolls: 0,
          terminalState: 'ready',
          records: [makeSyntheticCession()],
          downloadDrift: mode,
        },
      });
      const created = sim.createDebtorReport(makeAccess(), makeCreateRequest({ idempotencyKey: `d-${mode}` }));
      expect(created.ok).toBe(true);
      if (!created.ok) continue;
      const st = sim.getReportStatus(makeAccess(), {
        contractVersion: RPETC_CONTRACT_VERSION,
        operation: 'get_report_status',
        environment: 'certification',
        debtorRut: '76000001-9',
        taskId: created.data.taskId,
      });
      expect(st.ok).toBe(true);
      if (!st.ok || st.data.status !== 'ready') continue;
      expect(
        sim.downloadReport(makeAccess(), {
          contractVersion: RPETC_CONTRACT_VERSION,
          operation: 'download_report',
          environment: 'certification',
          debtorRut: '76000001-9',
          taskId: created.data.taskId,
          downloadToken: st.data.downloadToken,
        }),
      ).toMatchObject({ ok: false, failureKind: 'contract_drift', requiresReview: true });
    }
  });

  it('propagates upstream create errors and respects revocation mid-lifecycle', () => {
    const sim = createRpetcDebtorSimulator({
      environment: 'certification',
      clock: () => BASE_TIME,
      scriptsByIdempotencyKey: {
        'err-create': { failCreateWith: { retryable: true, message: 'synthetic 503 upstream unavailable' } },
      },
    });
    const access = makeAccess();
    expect(
      sim.createDebtorReport(access, makeCreateRequest({ idempotencyKey: 'err-create' })),
    ).toMatchObject({ ok: false, failureKind: 'upstream_error', retryable: true });

    // Create succeeds with active grant, then grant is revoked before status check -> blocked!
    const created = sim.createDebtorReport(access, makeCreateRequest({ idempotencyKey: 'revoke-midway' }));
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const revokedAccess = makeAccess({
      permission: { ...access.permission, status: 'revoked', revokedAt: BASE_TIME.toISOString() },
    });
    expect(
      sim.getReportStatus(revokedAccess, {
        contractVersion: RPETC_CONTRACT_VERSION,
        operation: 'get_report_status',
        environment: 'certification',
        debtorRut: '76000001-9',
        taskId: created.data.taskId,
      }),
    ).toMatchObject({ ok: false, failureKind: 'access_denied', accessBlockers: ['PERMISSION_REVOKED'] });
  });

  it('reconciles downloaded report against ready status and scopes idempotency keys by debtor and parameters', () => {
    const sim = createRpetcDebtorSimulator({
      environment: 'certification',
      clock: () => BASE_TIME,
      defaultScript: {
        queuedPolls: 0,
        processingPolls: 0,
        terminalState: 'ready',
        records: [makeSyntheticCession()],
      },
    });
    const accessA = makeAccess();
    const accessB = makeAccess({
      debtorEntity: { legalEntityId: 'entity-debtor-02', debtorRut: '76000004-3' },
      permission: { ...accessA.permission, debtorRut: '76000004-3' },
    });

    // Debtor A and Debtor B reusing the same idempotencyKey get separate isolated tasks.
    const createA = sim.createDebtorReport(accessA, makeCreateRequest({ idempotencyKey: 'shared-key' }));
    const createB = sim.createDebtorReport(
      accessB,
      makeCreateRequest({ debtorRut: '76000004-3', idempotencyKey: 'shared-key' }),
    );
    expect(createA.ok && createB.ok).toBe(true);
    if (!createA.ok || !createB.ok) return;
    expect(createA.data.taskId).not.toBe(createB.data.taskId);
    expect(createB.data.debtorRut).toBe('76000004-3');

    // Same debtor reusing idempotencyKey with a different period fails with idempotency_conflict.
    expect(
      sim.createDebtorReport(
        accessA,
        makeCreateRequest({ idempotencyKey: 'shared-key', periodFrom: '2026-10-01', periodTo: '2026-10-31' }),
      ),
    ).toMatchObject({ ok: false, failureKind: 'idempotency_conflict' });

    // Truncated or mismatched download relative to `ready` status never projects `complete`.
    const statusA = sim.getReportStatus(accessA, {
      contractVersion: RPETC_CONTRACT_VERSION,
      operation: 'get_report_status',
      environment: 'certification',
      debtorRut: '76000001-9',
      taskId: createA.data.taskId,
    });
    expect(statusA.ok).toBe(true);
    if (!statusA.ok || statusA.data.status !== 'ready') return;
    const dlA = sim.downloadReport(accessA, {
      contractVersion: RPETC_CONTRACT_VERSION,
      operation: 'download_report',
      environment: 'certification',
      debtorRut: '76000001-9',
      taskId: createA.data.taskId,
      downloadToken: statusA.data.downloadToken,
    });
    expect(dlA.ok).toBe(true);
    if (!dlA.ok) return;

    // Advertised recordCount = 1 vs truncated empty download -> partial STATUS_DOWNLOAD_MISMATCH.
    expect(
      projectRpetcDownloadToCoverage({ ...dlA.data, records: [] }, statusA.data, BASE_TIME),
    ).toMatchObject({ coverageStatus: 'partial', effectiveAt: null, reason: 'STATUS_DOWNLOAD_MISMATCH' });

    // Different taskId between status and download -> partial STATUS_DOWNLOAD_MISMATCH.
    expect(
      projectRpetcDownloadToCoverage({ ...dlA.data, taskId: 'other-task-id' }, statusA.data, BASE_TIME),
    ).toMatchObject({ coverageStatus: 'partial', effectiveAt: null, reason: 'STATUS_DOWNLOAD_MISMATCH' });

    // Formatted (dotted) RUTs in access context work consistently across create, status, and download.
    const formattedAccess = makeAccess({
      certificateActor: { ...accessA.certificateActor, actorRut: '11.111.111-1' },
      debtorEntity: { ...accessA.debtorEntity, debtorRut: '76.000.001-9' },
      permission: { ...accessA.permission, debtorRut: '76.000.001-9', actorRut: '11.111.111-1' },
    });
    const createdFmt = sim.createDebtorReport(formattedAccess, makeCreateRequest({ idempotencyKey: 'dotted-rut-ok' }));
    expect(createdFmt.ok).toBe(true);
    if (!createdFmt.ok) return;
    const statusFmt = sim.getReportStatus(formattedAccess, {
      contractVersion: RPETC_CONTRACT_VERSION,
      operation: 'get_report_status',
      environment: 'certification',
      debtorRut: '76.000.001-9',
      taskId: createdFmt.data.taskId,
    });
    expect(statusFmt.ok).toBe(true);
    if (!statusFmt.ok || statusFmt.data.status !== 'ready') return;
    expect(
      sim.downloadReport(formattedAccess, {
        contractVersion: RPETC_CONTRACT_VERSION,
        operation: 'download_report',
        environment: 'certification',
        debtorRut: '76.000.001-9',
        taskId: createdFmt.data.taskId,
        downloadToken: statusFmt.data.downloadToken,
      }).ok,
    ).toBe(true);

    // Whitespace-only folio is rejected after canonicalization.
    expect(RpetcDebtorCessionRecordSchema.safeParse({ ...makeSyntheticCession(), folio: '   ' }).success).toBe(false);
  });
});
