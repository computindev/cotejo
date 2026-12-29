import crypto from 'node:crypto';
import { z } from 'zod';
import type { BankTransactionInput } from '@cotejo/core';
import { isValidRut, normalizeRut } from './rut.js';
import { parseChileanDate } from './sii-rcv-parser.js';
import {
  detectDelimiter,
  normalizeFreeText,
  normalizeHeader,
  splitCsvLine,
  describeNotRead,
  notReadText,
  type BankRowNotRead,
} from './csv-utils.js';
import {
  CHILEAN_BANK_PROFILES,
  detectChileanBankProfile,
  type ChileanBankProfileId,
  type DetectedChileanBankProfile,
} from './bank-profiles.js';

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

function isoDay(dayMs: number): string {
  return new Date(dayMs).toISOString().slice(0, 10);
}

const RUT_IN_TEXT = /\b(?:\d{1,2}\.?\d{3}\.?\d{3}-[\dkK]|RUT\s*[:#-]?\s*\d{7,8}[\dkK](?!-))\b/gi;

/** Keep even bare numbers: 'Factura 101 y 202' must not become a single certain reference. */
function bankFolioTokens(text: string): string[] {
  return [
    ...new Set(
      (text.replace(RUT_IN_TEXT, ' ').match(/\d+/g) ?? [])
        .map((s) => s.replace(/^0+/, ''))
        .filter(Boolean),
    ),
  ];
}

function normalizeFolioToken(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/^0+/, '');
  return trimmed.length > 0 ? trimmed.toUpperCase() : null;
}

export const ParsedBankTransactionSchema = z.object({
  id: z.string().min(1),
  fitId: z.string().min(1),
  accountKey: z.string().optional(),
  direction: z.enum(['outflow', 'inflow']),
  amountClp: z.number().int().nonnegative(),
  postedAt: z.date(),
  /** Only when the row names a single RUT and nothing says it is the sender's. Otherwise see `ruts`. */
  counterpartyRut: z.string().min(3).nullable(),
  /** Every valid RUT in the row, with the title of its column, or "texto". */
  ruts: z.array(z.object({ rut: z.string(), source: z.string() })).default([]),
  counterpartyName: z.string(),
  description: z.string(),
  referenceFolio: z.string().min(1).nullable(),
  folios: z.array(z.string()).optional(),
  invoiceFolios: z.array(z.string()).optional(),
  trnType: z.string().optional(),
  rawHash: z.string().length(64),
});
export type ParsedBankTransaction = z.infer<typeof ParsedBankTransactionSchema>;

export { describeNotRead, notReadText, type BankRowNotRead } from './csv-utils.js';

export interface BankStatementParseResult {
  format: 'csv' | 'ofx';
  transactions: ParsedBankTransaction[];
  deduplicatedFitIds: string[];
  notRead: BankRowNotRead[];
  /** Why the file cannot be trusted, whatever a person says about its rows. */
  problems: string[];
  /** The problems, plus each row that needs an answer. */
  warnings: string[];
  payloadSha256: string;
  /** Inclusive days (`YYYY-MM-DD`): the ones the file declares, otherwise its first and last movement. */
  period: { from: string; to: string; declared: boolean } | null;
  /** Hashed account numbers joined by `,`; an empty one is an account the file does not state. */
  accountKey: string;
  /** CSV only: detected (or explicit) Chilean bank profile. */
  bankProfile?: DetectedChileanBankProfile;
}

/** What the person compares with the bank before a statement counts. */
export function summarizeBankReading({
  transactions,
  notRead,
}: Pick<BankStatementParseResult, 'transactions' | 'notRead'>) {
  const of = (direction: ParsedBankTransaction['direction']) =>
    transactions.filter((tx) => tx.direction === direction);
  const total = (rows: readonly ParsedBankTransaction[]) =>
    rows.reduce((sum, tx) => sum + tx.amountClp, 0);
  const [outflows, inflows] = [of('outflow'), of('inflow')];
  return {
    outflowCount: outflows.length,
    outflowTotalClp: total(outflows),
    inflowCount: inflows.length,
    inflowTotalClp: total(inflows),
    notReadCount: notRead.length,
  };
}

export interface BankStatementCsvOptions {
  /** Force a bank profile instead of auto-detecting it from preamble + headers. */
  profileId?: ChileanBankProfileId;
  /** Extra preamble hints (e.g. the uploaded filename) used for bank profile detection. */
  preambleHints?: readonly string[];
}

type Direction = ParsedBankTransaction['direction'];

/** Its message is the reason shown to the person. */
class NotRead extends Error {}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/**
 * Parses Chilean CLP amounts in bank CSV exports:
 *   "1.500.000", "$1.500.000", "$ 1.500.000,00", "-4.500.000", "(1.500.000)", "4500000"
 * Returns signed integer CLP (negative for outflows / parenthesized debits), or null if blank/dash.
 */
function parseSignedClpAmount(raw: string): number | null {
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed === '-' || trimmed === '--') {
    return null;
  }

  let isNegative = false;
  let working = trimmed;

  if (working.startsWith('(') && working.endsWith(')')) {
    isNegative = true;
    working = working.slice(1, -1).trim();
  }

  // Strip currency symbols and spaces
  working = working.replace(/CLP/gi, '').replace(/[$\s]/g, '');

  if (working.startsWith('-')) {
    isNegative = !isNegative;
    working = working.slice(1);
  } else if (working.startsWith('+')) {
    working = working.slice(1);
  }

  if (working === '') return null;

  // Handle Chilean thousand separators (dots) and optional decimal comma/dot
  // Examples:
  //   "1.500.000"     -> 1500000
  //   "1.500.000,00"  -> 1500000
  //   "1,500,000.00"  -> 1500000
  //   "1500000.00"    -> 1500000
  let normalizedNum = working;
  if (/^\d{1,3}(\.\d{3})+(,\d{1,2})?$/.test(normalizedNum)) {
    normalizedNum = normalizedNum.replace(/\./g, '').replace(/,\d{1,2}$/, '');
  } else if (/^\d{1,3}(,\d{3})+(\.\d{1,2})?$/.test(normalizedNum)) {
    normalizedNum = normalizedNum.replace(/,/g, '').replace(/\.\d{1,2}$/, '');
  } else if (/^\d+[.,]\d{1,2}$/.test(normalizedNum)) {
    normalizedNum = normalizedNum.replace(/[.,]\d{1,2}$/, '');
  } else if (/[.,]/.test(normalizedNum)) {
    // Irregular grouping ("1234.567", "1.23.456", "12,34,567") is rejected instead of
    // silently stripping separators (which would turn 1234.567 into 1234567).
    throw new Error(`Invalid CLP bank amount (irregular thousands grouping): "${raw}"`);
  }

  if (!/^\d+$/.test(normalizedNum)) {
    throw new Error(`Invalid CLP bank amount: "${raw}"`);
  }

  const parsed = Number.parseInt(normalizedNum, 10);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`CLP amount out of safe range: "${raw}"`);
  }

  if (parsed === 0) return 0;
  return isNegative ? -parsed : parsed;
}

/**
 * Parses OFX/QFX `<TRNAMT>` numeric amounts (dot or comma decimal, optional sign).
 */
