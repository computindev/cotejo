import { z } from 'zod';
import type { RcvReading, RecordedRcvReading } from './purchases-hold.js';
import { chileDayMs } from './rpetc-coverage.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export const PurchasesCoverageSchema = z.discriminatedUnion('covered', [
  z.object({ covered: z.literal(true), validUntil: z.date() }),
  z.object({
    covered: z.literal(false),
    /** Months to load, `YYYYMM`, oldest first: never loaded or expired. */
    months: z.array(z.string()),
    /** The same months, for a person. */
    monthsEs: z.string(),
    /** What is missing, for the person who has to fix it. */
    messageEs: z.string(),
  }),
]);
export type PurchasesCoverage = z.infer<typeof PurchasesCoverageSchema>;
export type PurchasesCoverageGap = Extract<PurchasesCoverage, { covered: false }>;

/** First day of a `YYYYMM` month, `later` months after it, as a UTC day. */
const monthStartMs = (month: string, later = 0) => Date.UTC(Number(month.slice(0, 4)), Number(month.slice(4)) - 1 + later, 1);

const monthOf = (dayMs: number) => new Date(dayMs).toISOString().slice(0, 7).replace('-', '');

/** The month of an instant in Chile, `YYYYMM`. */
export const chileMonth = (instant: Date) => monthOf(chileDayMs(instant));

/** `01-2026 a 10-2026 y 12-2026` */
function nameMonths(months: readonly string[]): string {
  const runs: string[][] = [];
  for (const month of months) {
    const run = runs.at(-1);
    if (run && monthStartMs(run.at(-1)!, 1) === monthStartMs(month)) run.push(month);
    else runs.push([month]);
  }
  const name = (month: string) => `${month.slice(4)}-${month.slice(0, 4)}`;
  const names = runs.flatMap((run) => (run.length > 2 ? [`${name(run[0]!)} a ${name(run.at(-1)!)}`] : run.map(name)));
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} y ${names.at(-1)}` : (names[0] ?? '');
}

export function purchasesCoverageGap(missing: readonly string[], expired: readonly string[]): PurchasesCoverageGap {
  const months = [...missing, ...expired].sort();
  const ofMonths = expired.length > 0 ? ` de ${nameMonths(expired)}` : '';
  const messageEs = [
    missing.length > 0 ? `Faltan las compras del SII de ${nameMonths(missing)}.` : '',
    missing.length === 0 || expired.length > 0
      ? `Vencieron las compras del SII${ofMonths}: duran 24 horas si se descargan antes del día 9 del mes siguiente.`
      : '',
    'Descarga cada mes con todos sus tipos de documento y súbelo en Cargar archivos con su nombre original del SII. Si el SII no muestra compras en un mes, indícalo ahí.',
  ].filter(Boolean).join(' ');
  return { covered: false, months, monthsEs: nameMonths(months), messageEs };
}

/**
 * Until when a file covers its month, or null when it covers none.
 * Documents may enter a month during the 8 days to claim them, so a file downloaded from the 9th of
 * the next month covers it for good (`Infinity`), and an earlier one for 24 hours.
 */
export function purchasesDeadlineMs(
  { scope, downloadedAt, notReadCount, answered }: RcvReading,
  evaluatedAt?: Date,
): number | null {
  if (scope?.section !== 'REGISTRO' || scope.documentType !== null || !downloadedAt) return null;
  if (notReadCount > 0 && !answered) return null;
  const downloadedMs = Date.parse(downloadedAt);
  if (!Number.isFinite(downloadedMs)) return null;
  if (evaluatedAt !== undefined && downloadedMs > evaluatedAt.getTime()) return null;
  const downloaded = new Date(downloadedMs);
  return chileDayMs(downloaded) >= monthStartMs(scope.month, 1) + 8 * DAY_MS ? Infinity : downloadedMs + DAY_MS;
}

/**
 * Were the purchases of every month since `issuedAt` loaded? A credit note in a month nobody loaded
 * would leave its invoice payable in full.
 */
export function resolvePurchasesCoverage(input: {
  issuedAt: Date;
  readings: readonly RecordedRcvReading[];
  evaluatedAt: Date;
}): PurchasesCoverage {
  const { issuedAt, evaluatedAt } = input;
  const evaluatedAtMs = evaluatedAt.getTime();
  const current = chileMonth(evaluatedAt);
  const files = input.readings.flatMap(({ recordedAt, reading }) => {
    if (!reading || reading.scope?.section !== 'REGISTRO') return [];
    if (recordedAt.getTime() > evaluatedAtMs) return [];
    if (reading.downloadedAt !== undefined) {
      const downloadedMs = Date.parse(reading.downloadedAt);
      if (!Number.isFinite(downloadedMs) || downloadedMs > evaluatedAtMs) return [];
    }
    return [reading];
  });
  const withDocuments = new Set(files.filter((f) => f.documentCount !== 0).map((f) => f.scope!.month));

  const missing: string[] = [];
  const expired: string[] = [];
  // Another month starts at midnight in Chile (UTC-3 or UTC-4), and nobody has loaded it yet.
  const nextMs = monthStartMs(current, 1);
  let validUntilMs = [3, 4].map((hour) => nextMs + hour * 60 * 60 * 1000).find((ms) => chileDayMs(new Date(ms)) === nextMs) ?? nextMs;
  const issued = monthOf(issuedAt.getTime());
  for (let month = issued < current ? issued : current; month <= current; month = monthOf(monthStartMs(month, 1))) {
    const deadlines = files.flatMap((f) =>
      f.scope!.month !== month || (f.documentCount === 0 && withDocuments.has(month)) ? [] : (purchasesDeadlineMs(f, evaluatedAt) ?? []));
    const deadlineMs = Math.max(-Infinity, ...deadlines);
    if (deadlineMs > evaluatedAtMs) validUntilMs = Math.min(validUntilMs, deadlineMs);
    else (deadlines.length > 0 ? expired : missing).push(month);
  }
  return missing.length + expired.length > 0
    ? purchasesCoverageGap(missing, expired)
    : { covered: true, validUntil: new Date(validUntilMs) };
}
