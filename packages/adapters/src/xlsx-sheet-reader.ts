import zlib from 'node:zlib';

/**
 * Zero-dependency, fail-closed OOXML `.xlsx` first-sheet extractor (Node 22 `node:zlib` only).
 *
 * Designed for Chilean bank cartolas / SII exports saved from Excel. It parses the ZIP
 * end-of-central-directory + central directory (stored method 0 and deflate method 8),
 * the shared-strings table, the styles table (to recognise date-formatted cells), and the
 * FIRST worksheet in workbook tab order, then emits a `;`-delimited UTF-8 CSV.
 *
 * Security caps (any violation throws `XlsxExtractionError`, never a partial result):
 * - compressed archive <= 5 MiB
 * - each entry and the sum of all declared entries <= 20 MiB uncompressed
 *   (actual inflated size is bounded with `maxOutputLength` and must equal the declared size)
 * - <= 100 ZIP entries, <= 25,000 worksheet rows
 * - any XML part containing `<!DOCTYPE` or `<!ENTITY` is rejected (XXE / billion-laughs proof)
 * - encrypted entries and ZIP64 archives are rejected
 */

export const XLSX_LIMITS = {
  maxCompressedBytes: 5 * 1024 * 1024,
  maxUncompressedBytes: 20 * 1024 * 1024,
  maxEntries: 100,
  maxRows: 25_000,
  maxColumns: 512,
} as const;

export type XlsxExtractionErrorCode =
  | 'XLSX_TOO_LARGE'
  | 'XLSX_TOO_MANY_ENTRIES'
  | 'XLSX_UNCOMPRESSED_LIMIT'
  | 'XLSX_TOO_MANY_ROWS'
  | 'XLSX_XXE_REJECTED'
  | 'XLSX_INVALID_ZIP'
  | 'XLSX_ENCRYPTED'
  | 'XLSX_ZIP64_UNSUPPORTED'
  | 'XLSX_UNSUPPORTED_COMPRESSION'
  | 'XLSX_CRC_MISMATCH'
  | 'XLSX_MISSING_SHEET'
  | 'XLSX_UNREADABLE_SHEET';

export class XlsxExtractionError extends Error {
  readonly code: XlsxExtractionErrorCode;
  constructor(code: XlsxExtractionErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'XlsxExtractionError';
    this.code = code;
  }
}

export interface XlsxFirstSheetCsv {
  csv: string;
  sheetName: string;
  rowCount: number;
  warnings: string[];
  /** The other sheets, which are not extracted: their rows with data, or null when one cannot be opened or interpreted. */
  otherSheets: { position: number; name: string; rows: string[] | null }[];
}

interface ZipEntry {
  name: string;
  method: number;
  flags: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

const MAX_WARNINGS = 25;

function readU16(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8);
}

function readU32(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16)) +
    bytes[offset + 3]! * 0x1000000
  );
}

function ensureRange(bytes: Uint8Array, offset: number, length: number, what: string): void {
  if (offset < 0 || length < 0 || offset + length > bytes.length) {
    throw new XlsxExtractionError('XLSX_INVALID_ZIP', `truncated or corrupt ${what}`);
  }
}

function findEndOfCentralDirectory(bytes: Uint8Array): number {
  const minOffset = Math.max(0, bytes.length - (22 + 0xffff));
  for (let i = bytes.length - 22; i >= minOffset; i -= 1) {
    if (
      bytes[i] === 0x50 &&
      bytes[i + 1] === 0x4b &&
      bytes[i + 2] === 0x05 &&
      bytes[i + 3] === 0x06
    ) {
      return i;
    }
  }
  throw new XlsxExtractionError('XLSX_INVALID_ZIP', 'end of central directory not found');
}

