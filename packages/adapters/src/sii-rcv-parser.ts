import crypto from 'node:crypto';
import { z } from 'zod';
import type { DocumentType } from '@cotejo/core';
import { normalizeRut } from './rut.js';
import { canonicalizeFolio } from './folio.js';

export const ParsedRcvObligationSchema = z.object({
  issuerRut: z.string().min(3),
  issuerName: z.string(),
  folio: z.string().min(1),
  documentType: z.enum(['dte_33', 'dte_34', 'dte_61', 'dte_56', 'dte_39', 'other']),
  amountClp: z.number().int().nonnegative(),
  issuedAt: z.date(),
  effectiveAt: z.date(),
  siiReceivedAt: z.date().nullable(),
  rawHash: z.string().min(1),
});
export type ParsedRcvObligation = z.infer<typeof ParsedRcvObligationSchema>;

export interface RcvParseResult {
  rows: ParsedRcvObligation[];
  warnings: string[];
  payloadSha256: string;
}

const SII_DOC_MAP: Record<string, DocumentType> = {
  '33': 'dte_33',
  '34': 'dte_34',
  '61': 'dte_61',
  '56': 'dte_56',
  '39': 'dte_39',
};

export function mapSiiDocType(raw: string): DocumentType {
  const digits = raw.replace(/\D/g, '');
  return SII_DOC_MAP[digits] ?? 'other';
}

function buildValidatedUtcDate(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  raw: string,
): Date {
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    !Number.isInteger(hour) ||
    !Number.isInteger(minute) ||
    !Number.isInteger(second) ||
    year < 1900 ||
    year > 2100 ||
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
    throw new Error(`Invalid Chilean date format: "${raw}"`);
  }
  const dt = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day ||
    dt.getUTCHours() !== hour ||
    dt.getUTCMinutes() !== minute ||
    dt.getUTCSeconds() !== second
  ) {
    throw new Error(`Invalid calendar date (rollover rejected): "${raw}"`);
  }
  return dt;
}

