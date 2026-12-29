import { z } from 'zod';
import type { SourceSnapshot } from './types.js';

export const DEFAULT_MAX_SNAPSHOT_AGE_MS = 24 * 60 * 60 * 1000; // 24h

/** An invoice can be paid this many days before it is issued. */
export const DEFAULT_PREPAYMENT_WINDOW_DAYS = 7;

const DAY_MS = 24 * 60 * 60 * 1000;

const CHILE_DAY = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Santiago',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** Calendar days are UTC midnights, the way the SII parsers store dates without a zone. */
export function chileDayMs(instant: Date): number {
  return Date.parse(`${CHILE_DAY.format(instant)}T00:00:00Z`);
}

function utcDayMs(date: Date): number {
  return Math.floor(date.getTime() / DAY_MS) * DAY_MS;
}

/** Normalizes legacy inclusive `T23:59:59.999Z` end-of-day timestamps to half-open next UTC midnight. */
function normalizeWindowEndMs(windowEnd: Date): number {
  const ms = windowEnd.getTime();
  return ((ms % DAY_MS) + DAY_MS) % DAY_MS === DAY_MS - 1 ? ms + 1 : ms;
}

export function isoDay(dayMs: number): string {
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
      /** Last day of that gap (`YYYY-MM-DD`). */
      missingTo: string;
      snapshotIds: string[];
    };

export interface ResolveRpetcCoverageInput {
  /** First day that needs evidence: the invoice's issue date. */
  from: Date;
  /** Last day needed. Omitted = the day of the newest download, whatever its status. */
  through?: Date;
  snapshots: readonly SourceSnapshot[];
  /** Bank statements follow the same rule, one account at a time (see `resolveBankCoverage`). */
  source?: 'sii_rpetc' | 'bank_feed';
  asOfRecordedAt: Date;
  evaluatedAt?: Date;
  maxSnapshotAgeMs?: number;
}

/**
 * Do the RPETC files, together, cover every day since `from`?
 *
 * - The SII exports at most one month per query, so several files may be needed.
 * - A file proves nothing after the day it was downloaded, even if its query asked for more.
 * - For each day the newest download wins (ordered by `effectiveAt`, then `recordedAt`),
 *   except expired complete ones. An incomplete file therefore voids older evidence for its
 *   own days (for all days when its period is unknown).
 * - A complete file with an unknown period covers nothing.
 */