function readCentralDirectory(bytes: Uint8Array): ZipEntry[] {
  const eocd = findEndOfCentralDirectory(bytes);
  const totalEntries = readU16(bytes, eocd + 10);
  const cdSize = readU32(bytes, eocd + 12);
  const cdOffset = readU32(bytes, eocd + 16);

  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new XlsxExtractionError('XLSX_ZIP64_UNSUPPORTED', 'ZIP64 archives are not supported');
  }
  if (totalEntries > XLSX_LIMITS.maxEntries) {
    throw new XlsxExtractionError(
      'XLSX_TOO_MANY_ENTRIES',
      `archive declares ${totalEntries} entries (max ${XLSX_LIMITS.maxEntries})`,
    );
  }
  if (cdOffset + cdSize > eocd) {
    throw new XlsxExtractionError('XLSX_INVALID_ZIP', 'central directory overlaps EOCD');
  }

  const entries: ZipEntry[] = [];
  let ptr = cdOffset;
  let declaredTotal = 0;
  const nameDecoder = new TextDecoder('utf-8', { fatal: false });

  for (let i = 0; i < totalEntries; i += 1) {
    ensureRange(bytes, ptr, 46, 'central directory header');
    if (readU32(bytes, ptr) !== 0x02014b50) {
      throw new XlsxExtractionError('XLSX_INVALID_ZIP', 'bad central directory signature');
    }
    const flags = readU16(bytes, ptr + 8);
    const method = readU16(bytes, ptr + 10);
    const crc32 = readU32(bytes, ptr + 16);
    const compressedSize = readU32(bytes, ptr + 20);
    const uncompressedSize = readU32(bytes, ptr + 24);
    const nameLen = readU16(bytes, ptr + 28);
    const extraLen = readU16(bytes, ptr + 30);
    const commentLen = readU16(bytes, ptr + 32);
    const localHeaderOffset = readU32(bytes, ptr + 42);
    ensureRange(bytes, ptr + 46, nameLen, 'central directory file name');
    const name = nameDecoder
      .decode(bytes.subarray(ptr + 46, ptr + 46 + nameLen))
      .replace(/\\/g, '/');

    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      throw new XlsxExtractionError('XLSX_ZIP64_UNSUPPORTED', 'ZIP64 entries are not supported');
    }
    if (uncompressedSize > XLSX_LIMITS.maxUncompressedBytes) {
      throw new XlsxExtractionError(
        'XLSX_UNCOMPRESSED_LIMIT',
        `entry "${name}" declares ${uncompressedSize} bytes uncompressed (max ${XLSX_LIMITS.maxUncompressedBytes})`,
      );
    }
    declaredTotal += uncompressedSize;
    if (declaredTotal > XLSX_LIMITS.maxUncompressedBytes) {
      throw new XlsxExtractionError(
        'XLSX_UNCOMPRESSED_LIMIT',
        `archive declares more than ${XLSX_LIMITS.maxUncompressedBytes} bytes uncompressed in total`,
      );
    }

    entries.push({
      name,
      method,
      flags,
      crc32,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    ptr += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function inflateEntry(bytes: Uint8Array, entry: ZipEntry): Uint8Array {
  if ((entry.flags & 0x1) !== 0) {
    throw new XlsxExtractionError('XLSX_ENCRYPTED', `entry "${entry.name}" is encrypted`);
  }
  ensureRange(bytes, entry.localHeaderOffset, 30, 'local file header');
  if (readU32(bytes, entry.localHeaderOffset) !== 0x04034b50) {
    throw new XlsxExtractionError('XLSX_INVALID_ZIP', `bad local header for "${entry.name}"`);
  }
  const nameLen = readU16(bytes, entry.localHeaderOffset + 26);
  const extraLen = readU16(bytes, entry.localHeaderOffset + 28);
  const dataStart = entry.localHeaderOffset + 30 + nameLen + extraLen;
  ensureRange(bytes, dataStart, entry.compressedSize, `data for "${entry.name}"`);
  const raw = bytes.subarray(dataStart, dataStart + entry.compressedSize);

  let out: Uint8Array;
  if (entry.method === 0) {
    out = raw;
  } else if (entry.method === 8) {
    if (entry.uncompressedSize === 0) {
      out = new Uint8Array(0);
    } else {
      try {
        out = zlib.inflateRawSync(raw, { maxOutputLength: XLSX_LIMITS.maxUncompressedBytes });
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === 'ERR_BUFFER_TOO_LARGE' || err instanceof RangeError) {
          throw new XlsxExtractionError(
            'XLSX_UNCOMPRESSED_LIMIT',
            `entry "${entry.name}" inflates beyond ${XLSX_LIMITS.maxUncompressedBytes} bytes`,
          );
        }
        throw new XlsxExtractionError(
          'XLSX_INVALID_ZIP',
          `entry "${entry.name}" could not be inflated`,
        );
      }
    }
  } else {
    throw new XlsxExtractionError(
      'XLSX_UNSUPPORTED_COMPRESSION',
      `entry "${entry.name}" uses unsupported compression method ${entry.method}`,
    );
  }

  if (out.length !== entry.uncompressedSize) {
    throw new XlsxExtractionError(
      'XLSX_INVALID_ZIP',
      `entry "${entry.name}" size mismatch (declared ${entry.uncompressedSize}, actual ${out.length})`,
    );
  }
  if (typeof zlib.crc32 === 'function' && (zlib.crc32(out) >>> 0) !== entry.crc32) {
    throw new XlsxExtractionError('XLSX_CRC_MISMATCH', `entry "${entry.name}" failed CRC-32`);
  }
  return out;
}

function decodeXmlPart(data: Uint8Array, name: string): string {
  const xml = new TextDecoder('utf-8', { fatal: false }).decode(data);
  if (/<!DOCTYPE/i.test(xml) || /<!ENTITY/i.test(xml)) {
    throw new XlsxExtractionError(
      'XLSX_XXE_REJECTED',
      `XML part "${name}" contains a DOCTYPE/ENTITY declaration`,
    );
  }
  return xml;
}

function decodeXmlText(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => safeFromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => safeFromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&amp;/g, '&')
    .replace(/_x([0-9a-fA-F]{4})_/g, (_m, hex: string) => safeFromCodePoint(Number.parseInt(hex, 16)));
}

