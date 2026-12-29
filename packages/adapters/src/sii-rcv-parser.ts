import crypto from 'node:crypto';
import { z } from 'zod';
import type { DocumentType } from '@cotejo/core';
import { describeNotRead, notReadText, type BankRowNotRead } from './csv-utils.js';
import { isValidRut, normalizeRut } from './rut.js';
import { canonicalizeFolio } from './folio.js';

/** Max unread credit notes persisted per purchases file. */
export const MAX_STORED_CREDIT_NOTES = 100;

export const UnreadCreditNoteSchema = z.object({
  type: z.enum(['60', '61', '106', '112']),
  row: z.number().int().positive(),
  /** Null when it could not be read. */
  supplierRut: z.string().max(12).nullable(),
  supplierName: z.string().max(100).nullable(),
  folio: z.string().max(20).nullable(),
  amountClp: z.number().int().nonnegative().nullable(),
});
export type UnreadCreditNote = z.infer<typeof UnreadCreditNoteSchema>;

/** Read from the original SII filename. A null type covers every type of that month. */
export const RcvScopeSchema = z.object({
  section: z.string().max(40),
  month: z.string().regex(/^\d{6}$/),
  documentType: z.string().max(3).nullable(),
});
export type RcvScope = z.infer<typeof RcvScopeSchema>;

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
  /** The file problem, each unread row, plus any file/row consistency warnings. */
  warnings: string[];
  payloadSha256: string;
  /** Ignores line endings and blank lines, so a file and its pasted text are the same. */
  contentSha256: string;
  notRead: BankRowNotRead[];
  /** The unread rows known to be credit notes. */
  creditNotes: UnreadCreditNote[];
  /** Null when the filename is not the original one of the SII. */
  scope: RcvScope | null;
  /**
   * Structured file-level rejection (no rows parsed). `RCV_VENTAS_NOT_SUPPORTED` means the
   * file is a *Registro de Ventas* (sales) export, which must never be ingested as payables.
   */
  error?: RcvParseError;
}

export type RcvParseErrorCode =
  | 'RCV_VENTAS_NOT_SUPPORTED'
  | 'RCV_NON_REGISTRO_SECTION'
  | 'RCV_CLAIMED_INVOICES_NOT_PAYABLE'
  | 'RCV_MISSING_REQUIRED_COLUMNS'
  | 'RCV_EMPTY';

export interface RcvParseError {
  code: RcvParseErrorCode;
  message: string;
  /** Actionable Spanish guidance for normie users. */
  guidanceEs: string;
}

const RCV_ISSUER_RUT_HEADERS = ['rut_proveedor', 'rut_emisor'] as const;
const RCV_SALES_RUT_HEADERS = ['rut_cliente', 'rut_receptor', 'rut_comprador'] as const;

/**
 * Classifies normalized RCV headers: `compras` (has exact `rut_proveedor` / `rut_emisor`),
 * `ventas` (has `rut_cliente`-style column without an issuer RUT column), or `unknown`.
 */
export function classifyRcvHeaders(
  normalizedHeaders: readonly string[],
): 'compras' | 'ventas' | 'unknown' {
  const hasIssuer = normalizedHeaders.some((h) =>
    (RCV_ISSUER_RUT_HEADERS as readonly string[]).includes(h),
  );
  if (hasIssuer) return 'compras';
  const hasSalesCounterparty = normalizedHeaders.some((h) =>
    (RCV_SALES_RUT_HEADERS as readonly string[]).includes(h),
  );
  return hasSalesCounterparty ? 'ventas' : 'unknown';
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
    const [, yyyy, mm, dd, hh, min, ss = '00', zone] = isoDateTime;
    const naive = buildValidatedUtcDate(
      Number(yyyy),
      Number(mm),
      Number(dd),
      Number(hh),
      Number(min),
      Number(ss),
      raw,
    );
    // Without a zone, `new Date()` would depend on the server's own time zone.
    if (!zone) return naive;
    const iso = new Date(trimmed);
    if (Number.isNaN(iso.getTime())) {
      throw new Error(`Invalid Chilean date format: "${raw}"`);
    }
    return iso;
  }

  throw new Error(`Invalid Chilean date format: "${raw}"`);
}

/** Credit notes. Losing one would leave its invoice payable in full. */
const CREDIT_NOTE_TYPES = ['60', '61', '106', '112'] as const;

