import crypto from 'node:crypto';
import {
  RPETC_CONTRACT_VERSION,
  RpetcAccessContextSchema,
  RpetcCreateDebtorReportRequestSchema,
  RpetcCreateDebtorReportResponseSchema,
  RpetcDownloadReportRequestSchema,
  RpetcDownloadReportResponseSchema,
  RpetcReportStatusRequestSchema,
  RpetcReportStatusResponseSchema,
  computeRecordsSha256,
  evaluateRpetcAccessReadiness,
  type RpetcAccessBlockCode,
  type RpetcAccessContext,
  type RpetcCreateDebtorReportRequest,
  type RpetcCreateDebtorReportResponse,
  type RpetcDebtorCessionRecord,
  type RpetcDownloadReportRequest,
  type RpetcDownloadReportResponse,
  type RpetcEnvironment,
  type RpetcReportStatusRequest,
  type RpetcReportStatusResponse,
} from './contract.js';

export type RpetcSimulatorFailureKind =
  | 'access_denied'
  | 'invalid_request'
  | 'idempotency_conflict'
  | 'future_period'
  | 'lost_response'
  | 'upstream_error'
  | 'task_not_found'
  | 'task_not_ready'
  | 'task_expired'
  | 'invalid_download_token'
  | 'contract_drift';

export type RpetcSimulatorResult<T> =
  | { readonly ok: true; readonly data: T }
  | {
      readonly ok: false;
      readonly failureKind: RpetcSimulatorFailureKind;
      readonly message: string;
      readonly retryable: boolean;
      readonly requiresReview?: boolean;
      readonly taskMayExist?: boolean;
      readonly accessBlockers?: readonly RpetcAccessBlockCode[];
    };

export type RpetcFormatDriftMode =
  | 'extra_unexpected_field'
  | 'renamed_cutoff_field'
  | 'missing_cutoff_field'
  | 'html_error_page'
  | 'unknown_status_enum'
  | 'wrong_debtor_rut_in_record'
  | 'temporal_inversion_in_record';

export interface RpetcScenarioScript {
  /** Number of `getReportStatus` calls returning `queued` before advancing (default 1). */
  readonly queuedPolls?: number;
  /** Number of `getReportStatus` calls returning `processing` before terminal state (default 1). */
  readonly processingPolls?: number;
  /** Terminal outcome once intermediate polls finish (default `'ready'`). */
  readonly terminalState?: 'ready' | 'empty' | 'failed';
  /** Error code when `terminalState === 'failed'`. */
  readonly failedErrorCode?: 'UPSTREAM_UNAVAILABLE' | 'RATE_LIMITED' | 'UPSTREAM_REJECTED' | 'DEBTOR_ACCESS_DENIED' | 'INVALID_PERIOD';
  readonly failedRetryable?: boolean;
  /** Task lifetime in milliseconds from `taskCreatedAt` (default 15 minutes). */
  readonly taskTtlMs?: number;
  /** Records returned on download when `terminalState === 'ready'`. */
  readonly records?: readonly RpetcDebtorCessionRecord[];
  /** Explicit report cutoff ISO timestamp (defaults to `clock()` when reaching terminal state). */
  readonly reportCutoffAt?: string;
  /** Simulate lost response after task creation (on 1st create call for an idempotencyKey). */
  readonly loseCreateResponseOnce?: boolean;
  /** Simulate lost response on status call number `N` (1-indexed). */
  readonly loseStatusResponseOnPoll?: number;
  /** Simulate lost response on 1st download call. */
  readonly loseDownloadResponseOnce?: boolean;
  /** Simulate upstream HTTP/transport error immediately on create. */
  readonly failCreateWith?: { readonly retryable: boolean; readonly message: string };
  /** Inject raw upstream contract drift on status or download so strict parser rejects it. */
  readonly statusDrift?: RpetcFormatDriftMode;
  readonly downloadDrift?: RpetcFormatDriftMode;
}