function safeFromCodePoint(cp: number): string {
  if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff) return '\uFFFD';
  try {
    return String.fromCodePoint(cp);
  } catch {
    return '\uFFFD';
  }
}

function parseAttributes(tagSource: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const re = /([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tagSource)) !== null) {
    attrs.set(m[1]!, decodeXmlText(m[2] ?? m[3] ?? ''));
  }
  return attrs;
}

function collectTextRuns(fragment: string): string {
  const withoutPhonetic = fragment.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '');
  let out = '';
  const re = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(withoutPhonetic)) !== null) {
    out += decodeXmlText(m[1] ?? '');
  }
  return out;
}

function parseSharedStrings(xml: string): string[] {
  const strings: string[] = [];
  const re = /<si\b[^>]*?(?:\/>|>([\s\S]*?)<\/si>)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml)) !== null) {
    strings.push(m[1] !== undefined ? collectTextRuns(m[1]) : '');
  }
  return strings;
}

const BUILTIN_DATE_FORMAT_IDS = new Set([
  14, 15, 16, 17, 22, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 50, 51, 52, 53, 54, 55, 56, 57, 58,
]);

function isDateFormatCode(formatCode: string): boolean {
  if (/^general$/i.test(formatCode.trim())) return false;
  const stripped = formatCode
    .replace(/"[^"]*"/g, '')
    .replace(/\[[^\]]*\]/g, '')
    .replace(/\\./g, '')
    .replace(/[_*]./g, '');
  return /[dmyhs]/i.test(stripped);
}