/** `-$300.000` and `$-300.000` -> `$300.000`. */
const withoutSign = (raw: string) => raw.trim().replace(/^((?:CLP)?\s*\$?\s*)-\s*/i, '$1');

/** Text that fits in the ledger: no control characters or broken surrogates. */
export function storableText(raw: string, maxLength: number): string {
  return Buffer.from([...notReadText(raw)].slice(0, maxLength).join('')).toString('utf8');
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
 * Parses SII RCV purchases filenames like `RCV_COMPRA_REGISTRO_76111222-8_202611_33.csv`
 * or `RCV_COMPRA_RECLAMADO_76111222-8_202611.csv` (tolerating a browser's ` (1)`).
 * Only the `REGISTRO` section represents payable invoices.
 */
function parseRcvFilenameMeta(
  filename: string | undefined,
): { section: string; docType: string | null } | null {
  const m =
    /^RCV_COMPRA_([A-Z_]+)_\d{7,8}-[\dK]_\d{6}(?:_(\d{2,3}))?(?: ?\(\d+\))?\.csv$/i.exec(
      filename?.trim() ?? '',
    );
  if (!m) return null;
  return { section: m[1]!.toUpperCase(), docType: m[2] ?? null };
}

/** `RCV_COMPRA_REGISTRO_76111222-8_202611_33.csv`; the type is optional. Tolerates a browser's ` (1)`. */
function scopeFromFilename(filename: string | undefined): RcvScope | null {
  const [, section, month, documentType] =
    /^RCV_COMPRA_([A-Z_]{1,40})_\d{7,8}-[\dK]_(\d{4}(?:0[1-9]|1[0-2]))(?:_(\d{2,3}))?(?: ?\(\d+\))?\.csv$/i.exec(
      filename?.trim() ?? '',
    ) ?? [];
  return section && month
    ? { section: section.toUpperCase(), month, documentType: documentType ?? null }
    : null;
}

function isNonEmptyClaimDate(raw: string): boolean {
  const trimmed = raw.trim();
  return trimmed.length > 0 && trimmed !== '-' && !/^null$/i.test(trimmed);
}

/**
 * Deterministic parser for Chilean SII Registro de Compras y Ventas (RCV) CSV exports.
 * Per-type exports have no "Tipo Doc" column: the type is only in the original filename.
 * Supports `;` (official SII default) and `,` delimiters, UTF-8 BOM, and standard SII headers.
 */
export function parseSiiRcvCsv(
  csvContent: string,
  options: { filename?: string | undefined } = {},
): RcvParseResult {
  const cleanContent = csvContent.replace(/^\uFEFF/, '');
  const payloadSha256 = crypto.createHash('sha256').update(cleanContent).digest('hex');

  const lines = cleanContent
    .split(/\r?\n/)
    .map((l, i) => ({ row: i + 1, raw: l.trim() }))
    .filter(({ raw }) => /[^;,\s"]/.test(raw));
  const filenameMeta = parseRcvFilenameMeta(options.filename);
  const scope = scopeFromFilename(options.filename);
  const contentSha256 = crypto
    .createHash('sha256')
    .update(lines.map(({ raw }) => raw).join('\n'))
    .digest('hex');
  const nothingRead = {
    rows: [],
    payloadSha256,
    contentSha256,
    notRead: [],
    creditNotes: [],
    scope,
  };

  if (filenameMeta && filenameMeta.section !== 'REGISTRO') {
    const message = `RCV_NON_REGISTRO_SECTION: SII purchases section "${filenameMeta.section}" is not payable; only the REGISTRO section can be ingested`;
    return {
      ...nothingRead,
      warnings: [message],
      error: {
        code: 'RCV_NON_REGISTRO_SECTION',
        message,
        guidanceEs:
          'Este archivo corresponde a una sección no pagable del Registro de Compras (por ejemplo Reclamado, Pendiente o No Incluir). Sube solo la pestaña "Registro" de Compras.',
      },
    };
  }

  // The SII file of a month without purchases has only its header. Under any other name it proves nothing.
  const canBeEmpty = scope?.section === 'REGISTRO' && scope.documentType === null;
  if (lines.length < (canBeEmpty ? 1 : 2)) {
    return {
      ...nothingRead,
      warnings: ['RCV CSV has no data rows'],
      error: {
        code: 'RCV_EMPTY',
        message: 'RCV CSV has no data rows',
        guidanceEs:
          'El archivo no tiene filas de facturas. Descarga nuevamente el Registro de Compras desde el SII. Si ese mes no tuvo compras, súbelo con su nombre original del SII.',
      },
    };
  }

  const headerLine = lines[0]!.raw;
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
  const findExact = (aliases: readonly string[], excludeIdx: number[] = []): number =>
    headers.findIndex((h, idx) => !excludeIdx.includes(idx) && aliases.includes(h));

  if (classifyRcvHeaders(headers) === 'ventas') {
    const message =
      'RCV_VENTAS_NOT_SUPPORTED: file looks like an SII Registro de Ventas (rut_cliente without rut_proveedor/rut_emisor); only Registro de Compras can be ingested as payables';
    return {
      ...nothingRead,
      warnings: [message],
      error: {
        code: 'RCV_VENTAS_NOT_SUPPORTED',
        message,
        guidanceEs:
          'Este archivo es de Ventas; sube tu Registro de Compras (SII > Registro de Compras y Ventas > Compras > Descargar detalles).',
      },
    };
  }

  const colTipo = findCol(['tipo_doc', 'tipo_dte', 'tipo_documento']);
  const fileDocType =
    colTipo < 0
      ? (scope?.documentType ?? (filenameMeta?.section === 'REGISTRO' ? filenameMeta.docType : null))
      : null;
  // Exact normalized issuer RUT column only: never "any header containing rut".
  const colRut = findExact(RCV_ISSUER_RUT_HEADERS);
  const colRazon = (() => {
    const exclude = colRut >= 0 ? [colRut] : [];
    const exact = findExact(
      [
        'razon_social',
        'razon_social_proveedor',
        'razon_social_emisor',
        'nombre_emisor',
        'nombre_proveedor',
        'proveedor',
      ],
      exclude,
    );
    if (exact >= 0) return exact;
    return headers.findIndex(
      (h, idx) =>
        !exclude.includes(idx) &&
        !h.startsWith('rut') &&
        (h.includes('razon_social') || h.includes('nombre_')),
    );
  })();
  const colFolio = findCol(['folio']);
  const colFechaRecepcion = findCol([
    'fecha_recepcion',
    'fecha_recepcion_sii',
    'fecha_acuse',
    'fecha_acuse_recibo',
  ]);
  const colFechaReclamo = findCol(['fecha_reclamo', 'fecha_reclamo_sii']);
  const colFecha = findCol(
    ['fecha_docto', 'fecha_emision', 'fecha_documento', 'fecha'],
    [colFechaRecepcion, colFechaReclamo].filter((idx) => idx >= 0),
  );
  const colMonto = findCol(['monto_total', 'total']);

  const typeUnknown = colTipo < 0 && fileDocType === null;
  if (typeUnknown || colRut < 0 || colFolio < 0 || colFecha < 0 || colMonto < 0) {
    const missing = [
      typeUnknown ? 'tipo_doc' : null,
      colRut < 0 ? 'rut_proveedor' : null,
      colFolio < 0 ? 'folio' : null,
      colFecha < 0 ? 'fecha_docto' : null,
      colMonto < 0 ? 'monto_total' : null,
    ].filter((c): c is string => c !== null);
    const message = `RCV_MISSING_REQUIRED_COLUMNS: Missing required SII RCV columns (${missing.join(', ')}). Found headers: ${headers.join(', ')}`;
    return {
      ...nothingRead,
      warnings: [message],
      error: {
        code: 'RCV_MISSING_REQUIRED_COLUMNS',
        message,
        guidanceEs:
          missing.length === 1 && typeUnknown
            ? 'Este archivo no dice qué tipo de documento contiene. Súbelo con el nombre original del SII (termina en _33.csv, por ejemplo) o usa "Descargar detalles".'
            : `Faltan columnas del Registro de Compras del SII (${missing.join(', ')}). Descarga el detalle de Compras desde el SII sin modificar los encabezados.`,
      },
    };
  }

  const rows: ParsedRcvObligation[] = [];
  const notRead: BankRowNotRead[] = [];
  const creditNotes: UnreadCreditNote[] = [];
  const extraWarnings: string[] = [];
  let claimedRowsSkipped = 0;

  for (const { row, raw: rawLine } of lines.slice(1)) {
    const cells = splitCsvLine(rawLine, delimiter);
    const cell = (column: number) => (cells[column] ?? '').trim();

    const rawClaimDate = colFechaReclamo >= 0 ? cell(colFechaReclamo) : '';
    if (isNonEmptyClaimDate(rawClaimDate)) {
      claimedRowsSkipped += 1;
      extraWarnings.push(
        `Row ${row} skipped: RCV_INVOICE_CLAIMED (Fecha Reclamo "${rawClaimDate}")`,
      );
      continue;
    }

    /** The reason is shown to the person, with what the file says. */
    const read = <T>(what: string, column: number, parse: (raw: string) => T): T => {
      try {
        return parse(cell(column));
      } catch {
        throw new Error(
          `no se pudo leer ${what}${cell(column) ? ` "${notReadText(cell(column))}"` : ''}`,
        );
      }
    };
    const rawTipo = fileDocType ?? cell(colTipo);
    const type = /^\d{1,3}$/.test(rawTipo) ? String(Number(rawTipo)) : null;
    const creditNote = CREDIT_NOTE_TYPES.find((each) => each === type);
    // A credit note is sometimes written as a negative amount.
    const parseAmount = (raw: string) => parseClpAmount(type === '61' ? withoutSign(raw) : raw);
    const issuerName = colRazon >= 0 ? cell(colRazon).replace(/\s+/g, ' ') : '';
    try {
      if (type === null) {
        throw new Error(
          rawTipo
            ? `el tipo de documento "${notReadText(rawTipo)}" no es un número`
            : 'no dice el tipo de documento',
        );
      }
      if (creditNote && creditNote !== '61') {
        throw new Error(
          `es una nota de crédito tipo ${type}, que Cotejo todavía no puede aplicar`,
        );
      }
      const issuerRut = read('el RUT', colRut, normalizeRut);
      const folio = read('el folio', colFolio, (raw) =>
        ParsedRcvObligationSchema.shape.folio.parse(canonicalizeFolio(raw)),
      );
      const documentType = mapSiiDocType(type);
      const issuedAt = read('la fecha', colFecha, parseChileanDate);
      const siiReceivedAt =
        colFechaRecepcion >= 0 && cell(colFechaRecepcion)
          ? read('la fecha de recepción', colFechaRecepcion, parseChileanDate)
          : null;
      const amountClp = read('el monto', colMonto, parseAmount);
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
      if (documentType === 'other') {
        extraWarnings.push(
          `Row ${row}: unknown SII document type "${rawTipo}" mapped to "other"`,
        );
      } else if (
        filenameMeta?.docType &&
        colTipo >= 0 &&
        mapSiiDocType(filenameMeta.docType) !== documentType
      ) {
        extraWarnings.push(
          `Row ${row}: document type "${rawTipo}" does not match filename type "${filenameMeta.docType}"`,
        );
      }
    } catch (err) {
      const reason =
        err instanceof z.ZodError || !(err instanceof Error) ? 'no se pudo leer' : err.message;
      notRead.push({ place: 'fila', row, text: notReadText(rawLine), reason, needsAnswer: true });
      if (!creditNote) continue;
      let amountClp: number | null = null;
      try {
        amountClp = parseClpAmount(withoutSign(cell(colMonto)));
      } catch {
        // Named without its amount.
      }
      creditNotes.push({
        type: creditNote,
        row,
        supplierRut: isValidRut(cell(colRut)) ? normalizeRut(cell(colRut)) : null,
        supplierName: storableText(issuerName, 50) || null,
        folio: /^\d{1,20}$/.test(cell(colFolio)) ? canonicalizeFolio(cell(colFolio)) : null,
        amountClp,
      });
    }
  }

  const warnings = [...notRead.map(describeNotRead), ...extraWarnings];

  if (rows.length === 0 && claimedRowsSkipped > 0) {
    const message =
      'RCV_CLAIMED_INVOICES_NOT_PAYABLE: all rows have a Fecha Reclamo and cannot be ingested as payable obligations';
    return {
      ...nothingRead,
      notRead,
      creditNotes,
      warnings,
      error: {
        code: 'RCV_CLAIMED_INVOICES_NOT_PAYABLE',
        message,
        guidanceEs:
          'Todas las facturas de este archivo tienen Fecha de Reclamo en el SII y no deben pagarse. Sube solo la pestaña "Registro" del Registro de Compras.',
      },
    };
  }

  return { rows, warnings, payloadSha256, contentSha256, notRead, creditNotes, scope };
}
