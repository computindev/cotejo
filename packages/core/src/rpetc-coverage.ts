import type { SourceSnapshot } from './types.js';

export const DEFAULT_MAX_SNAPSHOT_AGE_MS = 24 * 60 * 60 * 1000; // 24h

const DAY_MS = 24 * 60 * 60 * 1000;

const CHILE_DAY = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Santiago',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** Calendar days are UTC midnights, the way the SII parsers store dates without a zone. */
function chileDayMs(instant: Date): number {
  return Date.parse(`${CHILE_DAY.format(instant)}T00:00:00Z`);
}

function utcDayMs(date: Date): number {
  return Math.floor(date.getTime() / DAY_MS) * DAY_MS;
}

function isoDay(dayMs: number): string {
  return new Date(dayMs).toISOString().slice(0, 10);
}

export type RpetcCoverageGap =
  | 'RPETC_SNAPSHOT_MISSING'
  | 'RPETC_SNAPSHOT_INCOMPLETE'
  | 'RPETC_SNAPSHOT_STALE'
  | 'RPETC_PERIOD_NOT_COVERED';

/** One contiguous range of calendar days (`YYYY-MM-DD`, inclusive) lacking usable RPETC coverage. */
export interface RpetcMissingRange {
  from: string;
  to: string;
  gap: RpetcCoverageGap;
}

export type RpetcCoverage =
  | { covered: true; validUntil: Date; snapshotIds: string[] }
  | {
      covered: false;
      gap: RpetcCoverageGap;
      /** First calendar day (`YYYY-MM-DD`) without usable evidence. */
      missingFrom: string;
      snapshotIds: string[];
    };

export interface ResolveRpetcCoverageInput {
  /** First day that needs evidence: the invoice's issue date. */
  from: Date;
  /** Last day needed. Omitted = the day of the newest download, whatever its status. */
  through?: Date;
  snapshots: readonly SourceSnapshot[];
  asOfRecordedAt: Date;
  evaluatedAt?: Date;
  maxSnapshotAgeMs?: number;
}

/**
 * Do the RPETC files, together, cover every day since `from`?
 *
 * - The SII exports at most one month per query, so several files may be needed.
 * - A file proves nothing after the day it was downloaded, even if its query asked for more.
 * - For each day the newest file wins, except expired complete ones. An incomplete file
 *   therefore voids older evidence for its own days (for all days when its period is unknown).
 * - A complete file with an unknown period covers nothing.
 */
