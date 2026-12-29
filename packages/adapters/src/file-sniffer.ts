import crypto from 'node:crypto';
import { decodeChileanText, type DecodedTextEncoding } from './decode-text.js';
import {
  extractXlsxFirstSheetToCsv,
  XLSX_LIMITS,
  XlsxExtractionError,
} from './xlsx-sheet-reader.js';
import { detectChileanBankProfile, type ChileanBankProfileId } from './bank-profiles.js';
import { normalizeHeader, splitCsvLine, detectDelimiter, splitNonEmptyLines } from './csv-utils.js';
import {
  describeNotRead,
  locateBankCsvHeader,
  parseBankStatementCsv,
  parseBankStatementOfx,
  readingWarnings,
  notReadText,
  STARTS_WITH_DATE,
  type BankRowNotRead,
  type BankStatementParseResult,
} from './bank-statement-parser.js';
import {
  classifyRcvHeaders,
  MAX_STORED_CREDIT_NOTES,
  parseSiiRcvCsv,
  type RcvParseResult,
} from './sii-rcv-parser.js';
import { parseSiiRpetcCsv, parseSiiRpetcXml, type RpetcParseResult } from './sii-rpetc-parser.js';
import { isValidRut, normalizeRut } from './rut.js';

/**
 * Canonical, structure-based (never filename-trusting) financial file sniffer shared by
 * Web uploads, the server ingest pipeline and the CLI.
 *
 * Fail-closed: anything that is not positively identified as an SII RCV Compras CSV,
 * SII RPETC CSV/XML, or a bank cartola (CSV/XLSX/OFX) is returned as `unsupported` or
 * `unknown` with actionable Spanish guidance, and `willDowngradeToPartial: true`.
 */

export const SNIFFER_MAX_BYTES = 5 * 1024 * 1024;
export const SNIFFER_MAX_ROWS = 50_000;

export type SniffedFileKind =
  | 'sii_rcv_csv'
  | 'sii_rpetc_csv'
  | 'sii_rpetc_xml'
  | 'bank_csv'
  | 'bank_ofx'
  | 'unsupported'
  | 'unknown';

export type SniffReasonCode =
  | 'FILE_TOO_LARGE'
  | 'FILE_TOO_MANY_ROWS'
  | 'EMPTY_FILE'
  | 'INVALID_BASE64'
  | 'GZIP_NOT_SUPPORTED'
  | 'PDF_NOT_SUPPORTED'
  | 'XLS_LEGACY_NOT_SUPPORTED'
  | 'XLSX_UNREADABLE'
  | 'HTML_NOT_SUPPORTED'
  | 'JSON_NOT_SUPPORTED'
  | 'RCV_VENTAS_NOT_SUPPORTED'
  | 'RCV_NON_REGISTRO_SECTION'
  | 'RCV_CLAIMED_INVOICES_NOT_PAYABLE'
  | 'RCV_MISSING_REQUIRED_COLUMNS'
  | 'RCV_EMPTY'
  | 'RCV_CREDIT_NOTE_UNREADABLE'
  | 'RPETC_QUERY_MISSING'
  | 'RPETC_NOT_DEBTOR_QUERY'
  | 'RPETC_PARTIAL_FILTER'
  | 'RPETC_UNCONFIRMED_LAYOUT'
  | 'HOLDER_RUT_CONFLICT'
  | 'PARSE_FAILED'
  | 'UNRECOGNIZED_FORMAT';

export interface SniffFinancialFileInput {
  filename?: string;
  bytes?: Uint8Array;
  contentText?: string;
  contentBase64?: string;
  /** Active legal entity RUT; enables the cross-RUT (wrong company) check. */
  expectedEntityRut?: string;
}

export type SniffedSampleRow = Record<string, string | number | null>;

export interface SniffedFinancialFile {
  kind: SniffedFileKind;
  /** `xlsx` when the payload was an Excel workbook whose first sheet was converted to CSV. */
  container: 'text' | 'xlsx' | 'binary';
  reasonCode: SniffReasonCode | null;
  /** Actionable Spanish guidance. Without a `reasonCode` it is a notice: the file can still be loaded. */
  guidance: string | null;
  filename: string | null;
  byteLength: number;
  /** SHA-256 over the ORIGINAL bytes (or the UTF-8 encoding of `contentText`). */
  payloadSha256: string;
  /** SHA-256 reported by the underlying parser over `decodedText` (null when not parsed). */
  parsedPayloadSha256: string | null;
  encoding: DecodedTextEncoding | null;
  hadReplacementChars: boolean;
  /** Decoded text handed to the parser (CSV extracted from `.xlsx` when container = xlsx). */
  decodedText: string | null;
  xlsxSheetName: string | null;
  bankProfileId: ChileanBankProfileId | null;
  bankProfileName: string | null;
  recordCount: number;
  warnings: string[];
  willDowngradeToPartial: boolean;
  sampleRows: SniffedSampleRow[];
  /** Days a cessions file or bank statement covers (inclusive, `YYYY-MM-DD`), read from the file itself. */
  coveredPeriod: { from: string; to: string } | null;
  /**
   * Holder/company RUT explicitly declared by the file (preamble, filename, receptor tags).
   * Null when it declares several and no expected company can settle it.
   */
  detectedHolderRut: string | null;
  crossRutMismatch: { expectedRut: string; detectedRut: string } | null;
  /** Bank statements only: what was read, and everything in the file that was not. */
  bank: BankStatementParseResult | null;
  /** Purchases only: the same. Any unread part may be a lost credit note. */
  purchases: RcvParseResult | null;
}