interface SimulatedTask {
  readonly taskId: string;
  readonly idempotencyKey: string;
  readonly environment: RpetcEnvironment;
  readonly debtorRut: string;
  readonly actorRut: string;
  readonly periodFrom: string;
  readonly periodTo: string;
  readonly taskCreatedAt: string;
  readonly expiresAt: string;
  readonly downloadToken: string;
  readonly script: RpetcScenarioScript;
  polls: number;
  statusLossTriggered: boolean;
  downloadLossTriggered: boolean;
  reportCutoffAt: string | null;
}

export interface RpetcDebtorSimulatorOptions {
  readonly environment: RpetcEnvironment;
  readonly clock: () => Date;
  readonly defaultScript?: RpetcScenarioScript;
  readonly scriptsByIdempotencyKey?: Readonly<Record<string, RpetcScenarioScript>>;
}

export interface RpetcDebtorSimulator {
  readonly environment: RpetcEnvironment;
  createDebtorReport(
    access: RpetcAccessContext,
    rawRequest: unknown,
  ): RpetcSimulatorResult<RpetcCreateDebtorReportResponse>;
  getReportStatus(
    access: RpetcAccessContext,
    rawRequest: unknown,
  ): RpetcSimulatorResult<RpetcReportStatusResponse>;
  downloadReport(
    access: RpetcAccessContext,
    rawRequest: unknown,
  ): RpetcSimulatorResult<RpetcDownloadReportResponse>;
  /** Diagnostic helper for #11 tests: inspects how many distinct tasks exist internally. */
  getInternalTaskCount(): number;
}

function isoUtc(date: Date): string {
  return date.toISOString();
}

function injectDriftPayload(base: Record<string, unknown>, mode: RpetcFormatDriftMode): unknown {
  switch (mode) {
    case 'extra_unexpected_field':
      return { ...base, unannouncedSiiField: 'unexpected-v2-value' };
    case 'renamed_cutoff_field': {
      const copy = { ...base };
      const cutoff = copy.reportCutoffAt;
      delete copy.reportCutoffAt;
      return { ...copy, fechaCorteInforme: cutoff };
    }
    case 'missing_cutoff_field': {
      const copy = { ...base };
      delete copy.reportCutoffAt;
      return copy;
    }
    case 'html_error_page':
      return '<!doctype html><html><body><h1>Servicio temporalmente no disponible</h1></body></html>';
    case 'unknown_status_enum':
      return { ...base, status: 'EN_COLA_V2' };
    case 'wrong_debtor_rut_in_record': {
      const records = Array.isArray(base.records) ? base.records : [];
      const mutated = records.map((rec, idx) =>
        idx === 0 && rec && typeof rec === 'object'
          ? { ...rec, debtorRut: '76000004-3' }
          : rec,
      );
      return { ...base, records: mutated };
    }
    case 'temporal_inversion_in_record': {
      const records = Array.isArray(base.records) ? base.records : [];
      const mutated = records.map((rec, idx) =>
        idx === 0 && rec && typeof rec === 'object'
          ? { ...rec, inscribedAt: '2099-01-01T00:00:00.000Z' }
          : rec,
      );
      return { ...base, records: mutated };
    }
  }
}

/**
 * 100% network-free, deterministic simulator for the SII RPETC debtor report lifecycle.
 * Zero `fetch`, zero sockets, zero wall-clock reads (`clock` is injected).
 */
