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
  splitNonEmptyLines,
} from './csv-utils.js';
import {
  CHILEAN_BANK_PROFILES,
  detectChileanBankProfile,
  isKnownBankFooterRow,
  type ChileanBankProfileId,
  type DetectedChileanBankProfile,
} from './bank-profiles.js';

export const ParsedBankTransactionSchema = z.object({
  id: z.string().min(1),
  fitId: z.string().min(1),
  direction: z.enum(['outflow', 'inflow']),
  amountClp: z.number().int().nonnegative(),
  postedAt: z.date(),
  counterpartyRut: z.string().min(3).nullable(),
  counterpartyName: z.string(),
  description: z.string(),
  referenceFolio: z.string().min(1).nullable(),
  trnType: z.string().optional(),
  rawHash: z.string().length(64),
});
export type ParsedBankTransaction = z.infer<typeof ParsedBankTransactionSchema>;

export interface BankStatementParseResult {
  format: 'csv' | 'ofx';
  transactions: ParsedBankTransaction[];
  deduplicatedFitIds: string[];
  warnings: string[];
  payloadSha256: string;
  /** CSV only: detected (or explicit) Chilean bank profile. */
  bankProfile?: DetectedChileanBankProfile;
  /** CSV only: number of known footer/summary rows (Total cargos, Saldo final...) skipped silently. */
  footerRowsSkipped?: number;
}

export interface BankStatementCsvOptions {
  /** Force a bank profile instead of auto-detecting it from preamble + headers. */
  profileId?: ChileanBankProfileId;
  /** Extra preamble hints (e.g. the uploaded filename) used for bank profile detection. */
  preambleHints?: readonly string[];
}

/** Error-message prefix for OFX amounts that look like Chilean thousands grouping (`-150.000`). */
export const OFX_AMBIGUOUS_AMOUNT = 'OFX_AMBIGUOUS_AMOUNT';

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
    // Never guess: the caller skips the movement and the snapshot degrades to `partial`.
    throw new Error(
      `${OFX_AMBIGUOUS_AMOUNT}: TRNAMT "${raw}" is ambiguous (decimal separator vs Chilean thousands grouping)`,
    );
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
  return parseChileanDate(trimmed);
}

/**
 * Extracts and validates a Chilean RUT from free text (memo/description/name)
 * using Modulo 11 verification so account numbers or dates are never misclassified.
 */