const GUIDANCE = {
  FILE_TOO_LARGE:
    'El archivo supera el máximo de 5 MB. Descarga un período más corto (por ejemplo, un mes) e inténtalo de nuevo.',
  FILE_TOO_MANY_ROWS:
    'El archivo supera el máximo de 50.000 líneas. Descarga un período más corto (por ejemplo, un mes) e inténtalo de nuevo.',
  EMPTY_FILE: 'El archivo está vacío. Vuelve a descargarlo desde el SII o tu banco.',
  INVALID_BASE64: 'El archivo llegó dañado durante la carga. Vuelve a seleccionarlo e inténtalo de nuevo.',
  GZIP_NOT_SUPPORTED:
    'Los archivos comprimidos (.gz) no se cargan directamente. Descomprímelo primero y sube el archivo CSV o TXT interior.',
  PDF_NOT_SUPPORTED:
    'Los PDF no se pueden leer de forma confiable. Descarga el archivo en formato CSV, Excel (.xlsx), XML u OFX.',
  XLS_LEGACY_NOT_SUPPORTED:
    'Este es un Excel antiguo (.xls). Ábrelo y guárdalo como Excel (.xlsx) o CSV, o descárgalo nuevamente en ese formato.',
  XLSX_UNREADABLE:
    'No pudimos leer este Excel (.xlsx) de forma segura. Guárdalo nuevamente como .xlsx (solo la primera hoja) o expórtalo a CSV.',
  HTML_NOT_SUPPORTED:
    'Este archivo es una página web (HTML), probablemente una sesión vencida o un error del portal. Vuelve a descargarlo en CSV, XML u OFX.',
  JSON_NOT_SUPPORTED:
    'Este archivo es JSON y Cotejo no lo procesa. Descarga las cesiones en formato TXT desde el SII.',
  RCV_VENTAS_NOT_SUPPORTED:
    'Este archivo es de Ventas; sube tu Registro de Compras (SII > Registro de Compras y Ventas > Compras > Descargar detalles).',
  RPETC_QUERY_MISSING:
    'Este archivo de cesiones no dice qué empresa ni qué fechas cubre. Descárgalo de nuevo del SII en formato TXT (Consulta de Cesiones en Período) y súbelo sin modificarlo.',
  RPETC_NOT_DEBTOR_QUERY:
    'Este archivo no muestra las facturas que tu empresa debe pagar. Repite la consulta en el SII eligiendo "Está obligado a pagar (Consulta para el Deudor)".',
  RPETC_PARTIAL_FILTER:
    'Este archivo de cesiones tiene filtros parciales (por ejemplo cedente, cesionario o folio) y no acredita cobertura completa. Repite la consulta en el SII sin filtros opcionales.',
  RPETC_UNCONFIRMED_LAYOUT:
    'Este archivo tiene línea de consulta pero no el formato oficial de columnas del SII TXT. Descárgalo nuevamente desde el SII sin modificarlo.',
  HOLDER_RUT_CONFLICT:
    'Este archivo nombra a más de una empresa, en su nombre o en su contenido. Descárgalo de nuevo para una sola empresa y no le cambies el nombre.',
  OTHER_SHEETS:
    'Este Excel tiene más de una hoja y Cotejo solo lee la primera. Guárdalo con una sola hoja, o descárgalo de nuevo del SII, y súbelo otra vez.',
  PARSE_FAILED:
    'Reconocimos el tipo de archivo pero no pudimos leer sus columnas. Descárgalo nuevamente sin modificar los encabezados.',
  UNRECOGNIZED_FORMAT:
    'No reconocimos el formato. Sube el Registro de Compras del SII (CSV), el archivo de cesiones del SII (TXT) o la cartola de tu banco (CSV, Excel .xlsx u OFX).',
} as const;

const RPETC_XML_ROOT_RE = /<(?:[a-z0-9_.-]+:)?(?:AEC|EnvioAEC|Cesiones|DTECedido|Cesion)(?=[\s/>])/i;
const MAX_SAMPLE_ROWS = 5;

function sha256Hex(data: Uint8Array | string): string {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function startsWithBytes(bytes: Uint8Array, signature: readonly number[]): boolean {
  if (bytes.length < signature.length) return false;
  return signature.every((b, i) => bytes[i] === b);
}

function sanitizeSampleValue(value: unknown): string | number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value instanceof Date) return value.toISOString();
  // Strip control characters, cap length, and neutralise spreadsheet formula prefixes.
  let text = String(value)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, 160);
  if (/^[=+\-@]/.test(text)) text = `'${text}`;
  return text;
}

