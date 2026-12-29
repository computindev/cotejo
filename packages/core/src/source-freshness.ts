import { z } from 'zod';
import { chileDayMs, isoDay } from './rpetc-coverage.js';
import { purchasesDeadlineMs } from './purchases-coverage.js';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Canonical freshness TTL cap across manual file sources (24h). */
export const SOURCE_SNAPSHOT_TTL_MS = 24 * 60 * 60 * 1000;

/** Maximum tolerated future clock skew on user-attested download timestamps (5 min). */
export const SOURCE_CLOCK_SKEW_MS = 5 * 60 * 1000;

export const EvidenceSourceSchema = z.enum(['sii_rcv', 'sii_rpetc', 'bank_feed']);
export type EvidenceSource = z.infer<typeof EvidenceSourceSchema>;

export const DownloadTimestampOriginSchema = z.enum([
  'attested_download',
  'server_received_fallback',
  'missing',
]);
export type DownloadTimestampOrigin = z.infer<typeof DownloadTimestampOriginSchema>;

export const CoveredPeriodSchema = z.object({
  /** Inclusive calendar start date (`YYYY-MM-DD`). */
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  /** Inclusive calendar end date (`YYYY-MM-DD`). */
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  granularity: z.enum(['month', 'day_range']),
  declared: z.boolean(),
});
export type CoveredPeriod = z.infer<typeof CoveredPeriodSchema>;

export interface SourceFreshnessPolicy {
  source: EvidenceSource;
  downloadTimestampRequired: boolean;
  maxTtlMs: number;
  maxFutureSkewMs: number;
  periodGranularity: 'month' | 'day_range';
  closedMonthGraceDay: number | null;
  reimportRenewalRule:
    | 'downgrade_to_partial_and_preserve_deadline'
    | 'clamp_deadline_and_downgrade_if_expired';
  missingOrUncertainAction:
    | 'request_rpetc_evidence'
    | 'request_rcv_evidence'
    | 'request_bank_statement';
  summaryEs: string;
}

/**
 * Canonical freshness and validity policy per financial evidence source.
 * Pure, deterministic, and shared across ingestion, readiness evaluation, and docs.
 */
export const SOURCE_FRESHNESS_POLICIES: Readonly<Record<EvidenceSource, SourceFreshnessPolicy>> = {
  sii_rpetc: {
    source: 'sii_rpetc',
    downloadTimestampRequired: true,
    maxTtlMs: SOURCE_SNAPSHOT_TTL_MS,
    maxFutureSkewMs: SOURCE_CLOCK_SKEW_MS,
    periodGranularity: 'day_range',
    closedMonthGraceDay: null,
    reimportRenewalRule: 'downgrade_to_partial_and_preserve_deadline',
    missingOrUncertainAction: 'request_rpetc_evidence',
    summaryEs:
      'Exige fecha de descarga atestiguada (downloadedAt), período contiguo emisión→corte en America/Santiago y vigencia <=24h; reimportar bytes antiguos nunca renueva.',
  },
  sii_rcv: {
    source: 'sii_rcv',
    downloadTimestampRequired: false,
    maxTtlMs: SOURCE_SNAPSHOT_TTL_MS,
    maxFutureSkewMs: SOURCE_CLOCK_SKEW_MS,
    periodGranularity: 'month',
    closedMonthGraceDay: 9,
    reimportRenewalRule: 'clamp_deadline_and_downgrade_if_expired',
    missingOrUncertainAction: 'request_rcv_evidence',
    summaryEs:
      'Cubre el mes calendario declarado (RCV_COMPRA_REGISTRO_<RUT>_<YYYYMM>.csv); usa downloadedAt atestiguado si se entrega o recepción del servidor, dura 24h mientras el mes esté abierto (< día 9 del mes siguiente en Chile) y reimportar bytes vencidos nunca renueva.',
  },
  bank_feed: {
    source: 'bank_feed',
    downloadTimestampRequired: false,
    maxTtlMs: SOURCE_SNAPSHOT_TTL_MS,
    maxFutureSkewMs: SOURCE_CLOCK_SKEW_MS,
    periodGranularity: 'day_range',
    closedMonthGraceDay: null,
    reimportRenewalRule: 'clamp_deadline_and_downgrade_if_expired',
    missingOrUncertainAction: 'request_bank_statement',
    summaryEs:
      'Cubre el rango diario declarado o de movimientos acotado al día calendario en Chile de la descarga; usa downloadedAt atestiguado si se entrega o recepción del servidor, dura 24h y reimportar bytes vencidos nunca renueva.',
  },
} as const;