export function parseChileanDate(raw: string): Date {
  const trimmed = raw.trim();
  // DD/MM/YYYY or DD-MM-YYYY (with optional time)
  const dmy =
    /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})(?:\s+(\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(
      trimmed,
    );
  if (dmy) {
    const [, dd, mm, yyyy, hh = '12', min = '00', ss = '00'] = dmy;
    return buildValidatedUtcDate(
      Number(yyyy),
      Number(mm),
      Number(dd),
      Number(hh),
      Number(min),
      Number(ss),
      raw,
    );
  }

  // Strict ISO date-only YYYY-MM-DD (validates real calendar day, no JS rollover)
  const isoDateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (isoDateOnly) {
    const [, yyyy, mm, dd] = isoDateOnly;
    return buildValidatedUtcDate(
      Number(yyyy),
      Number(mm),
      Number(dd),
      0,
      0,
      0,
      raw,
    );
  }

  // Strict ISO datetime YYYY-MM-DDTHH:MM(:SS)(.sss)(Z|±HH:MM)
  const isoDateTime =
    /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/.exec(
      trimmed,
    );
  if (isoDateTime) {
    const [, yyyy, mm, dd, hh, min, ss = '00'] = isoDateTime;
    buildValidatedUtcDate(
      Number(yyyy),
      Number(mm),
      Number(dd),
      Number(hh),
      Number(min),
      Number(ss),
      raw,
    );
    const iso = new Date(trimmed);
    if (Number.isNaN(iso.getTime())) {
      throw new Error(`Invalid Chilean date format: "${raw}"`);
    }
    return iso;
  }

  throw new Error(`Invalid Chilean date format: "${raw}"`);
}

function parseClpAmount(raw: string): number {
  const trimmed = raw.trim().replace(/^CLP\s*/i, '').replace(/^\$\s*/, '').trim();
  if (trimmed.length === 0) {
    throw new Error(`Invalid CLP amount: "${raw}"`);
  }

  // Accept ONLY plain non-negative integer digits ("1500000") OR Chilean dot thousands
  // separators ("1.500.000"). Reject ambiguous/decimal strings like "1500000.00" or
  // "1.234,50" so amounts are never silently inflated 100x.
  let digits: string;
  if (/^\d+$/.test(trimmed)) {
    digits = trimmed;
  } else if (/^\d{1,3}(\.\d{3})+$/.test(trimmed)) {
    digits = trimmed.replace(/\./g, '');
  } else {
    throw new Error(
      `Invalid CLP integer amount (ambiguous or fractional format rejected): "${raw}"`,
    );
  }

  const num = Number(digits);
  if (!Number.isSafeInteger(num) || num < 0) {
    throw new Error(`CLP amount out of safe non-negative integer range: "${raw}"`);
  }
  return num;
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
 * Deterministic parser for Chilean SII Registro de Compras y Ventas (RCV) CSV exports.
 * Supports `;` (official SII default) and `,` delimiters, UTF-8 BOM, and standard SII headers.
 */
export function parseSiiRcvCsv(csvContent: string): RcvParseResult {
  const cleanContent = csvContent.replace(/^\uFEFF/, '');
  const payloadSha256 = crypto.createHash('sha256').update(cleanContent).digest('hex');

  const lines = cleanContent
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length < 2) {
    return { rows: [], warnings: ['RCV CSV has no data rows'], payloadSha256 };
  }

  const headerLine = lines[0]!;
  const delimiter = headerLine.includes(';') ? ';' : ',';
  const headers = splitCsvLine(headerLine, delimiter).map(normalizeHeader);

  const findCol = (aliases: string[], excludeIdx: number[] = []): number => {
    const exact = headers.findIndex(
      (h, idx) => !excludeIdx.includes(idx) && aliases.some((a) => h === a),
    );
    if (exact >= 0) return exact;
    return headers.findIndex(
      (h, idx) => !excludeIdx.includes(idx) && aliases.some((a) => h.includes(a)),
    );
  };

  const colTipo = findCol(['tipo_doc', 'tipo_dte', 'tipo_documento']);
  const colRut = findCol(['rut_proveedor', 'rut_emisor', 'rut']);
  const colRazon = findCol(['razon_social', 'nombre_proveedor', 'emisor']);
  const colFolio = findCol(['folio']);
  const colFechaRecepcion = findCol([
    'fecha_recepcion',
    'fecha_recepcion_sii',
    'fecha_acuse',
    'fecha_acuse_recibo',
  ]);
  const colFecha = findCol(
    ['fecha_docto', 'fecha_emision', 'fecha_documento', 'fecha'],
    colFechaRecepcion >= 0 ? [colFechaRecepcion] : [],
  );
  const colMonto = findCol(['monto_total', 'total']);

  if (colTipo < 0 || colRut < 0 || colFolio < 0 || colFecha < 0 || colMonto < 0) {
    throw new Error(
      `Missing required SII RCV columns. Found headers: ${headers.join(', ')}`,
    );
  }

  const rows: ParsedRcvObligation[] = [];
  const warnings: string[] = [];

  for (let idx = 1; idx < lines.length; idx += 1) {
    const rawLine = lines[idx]!;
    const cells = splitCsvLine(rawLine, delimiter);
    try {
      const issuerRut = normalizeRut(cells[colRut] ?? '');
      const folio = canonicalizeFolio(cells[colFolio] ?? '');
      const rawTipo = (cells[colTipo] ?? '').trim();
      const documentType = mapSiiDocType(rawTipo);
      if (documentType === 'other') {
        warnings.push(
          `Row ${idx + 1}: unknown SII document type "${rawTipo}" mapped to "other"`,
        );
      }
      const issuedAt = parseChileanDate(cells[colFecha] ?? '');
      const rawReceiptDate =
        colFechaRecepcion >= 0 ? (cells[colFechaRecepcion] ?? '').trim() : '';
      const siiReceivedAt =
        rawReceiptDate.length > 0 ? parseChileanDate(rawReceiptDate) : null;
      const amountClp = parseClpAmount(cells[colMonto] ?? '');
      const issuerName = colRazon >= 0 ? (cells[colRazon] ?? '').trim() : '';
      const rawHash = crypto.createHash('sha256').update(rawLine).digest('hex');

      rows.push(
        ParsedRcvObligationSchema.parse({
          issuerRut,
          issuerName,
          folio,
          documentType,
          amountClp,
          issuedAt,
          effectiveAt: issuedAt,
          siiReceivedAt,
          rawHash,
        }),
      );
    } catch (err) {
      warnings.push(
        `Row ${idx + 1} skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return { rows, warnings, payloadSha256 };
}