export function extractChileanRut(text: string): string | null {
  if (!text) return null;

  // 1. Hyphenated RUT (e.g. 76.086.428-5 or 76086428-K)
  const hyphenMatches = text.matchAll(/\b(\d{1,2}\.?\d{3}\.?\d{3}-[\dkK])\b/g);
  for (const m of hyphenMatches) {
    const candidate = m[1]!;
    if (isValidRut(candidate)) {
      return normalizeRut(candidate);
    }
  }

  // 2. Explicitly labeled RUT without hyphen (e.g. "RUT 760864285" or "RUT: 76.086.428-5")
  const labeledMatches = text.matchAll(/\bRUT\s*[:#-]?\s*(\d{1,2}\.?\d{3}\.?\d{3}-?[\dkK])\b/gi);
  for (const m of labeledMatches) {
    const candidate = m[1]!;
    if (isValidRut(candidate)) {
      return normalizeRut(candidate);
    }
  }

  return null;
}

/**
 * Extracts an invoice/DTE folio reference from bank memo/description when present.
 */
export function extractFolioReference(text: string): string | null {
  if (!text) return null;
  const patterns = [
    /\b(?:folio|fact(?:ura)?|doc(?:umento)?)\s*(?:n[°ºo.]?)?\s*[:#-]?\s*0*(\d{1,12})\b/i,
    /\bdte\s*(?:33|34|56|61|39)?\s*(?:folio|n[°ºo.]?)?\s*[:#-]?\s*0*(\d{1,12})\b/i,
    /\bF-0*(\d{1,12})\b/i,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match?.[1]) {
      return match[1];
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
  const xmlRe = new RegExp(`<${tagName}>([\\s\\S]*?)</${tagName}>`, 'i');
  const xmlMatch = xmlRe.exec(block);
  if (xmlMatch?.[1] !== undefined) {
    return decodeXmlEntities(xmlMatch[1]);
  }
  // OFX 1.x SGML form: <TAG>value (terminated by next '<' or newline)
  const sgmlRe = new RegExp(`<${tagName}>([^<\\r\\n]+)`, 'i');
  const sgmlMatch = sgmlRe.exec(block);
  if (sgmlMatch?.[1] !== undefined) {
    return decodeXmlEntities(sgmlMatch[1]);
  }
  return null;
}

const DATE_HEADER_ALIASES = ['fecha', 'fecha_movimiento', 'fecha_contable', 'fecha_transaccion', 'fecha_operacion', 'date'];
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
const RUT_HEADER_ALIASES = ['rut', 'rut_contraparte', 'rut_beneficiario', 'rut_destinatario', 'rut_emisor', 'rut_proveedor', 'rut_origen'];
const COUNTERPARTY_HEADER_ALIASES = ['contraparte', 'beneficiario', 'destinatario', 'razon_social', 'nombre', 'proveedor', 'titular'];
const FOLIO_HEADER_ALIASES = ['folio', 'nro_documento', 'n_documento', 'num_documento', 'documento', 'referencia', 'nro_doc', 'n_doc'];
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

/**
 * Locates the bank CSV header row (date + cargo/abono/monto) within the first 15 non-empty
 * lines, skipping bank account metadata preamble lines. Returns `null` when none is found.
 */
export function locateBankCsvHeader(lines: readonly string[]): BankCsvHeaderLocation | null {
  for (let i = 0; i < Math.min(lines.length, 15); i += 1) {
    const candidateLine = lines[i]!;
    const candidateDelim = detectDelimiter(candidateLine);
    const candidateHeaders = splitCsvLine(candidateLine, candidateDelim).map(normalizeHeader);

    const hasDate = findCol(candidateHeaders, DATE_HEADER_ALIASES) >= 0;
    const hasAmount =
      findCol(candidateHeaders, CARGO_HEADER_ALIASES) >= 0 ||
      findCol(candidateHeaders, ABONO_HEADER_ALIASES) >= 0 ||
      findCol(candidateHeaders, MONTO_HEADER_ALIASES) >= 0;

    if (hasDate && hasAmount) {
      return { headerIdx: i, delimiter: candidateDelim, headers: candidateHeaders };
    }
  }
  return null;
}

interface BankCsvColumns {
  colDate: number;
  colDesc: number;
  colCargo: number;
  colAbono: number;
  colMonto: number;
  colTipo: number;
  colRut: number;
  colCounterparty: number;
  colFolio: number;
  colFitId: number;
}

function resolveBankCsvColumns(headers: readonly string[]): BankCsvColumns {
  const claimed: number[] = [];
  const claim = (idx: number): number => {
    if (idx >= 0) claimed.push(idx);
    return idx;
  };
  const colDate = claim(findCol(headers, DATE_HEADER_ALIASES));
  const colCargo = claim(findCol(headers, CARGO_HEADER_ALIASES, claimed));
  const colAbono = claim(findCol(headers, ABONO_HEADER_ALIASES, claimed));
  const colMonto = claim(findCol(headers, MONTO_HEADER_ALIASES, claimed));
  const colFolio = claim(findCol(headers, FOLIO_HEADER_ALIASES, claimed));
  const colRut = claim(findCol(headers, RUT_HEADER_ALIASES, claimed));
  const colDesc = claim(findCol(headers, DESC_HEADER_ALIASES, claimed));
  const colTipo = claim(findCol(headers, TIPO_HEADER_ALIASES, claimed));
  const colCounterparty = claim(findCol(headers, COUNTERPARTY_HEADER_ALIASES, claimed));
  const colFitId = findColExact(headers, FITID_HEADER_ALIASES, claimed);
  return {
    colDate,
    colDesc,
    colCargo,
    colAbono,
    colMonto,
    colTipo,
    colRut,
    colCounterparty,
    colFolio,
    colFitId,
  };
}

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
  return headers.findIndex(
    (h, idx) => !excludeIdx.includes(idx) && aliases.includes(h),
  );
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
 * - Structured or free-text Chilean RUT normalization and folio extraction
 * - Export-level deduplication when identical explicit `FITID` / operation ID repeats
 */
export function parseBankStatementCsv(
  csvContent: string,
  options: BankStatementCsvOptions = {},
): BankStatementParseResult {
  const cleanContent = csvContent.replace(/^\uFEFF/, '');
  const payloadSha256 = sha256Hex(cleanContent);

  const lines = splitNonEmptyLines(cleanContent);

  if (lines.length < 2) {
    return {
      format: 'csv',
      transactions: [],
      deduplicatedFitIds: [],
      warnings: ['Bank statement CSV has no data rows'],
      payloadSha256,
      footerRowsSkipped: 0,
    };
  }

  const header = locateBankCsvHeader(lines);

  if (!header) {
    const firstHeaders = splitCsvLine(lines[0]!, detectDelimiter(lines[0]!)).map(normalizeHeader);
    throw new Error(
      `Missing required bank statement CSV columns (fecha + cargo/abono or monto). Found headers: ${firstHeaders.join(', ')}`,
    );
  }

  const { headerIdx, delimiter, headers } = header;
  const detectedProfile = detectChileanBankProfile(headers, [
    ...lines.slice(0, headerIdx),
    ...(options.preambleHints ?? []),
  ]);
  const profileId = options.profileId ?? detectedProfile.profileId;
  const bankProfile = {
    profileId,
    displayName: CHILEAN_BANK_PROFILES[profileId].displayName,
    matchedSignals: options.profileId ? [`explicit:${options.profileId}`] : detectedProfile.matchedSignals,
  };

  const cols = resolveBankCsvColumns(headers);
  const {
    colDate,
    colDesc,
    colCargo,
    colAbono,
    colMonto,
    colTipo,
    colRut,
    colCounterparty,
    colFolio,
    colFitId,
  } = cols;

  const transactions: ParsedBankTransaction[] = [];
  const warnings: string[] = [];
  const deduplicatedFitIds: string[] = [];
  const seenExplicitFitIds = new Set<string>();
  const syntheticOccurrences = new Map<string, number>();
  let footerRowsSkipped = 0;

  for (let idx = headerIdx + 1; idx < lines.length; idx += 1) {
    const rawLine = lines[idx]!;
    const cells = splitCsvLine(rawLine, delimiter);

    // Spreadsheet exports often contain rows of bare delimiters; they carry no data.
    if (cells.every((c) => c === '')) {
      continue;
    }

    const rawDate = cells[colDate] ?? '';
    let postedAt: Date | null = null;
    let dateError: unknown = null;
    if (rawDate) {
      try {
        postedAt = parseBankDate(rawDate);
      } catch (err) {
        dateError = err;
      }
    }

    // Known footer / summary rows (Total cargos, Saldo final, Resumen...) never carry a
    // posting date. They are skipped silently so a clean cartola stays `complete`.
    if (postedAt === null && isKnownBankFooterRow(cells, profileId)) {
      footerRowsSkipped += 1;
      continue;
    }

    try {
      if (!rawDate) {
        warnings.push(`Row ${idx + 1} skipped: empty date`);
        continue;
      }
      if (postedAt === null) {
        throw dateError instanceof Error ? dateError : new Error(String(dateError));
      }

      let direction: 'outflow' | 'inflow';
      let amountClp: number;

      if (colCargo >= 0 || colAbono >= 0) {
        const cargoRaw = colCargo >= 0 ? (cells[colCargo] ?? '') : '';
        const abonoRaw = colAbono >= 0 ? (cells[colAbono] ?? '') : '';
        const cargoVal = parseSignedClpAmount(cargoRaw);
        const abonoVal = parseSignedClpAmount(abonoRaw);
        const absCargo = cargoVal !== null ? Math.abs(cargoVal) : 0;
        const absAbono = abonoVal !== null ? Math.abs(abonoVal) : 0;

        if (absCargo > 0 && absAbono > 0) {
          throw new Error('Row contains both non-zero cargo and abono');
        }
        if (absCargo === 0 && absAbono === 0) {
          warnings.push(`Row ${idx + 1} skipped: zero amount`);
          continue;
        }
        if (absCargo > 0) {
          direction = 'outflow';
          amountClp = absCargo;
        } else {
          direction = 'inflow';
          amountClp = absAbono;
        }
      } else {
        const montoRaw = cells[colMonto] ?? '';
        const signed = parseSignedClpAmount(montoRaw);
        if (signed === null || signed === 0) {
          warnings.push(`Row ${idx + 1} skipped: zero or empty monto`);
          continue;
        }
        const rawTipo = colTipo >= 0 ? (cells[colTipo] ?? '').toLowerCase() : '';
        if (rawTipo && /(cargo|debito|egreso|debit|outflow|pago|giro)/.test(rawTipo)) {
          direction = 'outflow';
        } else if (rawTipo && /(abono|credito|ingreso|credit|inflow|deposito)/.test(rawTipo)) {
          direction = 'inflow';
        } else {
          direction = signed < 0 ? 'outflow' : 'inflow';
        }
        amountClp = Math.abs(signed);
      }

      const description = colDesc >= 0 ? (cells[colDesc] ?? '').trim() : '';
      const counterpartyName = colCounterparty >= 0 ? (cells[colCounterparty] ?? '').trim() : '';
      const combinedText = [counterpartyName, description].filter(Boolean).join(' ');

      let counterpartyRut: string | null = null;
      const rawRutCell = colRut >= 0 ? (cells[colRut] ?? '').trim() : '';
      if (rawRutCell) {
        try {
          counterpartyRut = normalizeRut(rawRutCell);
        } catch {
          warnings.push(`Row ${idx + 1}: ignored malformed RUT column "${rawRutCell}"`);
        }
      }
      if (!counterpartyRut) {
        counterpartyRut = extractChileanRut(combinedText);
      }

      const referenceFolio =
        (colFolio >= 0 ? normalizeStructuredFolio(cells[colFolio]) : null) ??
        extractFolioReference(combinedText);

      const rawHash = sha256Hex(rawLine);
      const explicitFitId = colFitId >= 0 ? (cells[colFitId] ?? '').trim() : '';

      if (explicitFitId) {
        if (seenExplicitFitIds.has(explicitFitId)) {
          deduplicatedFitIds.push(explicitFitId);
          warnings.push(`Row ${idx + 1}: duplicate bank operation ID "${explicitFitId}" deduplicated`);
          continue;
        }
        seenExplicitFitIds.add(explicitFitId);
      }

      // Synthetic FITID is independent of the absolute CSV row index: two overlapping cartolas
      // produce the SAME id for the same real movement, while N genuinely identical movements
      // inside one file stay distinct via the per-file occurrence counter.
      const fitId =
        explicitFitId ||
        buildSyntheticFitId('csv', postedAt, amountClp, direction, combinedText, syntheticOccurrences);

      transactions.push(
        ParsedBankTransactionSchema.parse({
          id: fitId,
          fitId,
          direction,
          amountClp,
          postedAt,
          counterpartyRut,
          counterpartyName,
          description,
          referenceFolio,
          trnType: direction === 'outflow' ? 'DEBIT' : 'CREDIT',
          rawHash,
        }),
      );
    } catch (err) {
      warnings.push(
        `Row ${idx + 1} skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (transactions.length === 0 && warnings.length === 0) {
    warnings.push('Bank statement CSV has no transaction rows');
  }

  return {
    format: 'csv',
    transactions,
    deduplicatedFitIds,
    warnings,
    payloadSha256,
    bankProfile,
    footerRowsSkipped,
  };
}

const OFX_OUTFLOW_TYPES = new Set([
  'DEBIT',
  'PAYMENT',
  'CHECK',
  'ATM',
  'POS',
  'FEE',
  'SRVCHG',
  'DIRECTDEBIT',
  'REPEATPMT',
]);

/**
 * Deterministic parser for OFX 1.x (SGML) and OFX 2.x (XML) / QFX bank statements.
 *
 * Parses `<STMTTRN>` blocks (`TRNTYPE`, `DTPOSTED`, `TRNAMT`, `FITID`, `NAME`, `MEMO`),
 * normalizes Chilean RUTs, extracts invoice folio references, deduplicates repeated `<FITID>`
 * records, and returns deterministic SHA-256 hashes.
 */
export function parseBankStatementOfx(ofxContent: string): BankStatementParseResult {
  const cleanContent = ofxContent.replace(/^\uFEFF/, '');
  const payloadSha256 = sha256Hex(cleanContent);

  const blockRegex = /<STMTTRN>([\s\S]*?)<\/STMTTRN>/gi;
  const transactions: ParsedBankTransaction[] = [];
  const deduplicatedFitIds: string[] = [];
  const warnings: string[] = [];
  const seenFitIds = new Set<string>();
  const syntheticOccurrences = new Map<string, number>();

  let blockIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = blockRegex.exec(cleanContent)) !== null) {
    blockIndex += 1;
    const rawBlock = match[0];
    const body = match[1] ?? '';

    try {
      const trnType = (extractOfxTagValue(body, 'TRNTYPE') ?? 'OTHER').toUpperCase();
      const dtPostedRaw = extractOfxTagValue(body, 'DTPOSTED');
      const trnAmtRaw = extractOfxTagValue(body, 'TRNAMT');
      const explicitFitId = extractOfxTagValue(body, 'FITID');
      const name = extractOfxTagValue(body, 'NAME') ?? '';
      const memo = extractOfxTagValue(body, 'MEMO') ?? '';

      if (!dtPostedRaw || !trnAmtRaw) {
        throw new Error('Missing required OFX fields DTPOSTED or TRNAMT');
      }

      const postedAt = parseOfxDate(dtPostedRaw);
      const signedAmt = parseOfxSignedAmount(trnAmtRaw);
      if (signedAmt === 0) {
        warnings.push(`OFX STMTTRN #${blockIndex} skipped: zero TRNAMT`);
        continue;
      }

      const direction: 'outflow' | 'inflow' =
        signedAmt < 0
          ? 'outflow'
          : OFX_OUTFLOW_TYPES.has(trnType) && !trnAmtRaw.trim().startsWith('+')
            ? 'outflow'
            : 'inflow';
      const amountClp = Math.abs(signedAmt);

      if (explicitFitId) {
        if (seenFitIds.has(explicitFitId)) {
          deduplicatedFitIds.push(explicitFitId);
          warnings.push(`OFX STMTTRN #${blockIndex}: duplicate FITID "${explicitFitId}" deduplicated`);
          continue;
        }
        seenFitIds.add(explicitFitId);
      }

      const description = [name, memo].filter(Boolean).join(' - ');
      const combinedText = `${name} ${memo}`.trim();
      const counterpartyRut = extractChileanRut(combinedText);
      const referenceFolio = extractFolioReference(combinedText);
      const rawHash = sha256Hex(rawBlock.trim());

      const fitId =
        explicitFitId ??
        buildSyntheticFitId('ofx', postedAt, amountClp, direction, description, syntheticOccurrences);

      transactions.push(
        ParsedBankTransactionSchema.parse({
          id: fitId,
          fitId,
          direction,
          amountClp,
          postedAt,
          counterpartyRut,
          counterpartyName: name,
          description,
          referenceFolio,
          trnType,
          rawHash,
        }),
      );
    } catch (err) {
      warnings.push(
        `OFX STMTTRN #${blockIndex} skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (blockIndex === 0) {
    warnings.push('No <STMTTRN> blocks found in OFX payload');
  }

  return {
    format: 'ofx',
    transactions,
    deduplicatedFitIds,
    warnings,
    payloadSha256,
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
    /<STMTTRN>/i.test(trimmed)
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
): BankTransactionInput[] {
  return parsed.map((tx) => ({
    id: tx.id,
    sourceSnapshotId: meta.sourceSnapshotId,
    fitId: tx.fitId,
    direction: tx.direction,
    amountClp: tx.amountClp,
    postedAt: tx.postedAt,
    recordedAt: meta.recordedAt,
    counterpartyRut: tx.counterpartyRut,
    counterpartyName: tx.counterpartyName,
    description: tx.description,
    referenceFolio: tx.referenceFolio,
    matchedObligationId: null,
    reversed: false,
  }));
}