export function resolveRpetcCoverage(input: ResolveRpetcCoverageInput): RpetcCoverage {
  const {
    from,
    through,
    source = 'sii_rpetc',
    asOfRecordedAt,
    evaluatedAt = asOfRecordedAt,
    maxSnapshotAgeMs = DEFAULT_MAX_SNAPSHOT_AGE_MS,
  } = input;
  const nowMs = evaluatedAt.getTime();

  const files = input.snapshots
    .filter((s) => s.source === source && s.recordedAt.getTime() <= asOfRecordedAt.getTime())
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
            ? Math.min(normalizeWindowEndMs(s.windowEnd!), lastDayMs + DAY_MS)
            : normalizeWindowEndMs(s.windowEnd!)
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
      const nextStarts = files.flatMap((f) =>
        f.complete && !f.expired && f.startMs > cursorMs && f.startMs < f.endMs ? f.startMs - DAY_MS : [],
      );
      return {
        covered: false,
        gap,
        missingFrom: isoDay(cursorMs),
        missingTo: isoDay(Math.max(cursorMs, Math.min(throughMs, ...nextStarts))),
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

export const BankCoverageSchema = z.discriminatedUnion('covered', [
  z.object({
    covered: z.literal(true),
    validUntil: z.date(),
    /** Last day checked: the day of the newest download (`YYYY-MM-DD`). */
    through: z.string(),
  }),
  z.object({
    covered: z.literal(false),
    gap: z.enum([
      'BANK_STATEMENT_MISSING',
      'BANK_STATEMENT_INCOMPLETE',
      'BANK_STATEMENT_EXPIRED',
      'BANK_PERIOD_NOT_COVERED',
    ]),
    missingFrom: z.string().nullable(),
    missingTo: z.string().nullable(),
    /** What is missing, for the person who has to fix it. */
    messageEs: z.string(),
  }),
]);
export type BankCoverage = z.infer<typeof BankCoverageSchema>;
export type BankCoverageGap = Extract<BankCoverage, { covered: false }>;

export function bankCoverageGap(
  gap: BankCoverageGap['gap'],
  days: { from: string; to: string } | null = null,
  account = '',
): BankCoverageGap {
  const day = (iso: string) => iso.split('-').reverse().join('-');
  const range = days && (days.from === days.to ? day(days.from) : `${day(days.from)} al ${day(days.to)}`);
  const messageEs = {
    BANK_STATEMENT_MISSING: 'Falta la cartola del banco. Súbela en Cargar archivos.',
    BANK_STATEMENT_INCOMPLETE:
      'Una cartola quedó incompleta o sin confirmar, y desde entonces no valen las que descargaste antes. Descarga de nuevo la de cada cuenta y confírmala en Cargar archivos.',
    BANK_STATEMENT_EXPIRED: `La cartola${account} venció: dura 24 horas desde su descarga. Sube una nueva en Cargar archivos.`,
    BANK_PERIOD_NOT_COVERED: `Faltan en la cartola${account} los movimientos del ${range}. Súbelos en Cargar archivos.`,
  }[gap];
  return { covered: false, gap, missingFrom: days?.from ?? null, missingTo: days?.to ?? null, messageEs };
}

/**
 * Do the bank statements cover every day since a week before `issuedAt`, when a payment in advance
 * is still possible, in EVERY account the company uses?
 * Same rule as the cessions files. All accounts must reach the day of the newest download, so a
 * current account never hides one that is behind.
 *
 * An incomplete statement may hide a payment of any day, from any account. It voids every
 * statement downloaded before it, until each account has a complete one downloaded later.
 */
export function resolveBankCoverage(input: {
  issuedAt: Date;
  snapshots: readonly SourceSnapshot[];
  /** Every account ever uploaded, including those without a recent file. */
  accounts: readonly string[];
  evaluatedAt: Date;
}): BankCoverage {
  const { issuedAt, evaluatedAt } = input;
  const evaluatedAtMs = evaluatedAt.getTime();
  const from = new Date(issuedAt.getTime() - DEFAULT_PREPAYMENT_WINDOW_DAYS * DAY_MS);
  const snapshots = input.snapshots.filter(
    (s) =>
      s.source === 'bank_feed' &&
      s.recordedAt.getTime() <= evaluatedAtMs &&
      s.effectiveAt.getTime() <= evaluatedAtMs,
  );
  if (snapshots.length === 0) return bankCoverageGap('BANK_STATEMENT_MISSING');
  const accountsOf = (s: SourceSnapshot) => (s.accountKey ?? '').split(',');
  const known = [...input.accounts, ...snapshots.flatMap((s) => (s.accountKey == null ? [] : accountsOf(s)))];
  const accounts = known.length > 0 ? [...new Set(known)].sort() : [''];
  // A statement downloaded before the issue day cannot vouch for that day.
  const throughMs = Math.max(utcDayMs(issuedAt), ...snapshots.map((s) => chileDayMs(s.effectiveAt)));

  const voidedMs = Math.max(-Infinity, ...snapshots.flatMap((s) => (s.status === 'complete' ? [] : [s.effectiveAt.getTime()])));
  const usable = snapshots.filter((s) => s.effectiveAt.getTime() > voidedMs);

  let validUntilMs = Infinity;
  for (const account of accounts) {
    const own = usable.filter((s) => accountsOf(s).includes(account));
    const coverage = resolveRpetcCoverage({
      from,
      through: new Date(throughMs),
      source: 'bank_feed',
      snapshots: own,
      asOfRecordedAt: evaluatedAt,
    });
    if (!coverage.covered) {
      const gap =
        own.length === 0 && voidedMs > -Infinity
          ? 'BANK_STATEMENT_INCOMPLETE'
          : coverage.gap === 'RPETC_SNAPSHOT_MISSING' || coverage.gap === 'RPETC_SNAPSHOT_STALE'
            ? 'BANK_STATEMENT_EXPIRED'
            : 'BANK_PERIOD_NOT_COVERED';
      const label =
        accounts.length === 1 ? '' : account ? ` de una de tus ${accounts.length} cuentas` : ' que no indica su cuenta';
      return bankCoverageGap(gap, { from: coverage.missingFrom, to: coverage.missingTo }, label);
    }
    validUntilMs = Math.min(validUntilMs, coverage.validUntil.getTime());
  }
  return { covered: true, validUntil: new Date(validUntilMs), through: isoDay(throughMs) };
}

/** Days a file really proves (inclusive, `YYYY-MM-DD`), or null when unknown or none. */
export function rpetcCoveredDays(
  file: Pick<SourceSnapshot, 'effectiveAt' | 'windowStart' | 'windowEnd'>,
): { from: string; to: string } | null {
  if (!file.windowStart || !file.windowEnd) return null;
  const fromMs = file.windowStart.getTime();
  const toMs = Math.min(normalizeWindowEndMs(file.windowEnd) - DAY_MS, chileDayMs(file.effectiveAt));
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
    source = 'sii_rpetc',
    asOfRecordedAt,
    evaluatedAt = asOfRecordedAt,
    maxSnapshotAgeMs = DEFAULT_MAX_SNAPSHOT_AGE_MS,
  } = input;
  const nowMs = evaluatedAt.getTime();
  const files = input.snapshots
    .filter((s) => s.source === source && s.recordedAt.getTime() <= asOfRecordedAt.getTime())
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
            ? Math.min(normalizeWindowEndMs(s.windowEnd!), lastDayMs + DAY_MS)
            : normalizeWindowEndMs(s.windowEnd!)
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