function parseOfxSignedAmount(raw: string): number {
  const trimmed = raw.trim().replace(/\s+/g, '');
  if (!trimmed) {
    throw new Error('Empty OFX TRNAMT');
  }
  let normalized: string;
  if (/^[+-]?\d{1,3}(\.\d{3})+,\d+$/.test(trimmed)) {
    // Chilean grouping with decimal comma: "-1.500.000,00"
    normalized = trimmed.replace(/\./g, '').replace(',', '.');
  } else if (/^[+-]?\d{1,3}(,\d{3})+\.\d+$/.test(trimmed)) {
    // US grouping with decimal point: "-1,500,000.00"
    normalized = trimmed.replace(/,/g, '');
  } else if (/^[+-]?\d{1,3}([.,]\d{3})+$/.test(trimmed)) {
    // "-150.000" could be CLP 150 (OFX decimal point) or CLP 150.000 (Chilean thousands).
    // Never guess: the movement is listed as not read.
    throw new Error(`Ambiguous OFX TRNAMT (decimal separator or thousands): "${raw}"`);
  } else if (/^[+-]?\d+([.,]\d+)?$/.test(trimmed)) {
    normalized = trimmed.replace(',', '.');
  } else {
    throw new Error(`Invalid OFX TRNAMT: "${raw}"`);
  }
  const num = Number(normalized);
  if (!Number.isFinite(num)) {
    throw new Error(`Invalid OFX TRNAMT: "${raw}"`);
  }
  return Math.round(num);
}

const santiagoOffset = new Intl.DateTimeFormat('en', {
  timeZone: 'America/Santiago',
  timeZoneName: 'longOffset',
});

/** A zone-less bank clock is local: treating midnight as UTC moves it to the previous day. */
function santiagoTime(wallTime: Date): Date {
  // Use noon on the stated day: at midnight UTC Santiago may still have yesterday's DST offset.
  const noon = new Date(wallTime);
  noon.setUTCHours(12);
  const offsetAt = (time: Date) =>
    santiagoOffset
      .formatToParts(time)
      .find((p) => p.type === 'timeZoneName')!
      .value.replace('GMT', '');
  const local = wallTime.toISOString().slice(0, -1);
  const instant = new Date(local + offsetAt(noon));
  // Recheck the offset at the actual instant to advance through the skipped spring hour.
  return new Date(local + offsetAt(instant));
}

/**
 * Parses OFX `<DTPOSTED>` formats:
 *   YYYYMMDD
 *   YYYYMMDDHHMMSS
 *   YYYYMMDDHHMMSS.XXX
 *   YYYYMMDDHHMMSS[-3:CLT]
 *   YYYYMMDDHHMMSS.XXX[-4:CLT]
 */
export function parseOfxDate(raw: string): Date {
  const trimmed = raw.trim();
  const match =
    /^(\d{4})(\d{2})(\d{2})(?:(\d{2})(\d{2})(\d{2})?(?:\.\d+)?)?(?:\[([+-]?\d+(?:\.\d+)?)(?::[^\]]+)?\])?Z?$/.exec(
      trimmed,
    );
  if (!match) {
    throw new Error(`Invalid OFX date format: "${raw}"`);
  }
  const [, yyyy, mm, dd, hh = '12', min = '00', ss = '00', tzHoursStr] = match;
  const year = Number(yyyy);
  const month = Number(mm);
  const day = Number(dd);
  const hour = Number(hh);
  const minute = Number(min);
  const second = Number(ss);

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour < 0 ||
    hour > 23 ||
    minute < 0 ||
    minute > 59 ||
    second < 0 ||
    second > 59
  ) {
    throw new Error(`Out-of-range OFX date: "${raw}"`);
  }

  const checkDt = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    checkDt.getUTCFullYear() !== year ||
    checkDt.getUTCMonth() !== month - 1 ||
    checkDt.getUTCDate() !== day
  ) {
    throw new Error(`Invalid OFX calendar date (rollover rejected): "${raw}"`);
  }

  if (match[4] && !tzHoursStr && !trimmed.endsWith('Z')) return santiagoTime(checkDt);
  let utcMs = checkDt.getTime();
  if (tzHoursStr !== undefined) {
    const offsetHours = Number(tzHoursStr);
    if (Number.isFinite(offsetHours)) {
      // Local time = UTC + offsetHours  =>  UTC = Local - offsetHours
      utcMs -= Math.round(offsetHours * 60 * 60 * 1000);
    }
  }
  return new Date(utcMs);
}

function parseBankDate(raw: string): Date {
  const trimmed = raw.trim();
  // Explicitly handle ISO YYYY-MM-DD (normalizing to 12:00:00Z if date-only for timezone stability)
  // with strict calendar round-trip validation (rejecting rollover dates like 2026-02-31).
  const isoDateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (isoDateOnly) {
    const year = Number(isoDateOnly[1]);
    const month = Number(isoDateOnly[2]);
    const day = Number(isoDateOnly[3]);
    const dt = new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
    if (
      month < 1 ||
      month > 12 ||
      day < 1 ||
      day > 31 ||
      dt.getUTCFullYear() !== year ||
      dt.getUTCMonth() !== month - 1 ||
      dt.getUTCDate() !== day
    ) {
      throw new Error(`Invalid bank calendar date (rollover rejected): "${raw}"`);
    }
    return dt;
  }
  const date = parseChileanDate(trimmed);
  return trimmed.includes(':') && !/(?:Z|[+-]\d{2}:?\d{2})$/.test(trimmed)
    ? santiagoTime(date)
    : date;
}

/**
 * Every Chilean RUT in free text (memo/description/name), with Modulo 11 verification so account
 * numbers or dates are never misclassified: hyphenated ones first, then those labeled "RUT".
 */