export function resolveRpetcCoverage(input: ResolveRpetcCoverageInput): RpetcCoverage {
  const {
    from,
    through,
    asOfRecordedAt,
    evaluatedAt = asOfRecordedAt,
    maxSnapshotAgeMs = DEFAULT_MAX_SNAPSHOT_AGE_MS,
  } = input;
  const nowMs = evaluatedAt.getTime();

  const files = input.snapshots
    .filter((s) => s.source === 'sii_rpetc' && s.recordedAt.getTime() <= asOfRecordedAt.getTime())
    // Most recent download decides for overlapping days, regardless of upload order.
    .sort(
      (a, b) =>
        b.effectiveAt.getTime() - a.effectiveAt.getTime() ||
        b.recordedAt.getTime() - a.recordedAt.getTime() ||
        b.id.localeCompare(a.id),
    )
    .map((s) => {
      const complete = s.status === 'complete';
      const hasPeriod = Boolean(s.windowStart && s.windowEnd);
      const lastDayMs = chileDayMs(s.effectiveAt);
      const deadlineMs = Math.min(
        s.validUntil.getTime(),
        s.recordedAt.getTime() + maxSnapshotAgeMs,
        s.effectiveAt.getTime() + maxSnapshotAgeMs,
      );
      return {
        id: s.id,
        complete,
        expired: deadlineMs < nowMs,
        deadlineMs,
        lastDayMs,
        // Half-open [startMs, endMs).
        startMs: hasPeriod ? s.windowStart!.getTime() : complete ? Infinity : -Infinity,
        endMs: hasPeriod
          ? complete
            ? Math.min(s.windowEnd!.getTime(), lastDayMs + DAY_MS)
            : s.windowEnd!.getTime()
          : Infinity,
      };
    });

  // One fixed end for every file: a newer download always extends what must be proven.
  const throughMs = through
    ? utcDayMs(through)
    : files.reduce((latest, f) => Math.max(latest, f.lastDayMs), -Infinity);

  const used = new Set<string>();
  let validUntilMs = Infinity;
  let cursorMs = utcDayMs(from);

  // Every pass moves the cursor to a later file boundary, so this always ends.
  for (;;) {
    const onDay = files.filter((f) => f.startMs <= cursorMs && cursorMs < f.endMs);
    const file = onDay.find((f) => !(f.complete && f.expired));
    if (!file?.complete) {
      const newest = onDay[0];
      const gap: RpetcCoverageGap = newest
        ? newest.complete
          ? 'RPETC_SNAPSHOT_STALE'
          : 'RPETC_SNAPSHOT_INCOMPLETE'
        : files.length === 0
          ? 'RPETC_SNAPSHOT_MISSING'
          : 'RPETC_PERIOD_NOT_COVERED';
      return {
        covered: false,
        gap,
        missingFrom: isoDay(cursorMs),
        snapshotIds: newest ? [newest.id] : [],
      };
    }

    used.add(file.id);
    validUntilMs = Math.min(validUntilMs, file.deadlineMs);
    // Stop where a newer file takes over.
    let nextMs = file.endMs;
    for (const newer of files.slice(0, files.indexOf(file))) {
      if (newer.startMs > cursorMs) nextMs = Math.min(nextMs, newer.startMs);
    }
    if (nextMs > throughMs) {
      return { covered: true, validUntil: new Date(validUntilMs), snapshotIds: [...used] };
    }
    cursorMs = nextMs;
  }
}

/** Days a file really proves (inclusive, `YYYY-MM-DD`), or null when unknown or none. */
export function rpetcCoveredDays(
  file: Pick<SourceSnapshot, 'effectiveAt' | 'windowStart' | 'windowEnd'>,
): { from: string; to: string } | null {
  if (!file.windowStart || !file.windowEnd) return null;
  const fromMs = file.windowStart.getTime();
  const toMs = Math.min(file.windowEnd.getTime() - DAY_MS, chileDayMs(file.effectiveAt));
  return fromMs <= toMs ? { from: isoDay(fromMs), to: isoDay(toMs) } : null;
}

/**
 * Returns every contiguous day range (`YYYY-MM-DD`, inclusive) in `[from, through]` that lacks
 * complete, unexpired RPETC coverage, tagged with the exact gap reason.
 */
export function computeRpetcMissingRanges(
  input: Omit<ResolveRpetcCoverageInput, 'through'> & { through: Date },
): RpetcMissingRange[] {
  const {
    from,
    through,
    asOfRecordedAt,
    evaluatedAt = asOfRecordedAt,
    maxSnapshotAgeMs = DEFAULT_MAX_SNAPSHOT_AGE_MS,
  } = input;
  const nowMs = evaluatedAt.getTime();
  const files = input.snapshots
    .filter((s) => s.source === 'sii_rpetc' && s.recordedAt.getTime() <= asOfRecordedAt.getTime())
    .sort(
      (a, b) =>
        b.effectiveAt.getTime() - a.effectiveAt.getTime() ||
        b.recordedAt.getTime() - a.recordedAt.getTime() ||
        b.id.localeCompare(a.id),
    )
    .map((s) => {
      const complete = s.status === 'complete';
      const hasPeriod = Boolean(s.windowStart && s.windowEnd);
      const lastDayMs = chileDayMs(s.effectiveAt);
      const deadlineMs = Math.min(
        s.validUntil.getTime(),
        s.recordedAt.getTime() + maxSnapshotAgeMs,
        s.effectiveAt.getTime() + maxSnapshotAgeMs,
      );
      return {
        complete,
        expired: deadlineMs < nowMs,
        startMs: hasPeriod ? s.windowStart!.getTime() : complete ? Infinity : -Infinity,
        endMs: hasPeriod
          ? complete
            ? Math.min(s.windowEnd!.getTime(), lastDayMs + DAY_MS)
            : s.windowEnd!.getTime()
          : Infinity,
      };
    });

  const startMs = utcDayMs(from);
  const endInclusiveMs = utcDayMs(through);
  if (startMs > endInclusiveMs) return [];

  const ranges: RpetcMissingRange[] = [];
  for (let dayMs = startMs; dayMs <= endInclusiveMs; dayMs += DAY_MS) {
    const onDay = files.filter((f) => f.startMs <= dayMs && dayMs < f.endMs);
    const file = onDay.find((f) => !(f.complete && f.expired));
    if (file?.complete) continue;
    const newest = onDay[0];
    const gap: RpetcCoverageGap = newest
      ? newest.complete
        ? 'RPETC_SNAPSHOT_STALE'
        : 'RPETC_SNAPSHOT_INCOMPLETE'
      : files.length === 0
        ? 'RPETC_SNAPSHOT_MISSING'
        : 'RPETC_PERIOD_NOT_COVERED';
    const dayStr = isoDay(dayMs);
    const prev = ranges.at(-1);
    if (prev && prev.gap === gap && Date.parse(`${prev.to}T00:00:00Z`) + DAY_MS === dayMs) {
      prev.to = dayStr;
    } else {
      ranges.push({ from: dayStr, to: dayStr, gap });
    }
  }
  return ranges;
}