function sanitizeRow(row: Record<string, unknown>): SniffedSampleRow {
  const out: SniffedSampleRow = {};
  for (const [k, v] of Object.entries(row)) out[k] = sanitizeSampleValue(v);
  return out;
}

function findValidRuts(text: string): string[] {
  const found: string[] = [];
  for (const m of text.matchAll(/(?<![\d.])(0*\d{1,2}\.?\d{3}\.?\d{3}-[\dkK])(?![\dkK])/g)) {
    if (isValidRut(m[1]!)) found.push(normalizeRut(m[1]!));
  }
  return found;
}

/** Labeled holder RUTs in preamble lines, also in separate cells: "RUT: 76.086.428-5", "Rut Titular:;076086428-5". */
function findLabeledHolderRuts(lines: readonly string[]): string[] {
  const found: string[] = [];
  const re =
    /\b(?:r\.?u\.?t\.?)(?:\s+(?:del\s+)?(?:titular|empresa|cliente|contribuyente|receptor))?[\s:;#,"-]*(0*\d{1,2}\.?\d{3}\.?\d{3}-?[\dkK])\b/gi;
  for (const line of lines) {
    for (const m of line.matchAll(re)) {
      if (isValidRut(m[1]!)) found.push(normalizeRut(m[1]!));
    }
  }
  return found;
}

function extractBankHeadingHolderRuts(
  preamble: readonly string[],
  expectedRut: string | null,
): string[] {
  // Banks print the holder without a label (including leading zeros such as `(076086428-5)`).
  // A dated line is a movement, and its RUT belongs to a supplier, never the account holder.
  const heading = preamble.filter((line) => !STARTS_WITH_DATE.test(line));
  const named = [...findLabeledHolderRuts(heading), ...heading.flatMap(findValidRuts)];
  return expectedRut && named.includes(expectedRut) ? [expectedRut] : named;
}

/**
 * Why a purchases file must not be loaded at all, or null. Any unread credit note (types 60, 61,
 * 106, 112) in an unscoped file must fail closed: without the SII month scope, nobody can track
 * which file supersedes or resolves the missing deduction.
 */
export function describeUnloadablePurchases({
  creditNotes,
  scope,
}: Pick<RcvParseResult, 'creditNotes' | 'scope'>): string | null {
  if (creditNotes.length > MAX_STORED_CREDIT_NOTES) {
    return `Este archivo trae más de ${MAX_STORED_CREDIT_NOTES} notas de crédito que Cotejo no puede leer. No se cargó nada. No pagues completas las facturas de esos proveedores.`;
  }
  if (scope) return null;
  const [note] = creditNotes;
  return note
    ? `La fila ${note.row} es una nota de crédito (tipo ${note.type}${note.folio ? `, folio ${note.folio}` : ''}) y no la pudimos leer. No se cargó nada. No pagues completas las facturas de ese proveedor hasta cargarla. Descarga de nuevo las compras de ese mes desde el SII y súbelas en Cargar archivos sin cambiarles el nombre.`
    : null;
}
interface CsvClassification {
  kind: 'sii_rpetc_csv' | 'sii_rcv_csv' | 'rcv_ventas' | 'bank_csv';
  headerIdx: number;
  headers: string[];
  delimiter: ';' | ',';
}

function classifyCsv(lines: readonly string[]): CsvClassification | null {
  for (let i = 0; i < Math.min(lines.length, 15); i += 1) {
    const line = lines[i]!;
    const delimiter = detectDelimiter(line);
    const headers = splitCsvLine(line, delimiter).map(normalizeHeader);
    const has = (pred: (h: string) => boolean): boolean => headers.some(pred);
    const hasFolio = has((h) => h === 'folio' || h.startsWith('folio_') || h.endsWith('_folio'));

    const isRpetc =
      hasFolio &&
      has(
        (h) =>
          h === 'rut_cesionario' ||
          h === 'rut_factoring' ||
          h === 'fecha_cesion' ||
          h.includes('cesionario'),
      );
    if (isRpetc) return { kind: 'sii_rpetc_csv', headerIdx: i, headers, delimiter };

    const rcvClass = classifyRcvHeaders(headers);
    const hasTipoDoc = has((h) => ['tipo_doc', 'tipo_dte', 'tipo_documento'].includes(h));
    if (rcvClass === 'ventas' && (hasFolio || hasTipoDoc)) {
      return { kind: 'rcv_ventas', headerIdx: i, headers, delimiter };
    }
    if (rcvClass === 'compras' && hasFolio && has((h) => h.includes('monto') || h.includes('total'))) {
      return { kind: 'sii_rcv_csv', headerIdx: i, headers, delimiter };
    }
  }

  const bankHeader = locateBankCsvHeader(lines);
  if (bankHeader) {
    return {
      kind: 'bank_csv',
      headerIdx: bankHeader.headerIdx,
      headers: bankHeader.headers,
      delimiter: bankHeader.delimiter,
    };
  }
  return null;
}

function bankSampleRows(parsed: BankStatementParseResult): SniffedSampleRow[] {
  return parsed.transactions.slice(0, MAX_SAMPLE_ROWS).map((tx) =>
    sanitizeRow({
      fitId: tx.fitId,
      postedAt: tx.postedAt,
      direction: tx.direction,
      amountClp: tx.amountClp,
      counterpartyRut: tx.counterpartyRut,
      counterpartyName: tx.counterpartyName,
      referenceFolio: tx.referenceFolio,
      description: tx.description,
    }),
  );
}

function rpetcSampleRows(parsed: RpetcParseResult): SniffedSampleRow[] {
  return parsed.cessions.slice(0, MAX_SAMPLE_ROWS).map((c) =>
    sanitizeRow({
      issuerRut: c.issuerRut,
      documentType: c.documentType,
      folio: c.folio,
      cessionaireRut: c.cessionaireRut,
      cessionaireName: c.cessionaireName,
      effectiveAt: c.effectiveAt,
    }),
  );
}

function rpetcExtra(parsed: RpetcParseResult): Partial<SniffedFinancialFile> {
  const { query } = parsed;
  const reasonCode: SniffReasonCode | null = parsed.warnings.some((w) =>
    /^(?:MALFORMED|UNRECOGNIZED)_RPETC/.test(w),
  )
    ? 'PARSE_FAILED'
    : !query
      ? 'RPETC_QUERY_MISSING'
      : query.role !== 'DEUDOR'
        ? 'RPETC_NOT_DEBTOR_QUERY'
        : parsed.warnings.some((w) => w.startsWith('RPETC_UNCONFIRMED_LAYOUT:'))
          ? 'RPETC_UNCONFIRMED_LAYOUT'
          : query.partialFilters && query.partialFilters.length > 0
            ? 'RPETC_PARTIAL_FILTER'
            : null;
  return {
    coveredPeriod: query && !reasonCode ? { from: query.from, to: query.to } : null,
    ...(reasonCode ? { reasonCode, guidance: GUIDANCE[reasonCode] } : {}),
  };
}

function safeNormalizeRut(raw: string | undefined): string | null {
  if (!raw || !isValidRut(raw)) return null;
  return normalizeRut(raw);
}

export interface EntityRutMismatch {
  expectedRut: string;
  detectedRut: string;
}

function resolveCrossRutMismatch(
  holderCandidates: readonly string[],
  expectedEntityRut: string | null | undefined,
): {
  detectedHolderRut: string | null;
  crossRutMismatch: EntityRutMismatch | null;
  conflict: boolean;
  holders: string[];
} {
  const expectedRut = safeNormalizeRut(expectedEntityRut ?? undefined);
  const holders = [...new Set(holderCandidates)];
  const conflict = !expectedRut && holders.length > 1;
  const detectedHolderRut = conflict
    ? null
    : ((expectedRut ? holders.find((r) => r !== expectedRut) : undefined) ?? holders[0] ?? null);
  const crossRutMismatch =
    expectedRut && detectedHolderRut && detectedHolderRut !== expectedRut
      ? { expectedRut, detectedRut: detectedHolderRut }
      : null;
  return { detectedHolderRut, crossRutMismatch, conflict, holders };
}

/**
 * Shared entity-RUT check for bank statements (CSV preamble + filename).
 * Used by both upload preview/commit and `POST /api/ingest/bank-statement`.
 */
export function detectBankStatementEntityMismatch(input: {
  contentText?: string | undefined;
  filename?: string | undefined;
  expectedEntityRut: string | null | undefined;
}): EntityRutMismatch | null {
  const expectedRut = safeNormalizeRut(input.expectedEntityRut ?? undefined);
  const candidates: string[] = [];
  if (input.filename) candidates.push(...findValidRuts(input.filename));
  if (input.contentText) {
    const cleaned = input.contentText.replace(/^\uFEFF/, '');
    const head = cleaned.slice(0, 512).trimStart();
    // Skip CSV heading extraction for OFX/QFX payloads so supplier RUTs inside <NAME>/<MEMO>
    // tags are never mistaken for the account holder (matching `sniffFinancialFile`).
    const isOfx =
      /^OFXHEADER:/i.test(head) || /<OFX[\s>]/i.test(cleaned) || /<STMTTRN>/i.test(cleaned);
    if (!isOfx) {
      const lines = splitNonEmptyLines(cleaned);
      const header = locateBankCsvHeader(lines);
      if (header) {
        candidates.push(...extractBankHeadingHolderRuts(lines.slice(0, header.headerIdx), expectedRut));
      } else {
        candidates.push(...findLabeledHolderRuts(lines.slice(0, Math.min(lines.length, 15))));
      }
    }
  }
  return resolveCrossRutMismatch(candidates, expectedRut).crossRutMismatch;
}

/**
 * Shared entity-RUT check for RCV filenames (e.g. `RCV_COMPRA_REGISTRO_<RUT>_...`).
 */
export function detectRcvEntityMismatch(input: {
  filename?: string | undefined;
  expectedEntityRut: string | null | undefined;
}): EntityRutMismatch | null {
  if (!input.filename) return null;
  const candidates = findValidRuts(input.filename);
  return resolveCrossRutMismatch(candidates, input.expectedEntityRut).crossRutMismatch;
}

/**
 * Sniffs, decodes and dry-run parses an uploaded financial file. Never throws for any
 * user-supplied payload; never writes anything.
 */
export function sniffFinancialFile(input: SniffFinancialFileInput): SniffedFinancialFile {
  const filename = input.filename?.trim() ? input.filename.trim() : null;

  const base: SniffedFinancialFile = {
    kind: 'unknown',
    container: 'text',
    reasonCode: null,
    guidance: null,
    filename,
    byteLength: 0,
    payloadSha256: sha256Hex(''),
    parsedPayloadSha256: null,
    encoding: null,
    hadReplacementChars: false,
    decodedText: null,
    xlsxSheetName: null,
    bankProfileId: null,
    bankProfileName: null,
    recordCount: 0,
    warnings: [],
    willDowngradeToPartial: true,
    sampleRows: [],
    coveredPeriod: null,
    detectedHolderRut: null,
    crossRutMismatch: null,
    bank: null,
    purchases: null,
  };

  const reject = (
    kind: 'unsupported' | 'unknown',
    reasonCode: SniffReasonCode,
    guidance: string,
    extra: Partial<SniffedFinancialFile> = {},
  ): SniffedFinancialFile => ({
    ...base,
    ...extra,
    kind,
    reasonCode,
    guidance,
    willDowngradeToPartial: true,
    warnings: [...(extra.warnings ?? base.warnings), `${reasonCode}: ${guidance}`],
  });

  // ---- 0. Materialise bytes (with a pre-decode size cap for base64). ----
  let bytes: Uint8Array;
  let textFromInput: string | null = null;
  if (input.bytes) {
    bytes = input.bytes;
  } else if (input.contentBase64 !== undefined) {
    const b64 = input.contentBase64.replace(/\s+/g, '').replace(/^data:[^,]*,/, '');
    const approxBytes = Math.floor((b64.length * 3) / 4);
    if (approxBytes > SNIFFER_MAX_BYTES + 2) {
      return reject('unsupported', 'FILE_TOO_LARGE', GUIDANCE.FILE_TOO_LARGE, {
        byteLength: approxBytes,
      });
    }
    if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(b64) || b64.length % 4 === 1) {
      return reject('unsupported', 'INVALID_BASE64', GUIDANCE.INVALID_BASE64);
    }
    bytes = new Uint8Array(
      Buffer.from(b64, b64.includes('-') || b64.includes('_') ? 'base64url' : 'base64'),
    );
  } else if (input.contentText !== undefined) {
    textFromInput = input.contentText;
    bytes = new TextEncoder().encode(input.contentText);
  } else {
    bytes = new Uint8Array(0);
  }

  base.byteLength = bytes.length;
  base.payloadSha256 = sha256Hex(bytes);

  // ---- 1. Size cap. ----
  if (bytes.length > SNIFFER_MAX_BYTES) {
    return reject('unsupported', 'FILE_TOO_LARGE', GUIDANCE.FILE_TOO_LARGE);
  }
  if (bytes.length === 0 || (textFromInput !== null && textFromInput.trim() === '')) {
    return reject('unknown', 'EMPTY_FILE', GUIDANCE.EMPTY_FILE);
  }

  // ---- 2. Binary magic bytes. ----
  let text: string;
  const xlsxWarnings: string[] = [];
  let otherSheets: BankRowNotRead[] = [];
  if (startsWithBytes(bytes, [0x1f, 0x8b])) {
    return reject('unsupported', 'GZIP_NOT_SUPPORTED', GUIDANCE.GZIP_NOT_SUPPORTED, {
      container: 'binary',
    });
  }
  if (startsWithBytes(bytes, [0x25, 0x50, 0x44, 0x46])) {
    return reject('unsupported', 'PDF_NOT_SUPPORTED', GUIDANCE.PDF_NOT_SUPPORTED, {
      container: 'binary',
    });
  }
  if (startsWithBytes(bytes, [0xd0, 0xcf, 0x11, 0xe0])) {
    return reject('unsupported', 'XLS_LEGACY_NOT_SUPPORTED', GUIDANCE.XLS_LEGACY_NOT_SUPPORTED, {
      container: 'binary',
    });
  }
  if (startsWithBytes(bytes, [0x50, 0x4b, 0x03, 0x04])) {
    try {
      const sheet = extractXlsxFirstSheetToCsv(bytes);
      text = sheet.csv;
      base.container = 'xlsx';
      base.xlsxSheetName = sheet.sheetName;
      base.encoding = 'utf-8';
      xlsxWarnings.push(...sheet.warnings);
      otherSheets = sheet.otherSheets.map(({ position, name, rows }) => ({
        place: 'hoja',
        row: position,
        text: notReadText(
          rows?.length
            ? `${name} (${rows.length} ${rows.length === 1 ? 'fila' : 'filas'}): ${rows.slice(0, 3).join(' / ')}`
            : name,
        ),
        reason: !rows
          ? 'no se pudo abrir'
          : rows.length > 0
            ? 'Cotejo solo lee la primera hoja'
            : 'está vacía',
        needsAnswer: rows?.length !== 0,
      }));
    } catch (err) {
      const code = err instanceof XlsxExtractionError ? err.code : 'XLSX_INVALID_ZIP';
      const detail = err instanceof Error ? err.message : String(err);
      return reject('unsupported', 'XLSX_UNREADABLE', `${GUIDANCE.XLSX_UNREADABLE} (${code})`, {
        container: 'xlsx',
        warnings: [detail],
      });
    }
    if (text.trim() === '') {
      return reject('unknown', 'EMPTY_FILE', GUIDANCE.EMPTY_FILE, {
        container: 'xlsx',
        xlsxSheetName: base.xlsxSheetName,
        encoding: 'utf-8',
      });
    }
  } else if (textFromInput !== null) {
    text = textFromInput.replace(/^\uFEFF/, '');
    base.encoding = 'utf-8';
    base.hadReplacementChars = text.includes('\uFFFD');
  } else {
    const decoded = decodeChileanText(bytes);
    text = decoded.text;
    base.encoding = decoded.encoding;
    base.hadReplacementChars = decoded.hadReplacementChars;
  }
  base.decodedText = text;

  const head = text.trimStart();
  const headLower = head.slice(0, 2048).toLowerCase();

  // ---- 3. HTML. ----
  if (
    /^(?:<\?xml[^>]*>\s*)?<!doctype\s+html/.test(headLower) ||
    /^<html[\s>]/.test(headLower) ||
    /^<(?:head|body)[\s>]/.test(headLower)
  ) {
    return reject('unsupported', 'HTML_NOT_SUPPORTED', GUIDANCE.HTML_NOT_SUPPORTED);
  }

  // ---- 4. JSON. ----
  if (head.startsWith('{') || head.startsWith('[')) {
    return reject('unsupported', 'JSON_NOT_SUPPORTED', GUIDANCE.JSON_NOT_SUPPORTED);
  }

  const expectedRut = safeNormalizeRut(input.expectedEntityRut);
  const holderCandidates: string[] = [];
  if (filename) holderCandidates.push(...findValidRuts(filename));

  const finalize = (
    kind: Exclude<SniffedFileKind, 'unsupported' | 'unknown'>,
    recordCount: number,
    parserWarnings: readonly string[],
    parsedSha: string | null,
    sampleRows: SniffedSampleRow[],
    extra: Partial<SniffedFinancialFile> = {},
  ): SniffedFinancialFile => {
    const warnings = extra.bank
      ? extra.bank.warnings
      : extra.purchases
        ? extra.purchases.warnings
        : [
            ...xlsxWarnings.map((w) => (w.startsWith('XLSX_') ? w : `XLSX: ${w}`)),
            ...otherSheets.map(describeNotRead),
            ...(base.hadReplacementChars
              ? [
                  'ENCODING_REPLACEMENT_CHARS: el archivo contiene caracteres ilegibles; revisa la codificación',
                ]
              : []),
            ...parserWarnings,
          ];
    const { detectedHolderRut, crossRutMismatch, conflict, holders } = resolveCrossRutMismatch(
      holderCandidates,
      expectedRut,
    );
    const reasonCode = extra.reasonCode ?? (conflict ? 'HOLDER_RUT_CONFLICT' : null);
    return {
      ...base,
      ...extra,
      reasonCode,
      guidance:
        reasonCode === 'HOLDER_RUT_CONFLICT'
          ? `${GUIDANCE.HOLDER_RUT_CONFLICT} (RUT ${holders.join(', ')})`
          : (extra.guidance ?? (!extra.bank && otherSheets.length > 0 ? GUIDANCE.OTHER_SHEETS : null)),
      kind,
      recordCount,
      warnings,
      parsedPayloadSha256: parsedSha,
      sampleRows,
      willDowngradeToPartial:
        warnings.length > 0 || crossRutMismatch !== null || reasonCode !== null,
      detectedHolderRut,
      crossRutMismatch,
    };
  };

  const finalizeBank = (
    kind: 'bank_csv' | 'bank_ofx',
    parsed: BankStatementParseResult,
    extra: Partial<SniffedFinancialFile> = {},
  ) => {
    // What the Excel reader could not read counts too.
    const problems = [
      ...xlsxWarnings.map((w) => `No pudimos leer una parte del Excel (${w})`),
      ...parsed.problems,
    ];
    const notRead = [...otherSheets, ...parsed.notRead];
    const bank = { ...parsed, problems, notRead, warnings: readingWarnings({ problems, notRead }) };
    const { period } = bank;
    return finalize(kind, bank.transactions.length, [], bank.payloadSha256, bankSampleRows(bank), {
      ...extra,
      bank,
      coveredPeriod: period && { from: period.from, to: period.to },
    });
  };

  // ---- 5. OFX. ----
  if (/^OFXHEADER:/i.test(head) || /<OFX[\s>]/i.test(text) || /<STMTTRN[\s>]/i.test(text)) {
    return finalizeBank('bank_ofx', parseBankStatementOfx(text));
  }

  // ---- 6. RPETC XML. ----
  if (head.startsWith('<')) {
    if (RPETC_XML_ROOT_RE.test(text)) {
      for (const m of text.matchAll(/<RUTReceptor>\s*([^<]+?)\s*<\/RUTReceptor>/gi)) {
        const rut = safeNormalizeRut(m[1]);
        if (rut) holderCandidates.push(rut);
      }
      const parsed = parseSiiRpetcXml(text);
      return finalize(
        'sii_rpetc_xml',
        parsed.cessions.length,
        parsed.warnings,
        parsed.payloadSha256,
        rpetcSampleRows(parsed),
        rpetcExtra(parsed),
      );
    }
    return reject('unknown', 'UNRECOGNIZED_FORMAT', GUIDANCE.UNRECOGNIZED_FORMAT);
  }

  // ---- 7-10. CSV families. ----
  const lines = splitNonEmptyLines(text);
  if (lines.length > SNIFFER_MAX_ROWS) {
    return reject('unsupported', 'FILE_TOO_MANY_ROWS', GUIDANCE.FILE_TOO_MANY_ROWS);
  }
  const csv = classifyCsv(lines);
  if (!csv) {
    return reject('unknown', 'UNRECOGNIZED_FORMAT', GUIDANCE.UNRECOGNIZED_FORMAT);
  }
  const preamble = lines.slice(0, csv.headerIdx);
  if (csv.kind === 'bank_csv') {
    holderCandidates.push(...extractBankHeadingHolderRuts(preamble, expectedRut));
  } else {
    holderCandidates.push(...findLabeledHolderRuts(preamble));
  }

  if (csv.kind === 'rcv_ventas') {
    return reject('unsupported', 'RCV_VENTAS_NOT_SUPPORTED', GUIDANCE.RCV_VENTAS_NOT_SUPPORTED);
  }

  if (csv.kind === 'sii_rpetc_csv') {
    const receptorCol = csv.headers.findIndex(
      (h) => h === 'rut_receptor' || h === 'rut_deudor' || h === 'deudor',
    );
    const parsed = parseSiiRpetcCsv(text);
    // Asked as assignor or assignee, DEUDOR holds other companies.
    if (receptorCol >= 0 && (!parsed.query || parsed.query.role === 'DEUDOR')) {
      for (const line of lines.slice(csv.headerIdx + 1)) {
        const rut = safeNormalizeRut(splitCsvLine(line, csv.delimiter)[receptorCol]);
        if (rut) {
          holderCandidates.push(rut);
        }
      }
    }
    if (parsed.query) holderCandidates.push(parsed.query.holderRut);
    return finalize(
      'sii_rpetc_csv',
      parsed.cessions.length,
      parsed.warnings,
      parsed.payloadSha256,
      rpetcSampleRows(parsed),
      rpetcExtra(parsed),
    );
  }

  if (csv.kind === 'sii_rcv_csv') {
    const parsed = parseSiiRcvCsv(text, { filename: filename ?? undefined });
    const part = (reason: string, detail: string): BankRowNotRead => ({
      place: base.container === 'xlsx' ? 'hoja' : 'fila',
      row: 1,
      text: detail,
      reason,
      needsAnswer: true,
    });
    const notRead = [
      ...xlsxWarnings.map((w) => part('no pudimos leer una parte del Excel', w)),
      ...otherSheets,
      ...(base.hadReplacementChars ? [part('el archivo tiene letras ilegibles', '')] : []),
      ...parsed.notRead,
    ];
    const purchases: RcvParseResult = {
      ...parsed,
      notRead,
      warnings: parsed.error
        ? parsed.warnings
        : [...new Set([...notRead.map(describeNotRead), ...parsed.warnings])],
      // Its other sheets are part of what the person answers about.
      contentSha256: base.container === 'xlsx' ? base.payloadSha256 : parsed.contentSha256,
    };
    const unreadable = describeUnloadablePurchases(purchases);
    const sample = parsed.rows.slice(0, MAX_SAMPLE_ROWS).map((r) =>
      sanitizeRow({
        issuerRut: r.issuerRut,
        issuerName: r.issuerName,
        documentType: r.documentType,
        folio: r.folio,
        amountClp: r.amountClp,
        issuedAt: r.issuedAt,
      }),
    );
    const extra: Partial<SniffedFinancialFile> = parsed.error
      ? { reasonCode: parsed.error.code, guidance: parsed.error.guidanceEs }
      : unreadable
        ? { reasonCode: 'RCV_CREDIT_NOTE_UNREADABLE', guidance: unreadable }
        : {};
    return finalize('sii_rcv_csv', parsed.rows.length, purchases.warnings, parsed.payloadSha256, sample, {
      ...extra,
      purchases,
    });
  }

  // bank_csv
  const profile = detectChileanBankProfile(csv.headers, [...preamble, ...(filename ? [filename] : [])]);
  const profileExtra: Partial<SniffedFinancialFile> = {
    bankProfileId: profile.profileId,
    bankProfileName: profile.displayName,
  };
  try {
    return finalizeBank(
      'bank_csv',
      parseBankStatementCsv(text, { profileId: profile.profileId }),
      profileExtra,
    );
  } catch (err) {
    return finalize(
      'bank_csv',
      0,
      [`PARSE_FAILED: ${err instanceof Error ? err.message : String(err)}`],
      null,
      [],
      {
        ...profileExtra,
        reasonCode: 'PARSE_FAILED',
        guidance: GUIDANCE.PARSE_FAILED,
      },
    );
  }
}