export type SourceDownloadTimeError =
  | 'RPETC_DOWNLOAD_TIME_REQUIRED'
  | 'RPETC_DOWNLOAD_TIME_IN_FUTURE'
  | 'RCV_DOWNLOAD_TIME_INVALID'
  | 'RCV_DOWNLOAD_TIME_IN_FUTURE'
  | 'BANK_DOWNLOAD_TIME_INVALID'
  | 'BANK_DOWNLOAD_TIME_IN_FUTURE';

export type ResolvedSourceDownloadTime =
  | {
      ok: true;
      source: EvidenceSource;
      /** Effective evidence timestamp anchoring TTL calculations. */
      effectiveAt: Date;
      /** Explicit attested download timestamp, or null when falling back to server receipt time. */
      attestedDownloadAt: Date | null;
      origin: 'attested_download' | 'server_received_fallback';
    }
  | {
      ok: false;
      source: EvidenceSource;
      error: SourceDownloadTimeError;
    };

/**
 * Pure, deterministic download-time resolver shared by guided upload (`/api/uploads/commit`)
 * and direct ingestion API (`/api/ingest/*`) for all three sources.
 */
export function resolveSourceDownloadTime(
  source: EvidenceSource,
  rawDownloadedAt: string | undefined,
  receivedAt: Date,
): ResolvedSourceDownloadTime {
  const receivedMs = receivedAt.getTime();
  if (!Number.isFinite(receivedMs)) {
    return {
      ok: false,
      source,
      error:
        source === 'sii_rpetc'
          ? 'RPETC_DOWNLOAD_TIME_REQUIRED'
          : source === 'sii_rcv'
            ? 'RCV_DOWNLOAD_TIME_INVALID'
            : 'BANK_DOWNLOAD_TIME_INVALID',
    };
  }

  if (rawDownloadedAt === undefined || rawDownloadedAt.trim() === '') {
    if (source === 'sii_rpetc') {
      return { ok: false, source, error: 'RPETC_DOWNLOAD_TIME_REQUIRED' };
    }
    return {
      ok: true,
      source,
      effectiveAt: new Date(receivedMs),
      attestedDownloadAt: null,
      origin: 'server_received_fallback',
    };
  }

  const parsedMs = Date.parse(rawDownloadedAt);
  if (!Number.isFinite(parsedMs)) {
    return {
      ok: false,
      source,
      error:
        source === 'sii_rpetc'
          ? 'RPETC_DOWNLOAD_TIME_REQUIRED'
          : source === 'sii_rcv'
            ? 'RCV_DOWNLOAD_TIME_INVALID'
            : 'BANK_DOWNLOAD_TIME_INVALID',
    };
  }

  if (parsedMs > receivedMs + SOURCE_CLOCK_SKEW_MS) {
    return {
      ok: false,
      source,
      error:
        source === 'sii_rpetc'
          ? 'RPETC_DOWNLOAD_TIME_IN_FUTURE'
          : source === 'sii_rcv'
            ? 'RCV_DOWNLOAD_TIME_IN_FUTURE'
            : 'BANK_DOWNLOAD_TIME_IN_FUTURE',
    };
  }

  // Tolerated future skew (<= 5 min) is clamped to `receivedAt` so it never extends TTL.
  const clamped = new Date(Math.min(parsedMs, receivedMs));
  return {
    ok: true,
    source,
    effectiveAt: clamped,
    attestedDownloadAt: clamped,
    origin: 'attested_download',
  };
}

/**
 * Half-open `[windowStart, windowEnd)` UTC-midnight window for an SII RCV month (`YYYYMM`).
 */
export function computeRcvMonthWindow(
  month: string,
): { windowStart: Date; windowEnd: Date } | null {
  if (!/^\d{4}(?:0[1-9]|1[0-2])$/.test(month)) return null;
  const year = Number(month.slice(0, 4));
  const monthIdx = Number(month.slice(4, 6)) - 1;
  return {
    windowStart: new Date(Date.UTC(year, monthIdx, 1)),
    windowEnd: new Date(Date.UTC(year, monthIdx + 1, 1)),
  };
}

/**
 * Half-open `[windowStart, windowEnd)` UTC-midnight window for an inclusive calendar day range
 * (`YYYY-MM-DD` .. `YYYY-MM-DD`), matching `rpetcQueryWindow`.
 */