/** Returns, for each cellXfs index, whether the style renders as a date. */
function parseDateStyles(xml: string): boolean[] {
  const customFormats = new Map<number, string>();
  const numFmtRe = /<numFmt\b([^>]*?)\/?>/g;
  let m: RegExpExecArray | null;
  while ((m = numFmtRe.exec(xml)) !== null) {
    const attrs = parseAttributes(m[1] ?? '');
    const id = Number(attrs.get('numFmtId'));
    const code = attrs.get('formatCode');
    if (Number.isInteger(id) && code !== undefined) customFormats.set(id, code);
  }

  const cellXfsMatch = /<cellXfs\b[^>]*>([\s\S]*?)<\/cellXfs>/.exec(xml);
  const dateStyles: boolean[] = [];
  if (!cellXfsMatch) return dateStyles;
  const xfRe = /<xf\b([^>]*?)(?:\/>|>)/g;
  while ((m = xfRe.exec(cellXfsMatch[1] ?? '')) !== null) {
    const attrs = parseAttributes(m[1] ?? '');
    const id = Number(attrs.get('numFmtId') ?? '0');
    const custom = customFormats.get(id);
    dateStyles.push(
      custom !== undefined ? isDateFormatCode(custom) : BUILTIN_DATE_FORMAT_IDS.has(id),
    );
  }
  return dateStyles;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** Converts an Excel serial date (1900 or 1904 system) to `DD/MM/YYYY[ HH:MM:SS]` (UTC-naive). */
export function excelSerialToChileanDate(serial: number, date1904 = false): string | null {
  if (!Number.isFinite(serial) || serial < 0 || serial > 2_958_465) return null;
  let wholeDays = Math.floor(serial);
  let seconds = Math.round((serial - wholeDays) * 86_400);
  if (seconds >= 86_400) {
    wholeDays += 1;
    seconds -= 86_400;
  }
  let baseMs: number;
  if (date1904) {
    baseMs = Date.UTC(1904, 0, 1);
  } else if (wholeDays >= 61) {
    // Excel treats 1900 as a leap year (serial 60 = fictitious 29/02/1900).
    baseMs = Date.UTC(1899, 11, 30);
  } else {
    baseMs = Date.UTC(1899, 11, 31);
  }
  const dt = new Date(baseMs + wholeDays * 86_400_000);
  const datePart = `${pad2(dt.getUTCDate())}/${pad2(dt.getUTCMonth() + 1)}/${dt.getUTCFullYear()}`;
  if (seconds === 0) return datePart;
  const hh = Math.floor(seconds / 3600);
  const mm = Math.floor((seconds % 3600) / 60);
  const ss = seconds % 60;
  return `${datePart} ${pad2(hh)}:${pad2(mm)}:${pad2(ss)}`;
}

function columnIndexFromRef(ref: string): number | null {
  const m = /^([A-Z]{1,3})\d*$/i.exec(ref);
  if (!m) return null;
  let idx = 0;
  for (const ch of m[1]!.toUpperCase()) {
    idx = idx * 26 + (ch.charCodeAt(0) - 64);
  }
  return idx - 1;
}

function formatNumeric(raw: string): string {
  const trimmed = raw.trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) return trimmed;
  const n = Number(trimmed);
  if (!Number.isFinite(n)) return trimmed;
  const rounded = Math.round(n);
  if (Math.abs(n - rounded) < 1e-7 && Math.abs(rounded) < 1e15) return String(rounded);
  return /[eE]/.test(trimmed) ? String(n) : trimmed;
}

function isoToChileanDate(raw: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(raw.trim());
  if (!m) return raw.trim();
  const datePart = `${m[3]}/${m[2]}/${m[1]}`;
  if (!m[4] || (m[4] === '00' && m[5] === '00' && (m[6] ?? '00') === '00')) return datePart;
  return `${datePart} ${m[4]}:${m[5]}:${m[6] ?? '00'}`;
}