function findChileanRuts(text: string): string[] {
  const matches = [
    ...text.matchAll(/\b(\d{1,2}\.?\d{3}\.?\d{3}-[\dkK])\b/g),
    ...text.matchAll(/\bRUT\s*[:#-]?\s*(\d{1,2}\.?\d{3}\.?\d{3}-?[\dkK])\b/gi),
  ];
  return [...new Set(matches.flatMap((m) => readRut(m[1]!) ?? []))];
}

export function extractChileanRut(text: string): string | null {
  return findChileanRuts(text)[0] ?? null;
}

/**
 * Extracts an invoice/DTE folio reference from bank memo/description when present.
 */
export function extractFolioReference(text: string | undefined): string | null {
  if (!text) return null;
  const patterns = [
    /\b(?:folios?|fact(?:uras?)?)\s*(?:n[°ºo.]?)?\s*[:#-]?\s*0*(\d{1,12})\b/i,
    /\bdte\s*(?:33|34|56|61|39)?\s*(?:folio|n[°ºo.]?)?\s*[:#-]?\s*0*(\d{1,12})\b/i,
    /\bF-0*(\d{1,12})\b/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match?.[1]) {
      return normalizeFolioToken(match[1]);
    }
  }
  return null;
}

function normalizeStructuredFolio(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/^0+/, '');
  if (trimmed === '' || trimmed === '-' || trimmed === '0') return null;
  return trimmed;
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .trim();
}

function extractOfxTagValue(block: string, tagName: string): string | null {
  // XML form: <TAG>value</TAG>
  const xmlRe = new RegExp(`<${tagName}(?:\\s[^<>]*)?>([\\s\\S]*?)</${tagName}\\s*>`, 'i');
  const xmlMatch = xmlRe.exec(block);
  if (xmlMatch?.[1] !== undefined) {
    return decodeXmlEntities(xmlMatch[1]);
  }
  // OFX 1.x SGML form: <TAG>value (terminated by next '<' or newline)
  const sgmlRe = new RegExp(`<${tagName}(?:\\s[^<>]*)?>([^<\\r\\n]+)`, 'i');
  const sgmlMatch = sgmlRe.exec(block);
  if (sgmlMatch?.[1] !== undefined) {
    return decodeXmlEntities(sgmlMatch[1]);
  }
  return null;
}

const DATE_HEADER_ALIASES = [
  'fecha',
  'fecha_movimiento',
  'fecha_contable',
  'fecha_transaccion',
  'fecha_operacion',
  'date',
];
const DESC_HEADER_ALIASES = ['descripcion', 'glosa', 'detalle', 'concepto', 'memo', 'movimiento'];
const CARGO_HEADER_ALIASES = [
  'cargo',
  'cargos',
  'cargo_clp',
  'cargos_clp',
  'monto_cargo',
  'cheques_y_otros_cargos',
  'debito',
  'debitos',
  'egreso',
  'egresos',
  'giro',
  'giros',
  'retiro',
];
const ABONO_HEADER_ALIASES = [
  'abono',
  'abonos',
  'abono_clp',
  'abonos_clp',
  'monto_abono',
  'depositos_y_abonos',
  'credito',
  'creditos',
  'ingreso',
  'ingresos',
  'deposito',
  'depositos',
];
const MONTO_HEADER_ALIASES = ['monto', 'importe', 'valor', 'amount', 'monto_clp'];
const TIPO_HEADER_ALIASES = ['tipo', 'tipo_movimiento', 'sentido', 'naturaleza', 'trntype'];
/** Columns that name who was paid. Any other RUT column may hold this same company or a go-between. */
const PAYEE_RUT_HEADERS = [
  'rut',
  'rut_contraparte',
  'rut_beneficiario',
  'rut_destinatario',
  'rut_destino',
  'rut_proveedor',
];
const COUNTERPARTY_HEADER_ALIASES = [
  'contraparte',
  'beneficiario',
  'destinatario',
  'razon_social',
  'nombre',
  'proveedor',
  'titular',
];
const INVOICE_HEADER = /(?:^|_)(?:folios?|facturas?)(?:_|$)/;
const FITID_HEADER_ALIASES = [
  'fitid',
  'id_transaccion',
  'id_operacion',
  'n_operacion',
  'no_operacion',
  'nro_operacion',
  'num_operacion',
  'numero_operacion',
  'codigo_operacion',
  'id_movimiento',
  'tx_id',
  'txid',
  'operacion',
  'id',
];

function findCol(
  headers: readonly string[],
  aliases: readonly string[],
  excludeIdx: readonly number[] = [],
): number {
  // Prefer exact match first, then substring match (never re-using an already-claimed column,
  // e.g. `fecha_movimiento` must not be picked as the description column).
  const exact = headers.findIndex((h, idx) => !excludeIdx.includes(idx) && aliases.includes(h));
  if (exact >= 0) return exact;
  return headers.findIndex(
    (h, idx) => !excludeIdx.includes(idx) && aliases.some((a) => h.includes(a)),
  );
}

export interface BankCsvHeaderLocation {
  headerIdx: number;
  delimiter: ';' | ',';
  /** Normalized header names (`normalizeHeader`). */
  headers: string[];
}

/** The date and the amount are two columns: a legal note can name both in one sentence. */
function isHeaderRow(headers: readonly string[]): boolean {
  const colDate = findCol(headers, DATE_HEADER_ALIASES);
  return (
    colDate >= 0 &&
    [CARGO_HEADER_ALIASES, ABONO_HEADER_ALIASES, MONTO_HEADER_ALIASES].some(
      (aliases) => findCol(headers, aliases, [colDate]) >= 0,
    )
  );
}

/**
 * Locates the bank CSV header row (date + cargo/abono/monto) within the first 15 non-empty
 * lines, skipping bank account metadata preamble lines. Returns `null` when none is found.
 */
export function locateBankCsvHeader(lines: readonly string[]): BankCsvHeaderLocation | null {
  for (let i = 0; i < Math.min(lines.length, 15); i += 1) {
    const candidateLine = lines[i]!;
    const candidateDelim = detectDelimiter(candidateLine);
    const candidateHeaders = splitCsvLine(candidateLine, candidateDelim).map(normalizeHeader);

    if (isHeaderRow(candidateHeaders)) {
      return { headerIdx: i, delimiter: candidateDelim, headers: candidateHeaders };
    }
  }
  return null;
}

function resolveBankCsvColumns(headers: readonly string[]) {
  const claimed: number[] = [];
  const claim = (idx: number): number => {
    if (idx >= 0) claimed.push(idx);
    return idx;
  };
  const where = (test: (header: string) => boolean) =>
    headers.flatMap((h, i) => (test(h) ? [i] : []));
  const colDate = claim(findCol(headers, DATE_HEADER_ALIASES));
  const colCargo = claim(findCol(headers, CARGO_HEADER_ALIASES, claimed));
  const colAbono = claim(findCol(headers, ABONO_HEADER_ALIASES, claimed));
  const split = colCargo >= 0 || colAbono >= 0;
  const colMonto = split ? -1 : claim(findCol(headers, MONTO_HEADER_ALIASES, claimed));
  const saldoCols = where((h) => /saldo|balance/.test(h)).filter((i) => !claimed.includes(i));
  claimed.push(...saldoCols);
  const accountCol = claim(findColExact(headers, ACCOUNT_HEADERS));
  const invoiceCols = where((h) => INVOICE_HEADER.test(h) && !h.includes('rut')).filter(
    (i) => !claimed.includes(i),
  );
  claimed.push(...invoiceCols);
  const rutCols = where((h) => /(?:^|_)rut(?:_|$)/.test(h) && !h.includes('cuenta')).filter(
    (i) => !claimed.includes(i),
  );
  claimed.push(...rutCols);
  const colDesc = claim(findCol(headers, DESC_HEADER_ALIASES, claimed));
  const colTipo = claim(findCol(headers, TIPO_HEADER_ALIASES, claimed));
  const colCounterparty = claim(findCol(headers, COUNTERPARTY_HEADER_ALIASES, claimed));
  const colFitId = claim(findColExact(headers, FITID_HEADER_ALIASES, claimed));
  // Numbers, codes and dates are not amounts, even in "N° Cheque" or "Fecha Valor".
  const otherCols = where(
    (h) => !/^(?:n|no|nro|num|numero|id|cod|codigo|serie|tipo|fecha|hora)(?:_|$)/.test(h),
  ).filter((i) => !claimed.includes(i));
  return {
    colDate,
    colDesc,
    colCargo,
    colAbono,
    colMonto,
    colTipo,
    colCounterparty,
    invoiceCols,
    colFitId,
    accountCol,
    rutCols,
    saldoCols,
    otherCols,
  };
}

const ACCOUNT_HEADERS = [
  'cuenta',
  'cuenta_corriente',
  'cuenta_vista',
  'n_cuenta',
  'n_de_cuenta',
  'numero_cuenta',
  'cuenta_origen',
];
const MONEY_WORDS = [...CARGO_HEADER_ALIASES, ...ABONO_HEADER_ALIASES, ...MONTO_HEADER_ALIASES, 'cheque'];

/**
 * Row-index-independent synthetic FITID:
 * `sha256(postedAt|amount|direction|normalizedText)` + occurrence counter within the file.
 */
function buildSyntheticFitId(
  prefix: 'csv' | 'ofx',
  postedAt: Date,
  amountClp: number,
  direction: 'outflow' | 'inflow',
  text: string,
  occurrences: Map<string, number>,
): string {
  const digest = sha256Hex(
    `${postedAt.toISOString()}|${amountClp}|${direction}|${normalizeFreeText(text)}`,
  ).slice(0, 16);
  const occurrence = (occurrences.get(digest) ?? 0) + 1;
  occurrences.set(digest, occurrence);
  return `${prefix}-${digest}-${occurrence}`;
}

/**
 * Exact-only column header match (zero substring fallback) so generic headers like
 * `Entidad` or `Fecha Operación` are NEVER misclassified as FITID and never cause
 * valid duplicate payments to be silently dropped.
 */
function findColExact(
  headers: readonly string[],
  aliases: readonly string[],
  excludeIdx: readonly number[] = [],
): number {
  return headers.findIndex((h, idx) => !excludeIdx.includes(idx) && aliases.includes(h));
}

/** Hash of an account number, or undefined when the text is not one. */
export function accountKey(account: string | undefined): string | undefined {
  if (
    !account ||
    /^(?:\d{1,2}[./-]\d{1,2}[./-]\d{2,4}|\d{4}[./-]\d{1,2}[./-]\d{1,2})\b/.test(account)
  ) {
    return undefined;
  }
  const number = account.replace(/[\s.-]/g, '').replace(/^0+/, '');
  return /^\d+$/.test(number) ? sha256Hex(number) : undefined;
}

/** The label and its number may be in separate cells. A number can have spaces, but never spans two cells. */
const ACCOUNT_LABEL =
  /\b(?:(?:cuenta|cta\.?)(?: ?rut| corriente| cte\.?| vista)?(?: moneda nacional)?|chequera electronica)[\s:;,"]*(?:(?:n[°ºo.]*|nro\.?|numero)[\s:;,"]*)?(\d[\d.-]*(?: \d[\d.-]*)*)(?![\d/])/;

function preambleAccount(line: string): string | undefined {
  const text = normalizeFreeText(line);
  const match = ACCOUNT_LABEL.exec(text);
  // "Saldo cuenta corriente: 1.000.000" is a balance.
  if (!match || /\bsaldo\b/.test(text.slice(0, match.index))) return undefined;
  return accountKey(match[1]);
}

/** A RUT that fails its check digit, or a placeholder, is no RUT: it would match no supplier. */
function readRut(raw: string): string | null {
  const rut = isValidRut(raw) ? normalizeRut(raw) : null;
  return rut === '0-0' ? null : rut;
}

/** One RUT is the counterparty's unless its column says otherwise. With two, nobody has said which. */
function onlyCounterparty(ruts: ParsedBankTransaction['ruts'], direction: Direction): string | null {
  const [first] = ruts;
  if (!first || ruts.some((r) => r.rut !== first.rut)) return null;
  const namesPayee = ruts.some(
    (r) => r.source === 'texto' || PAYEE_RUT_HEADERS.includes(normalizeHeader(r.source)),
  );
  return direction === 'inflow' || namesPayee ? first.rut : null;
}

function joinAccounts(accounts: readonly (string | undefined)[]): string {
  return [...new Set(accounts.map((a) => a ?? ''))].sort().join(',');
}

function movementPeriod(
  transactions: readonly ParsedBankTransaction[],
): BankStatementParseResult['period'] {
  if (transactions.length === 0) return null;
  const days = transactions.map((tx) => isoDay(chileDayMs(tx.postedAt))).sort();
  return { from: days[0]!, to: days.at(-1)!, declared: false };
}

const PERIOD_DATE = String.raw`(\d{1,2}[/.-]\d{1,2}[/.-]\d{4}|\d{4}-\d{2}-\d{2})(?!\d)`;
const PERIOD_RANGE = new RegExp(
  String.raw`${PERIOD_DATE}\s*(?:al?|hasta(?: el)?|[-–;,])\s*${PERIOD_DATE}`,
  'i',
);
const PERIOD_FROM = new RegExp(String.raw`\bdesde(?: el)?[\s:;,]*${PERIOD_DATE}`, 'i');
const PERIOD_TO = new RegExp(String.raw`\bhasta(?: el)?[\s:;,]*${PERIOD_DATE}`, 'i');

/** `del 01/11/2026 al 30/11/2026` or `Desde: ... Hasta: ...`, only if every movement fits in it. */
function csvPeriod(
  preamble: readonly string[],
  transactions: readonly ParsedBankTransaction[],
): BankStatementParseResult['period'] {
  const moved = movementPeriod(transactions);
  const text = preamble.join('\n');
  const range = PERIOD_RANGE.exec(text);
  const rawFrom = range?.[1] ?? PERIOD_FROM.exec(text)?.[1];
  const rawTo = range?.[2] ?? PERIOD_TO.exec(text)?.[1];
  if (!rawFrom || !rawTo) return moved;
  try {
    const [from, to] = [rawFrom, rawTo].map((raw) =>
      isoDay(chileDayMs(parseBankDate(raw.replace(/\./g, '/')))),
    );
    const fits = from! <= to! && (!moved || (from! <= moved.from && moved.to <= to!));
    return fits ? { from: from!, to: to!, declared: true } : moved;
  } catch {
    return moved;
  }
}

function collectMovements(place: 'fila' | 'movimiento') {
  const transactions: ParsedBankTransaction[] = [];
  const deduplicatedFitIds: string[] = [];
  const notRead: BankRowNotRead[] = [];
  const problems: string[] = [];
  const seen = new Set<string>();
  const ids = new Set<string>();
  function skip(row: number, raw: string, reason: string, needsAnswer = true) {
    const entry = { place, row, text: notReadText(raw), reason, needsAnswer };
    notRead.push(entry);
    return entry;
  }
  /** A bank operation number alone is neither a movement identity nor a unique matcher ID. */
  function add(tx: ParsedBankTransaction, explicitId: string | null) {
    if (explicitId) {
      const base = [tx.accountKey, tx.fitId, tx.postedAt, tx.direction, tx.amountClp];
      const key = JSON.stringify([...base, tx.ruts, tx.referenceFolio]);
      // A repeated line without identifying details cannot safely establish a second payment.
      if (
        seen.has(key) ||
        (!tx.ruts.length && !tx.referenceFolio && seen.has(JSON.stringify(base)))
      ) {
        deduplicatedFitIds.push(explicitId);
        throw new NotRead('operación repetida sin datos para distinguir los pagos');
      }
      seen.add(key);
      seen.add(JSON.stringify(base));
    }
    let suffix = 1;
    while (ids.has(tx.id)) tx.id = `${tx.fitId}#${++suffix}`;
    ids.add(tx.id);
    transactions.push(tx);
  }
  return { transactions, deduplicatedFitIds, notRead, problems, skip, add };
}

/** Everything that keeps the file from being complete: its problems, and the rows a person must answer for. */
export function readingWarnings({
  problems,
  notRead,
}: Pick<BankStatementParseResult, 'problems' | 'notRead'>): string[] {
  return [...new Set([...problems, ...notRead.filter((r) => r.needsAnswer).map(describeNotRead)])];
}

const UNREADABLE_LETTERS =
  'El archivo tiene letras ilegibles, y con ellas se puede perder un pago. Súbelo como lo entrega el banco, o en otro formato.';

function readOr<T>(reason: string, read: () => T): T {
  try {
    return read();
  } catch {
    throw new NotRead(reason);
  }
}

/** Exact words only: "Abono a proveedor" is a payment and "Pago recibido" is not. */
const OUTFLOW_WORDS = new Set([
  'd',
  'cargo',
  'cargos',
  'debito',
  'debit',
  'egreso',
  'giro',
  'retiro',
  'outflow',
]);
const INFLOW_WORDS = new Set([
  'a',
  'abono',
  'abonos',
  'credito',
  'credit',
  'ingreso',
  'deposito',
  'inflow',
]);

/** `C` is a credit beside D and a cargo beside A. Alone, or beside both, it says nothing. */
function typeDirection(type: string, fileTypes: ReadonlySet<string>): Direction | null {
  if (type === 'c' && fileTypes.has('d') !== fileTypes.has('a')) {
    return fileTypes.has('d') ? 'inflow' : 'outflow';
  }
  return OUTFLOW_WORDS.has(type) ? 'outflow' : INFLOW_WORDS.has(type) ? 'inflow' : null;
}

/** "10/12/2026", "2026-12-10" or "10/12" at the start of a line, in any column. A RUT or an account number is not one. */
export const STARTS_WITH_DATE =
  /^[\s;,"]*(?:\d{4}[/.-]\d{1,2}[/.-]\d{1,2}|\d{1,2}[/.-]\d{1,2}(?:[/.-]\d{2,4})?)(?![\d/.-])/;

const NOTE_DATE = String.raw`\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}`;
const BALANCE_LABEL = new RegExp(
  String.raw`^saldo (?:(?:inicial|final|anterior|disponible|contable|actual|de apertura|de cierre)(?: al? ${NOTE_DATE})?|al ${NOTE_DATE})$`,
);
const TOTAL_LABEL =
  /^(?:sub ?)?total(?:es)?(?: (?:de )?(?:cargos|abonos|debitos|creditos|giros|depositos|cargos y abonos|movimientos))?$/;

interface BalanceRow {
  row: number;
  account: string | undefined;
  net: number;
  saldos: (number | null)[];
}

/** The first row whose balance the movements do not explain, oldest or newest first. */
function firstUnexplainedBalance(rows: readonly BalanceRow[], col: number): number | null {
  const oldestFirst: number[] = [];
  const newestFirst: number[] = [];
  let last: { row: number; saldo: number } | null = null;
  let since = 0; // Movements after the last balance.
  let from = 0; // The same, counting the movement of that row and not of this one.
  for (const { row, net, saldos } of rows) {
    const saldo = saldos[col] ?? null;
    since += net;
    if (saldo !== null) {
      if (last && last.saldo + since !== saldo) oldestFirst.push(row);
      if (last && last.saldo - from !== saldo) newestFirst.push(last.row);
      last = { row, saldo };
      since = 0;
      from = 0;
    }
    from += net;
  }
  const best = newestFirst.length < oldestFirst.length ? newestFirst : oldestFirst;
  return best[0] ?? null;
}

/** "Saldo inicial: 1.000.000", wherever the file says it. Null when it says several different ones. */
function statedBalance(rows: readonly { row: number; cells: readonly string[] }[], label: RegExp) {
  const found = rows.flatMap(({ row, cells }) => {
    const [, rest] = label.exec(normalizeFreeText(cells.join(' '))) ?? [];
    const amounts =
      rest?.replace(new RegExp(NOTE_DATE, 'g'), ' ').match(/\(?-?\$? ?-?\d[\d.,]*\)?/g) ?? [];
    if (amounts.length !== 1) return [];
    try {
      return [{ row, value: parseSignedClpAmount(amounts[0]!.replace(/[.,]$/, '')) ?? 0 }];
    } catch {
      return [];
    }
  });
  return new Set(found.map((f) => f.value)).size === 1 ? found.at(-1)! : null;
}

/**
 * Deterministic parser for Chilean bank statement CSV exports (Banco de Chile, Santander,
 * BCI, BancoEstado, Itaú, Scotiabank, generic CSV).
 *
 * Supports:
 * - `;` or `,` delimiters, UTF-8 BOM, CRLF/LF, optional bank preamble rows before headers
 * - Chilean dates (`DD/MM/YYYY`, `DD-MM-YYYY`) and ISO (`YYYY-MM-DD`)
 * - Chilean CLP amounts (`1.500.000`, `$1.500.000`, `(1.500.000)`, `1.500.000,00`)
 * - Separate `Cargo` / `Abono` columns OR single signed `Monto` (with optional `Tipo`)
 * - Every Chilean RUT in the row and folio extraction
 * - Every row it does not read, and whether the movements explain the balances
 * - Export-level deduplication when identical explicit `FITID` / operation ID repeats
 */
export function parseBankStatementCsv(
  csvContent: string,
  options: BankStatementCsvOptions = {},
): BankStatementParseResult {
  const cleanContent = csvContent.replace(/^\uFEFF/, '');
  const payloadSha256 = sha256Hex(cleanContent);

  const numbered = cleanContent
    .split(/\r?\n/)
    .flatMap((raw, i) => (raw.trim() ? [{ row: i + 1, raw: raw.trim() }] : []));
  const lines = numbered.map((l) => l.raw);

  const header = locateBankCsvHeader(lines);

  if (!header) {
    const first = lines[0] ?? '';
    const firstHeaders = splitCsvLine(first, detectDelimiter(first)).map(normalizeHeader);
    throw new Error(
      `Missing required bank statement CSV columns (fecha + cargo/abono or monto). Found headers: ${firstHeaders.join(', ')}`,
    );
  }

  const { headerIdx, delimiter, headers } = header;
  const preamble = lines.slice(0, headerIdx);
  const detectedProfile = detectChileanBankProfile(headers, [
    ...preamble,
    ...(options.preambleHints ?? []),
  ]);
  const profileId = options.profileId ?? detectedProfile.profileId;
  const bankProfile = {
    profileId,
    displayName: CHILEAN_BANK_PROFILES[profileId].displayName,
    matchedSignals: options.profileId
      ? [`explicit:${options.profileId}`]
      : detectedProfile.matchedSignals,
  };

  const {
    colDate,
    colDesc,
    colCargo,
    colAbono,
    colMonto,
    colTipo,
    colCounterparty,
    invoiceCols,
    colFitId,
    accountCol,
    rutCols,
    saldoCols,
    otherCols,
  } = resolveBankCsvColumns(headers);
  const titles = splitCsvLine(lines[headerIdx]!, delimiter);
  const table = numbered
    .slice(headerIdx + 1)
    .map(({ row, raw }) => ({ row, raw, cells: splitCsvLine(raw, delimiter) }));

  // Two different numbers above the table: nobody has said which one is this account.
  const named = [...new Set(preamble.flatMap((line) => preambleAccount(line) ?? []))];
  const account = named.length === 1 ? named[0] : undefined;
  const rowAccounts = new Set<string>();
  const { transactions, deduplicatedFitIds, notRead, problems, skip, add } = collectMovements('fila');
  const syntheticOccurrences = new Map<string, number>();
  if (cleanContent.includes('\uFFFD')) problems.push(UNREADABLE_LETTERS);
  for (const { row, raw } of numbered.slice(0, headerIdx)) {
    if (STARTS_WITH_DATE.test(raw)) {
      skip(row, raw, 'empieza con una fecha y está sobre los títulos de las columnas');
    }
  }
  const balances: BalanceRow[] = [];
  const totals = { outflow: 0, inflow: 0 };

  // A positive amount alone does not distinguish an unsigned debit from a deposit: look at the whole file.
  const types = new Set<string>();
  const signs = new Set<number>();
  for (const { cells } of table) {
    try {
      const amount = parseSignedClpAmount(cells[colMonto >= 0 ? colMonto : colCargo] ?? '');
      if (!amount) continue;
      parseBankDate(cells[colDate] ?? '');
      signs.add(Math.sign(amount));
      types.add(normalizeFreeText(cells[colTipo] ?? ''));
    } catch {
      // The row reader below lists invalid dates and amounts.
    }
  }

  const amountAt = (cells: readonly string[], col: number) =>
    readOr('el monto no se entiende', () => parseSignedClpAmount(cells[col] ?? '')) ?? 0;

  function readAmount(cells: readonly string[]): { direction: Direction; amountClp: number } {
    const type = normalizeFreeText(cells[colTipo] ?? '');
    const stated = typeDirection(type, types);
    let direction: Direction;
    let amountClp: number;
    if (colMonto >= 0) {
      const amount = amountAt(cells, colMonto);
      amountClp = Math.abs(amount);
      if (amountClp > 0 && !signs.has(-1) && !stated) {
        throw new NotRead(
          'no sabemos si el monto es un cargo o un abono. Descarga una cartola con columnas de cargos y abonos',
        );
      }
      direction = signs.has(-1) ? (amount < 0 ? 'outflow' : 'inflow') : (stated ?? 'inflow');
      // Here a positive amount is a deposit, and "Pago a proveedor" says otherwise.
      const saysPayment = type.split(' ').some((word) => word === 'pago' || OUTFLOW_WORDS.has(word));
      if (signs.has(-1) && amount > 0 && saysPayment) {
        throw new NotRead('el signo del monto contradice su tipo');
      }
    } else {
      const cargo = amountAt(cells, colCargo);
      const abono = amountAt(cells, colAbono);
      if (cargo !== 0 && abono !== 0) throw new NotRead('tiene un cargo y un abono a la vez');
      // Some banks write every cargo with a minus sign; only some of them may be reversals.
      if (abono < 0 || (cargo < 0 && signs.has(1))) {
        throw new NotRead('el signo del monto contradice su columna');
      }
      direction = cargo !== 0 ? 'outflow' : 'inflow';
      amountClp = Math.abs(cargo || abono);
    }
    for (const col of otherCols) {
      const cell = cells[col] ?? '';
      const isMoney =
        MONEY_WORDS.some((word) => headers[col]!.includes(word)) ||
        /^[-($\s]*\d{1,3}(?:\.\d{3})+(?:,\d{1,2})?[)\s]*$/.test(cell);
      if (!/\d/.test(cell) || !(isMoney || cell.includes('$'))) continue;
      const other = Math.abs(amountAt(cells, col));
      if (other !== 0 && other !== amountClp) {
        throw new NotRead(`tiene un monto en la columna "${titles[col]}", que Cotejo no usa`);
      }
    }
    if (amountClp === 0) throw new NotRead('no tiene un monto');
    if (stated && stated !== direction) {
      throw new NotRead('el signo o la columna del monto contradice su tipo');
    }
    return { direction, amountClp };
  }

  /** Obvious totals, balances and notes. Anything else that was not read needs an answer. */
  function describeNote(cells: readonly string[], dated: boolean) {
    const amountCols = [colCargo, colAbono, colMonto];
    // Alone in the first column. A lone description or amount may be what is left of a payment.
    const isLoneText = Boolean(cells[0]) && !cells.slice(1).some(Boolean) && !/\d/.test(cells[0]!);
    if (isLoneText && ![colDesc, colCounterparty, ...amountCols].includes(0)) {
      return { reason: 'es una nota', needsAnswer: false };
    }
    const texts = cells.filter(
      (cell, i) =>
        cell && !saldoCols.includes(i) && !amountCols.includes(i) && !(dated && i === colDate),
    );
    if (texts.length !== 1) return null;
    const label = normalizeFreeText(texts[0]!).replace(/[\s:.]+$/, '');
    if (BALANCE_LABEL.test(label) && amountCols.every((col) => !cells[col])) {
      return { reason: 'es un saldo', needsAnswer: false };
    }
    if (!TOTAL_LABEL.test(label) || dated) return null;
    const matches = [
      [colCargo, totals.outflow],
      [colAbono, totals.inflow],
    ].every(([col, total]) => {
      try {
        const value = parseSignedClpAmount(cells[col!] ?? '');
        return value === null || Math.abs(value) === total;
      } catch {
        return false;
      }
    });
    return matches && !cells[colMonto]
      ? { reason: 'es un total y coincide con lo leído', needsAnswer: false }
      : { reason: 'es un total, pero no coincide con lo que Cotejo leyó', needsAnswer: true };
  }

  const columnNames = (cells: readonly string[]) =>
    cells.map(normalizeHeader).join(';').replace(/;+$/, '');
  let otherTable = false;

  for (const { row, raw, cells } of table) {
    // Spreadsheet exports often contain rows of bare delimiters; they carry no data.
    if (cells.every((c) => c === '')) continue;

    if (otherTable) {
      skip(row, raw, 'está en otra tabla, con otras columnas');
      continue;
    }
    if (!/\d/.test(raw) && isHeaderRow(cells.map(normalizeHeader))) {
      if (columnNames(cells) === columnNames(headers)) {
        skip(row, raw, 'repite los títulos de las columnas', false);
        continue;
      }
      otherTable = true;
      problems.push(describeNotRead(skip(row, raw, 'empieza otra tabla, con otras columnas')));
      continue;
    }

    // Even an unreadable row says which account it belongs to.
    const rowAccount = accountKey(cells[accountCol]) ?? account;
    if (rowAccount) rowAccounts.add(rowAccount);

    let postedAt: Date | null = null;
    let net = 0;
    try {
      const rawDate = cells[colDate] ?? '';
      if (!rawDate) throw new NotRead('no tiene fecha');
      postedAt = readOr('la fecha no se entiende', () => parseBankDate(rawDate));
      if (cells.slice(headers.length).some(Boolean)) {
        throw new NotRead('tiene más columnas que los títulos');
      }
      const { direction, amountClp } = readAmount(cells);

      const description = colDesc >= 0 ? (cells[colDesc] ?? '').trim() : '';
      const counterpartyName = colCounterparty >= 0 ? (cells[colCounterparty] ?? '').trim() : '';
      const combinedText = [counterpartyName, description].filter(Boolean).join(' ');
      const ruts = [
        ...cells.flatMap((cell, col) => {
          if (col === colDesc || col === colCounterparty) return [];
          const own = rutCols.includes(col) ? readRut(cell) : null;
          return (own ? [own] : findChileanRuts(cell)).map((rut) => ({
            rut,
            source: titles[col]!,
          }));
        }),
        ...findChileanRuts(combinedText).map((rut) => ({ rut, source: 'texto' })),
      ];
      const excluded = [colDate, colCargo, colAbono, colMonto, accountCol, colFitId, ...saldoCols];
      const fields = cells.map((value, i) =>
        excluded.includes(i) || (rutCols.includes(i) && readRut(value)) ? '' : value,
      );
      // A bank document number can add a hold, never prove which invoice was paid.
      const folios = bankFolioTokens(fields.join(' '));
      const references = fields.filter(
        (value, i) => invoiceCols.includes(i) || extractFolioReference(value),
      );
      const invoiceFolios = bankFolioTokens(references.join(' '));
      // Keep auxiliary references out of the operation identity used for overlapping statements.
      const referenceFolio =
        invoiceCols.map((i) => normalizeStructuredFolio(cells[i])).find(Boolean) ??
        extractFolioReference(combinedText);
      const explicitFitId = colFitId >= 0 ? (cells[colFitId] ?? '').trim() : '';

      // Synthetic FITID is independent of the absolute CSV row index: two overlapping cartolas
      // produce the SAME id for the same real movement, while N genuinely identical movements
      // inside one file stay distinct via the per-file occurrence counter.
      const fitId =
        explicitFitId ||
        buildSyntheticFitId('csv', postedAt, amountClp, direction, combinedText, syntheticOccurrences);

      add(
        ParsedBankTransactionSchema.parse({
          id: fitId,
          fitId,
          accountKey: rowAccount,
          direction,
          amountClp,
          postedAt,
          counterpartyRut: onlyCounterparty(ruts, direction),
          ruts,
          counterpartyName,
          description,
          referenceFolio,
          folios,
          invoiceFolios,
          trnType: direction === 'outflow' ? 'DEBIT' : 'CREDIT',
          rawHash: sha256Hex(raw),
        }),
        explicitFitId,
      );
      totals[direction] += amountClp;
      net = direction === 'inflow' ? amountClp : -amountClp;
    } catch (err) {
      const reason = err instanceof NotRead ? err.message : 'no se pudo leer';
      const note = describeNote(cells, postedAt !== null);
      const entry = skip(row, raw, note?.reason ?? reason, note?.needsAnswer ?? true);
      // The rows below would be stored under the account named at the top.
      const otherAccount =
        /^(?:(?:n[°ºo.]*|nro\.?|numero)(?: de)? )?(?:cuenta|cta|chequera)\b/.test(
          normalizeFreeText(cells.find(Boolean)!),
        )
          ? preambleAccount(raw)
          : undefined;
      if (otherAccount && otherAccount !== account) {
        entry.reason = 'nombra otra cuenta. Descarga una cartola por cuenta';
        entry.needsAnswer = true;
        problems.push(describeNotRead(entry));
      }
      // The balances of the notes are checked below: a bank can print them in any order.
      if (note) continue;
    }
    if (postedAt) {
      const saldos = saldoCols.map((col) => {
        try {
          return parseSignedClpAmount(cells[col] ?? '');
        } catch {
          return null;
        }
      });
      balances.push({ row, account: rowAccount, net, saldos });
    }
  }

  const accounts = [...rowAccounts, ...transactions.map((tx) => tx.accountKey)];
  const unexplained = [...new Set(balances.map((b) => b.account))].flatMap((key) => {
    const own = balances.filter((b) => b.account === key);
    const byColumn = saldoCols.map((_, col) => firstUnexplainedBalance(own, col));
    // With several balance columns ("contable", "disponible"), one that adds up is enough.
    return byColumn.length > 0 && byColumn.every((row) => row !== null) ? [byColumn[0]!] : [];
  });
  if (unexplained.length > 0) {
    problems.push(
      `Fila ${Math.min(...unexplained)}: el saldo no cuadra con los movimientos leídos. Puede faltar un pago`,
    );
  } else if (new Set(accounts).size <= 1) {
    // Never from a movement: "Pago saldo final" is a payment.
    const loose = new Set(notRead.map((r) => r.row));
    const all = numbered
      .filter(({ row }, i) => i < headerIdx || loose.has(row))
      .map(({ row, raw }) => ({ row, cells: splitCsvLine(raw, delimiter) }));
    const opening = statedBalance(all, /\bsaldo (?:inicial|anterior)\b(.*)/);
    const closing = statedBalance(all, /\bsaldo final\b(.*)/);
    // Without a closing balance, the newest row has it: the first one or the last one.
    const ends = closing
      ? [closing.value]
      : saldoCols
          .flatMap((_, col) => [balances[0]?.saldos[col], balances.at(-1)?.saldos[col]])
          .filter((v) => v != null);
    if (opening && ends.length > 0 && !ends.includes(opening.value + totals.inflow - totals.outflow)) {
      problems.push(
        `Fila ${(closing ?? opening).row}: el saldo inicial más los movimientos leídos no da el saldo final. Puede faltar un pago`,
      );
    }
  }

  const period = csvPeriod(preamble, transactions);
  if (
    transactions.length === 0 &&
    problems.length === 0 &&
    !notRead.some((r) => r.needsAnswer) &&
    !period?.declared
  ) {
    problems.push('Bank statement CSV has no transaction rows');
  }

  return {
    format: 'csv',
    transactions,
    deduplicatedFitIds,
    notRead,
    problems,
    warnings: readingWarnings({ problems, notRead }),
    payloadSha256,
    period,
    accountKey: joinAccounts(accounts.length > 0 ? accounts : [account]),
    bankProfile,
  };
}

/** The other types (XFER, OTHER, ATM, POS, INT…) go either way: only a sign tells. */
const OFX_OUTFLOW_TYPES = new Set([
  'DEBIT',
  'PAYMENT',
  'CHECK',
  'FEE',
  'SRVCHG',
  'DIRECTDEBIT',
  'REPEATPMT',
  'CASH',
]);
const OFX_INFLOW_TYPES = new Set(['CREDIT', 'DEP', 'DIRECTDEP', 'DIV']);
const OFX_SECTION = /<(?:CC)?STMTRS(?:\s[^<>]*)?>/i;

/**
 * Deterministic parser for OFX 1.x (SGML) and OFX 2.x (XML) / QFX bank statements.
 *
 * Parses `<STMTTRN>` blocks (`TRNTYPE`, `DTPOSTED`, `TRNAMT`, `FITID`, `NAME`, `MEMO`), lists the
 * ones it does not read (pending, cut short, unclear), normalizes Chilean RUTs, extracts invoice
 * folio references and returns deterministic SHA-256 hashes.
 */
export function parseBankStatementOfx(ofxContent: string): BankStatementParseResult {
  const cleanContent = ofxContent.replace(/^\uFEFF/, '');
  const payloadSha256 = sha256Hex(cleanContent);
  const { transactions, deduplicatedFitIds, notRead, problems, skip, add } =
    collectMovements('movimiento');
  const syntheticOccurrences = new Map<string, number>();

  if (cleanContent.includes('\uFFFD')) problems.push(UNREADABLE_LETTERS);

  // Each movement ends at its closing tag. Without one it was cut short, and never reaches the next.
  const starts = [...cleanContent.matchAll(/<\s*STMTTRNP?(?=[\s>/])[^<>]*>/gi)].map((m) => m.index);
  const blocks = starts.map((start, i) => {
    const segment = cleanContent.slice(start, starts[i + 1]);
    const close = /<\/\s*STMTTRNP?\s*>/i.exec(segment);
    const end = close ? close.index + close[0].length : segment.length;
    // The account named in a payment cut short is the payee's: only a new section counts after it.
    const nextSection = close ? 0 : segment.search(OFX_SECTION);
    return {
      raw: segment.slice(0, end),
      closed: close !== null,
      after: close ? segment.slice(end) : nextSection < 0 ? '' : segment.slice(nextSection),
    };
  });
  const amounts = blocks.map(({ raw }) => ({
    amount: extractOfxTagValue(raw, 'TRNAMT') ?? '',
    type: (extractOfxTagValue(raw, 'TRNTYPE') ?? 'OTHER').toUpperCase(),
  }));
  // Signs count for the whole file, unless it also writes debits as positive amounts.
  const hasNegatives = amounts.some(({ amount }) => amount.startsWith('-'));
  const signed =
    hasNegatives &&
    !amounts.some(({ amount, type }) => !amount.startsWith('-') && OFX_OUTFLOW_TYPES.has(type));

  let position = 0;
  let account: string | undefined;
  const outside: string[] = [];
  const readOutside = (text: string) => {
    outside.push(text);
    const accountId = extractOfxTagValue(text.split(OFX_SECTION).at(-1)!, 'ACCTID');
    if (accountId || OFX_SECTION.test(text)) account = accountKey(accountId ?? undefined);
    for (const [loose] of text.matchAll(/<\s*TRNAMT[^<>]*>[^<]*/gi)) {
      position += 1;
      skip(position, loose, 'tiene un monto fuera de un movimiento');
    }
  };
  readOutside(cleanContent.slice(0, starts[0]));

  for (const [i, { raw, closed, after }] of blocks.entries()) {
    position += 1;
    try {
      if (!closed) throw new NotRead('está cortado');
      if (/^<\s*STMTTRNP/i.test(raw)) {
        throw new NotRead('está pendiente: el banco aún no lo confirma');
      }
      const { amount: trnAmtRaw, type: trnType } = amounts[i]!;
      const postedAt = readOr('la fecha no se entiende', () =>
        parseOfxDate(extractOfxTagValue(raw, 'DTPOSTED') ?? ''),
      );
      const signedAmt = readOr('el monto no se entiende', () => parseOfxSignedAmount(trnAmtRaw));
      if (signedAmt === 0) throw new NotRead('no tiene un monto');

      const stated = OFX_OUTFLOW_TYPES.has(trnType)
        ? 'outflow'
        : OFX_INFLOW_TYPES.has(trnType)
          ? 'inflow'
          : null;
      const conflict =
        signedAmt < 0
          ? stated === 'inflow'
          : stated === 'outflow' && (hasNegatives || trnAmtRaw.startsWith('+'));
      if (conflict) throw new NotRead('el signo del monto contradice su tipo');
      if (signedAmt > 0 && !stated && !signed) {
        throw new NotRead('no sabemos si el monto es un cargo o un abono');
      }
      const direction: Direction = signedAmt < 0 ? 'outflow' : (stated ?? 'inflow');
      const amountClp = Math.abs(signedAmt);

      const explicitFitId = extractOfxTagValue(raw, 'FITID');
      const name = extractOfxTagValue(raw, 'NAME') ?? '';
      const memo = extractOfxTagValue(raw, 'MEMO') ?? '';
      const description = [name, memo].filter(Boolean).join(' - ');
      // Nested payee names and repeated references count too, not just the first NAME and MEMO.
      const fields = [...raw.matchAll(/<([\w.]+)(?:\s[^<>]*)?>([^<]+)/gi)]
        .filter(([, tag]) => !/^(?:DT\w+|TRNAMT|FITID|ACCTID|BANKID)$/i.test(tag!))
        .map(([, , value]) => decodeXmlEntities(value!));
      const combinedText = fields.join(' ');
      const references = fields.filter(extractFolioReference).join(' ');
      const ruts = findChileanRuts(combinedText).map((rut) => ({ rut, source: 'texto' }));
      const fitId =
        explicitFitId ??
        buildSyntheticFitId('ofx', postedAt, amountClp, direction, description, syntheticOccurrences);

      add(
        ParsedBankTransactionSchema.parse({
          id: fitId,
          fitId,
          accountKey: account,
          direction,
          amountClp,
          postedAt,
          counterpartyRut: onlyCounterparty(ruts, direction),
          ruts,
          counterpartyName: name,
          description,
          referenceFolio: extractFolioReference(references),
          folios: bankFolioTokens(combinedText),
          invoiceFolios: bankFolioTokens(references),
          trnType,
          rawHash: sha256Hex(raw.trim()),
        }),
        explicitFitId,
      );
    } catch (err) {
      skip(position, raw, err instanceof NotRead ? err.message : 'no se pudo leer');
    }
    readOutside(after);
  }

  // One section per account; an account without movements still states its number and dates.
  const parts = outside.join('').split(OFX_SECTION);
  const sections = parts.length > 1 ? parts.slice(1) : parts;
  const declared = sections.map((section) => {
    const [from, to] = ['DTSTART', 'DTEND'].map((tag) => {
      try {
        // The calendar day as the bank wrote it, whatever its zone.
        return parseOfxDate((extractOfxTagValue(section, tag) ?? '').slice(0, 8))
          .toISOString()
          .slice(0, 10);
      } catch {
        return '';
      }
    });
    return { from: from!, to: to! };
  });
  // Only the days that every account in the file declares.
  const from = declared.map((d) => d.from).sort().at(-1)!;
  const to = declared.map((d) => d.to).sort()[0]!;
  const allDeclared = declared.every((d) => d.from && d.to);
  const statesPeriod = allDeclared && from <= to;

  if (allDeclared && !statesPeriod) {
    problems.push(
      'Las cuentas de este archivo no tienen ningún día en común. Descarga una cartola por cuenta.',
    );
  }
  if (blocks.some((b) => !b.closed) || !/<\/OFX>\s*$/i.test(cleanContent)) {
    problems.push('El archivo OFX está incompleto: se cortó antes de terminar. Descárgalo de nuevo.');
  }
  if (blocks.length === 0 && !statesPeriod) {
    problems.push(
      'Este archivo OFX no tiene movimientos ni dice qué fechas cubre. Descárgalo de nuevo.',
    );
  }

  return {
    format: 'ofx',
    transactions,
    deduplicatedFitIds,
    notRead,
    problems,
    warnings: readingWarnings({ problems, notRead }),
    payloadSha256,
    // The movements of one account say nothing about the days covered in another.
    period: statesPeriod
      ? { from, to, declared: true }
      : sections.length > 1
        ? null
        : movementPeriod(transactions),
    accountKey: joinAccounts([
      ...sections.map((section) => accountKey(extractOfxTagValue(section, 'ACCTID') ?? undefined)),
      ...transactions.map((tx) => tx.accountKey),
    ]),
  };
}

/**
 * Auto-detects OFX/QFX vs Chilean CSV bank statement payload and parses deterministically.
 */
export function parseBankStatement(content: string): BankStatementParseResult {
  const trimmed = content.replace(/^\uFEFF/, '').trimStart();
  if (
    /^OFXHEADER:/i.test(trimmed) ||
    /<OFX[\s>]/i.test(trimmed) ||
    /<STMTTRN[\s>]/i.test(trimmed)
  ) {
    return parseBankStatementOfx(content);
  }
  return parseBankStatementCsv(content);
}

/**
 * Converts parsed bank transactions into `@cotejo/core` `BankTransactionInput[]`
 * stamped with explicit bitemporal `recordedAt` and `sourceSnapshotId`.
 */
export function toBankTransactionInputs(
  parsed: readonly ParsedBankTransaction[],
  meta: { sourceSnapshotId: string; recordedAt: Date },
): Array<BankTransactionInput & Pick<ParsedBankTransaction, 'ruts' | 'folios' | 'invoiceFolios'>> {
  return parsed.map((tx) => ({
    id: tx.id,
    sourceSnapshotId: meta.sourceSnapshotId,
    fitId: tx.fitId,
    direction: tx.direction,
    amountClp: tx.amountClp,
    postedAt: tx.postedAt,
    recordedAt: meta.recordedAt,
    counterpartyRut: tx.counterpartyRut,
    ruts: tx.ruts,
    counterpartyName: tx.counterpartyName,
    description: tx.description,
    referenceFolio: tx.referenceFolio,
    folios: tx.folios,
    invoiceFolios: tx.invoiceFolios,
    matchedObligationId: null,
    reversed: false,
  }));
}