export function createRpetcDebtorSimulator(
  options: RpetcDebtorSimulatorOptions,
): RpetcDebtorSimulator {
  const { environment, clock, defaultScript = {}, scriptsByIdempotencyKey = {} } = options;
  const tasksById = new Map<string, SimulatedTask>();
  const tasksByIdempotencyKey = new Map<string, SimulatedTask>();
  const lostCreateOnceKeys = new Set<string>();
  let sequence = 0;

  function resolveScript(idempotencyKey: string): RpetcScenarioScript {
    return scriptsByIdempotencyKey[idempotencyKey] ?? defaultScript;
  }

  return {
    environment,

    getInternalTaskCount(): number {
      return tasksById.size;
    },

    createDebtorReport(
      access: RpetcAccessContext,
      rawRequest: unknown,
    ): RpetcSimulatorResult<RpetcCreateDebtorReportResponse> {
      const now = clock();
      const parsedAccess = RpetcAccessContextSchema.safeParse(access);
      const gate = evaluateRpetcAccessReadiness(access, environment, 'create_debtor_report', now);
      if (!gate.allowed || !parsedAccess.success) {
        return {
          ok: false,
          failureKind: 'access_denied',
          message: `RPETC access denied: ${gate.blockers.join(', ')}`,
          retryable: false,
          accessBlockers: gate.blockers,
        };
      }
      const normAccess = parsedAccess.data;

      const parsedReq = RpetcCreateDebtorReportRequestSchema.safeParse(rawRequest);
      if (!parsedReq.success) {
        return {
          ok: false,
          failureKind: 'invalid_request',
          message: 'RPETC create_debtor_report request failed strict contract validation',
          retryable: false,
        };
      }
      const req: RpetcCreateDebtorReportRequest = parsedReq.data;
      if (req.environment !== environment) {
        return {
          ok: false,
          failureKind: 'access_denied',
          message: 'Request environment does not match simulator environment',
          retryable: false,
          accessBlockers: ['ENVIRONMENT_MISMATCH'],
        };
      }
      if (req.debtorRut !== normAccess.debtorEntity.debtorRut) {
        return {
          ok: false,
          failureKind: 'access_denied',
          message: 'Request debtorRut does not match authorized debtor entity',
          retryable: false,
          accessBlockers: ['DEBTOR_MISMATCH'],
        };
      }
      if (req.actorRut !== normAccess.certificateActor.actorRut) {
        return {
          ok: false,
          failureKind: 'access_denied',
          message: 'Request actorRut does not match certificate actor',
          retryable: false,
          accessBlockers: ['ACTOR_MISMATCH'],
        };
      }

      // Reject future report periods relative to injected UTC clock date.
      const todayUtc = isoUtc(now).slice(0, 10);
      if (req.periodTo > todayUtc) {
        return {
          ok: false,
          failureKind: 'future_period',
          message: 'periodTo cannot be in the future relative to current evaluation date',
          retryable: false,
        };
      }

      const script = resolveScript(req.idempotencyKey);
      if (script.failCreateWith) {
        return {
          ok: false,
          failureKind: 'upstream_error',
          message: script.failCreateWith.message,
          retryable: script.failCreateWith.retryable,
        };
      }

      // Scope idempotency keys per debtor and reject parameter conflicts on replay.
      const scopedIdempotencyKey = `${req.debtorRut}:${req.idempotencyKey}`;
      const existing = tasksByIdempotencyKey.get(scopedIdempotencyKey);
      if (existing) {
        if (
          existing.periodFrom !== req.periodFrom ||
          existing.periodTo !== req.periodTo ||
          existing.actorRut !== req.actorRut
        ) {
          return {
            ok: false,
            failureKind: 'idempotency_conflict',
            message: 'idempotencyKey already used for a different reporting window or actor',
            retryable: false,
          };
        }
        return {
          ok: true,
          data: RpetcCreateDebtorReportResponseSchema.parse({
            contractVersion: RPETC_CONTRACT_VERSION,
            environment: existing.environment,
            taskId: existing.taskId,
            debtorRut: existing.debtorRut,
            periodFrom: existing.periodFrom,
            periodTo: existing.periodTo,
            status: 'queued',
            taskCreatedAt: existing.taskCreatedAt,
            expiresAt: existing.expiresAt,
          }),
        };
      }

      sequence += 1;
      const taskId = `rpetc-sim-${environment}-${String(sequence).padStart(4, '0')}`;
      const ttlMs = script.taskTtlMs ?? 15 * 60 * 1000;
      const taskCreatedAt = isoUtc(now);
      const expiresAt = isoUtc(new Date(now.getTime() + ttlMs));
      const downloadToken = crypto
        .createHash('sha256')
        .update(`${taskId}:${scopedIdempotencyKey}:token`)
        .digest('hex')
        .slice(0, 32);

      const task: SimulatedTask = {
        taskId,
        idempotencyKey: req.idempotencyKey,
        environment,
        debtorRut: req.debtorRut,
        actorRut: req.actorRut,
        periodFrom: req.periodFrom,
        periodTo: req.periodTo,
        taskCreatedAt,
        expiresAt,
        downloadToken,
        script,
        polls: 0,
        statusLossTriggered: false,
        downloadLossTriggered: false,
        reportCutoffAt: script.reportCutoffAt ?? null,
      };
      tasksById.set(taskId, task);
      tasksByIdempotencyKey.set(scopedIdempotencyKey, task);

      if (script.loseCreateResponseOnce && !lostCreateOnceKeys.has(scopedIdempotencyKey)) {
        lostCreateOnceKeys.add(scopedIdempotencyKey);
        return {
          ok: false,
          failureKind: 'lost_response',
          message: 'Response lost after upstream accepted task creation; retry with same idempotencyKey',
          retryable: true,
          taskMayExist: true,
        };
      }

      return {
        ok: true,
        data: RpetcCreateDebtorReportResponseSchema.parse({
          contractVersion: RPETC_CONTRACT_VERSION,
          environment,
          taskId,
          debtorRut: req.debtorRut,
          periodFrom: req.periodFrom,
          periodTo: req.periodTo,
          status: 'queued',
          taskCreatedAt,
          expiresAt,
        }),
      };
    },

    getReportStatus(
      access: RpetcAccessContext,
      rawRequest: unknown,
    ): RpetcSimulatorResult<RpetcReportStatusResponse> {
      const now = clock();
      const parsedAccess = RpetcAccessContextSchema.safeParse(access);
      const gate = evaluateRpetcAccessReadiness(access, environment, 'get_report_status', now);
      if (!gate.allowed || !parsedAccess.success) {
        return {
          ok: false,
          failureKind: 'access_denied',
          message: `RPETC access denied: ${gate.blockers.join(', ')}`,
          retryable: false,
          accessBlockers: gate.blockers,
        };
      }
      const normAccess = parsedAccess.data;

      const parsedReq = RpetcReportStatusRequestSchema.safeParse(rawRequest);
      if (!parsedReq.success) {
        return {
          ok: false,
          failureKind: 'invalid_request',
          message: 'RPETC get_report_status request failed strict contract validation',
          retryable: false,
        };
      }
      const req: RpetcReportStatusRequest = parsedReq.data;
      if (req.environment !== environment) {
        return {
          ok: false,
          failureKind: 'access_denied',
          message: 'Request environment does not match simulator environment',
          retryable: false,
          accessBlockers: ['ENVIRONMENT_MISMATCH'],
        };
      }
      if (req.debtorRut !== normAccess.debtorEntity.debtorRut) {
        return {
          ok: false,
          failureKind: 'access_denied',
          message: 'Request debtorRut does not match authorized debtor entity',
          retryable: false,
          accessBlockers: ['DEBTOR_MISMATCH'],
        };
      }

      const task = tasksById.get(req.taskId);
      if (!task || task.debtorRut !== req.debtorRut) {
        return {
          ok: false,
          failureKind: 'task_not_found',
          message: 'RPETC report task not found for this debtor',
          retryable: false,
        };
      }

      task.polls += 1;
      if (
        task.script.loseStatusResponseOnPoll !== undefined &&
        task.polls === task.script.loseStatusResponseOnPoll &&
        !task.statusLossTriggered
      ) {
        task.statusLossTriggered = true;
        return {
          ok: false,
          failureKind: 'lost_response',
          message: 'Status response lost in transit',
          retryable: true,
          taskMayExist: true,
        };
      }

      const checkedAt = isoUtc(now);
      const expiresMs = Date.parse(task.expiresAt);
      if (now.getTime() >= expiresMs) {
        return {
          ok: true,
          data: RpetcReportStatusResponseSchema.parse({
            contractVersion: RPETC_CONTRACT_VERSION,
            environment: task.environment,
            taskId: task.taskId,
            debtorRut: task.debtorRut,
            taskCreatedAt: task.taskCreatedAt,
            checkedAt,
            status: 'expired',
            expiredAt: task.expiresAt,
          }),
        };
      }

      const queuedPolls = task.script.queuedPolls ?? 1;
      const processingPolls = task.script.processingPolls ?? 1;
      let rawResponse: unknown;

      if (task.polls <= queuedPolls) {
        rawResponse = {
          contractVersion: RPETC_CONTRACT_VERSION,
          environment: task.environment,
          taskId: task.taskId,
          debtorRut: task.debtorRut,
          taskCreatedAt: task.taskCreatedAt,
          checkedAt,
          status: 'queued',
          expiresAt: task.expiresAt,
          retryAfterSeconds: 5,
        };
      } else if (task.polls <= queuedPolls + processingPolls) {
        rawResponse = {
          contractVersion: RPETC_CONTRACT_VERSION,
          environment: task.environment,
          taskId: task.taskId,
          debtorRut: task.debtorRut,
          taskCreatedAt: task.taskCreatedAt,
          checkedAt,
          status: 'processing',
          expiresAt: task.expiresAt,
          retryAfterSeconds: 5,
        };
      } else {
        const terminal = task.script.terminalState ?? 'ready';
        if (terminal === 'failed') {
          rawResponse = {
            contractVersion: RPETC_CONTRACT_VERSION,
            environment: task.environment,
            taskId: task.taskId,
            debtorRut: task.debtorRut,
            taskCreatedAt: task.taskCreatedAt,
            checkedAt,
            status: 'failed',
            errorCode: task.script.failedErrorCode ?? 'UPSTREAM_UNAVAILABLE',
            retryable: task.script.failedRetryable ?? true,
          };
        } else if (terminal === 'empty') {
          task.reportCutoffAt ??= checkedAt;
          rawResponse = {
            contractVersion: RPETC_CONTRACT_VERSION,
            environment: task.environment,
            taskId: task.taskId,
            debtorRut: task.debtorRut,
            taskCreatedAt: task.taskCreatedAt,
            checkedAt,
            status: 'empty',
            reportCutoffAt: task.reportCutoffAt,
            expiresAt: task.expiresAt,
            recordCount: 0,
          };
        } else {
          task.reportCutoffAt ??= checkedAt;
          const records = task.script.records ?? [];
          rawResponse = {
            contractVersion: RPETC_CONTRACT_VERSION,
            environment: task.environment,
            taskId: task.taskId,
            debtorRut: task.debtorRut,
            taskCreatedAt: task.taskCreatedAt,
            checkedAt,
            status: 'ready',
            reportCutoffAt: task.reportCutoffAt,
            expiresAt: task.expiresAt,
            downloadToken: task.downloadToken,
            recordCount: records.length,
          };
        }
      }

      if (task.script.statusDrift) {
        rawResponse = injectDriftPayload(rawResponse as Record<string, unknown>, task.script.statusDrift);
      }

      const validated = RpetcReportStatusResponseSchema.safeParse(rawResponse);
      if (!validated.success) {
        return {
          ok: false,
          failureKind: 'contract_drift',
          message: 'Upstream RPETC status payload violated strict v1 contract; manual review required',
          retryable: false,
          requiresReview: true,
        };
      }
      return { ok: true, data: validated.data };
    },

    downloadReport(
      access: RpetcAccessContext,
      rawRequest: unknown,
    ): RpetcSimulatorResult<RpetcDownloadReportResponse> {
      const now = clock();
      const parsedAccess = RpetcAccessContextSchema.safeParse(access);
      const gate = evaluateRpetcAccessReadiness(access, environment, 'download_report', now);
      if (!gate.allowed || !parsedAccess.success) {
        return {
          ok: false,
          failureKind: 'access_denied',
          message: `RPETC access denied: ${gate.blockers.join(', ')}`,
          retryable: false,
          accessBlockers: gate.blockers,
        };
      }
      const normAccess = parsedAccess.data;

      const parsedReq = RpetcDownloadReportRequestSchema.safeParse(rawRequest);
      if (!parsedReq.success) {
        return {
          ok: false,
          failureKind: 'invalid_request',
          message: 'RPETC download_report request failed strict contract validation',
          retryable: false,
        };
      }
      const req: RpetcDownloadReportRequest = parsedReq.data;
      if (req.environment !== environment) {
        return {
          ok: false,
          failureKind: 'access_denied',
          message: 'Request environment does not match simulator environment',
          retryable: false,
          accessBlockers: ['ENVIRONMENT_MISMATCH'],
        };
      }
      if (req.debtorRut !== normAccess.debtorEntity.debtorRut) {
        return {
          ok: false,
          failureKind: 'access_denied',
          message: 'Request debtorRut does not match authorized debtor entity',
          retryable: false,
          accessBlockers: ['DEBTOR_MISMATCH'],
        };
      }

      const task = tasksById.get(req.taskId);
      if (!task || task.debtorRut !== req.debtorRut) {
        return {
          ok: false,
          failureKind: 'task_not_found',
          message: 'RPETC report task not found for this debtor',
          retryable: false,
        };
      }

      if (task.script.loseDownloadResponseOnce && !task.downloadLossTriggered) {
        task.downloadLossTriggered = true;
        return {
          ok: false,
          failureKind: 'lost_response',
          message: 'Download response lost in transit',
          retryable: true,
          taskMayExist: true,
        };
      }

      if (now.getTime() >= Date.parse(task.expiresAt)) {
        return {
          ok: false,
          failureKind: 'task_expired',
          message: 'RPETC report download expired; create a new debtor report task',
          retryable: false,
        };
      }

      const queuedPolls = task.script.queuedPolls ?? 1;
      const processingPolls = task.script.processingPolls ?? 1;
      const terminal = task.script.terminalState ?? 'ready';
      if (task.polls <= queuedPolls + processingPolls || terminal !== 'ready') {
        return {
          ok: false,
          failureKind: 'task_not_ready',
          message: 'RPETC report is not in ready state for download',
          retryable: terminal === 'ready',
        };
      }

      if (req.downloadToken !== task.downloadToken) {
        return {
          ok: false,
          failureKind: 'invalid_download_token',
          message: 'Invalid download token for RPETC report task',
          retryable: false,
        };
      }

      const records = [...(task.script.records ?? [])];
      const reportCutoffAt = task.reportCutoffAt ?? isoUtc(now);
      let rawResponse: unknown = {
        contractVersion: RPETC_CONTRACT_VERSION,
        environment: task.environment,
        debtorRut: task.debtorRut,
        taskId: task.taskId,
        periodFrom: task.periodFrom,
        periodTo: task.periodTo,
        taskCreatedAt: task.taskCreatedAt,
        reportCutoffAt,
        downloadedAt: isoUtc(now),
        formatVersion: 'rpetc.debtor_report.v1',
        payloadSha256: computeRecordsSha256(records),
        records,
      };

      if (task.script.downloadDrift) {
        rawResponse = injectDriftPayload(rawResponse as Record<string, unknown>, task.script.downloadDrift);
      }

      const validated = RpetcDownloadReportResponseSchema.safeParse(rawResponse);
      if (!validated.success) {
        return {
          ok: false,
          failureKind: 'contract_drift',
          message: 'Upstream RPETC download payload violated strict v1 contract; manual review required',
          retryable: false,
          requiresReview: true,
        };
      }
      return { ok: true, data: validated.data };
    },
  };
}