export interface RpetcPeriod {
  /** Dates to type in the SII query, `YYYY-MM-DD`. */
  from: string;
  to: string;
  /** Unpaid invoices issued in this month. */
  invoiceCount: number;
  covered: boolean;
  validUntil: Date | null;
  /** Exact reason when `covered === false`, or null when covered. */
  gap: RpetcCoverageGap | null;
  /** First uncovered calendar day (`YYYY-MM-DD`) in this month, or null when covered. */
  missingFrom: string | null;
  /** Every contiguous uncovered sub-range (`YYYY-MM-DD`, inclusive) to request for this month. */
  missingRanges: RpetcMissingRange[];
  /** RPETC snapshot IDs backing this month's coverage (or causing the gap). */
  snapshotIds: string[];
}

/** The monthly SII queries needed to verify these invoices, newest first. */
export function planRpetcPeriods(input: {
  issueDates: readonly Date[];
  snapshots: readonly SourceSnapshot[];
  evaluatedAt: Date;
}): RpetcPeriod[] {
  const { issueDates, snapshots, evaluatedAt } = input;
  if (issueDates.length === 0) return [];
  const countByMonth = new Map<string, number>();
  for (const date of issueDates) {
    const month = date.toISOString().slice(0, 7);
    countByMonth.set(month, (countByMonth.get(month) ?? 0) + 1);
  }
  const oldestMs = Math.min(...[...countByMonth.keys()].map((m) => Date.parse(`${m}-01T00:00:00Z`)));
  const todayMs = chileDayMs(evaluatedAt);
  const today = new Date(todayMs);

  const periods: RpetcPeriod[] = [];
  for (let back = 0; ; back += 1) {
    const start = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - back, 1));
    if (start.getTime() < oldestMs) return periods;
    const monthEnd = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0));
    const periodEnd = back > 0 ? monthEnd : today;
    const coverage = resolveRpetcCoverage({
      from: start,
      ...(back > 0 ? { through: monthEnd } : {}),
      snapshots,
      asOfRecordedAt: evaluatedAt,
    });
    const missingRanges = coverage.covered
      ? []
      : computeRpetcMissingRanges({
          from: start,
          through: periodEnd,
          snapshots,
          asOfRecordedAt: evaluatedAt,
          evaluatedAt,
        });
    const from = isoDay(start.getTime());
    periods.push({
      from,
      to: isoDay(periodEnd.getTime()),
      invoiceCount: countByMonth.get(from.slice(0, 7)) ?? 0,
      covered: coverage.covered,
      validUntil: coverage.covered ? coverage.validUntil : null,
      gap: coverage.covered ? null : coverage.gap,
      missingFrom: coverage.covered ? null : coverage.missingFrom,
      missingRanges,
      snapshotIds: coverage.snapshotIds,
    });
  }
}