function escapeCsvCell(value: string): string {
  const flattened = value.replace(/\r\n|\r|\n/g, ' ');
  return /[;"]/.test(flattened) ? `"${flattened.replace(/"/g, '""')}"` : flattened;
}

function resolveRelTarget(target: string): string {
  const cleaned = target.replace(/\\/g, '/');
  if (cleaned.startsWith('/')) return cleaned.slice(1);
  const parts = `xl/${cleaned}`.split('/');
  const resolved: string[] = [];
  for (const part of parts) {
    if (part === '..') resolved.pop();
    else if (part !== '.' && part !== '') resolved.push(part);
  }
  return resolved.join('/');
}

/**
 * Extracts the first worksheet (workbook tab order) of an `.xlsx` file into a
 * `;`-delimited UTF-8 CSV. Throws `XlsxExtractionError` on any limit violation.
 */
export function extractXlsxFirstSheetToCsv(bytes: Uint8Array): XlsxFirstSheetCsv {
  if (bytes.length > XLSX_LIMITS.maxCompressedBytes) {
    throw new XlsxExtractionError(
      'XLSX_TOO_LARGE',
      `archive is ${bytes.length} bytes (max ${XLSX_LIMITS.maxCompressedBytes})`,
    );
  }
  if (bytes.length < 22) {
    throw new XlsxExtractionError('XLSX_INVALID_ZIP', 'archive too small');
  }

  const entries = readCentralDirectory(bytes);
  const byName = new Map<string, ZipEntry>();
  for (const entry of entries) byName.set(entry.name.toLowerCase(), entry);

  let inflatedTotal = 0;
  const readPart = (name: string): string | null => {
    const entry = byName.get(name.toLowerCase());
    if (!entry) return null;
    const data = inflateEntry(bytes, entry);
    inflatedTotal += data.length;
    if (inflatedTotal > XLSX_LIMITS.maxUncompressedBytes) {
      throw new XlsxExtractionError(
        'XLSX_UNCOMPRESSED_LIMIT',
        `inflated parts exceed ${XLSX_LIMITS.maxUncompressedBytes} bytes in total`,
      );
    }
    return decodeXmlPart(data, entry.name);
  };

  const warnings: string[] = [];
  const pushWarning = (w: string): void => {
    if (warnings.length < MAX_WARNINGS) warnings.push(w);
  };

  // 1. Workbook: first sheet name, relationship id and date system.
  const workbookXml = readPart('xl/workbook.xml');
  let sheetName = 'Sheet1';
  let sheetPath = 'xl/worksheets/sheet1.xml';
  let date1904 = false;
  let otherSheets: { name: string | undefined; path: string | null }[] = [];
  if (workbookXml) {
    const prMatch = /<workbookPr\b([^>]*?)\/?>/.exec(workbookXml);
    if (prMatch) {
      const v = parseAttributes(prMatch[1] ?? '').get('date1904');
      date1904 = v === '1' || v === 'true';
    }
    const relsXml = readPart('xl/_rels/workbook.xml.rels') ?? '';
    const targets = new Map(
      [...relsXml.matchAll(/<Relationship\b([^>]*?)\/?>/g)].map((m) => {
        const relAttrs = parseAttributes(m[1] ?? '');
        return [relAttrs.get('Id'), relAttrs.get('Target')];
      }),
    );
    const sheets = [...workbookXml.matchAll(/<sheet\b([^>]*?)\/?>/g)].map((m) => {
      const attrs = parseAttributes(m[1] ?? '');
      const relId = attrs.get('r:id') ?? [...attrs.entries()].find(([k]) => k.endsWith(':id'))?.[1];
      const target = relId && targets.get(relId);
      return { name: attrs.get('name'), path: target ? resolveRelTarget(target) : null };
    });
    const [first, ...rest] = sheets;
    if (!first) {
      throw new XlsxExtractionError('XLSX_MISSING_SHEET', 'workbook declares no worksheets');
    }
    sheetName = first.name ?? sheetName;
    sheetPath = first.path ?? sheetPath;
    otherSheets = rest;
  } else {
    pushWarning('XLSX_NO_WORKBOOK: xl/workbook.xml missing; falling back to xl/worksheets/sheet1.xml');
  }

  const sheetXml = readPart(sheetPath);
  if (sheetXml === null) {
    throw new XlsxExtractionError('XLSX_MISSING_SHEET', `worksheet "${sheetPath}" not found`);
  }

  // 2. Shared strings + date styles (both optional).
  const sharedXml = readPart('xl/sharedStrings.xml');
  const sharedStrings = sharedXml ? parseSharedStrings(sharedXml) : [];
  const stylesXml = readPart('xl/styles.xml');
  const dateStyles = stylesXml ? parseDateStyles(stylesXml) : [];

  // 3. Worksheet rows.
  const readRows = (xml: string): string[] => {
    const sheetDataMatch = /<sheetData\b[^>]*?(?:\/>|>([\s\S]*?)<\/sheetData>)/.exec(xml);
    const sheetData = sheetDataMatch?.[1] ?? '';
    const rowRe = /<row\b([^>]*?)(?:\/>|>([\s\S]*?)<\/row>)/g;
    const cellRe = /<c(?=[\s/>])([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    const lines: string[] = [];
    let rowCount = 0;
    let columnWarningEmitted = false;
    let rm: RegExpExecArray | null;

    while ((rm = rowRe.exec(sheetData)) !== null) {
      rowCount += 1;
      if (rowCount > XLSX_LIMITS.maxRows) {
        throw new XlsxExtractionError(
          'XLSX_TOO_MANY_ROWS',
          `worksheet has more than ${XLSX_LIMITS.maxRows} rows`,
        );
      }
      // Rows that Excel leaves out keep their place, so "fila 12" is row 12 of the sheet.
      const position = Number(parseAttributes(rm[1] ?? '').get('r'));
      while (position <= XLSX_LIMITS.maxRows && lines.length < position - 1) lines.push('');
      const rowBody = rm[2] ?? '';
      const cells: string[] = [];
      let nextCol = 0;
      let cm: RegExpExecArray | null;
      cellRe.lastIndex = 0;
      while ((cm = cellRe.exec(rowBody)) !== null) {
        const attrs = parseAttributes(cm[1] ?? '');
        const body = cm[2] ?? '';
        const ref = attrs.get('r');
        const colIdx = (ref ? columnIndexFromRef(ref) : null) ?? nextCol;
        nextCol = colIdx + 1;
        if (colIdx >= XLSX_LIMITS.maxColumns) {
          if (!columnWarningEmitted) {
            pushWarning(`XLSX_COLUMNS_TRUNCATED: cells beyond column ${XLSX_LIMITS.maxColumns} ignored`);
            columnWarningEmitted = true;
          }
          continue;
        }

        const type = attrs.get('t') ?? 'n';
        const vMatch = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(body);
        const rawV = vMatch ? decodeXmlText(vMatch[1] ?? '') : null;
        let value = '';

        if (type === 's') {
          const sIdx = rawV !== null ? Number(rawV) : Number.NaN;
          if (Number.isInteger(sIdx) && sIdx >= 0 && sIdx < sharedStrings.length) {
            value = sharedStrings[sIdx]!;
          } else if (rawV !== null) {
            pushWarning(`XLSX_BAD_SHARED_STRING: cell ${ref ?? '?'} references missing string ${rawV}`);
          }
        } else if (type === 'inlineStr') {
          value = collectTextRuns(body);
        } else if (type === 'str') {
          value = rawV ?? '';
        } else if (type === 'b') {
          value = rawV === '1' ? 'TRUE' : rawV === '0' ? 'FALSE' : (rawV ?? '');
        } else if (type === 'e') {
          value = rawV ?? '';
          pushWarning(`XLSX_CELL_ERROR: cell ${ref ?? '?'} contains spreadsheet error ${value}`);
        } else if (type === 'd') {
          value = rawV !== null ? isoToChileanDate(rawV) : '';
        } else if (rawV !== null) {
          const styleIdx = Number(attrs.get('s') ?? '0');
          const isDate = Number.isInteger(styleIdx) && dateStyles[styleIdx] === true;
          const numeric = Number(rawV);
          if (isDate && Number.isFinite(numeric)) {
            value = excelSerialToChileanDate(numeric, date1904) ?? formatNumeric(rawV);
          } else {
            value = formatNumeric(rawV);
          }
        } else if (/<f\b/.test(body)) {
          pushWarning(`XLSX_FORMULA_WITHOUT_VALUE: cell ${ref ?? '?'} has no cached value`);
        }

        while (cells.length < colIdx) cells.push('');
        cells[colIdx] = value;
      }

      let last = cells.length - 1;
      while (last >= 0 && (cells[last] ?? '').trim() === '') last -= 1;
      lines.push(cells.slice(0, last + 1).map((c) => escapeCsvCell(c ?? '')).join(';'));
    }
    // Empty means only plain rows and cells without content. Anything else is data that was not understood.
    const isBlank = !lines.some((line) => /[^;\s]/.test(line));
    if (isBlank && (!sheetDataMatch || /<(?!\/?(?:row|c)[\s/>])/.test(sheetData))) {
      throw new XlsxExtractionError('XLSX_UNREADABLE_SHEET', 'worksheet has content that cannot be interpreted');
    }
    return lines;
  };

  const lines = readRows(sheetXml);
  const firstSheetWarnings = [...warnings];

  // 4. The other sheets, last: whatever fails in them must not lose the first one.
  const others = otherSheets.map(({ name, path }, i) => {
    let rows: string[] | null = null;
    try {
      const xml = path && readPart(path);
      if (xml) rows = readRows(xml).filter((line) => /[^;\s]/.test(line));
    } catch {
      // Too large, damaged or not understood: a person has to look at it.
    }
    return { position: i + 2, name: name ?? `Hoja ${i + 2}`, rows };
  });

  return { csv: lines.join('\n'), sheetName, rowCount: lines.length, warnings: firstSheetWarnings, otherSheets: others };
}