/** Re-exported for callers that need the sniffer's hard caps (UI copy, request validators). */
export const SNIFFER_LIMITS = {
  maxBytes: SNIFFER_MAX_BYTES,
  maxRows: SNIFFER_MAX_ROWS,
  xlsx: XLSX_LIMITS,
} as const;

export interface FileFormatCompatibilityEntry {
  id: string;
  sourceBucket: 'sii_rcv' | 'sii_rpetc' | 'bank_feed' | 'rejected';
  format: string;
  canEnableClean: boolean;
  pilotStatus: 'uncorroborated_disabled' | 'rejected_atomically';
  maxBytes: number;
  notes: string;
}

/**
 * Machine-readable public compatibility matrix (mirrored in `docs/FILE-COVERAGE-COMPATIBILITY.md`).
 * Every SII/bank format remains `uncorroborated_disabled` for pilot use until corroborated
 * privately against an authorized export from the source.
 */
export const FILE_FORMAT_COMPATIBILITY_MATRIX: readonly FileFormatCompatibilityEntry[] = [
  {
    id: 'sii_rcv_registro_csv',
    sourceBucket: 'sii_rcv',
    format: 'SII RCV Compras REGISTRO CSV (con Tipo Doc o sufijo _33/_34/_61/_56)',
    canEnableClean: false,
    pilotStatus: 'uncorroborated_disabled',
    maxBytes: SNIFFER_MAX_BYTES,
    notes: 'Solo sección REGISTRO sin Fecha Reclamo; filas descartadas degradan a partial y retienen facturas.',
  },
  {
    id: 'sii_rcv_non_registro_or_claimed',
    sourceBucket: 'rejected',
    format: 'SII RCV RECLAMADO / PENDIENTE / NO_INCLUIR / filas con Fecha Reclamo / Ventas',
    canEnableClean: false,
    pilotStatus: 'rejected_atomically',
    maxBytes: SNIFFER_MAX_BYTES,
    notes: 'Descartado atómicamente (0 escrituras): RCV_NON_REGISTRO_SECTION, RCV_CLAIMED_INVOICES_NOT_PAYABLE o RCV_VENTAS_NOT_SUPPORTED.',
  },
  {
    id: 'sii_rpetc_txt_deudor_unfiltered',
    sourceBucket: 'sii_rpetc',
    format: 'SII RPETC TXT Consulta de Cesiones en Período (18 columnas, DATOS_CONSULTA DEUDOR sin filtros)',
    canEnableClean: true,
    pilotStatus: 'uncorroborated_disabled',
    maxBytes: SNIFFER_MAX_BYTES,
    notes: 'Requiere RUT empresa, rol DEUDOR, fechas contiguas emisión→corte, frescura <=24h y sin filtros parciales. Pendiente corroboración privada de descarga oficial y semántica de 0 filas.',
  },
  {
    id: 'sii_rpetc_filtered_or_other_role_or_xml',
    sourceBucket: 'sii_rpetc',
    format: 'SII RPETC TXT con filtros parciales / CEDENTE / CESIONARIO / sin DATOS_CONSULTA / XML AEC',
    canEnableClean: false,
    pilotStatus: 'uncorroborated_disabled',
    maxBytes: SNIFFER_MAX_BYTES,
    notes: 'Rechazado en carga guiada; por API se registra como partial (cesiones positivas bloquean, nunca habilitan verde).',
  },
  {
    id: 'bank_statement_csv_xlsx_ofx',
    sourceBucket: 'bank_feed',
    format: 'Cartola bancaria chilena CSV / XLSX (primera hoja) / OFX-QFX',
    canEnableClean: false,
    pilotStatus: 'uncorroborated_disabled',
    maxBytes: SNIFFER_MAX_BYTES,
    notes: 'Valida RUT titular (422 si difiere), deduplica solapamientos, re-matchea egresos previos y retiene pagos ambiguos.',
  },
  {
    id: 'unsupported_containers',
    sourceBucket: 'rejected',
    format: 'GZIP (.gz), PDF, XLS legado, HTML, JSON, ZIP no-XLSX, >5 MB o >50.000 líneas',
    canEnableClean: false,
    pilotStatus: 'rejected_atomically',
    maxBytes: SNIFFER_MAX_BYTES,
    notes: 'Descartado atómicamente antes de escribir en base de datos.',
  },
] as const;
