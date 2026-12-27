import crypto from 'node:crypto';
import { z } from 'zod';
import type { BankTransactionInput } from '@cotejo/core';
import { isValidRut, normalizeRut } from './rut.js';
import { parseChileanDate } from './sii-rcv-parser.js';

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
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function splitCsvLine(line: string, delimiter: string): string[] {
  const cells: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function normalizeHeader(h: string): string {
  return h
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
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
  } else {
    normalizedNum = normalizedNum.replace(/[.,]/g, '');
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
  // OFX uses standard decimal point (sometimes comma in regional banks)
  const normalized = trimmed.includes('.')
    ? trimmed.replace(/,/g, '')
    : trimmed.replace(',', '.');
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

const DATE_HEADER_ALIASES = ['fecha', 'fecha_movimiento', 'fecha_contable', 'fecha_transaccion', 'date'];
const DESC_HEADER_ALIASES = ['descripcion', 'glosa', 'detalle', 'concepto', 'memo', 'movimiento'];
const CARGO_HEADER_ALIASES = ['cargo', 'cargos', 'debito', 'debitos', 'egreso', 'egresos', 'giro', 'retiro', 'monto_cargo'];
const ABONO_HEADER_ALIASES = ['abono', 'abonos', 'credito', 'creditos', 'ingreso', 'ingresos', 'deposito', 'monto_abono'];
const MONTO_HEADER_ALIASES = ['monto', 'importe', 'valor', 'amount', 'monto_clp'];
const TIPO_HEADER_ALIASES = ['tipo', 'tipo_movimiento', 'sentido', 'naturaleza', 'trntype'];
const RUT_HEADER_ALIASES = ['rut', 'rut_contraparte', 'rut_beneficiario', 'rut_destinatario', 'rut_emisor', 'rut_proveedor', 'rut_origen'];
const COUNTERPARTY_HEADER_ALIASES = ['contraparte', 'beneficiario', 'destinatario', 'razon_social', 'nombre', 'proveedor', 'titular'];
const FOLIO_HEADER_ALIASES = ['folio', 'nro_documento', 'n_documento', 'num_documento', 'documento', 'referencia', 'nro_doc'];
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

function findCol(headers: string[], aliases: readonly string[]): number {
  // Prefer exact match first, then substring match
  const exact = headers.findIndex((h) => aliases.includes(h));
  if (exact >= 0) return exact;
  return headers.findIndex((h) => aliases.some((a) => h.includes(a)));
}

/**
 * Exact-only column header match (zero substring fallback) so generic headers like
 * `Entidad` or `Fecha Operación` are NEVER misclassified as FITID and never cause
 * valid duplicate payments to be silently dropped.
 */
function findColExact(
  headers: string[],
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
export function parseBankStatementCsv(csvContent: string): BankStatementParseResult {
  const cleanContent = csvContent.replace(/^\uFEFF/, '');
  const payloadSha256 = sha256Hex(cleanContent);

  const lines = cleanContent
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length < 2) {
    return {
      format: 'csv',
      transactions: [],
      deduplicatedFitIds: [],
      warnings: ['Bank statement CSV has no data rows'],
      payloadSha256,
    };
  }

  // Locate header row (skipping optional bank account metadata preamble lines)
  let headerIdx = -1;
  let delimiter = ';';
  let headers: string[] = [];

  for (let i = 0; i < Math.min(lines.length, 15); i += 1) {
    const candidateLine = lines[i]!;
    const semiCount = (candidateLine.match(/;/g) ?? []).length;
    const commaCount = (candidateLine.match(/,/g) ?? []).length;
    const candidateDelim = semiCount >= commaCount && semiCount > 0 ? ';' : ',';
    const candidateHeaders = splitCsvLine(candidateLine, candidateDelim).map(normalizeHeader);

    const hasDate = findCol(candidateHeaders, DATE_HEADER_ALIASES) >= 0;
    const hasAmount =
      findCol(candidateHeaders, CARGO_HEADER_ALIASES) >= 0 ||
      findCol(candidateHeaders, ABONO_HEADER_ALIASES) >= 0 ||
      findCol(candidateHeaders, MONTO_HEADER_ALIASES) >= 0;

    if (hasDate && hasAmount) {
      headerIdx = i;
      delimiter = candidateDelim;
      headers = candidateHeaders;
      break;
    }
  }

  if (headerIdx < 0) {
    const firstHeaders = splitCsvLine(lines[0]!, lines[0]!.includes(';') ? ';' : ',').map(
      normalizeHeader,
    );
    throw new Error(
      `Missing required bank statement CSV columns (fecha + cargo/abono or monto). Found headers: ${firstHeaders.join(', ')}`,
    );
  }

  const colDate = findCol(headers, DATE_HEADER_ALIASES);
  const colDesc = findCol(headers, DESC_HEADER_ALIASES);
  const colCargo = findCol(headers, CARGO_HEADER_ALIASES);
  const colAbono = findCol(headers, ABONO_HEADER_ALIASES);
  const colMonto = findCol(headers, MONTO_HEADER_ALIASES);
  const colTipo = findCol(headers, TIPO_HEADER_ALIASES);
  const colRut = findCol(headers, RUT_HEADER_ALIASES);
  const colCounterparty = findCol(headers, COUNTERPARTY_HEADER_ALIASES);
  const colFolio = findCol(headers, FOLIO_HEADER_ALIASES);
  const colFitId = findColExact(
    headers,
    FITID_HEADER_ALIASES,
    [
      colDate,
      colDesc,
      colCargo,
      colAbono,
      colMonto,
      colTipo,
      colRut,
      colCounterparty,
      colFolio,
    ].filter((idx) => idx >= 0),
  );

  const transactions: ParsedBankTransaction[] = [];
  const warnings: string[] = [];
  const deduplicatedFitIds: string[] = [];
  const seenExplicitFitIds = new Set<string>();

  for (let idx = headerIdx + 1; idx < lines.length; idx += 1) {
    const rawLine = lines[idx]!;
    const cells = splitCsvLine(rawLine, delimiter);

    try {
      const rawDate = cells[colDate] ?? '';
      if (!rawDate) {
        warnings.push(`Row ${idx + 1} skipped: empty date`);
        continue;
      }
      const postedAt = parseBankDate(rawDate);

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

      // Deterministic FITID fallback includes row index so two distinct identical-amount
      // outflows in the same cartola are BOTH preserved for Control #2 duplicate payment detection.
      const fitId =
        explicitFitId ||
        `csv-${sha256Hex(`${idx}|${postedAt.toISOString()}|${direction}|${amountClp}|${description}`).slice(0, 16)}`;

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

  return {
    format: 'csv',
    transactions,
    deduplicatedFitIds,
    warnings,
    payloadSha256,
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
        `ofx-${sha256Hex(`${blockIndex}|${postedAt.toISOString()}|${direction}|${amountClp}|${description}`).slice(0, 16)}`;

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