export function computeDayRangeWindow(
  from: string,
  to: string,
): { windowStart: Date; windowEnd: Date } | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) return null;
  const startMs = Date.parse(`${from}T00:00:00Z`);
  const endInclusiveMs = Date.parse(`${to}T00:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endInclusiveMs) || startMs > endInclusiveMs) {
    return null;
  }
  return {
    windowStart: new Date(startMs),
    windowEnd: new Date(endInclusiveMs + DAY_MS),
  };
}

/**
 * Returns true when an `sii_rcv` full-month `REGISTRO` snapshot (covering an exact calendar
 * month `[YYYY-MM-01T00:00:00Z, nextMonth-01T00:00:00Z)`) was downloaded on or after day 9 of
 * the following Chilean calendar month (`America/Santiago`), placing the month outside the
 * 8-day Ley 19.983 claim window.
 */
export function isClosedRcvMonthSnapshot(snapshot: {
  effectiveAt: Date;
  windowStart: Date | null;
  windowEnd: Date | null;
}): boolean {
  if (!snapshot.windowStart || !snapshot.windowEnd) return false;
  const start = snapshot.windowStart;
  const end = snapshot.windowEnd;
  if (
    start.getUTCHours() !== 0 ||
    start.getUTCMinutes() !== 0 ||
    start.getUTCSeconds() !== 0 ||
    start.getUTCMilliseconds() !== 0 ||
    start.getUTCDate() !== 1
  ) {
    return false;
  }
  const expectedNextMonthMs = Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1);
  if (end.getTime() !== expectedNextMonthMs) return false;
  return chileDayMs(snapshot.effectiveAt) >= expectedNextMonthMs + 8 * DAY_MS;
}

/**
 * Formats an inclusive `{ from, to }` covered period from stored half-open `[windowStart, windowEnd)`.
 * For `sii_rpetc` and `bank_feed`, clamps the upper bound to the Chile calendar day (`America/Santiago`)
 * of `effectiveAt` so a file never claims to prove days after it was downloaded.
 */
export function formatCoveredPeriodFromWindow(
  source: EvidenceSource,
  snapshot: {
    effectiveAt: Date;
    windowStart: Date | null;
    windowEnd: Date | null;
  },
): { from: string; to: string } | null {
  if (!snapshot.windowStart || !snapshot.windowEnd) return null;
  const fromMs = snapshot.windowStart.getTime();
  const endMsRaw = snapshot.windowEnd.getTime();
  const normalizedEndMs =
    ((endMsRaw % DAY_MS) + DAY_MS) % DAY_MS === DAY_MS - 1 ? endMsRaw + 1 : endMsRaw;
  const rawToMs = normalizedEndMs - DAY_MS;
  if (!Number.isFinite(fromMs) || !Number.isFinite(rawToMs)) return null;
  const toMs =
    source === 'sii_rcv'
      ? rawToMs
      : Math.min(rawToMs, chileDayMs(snapshot.effectiveAt));
  return fromMs <= toMs ? { from: isoDay(fromMs), to: isoDay(toMs) } : null;
}

export type SourceFreshnessReasonCode =
  | 'FRESH_COMPLETE'
  | 'RPETC_DOWNLOAD_TIME_REQUIRED'
  | 'COVERED_PERIOD_UNCERTAIN'
  | 'SOURCE_SNAPSHOT_INCOMPLETE'
  | 'SOURCE_SNAPSHOT_EXPIRED'
  | 'REIMPORT_CANNOT_RENEW_FRESHNESS';

export interface EvaluateSourceSnapshotFreshnessInput {
  source: EvidenceSource;
  status: 'complete' | 'partial' | 'failed';
  coveredPeriod: CoveredPeriod | null;
  attestedDownloadAt: Date | null;
  receivedAt: Date;
  declaredValidUntil: Date | null;
  evaluatedAt: Date;
  /** True when identical payload bytes were re-imported without fresh-download attestation. */
  reimportedWithoutFreshAttestation?: boolean;
  /**
   * Optional SII RCV closed-month metadata (`REGISTRO`, all document types, month `YYYYMM`,
   * zero unanswered unread rows) used to evaluate post-day-9 closed-month validity.
   */
  rcvClosedMonthScope?: {
    month: string;
    allDocumentTypes: boolean;
    hasUnansweredUnreadRows: boolean;
  };
}

export interface SourceSnapshotFreshnessEvaluation {
  source: EvidenceSource;
  coveredPeriod: CoveredPeriod | null;
  attestedDownloadAt: Date | null;
  downloadTimestampOrigin: DownloadTimestampOrigin;
  receivedAt: Date;
  validUntil: Date | null;
  usable: boolean;
  holdOperation: boolean;
  reasonCode: SourceFreshnessReasonCode;
  requiredAction:
    | 'none'
    | 'request_rpetc_evidence'
    | 'request_rcv_evidence'
    | 'request_bank_statement';
}

/**
 * Pure, fail-closed freshness evaluation for a single source snapshot (`sii_rcv`, `sii_rpetc`, `bank_feed`).
 * Whenever a mandatory timestamp, covered period, or freshness guarantee is missing, uncertain,
 * incomplete, expired, or stems from a non-attested re-import, returns `usable: false`,
 * `holdOperation: true`, and names the exact evidence to request.
 */
export function evaluateSourceSnapshotFreshness(
  input: EvaluateSourceSnapshotFreshnessInput,
): SourceSnapshotFreshnessEvaluation {
  const policy = SOURCE_FRESHNESS_POLICIES[input.source];
  const { source, status, attestedDownloadAt, receivedAt, declaredValidUntil, evaluatedAt } = input;
  const effectiveAnchor = attestedDownloadAt ?? (policy.downloadTimestampRequired ? null : receivedAt);
  const downloadTimestampOrigin: DownloadTimestampOrigin = attestedDownloadAt
    ? 'attested_download'
    : policy.downloadTimestampRequired
      ? 'missing'
      : 'server_received_fallback';

  // Clamp coveredPeriod upper bound by Chile calendar day of the effective download timestamp
  // for day-range sources (`sii_rpetc`, `bank_feed`) so future days are never claimed as covered.
  let coveredPeriod: CoveredPeriod | null = input.coveredPeriod;
  if (coveredPeriod && effectiveAnchor && policy.periodGranularity === 'day_range') {
    const downloadDay = isoDay(chileDayMs(effectiveAnchor));
    if (coveredPeriod.from > downloadDay) {
      coveredPeriod = null;
    } else if (coveredPeriod.to > downloadDay) {
      coveredPeriod = { ...coveredPeriod, to: downloadDay };
    }
  }

  const fail = (
    reasonCode: Exclude<SourceFreshnessReasonCode, 'FRESH_COMPLETE'>,
    validUntil: Date | null,
  ): SourceSnapshotFreshnessEvaluation => ({
    source,
    coveredPeriod,
    attestedDownloadAt,
    downloadTimestampOrigin,
    receivedAt,
    validUntil,
    usable: false,
    holdOperation: true,
    reasonCode,
    requiredAction: policy.missingOrUncertainAction,
  });

  if (!effectiveAnchor) {
    return fail('RPETC_DOWNLOAD_TIME_REQUIRED', null);
  }

  if (input.reimportedWithoutFreshAttestation) {
    return fail('REIMPORT_CANNOT_RENEW_FRESHNESS', declaredValidUntil);
  }

  if (status !== 'complete') {
    return fail('SOURCE_SNAPSHOT_INCOMPLETE', null);
  }

  // RPETC and bank_feed require an explicit covered period; RCV without scope cannot prove
  // full-month closed coverage when strict period verification is evaluated.
  if (!coveredPeriod) {
    return fail('COVERED_PERIOD_UNCERTAIN', null);
  }

  const maxDeadlineMs = Math.min(
    effectiveAnchor.getTime() + policy.maxTtlMs,
    receivedAt.getTime() + policy.maxTtlMs,
    declaredValidUntil ? declaredValidUntil.getTime() : Infinity,
  );

  // Special SII RCV rule: if `REGISTRO` all-doc-types was downloaded on/after day 9 of the
  // next Chile calendar month (`America/Santiago`), `purchasesDeadlineMs` recognizes the month
  // as closed (no longer within the 8-day claim window), while still respecting any explicit
  // `declaredValidUntil` cap if supplied.
  let computedDeadlineMs = maxDeadlineMs;
  if (
    source === 'sii_rcv' &&
    input.rcvClosedMonthScope &&
    input.rcvClosedMonthScope.allDocumentTypes &&
    !input.rcvClosedMonthScope.hasUnansweredUnreadRows &&
    attestedDownloadAt
  ) {
    const rcvDeadline = purchasesDeadlineMs(
      {
        scope: {
          section: 'REGISTRO',
          month: input.rcvClosedMonthScope.month,
          documentType: null,
        },
        creditNotes: [],
        filename: null,
        contentSha256: '0'.repeat(64),
        downloadedAt: attestedDownloadAt.toISOString(),
        notReadCount: 0,
        answered: true,
      },
      evaluatedAt,
    );
    if (rcvDeadline === Infinity && !declaredValidUntil) {
      computedDeadlineMs = Number.MAX_SAFE_INTEGER;
    } else if (rcvDeadline !== null && Number.isFinite(rcvDeadline)) {
      computedDeadlineMs = Math.min(rcvDeadline, declaredValidUntil ? declaredValidUntil.getTime() : Infinity);
    }
  }

  if (!Number.isFinite(computedDeadlineMs)) {
    return fail('SOURCE_SNAPSHOT_EXPIRED', null);
  }

  const validUntil =
    computedDeadlineMs === Number.MAX_SAFE_INTEGER ? null : new Date(computedDeadlineMs);

  if (computedDeadlineMs <= evaluatedAt.getTime()) {
    return fail('SOURCE_SNAPSHOT_EXPIRED', validUntil);
  }

  return {
    source,
    coveredPeriod,
    attestedDownloadAt,
    downloadTimestampOrigin,
    receivedAt,
    validUntil,
    usable: true,
    holdOperation: false,
    reasonCode: 'FRESH_COMPLETE',
    requiredAction: 'none',
  };
}
