import crypto from 'node:crypto';
import { z } from 'zod';
import { normalizeRut } from './rut.js';
import { canonicalizeFolio } from './folio.js';
import { mapSiiDocType, parseChileanDate } from './sii-rcv-parser.js';

export const ParsedRpetcCessionSchema = z.object({
  issuerRut: z.string().min(3),
  documentType: z.enum(['dte_33', 'dte_34', 'dte_61', 'dte_56', 'dte_39', 'other']),
  folio: z.string().min(1),
  cessionaireRut: z.string().min(3),
  cessionaireName: z.string().min(1),
  effectiveAt: z.date(),
  rawHash: z.string().min(1),
});
export type ParsedRpetcCession = z.infer<typeof ParsedRpetcCessionSchema>;

/** What was asked to the SII, as declared by the first line of its TXT export. */
export interface RpetcQuery {
  holderRut: string;
  /** `DEUDOR`, `CEDENTE` or `CESIONARIO`. Only `DEUDOR` lists the invoices this company owes. */
  role: string;
  /** Inclusive calendar days, `YYYY-MM-DD`. */
  from: string;
  to: string;
  /**
   * Non-empty extra filter keys present in `DATOS_CONSULTA` (e.g. `CEDENTE=...`, `FOLIO=...`).
   * A filtered query can supply positive cession evidence, never company-wide absence.
   */
  partialFilters?: string[];
}

export interface RpetcParseResult {
  /** Null when the file does not say what it covers; it can then never turn an invoice green. */
  query: RpetcQuery | null;
  cessions: ParsedRpetcCession[];
  warnings: string[];
  payloadSha256: string;
  /** True when the parsed file contained zero cession rows. */
  hasZeroRows?: boolean;
}

function normalizeHeader(h: string): string {
  return h
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '');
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

function looksLikeHtml(content: string): boolean {
  return /<(?:!doctype\s+html|html|head|body|form|script)\b/i.test(content);
}

const DAY_MS = 24 * 60 * 60 * 1000;

const UNCONDITIONAL_QUERY_KEYS = new Set([
  'DATOS_CONSULTA',
  'RUT',
  'TIPO_CONSULTA',
  'DESDE_DDMMAAAA',
  'HASTA_DDMMAAAA',
]);

/** `DATOS_CONSULTA; RUT=...;TIPO_CONSULTA=DEUDOR;DESDE_DDMMAAAA=01112026;HASTA_DDMMAAAA=30112026` */
function parseQueryLine(line: string): RpetcQuery | null {
  const params = new Map<string, string>();
  const partialFilters: string[] = [];
  for (const part of line.split(';')) {
    const trimmedPart = part.trim();
    if (!trimmedPart) continue;
    const eqIdx = trimmedPart.indexOf('=');
    const key = (eqIdx >= 0 ? trimmedPart.slice(0, eqIdx) : trimmedPart).trim().toUpperCase();
    const value = (eqIdx >= 0 ? trimmedPart.slice(eqIdx + 1) : '').trim();
    params.set(key, value);
    if (!UNCONDITIONAL_QUERY_KEYS.has(key) && value.length > 0 && !/^null$/i.test(value)) {
      partialFilters.push(`${key}=${value}`);
    }
  }
  const day = (key: string): string =>
    parseChileanDate((params.get(key) ?? '').replace(/^(\d{2})(\d{2})(\d{4})$/, '$1/$2/$3'))
      .toISOString()
      .slice(0, 10);
  try {
    const query: RpetcQuery = {
      holderRut: normalizeRut(params.get('RUT') ?? ''),
      role: (params.get('TIPO_CONSULTA') ?? '').toUpperCase(),
      from: day('DESDE_DDMMAAAA'),
      to: day('HASTA_DDMMAAAA'),
      ...(partialFilters.length > 0 ? { partialFilters } : {}),
    };
    return query.from <= query.to ? query : null;
  } catch {
    return null;
  }
}

/** Half-open [start, end) UTC-midnight window, as stored in `source_snapshots`. */
export function rpetcQueryWindow(
  query: Pick<RpetcQuery, 'from' | 'to'>,
): { windowStart: Date; windowEnd: Date } {
  return {
    windowStart: new Date(`${query.from}T00:00:00Z`),
    windowEnd: new Date(Date.parse(`${query.to}T00:00:00Z`) + DAY_MS),
  };
}

/** The SII separates several e-mails with the same `;` it uses between columns. */
function splitSiiTxtLine(line: string): string[] {
  const cells: string[] = [];
  for (const cell of line.split(';')) {
    if (cell.includes('@') && cells.at(-1)?.includes('@')) cells[cells.length - 1] += `,${cell}`;
    else cells.push(cell);
  }
  return cells;
}

/**
 * Parses SII RPETC (Registro Público Electrónico de Transferencia de Créditos) CSV exports.
 * Reads the SII's own TXT ("Consulta de Cesiones en Período") and simpler `;` or `,` tables.
 * Every row counts as a cession whatever its ESTADO_CESION: blocking one too many is safe.
 *
 * Fail-closed: empty payloads, HTML error pages, and malformed/non-header 1-line payloads
 * emit a `MALFORMED_RPETC_CSV` warning so callers downgrade `complete` -> `partial`
 * (preventing false `clean` verdicts).
 */
export function parseSiiRpetcCsv(csvContent: string): RpetcParseResult {
  const cleanContent = csvContent.replace(/^\uFEFF/, '');
  const payloadSha256 = crypto.createHash('sha256').update(cleanContent).digest('hex');

  const allLines = cleanContent
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const hasQueryLine = /^DATOS_CONSULTA\s*;/i.test(allLines[0] ?? '');
  const query = hasQueryLine ? parseQueryLine(allLines[0]!) : null;
  const lines = hasQueryLine ? allLines.slice(1) : allLines;

  if (lines.length === 0) {
    return {
      query,
      cessions: [],
      warnings: ['MALFORMED_RPETC_CSV: empty RPETC CSV payload'],
      payloadSha256,
    };
  }

  if (looksLikeHtml(cleanContent)) {
    return {
      query,
      cessions: [],
      warnings: ['MALFORMED_RPETC_CSV: HTML payload received instead of RPETC CSV'],
      payloadSha256,
    };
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

  // In the SII TXT, VENDEDOR issued the invoice; CEDENTE may already be a factoring company.
  const isSiiTxt =
    headers.includes('vendedor') &&
    headers.includes('estado_cesion') &&
    headers.includes('deudor') &&
    headers.includes('folio_doc') &&
    headers.includes('cesionario');
  const colIssuerRut = findCol(isSiiTxt ? ['vendedor'] : ['rut_emisor', 'rut_cedente', 'rut_proveedor']);
  const colDocType = findCol(['tipo_dte', 'tipo_doc', 'tipo_documento']);
  const colFolio = findCol(['folio']);
  const colCessRut = findCol(isSiiTxt ? ['cesionario'] : ['rut_cesionario', 'rut_factoring']);
  const colCessName = findCol(
    ['rz_cesionario', 'razon_social_cesionario', 'nombre_cesionario', 'cesionario'],
    [colCessRut],
  );
  const colDate = findCol(['fch_cesion', 'fecha_cesion', 'fecha_anotacion', 'fecha']);

  if (
    colIssuerRut < 0 ||
    colDocType < 0 ||
    colFolio < 0 ||
    colCessRut < 0 ||
    colCessName < 0 ||
    colDate < 0
  ) {
    return {
      query,
      cessions: [],
      warnings: [
        `MALFORMED_RPETC_CSV: Missing required SII RPETC columns. Found headers: ${headers.join(', ')}`,
      ],
      payloadSha256,
      hasZeroRows: true,
    };
  }

  const warnings: string[] = [];
  if (hasQueryLine && !isSiiTxt) {
    warnings.push(
      'RPETC_UNCONFIRMED_LAYOUT: DATOS_CONSULTA query line paired with a non-official RPETC column layout cannot prove company-wide absence of cessions',
    );
  }
  if (query?.partialFilters && query.partialFilters.length > 0) {
    warnings.push(
      `RPETC_PARTIAL_FILTER: query restricts results (${query.partialFilters.join(', ')}); cannot prove company-wide absence of cessions`,
    );
  }

  if (lines.length < 2) {
    // Valid header-only RPETC export (zero cessions recorded in period)
    return { query, cessions: [], warnings, payloadSha256, hasZeroRows: true };
  }

  const cessions: ParsedRpetcCession[] = [];

  for (let idx = 1; idx < lines.length; idx += 1) {
    const rawLine = lines[idx]!;
    const cells = isSiiTxt ? splitSiiTxtLine(rawLine) : splitCsvLine(rawLine, delimiter);
    try {
      if (isSiiTxt && cells.length !== headers.length) {
        throw new Error(`expected ${headers.length} columns, found ${cells.length}`);
      }
      const rawDocType = (cells[colDocType] ?? '').trim();
      const documentType = mapSiiDocType(rawDocType);
      if (documentType === 'other') {
        warnings.push(
          `RPETC row ${idx + 1}: unknown SII document type "${rawDocType}" mapped to "other"`,
        );
      }
      cessions.push(
        ParsedRpetcCessionSchema.parse({
          issuerRut: normalizeRut(cells[colIssuerRut] ?? ''),
          documentType,
          folio: canonicalizeFolio(cells[colFolio] ?? ''),
          cessionaireRut: normalizeRut(cells[colCessRut] ?? ''),
          cessionaireName: (cells[colCessName] ?? '').trim(),
          effectiveAt: parseChileanDate(cells[colDate] ?? ''),
          rawHash: crypto.createHash('sha256').update(rawLine).digest('hex'),
        }),
      );
    } catch (err) {
      warnings.push(
        `RPETC row ${idx + 1} skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return { query, cessions, warnings, payloadSha256, hasZeroRows: cessions.length === 0 };
}

function extractXmlTag(block: string, tag: string): string | null {
  const re = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i');
  const m = re.exec(block);
  return m?.[1]?.trim() ?? null;
}

const RECOGNIZED_RPETC_XML_ROOT_RE =
  /<(?:[a-z0-9_.-]+:)?(?:AEC|EnvioAEC|Cesiones|DTECedido|Cesion)(?=[\s/>])/i;

/**
 * Deterministic parser for Chilean SII AEC / RPETC XML `<Cesion>` payloads.
 *
 * Fail-closed: empty payloads, HTML error pages, or unrecognized XML envelopes
 * without any recognized RPETC root/tag emit `UNRECOGNIZED_RPETC_XML` so callers
 * downgrade `complete` -> `partial` (preventing false `clean` verdicts).
 */
export function parseSiiRpetcXml(xmlContent: string): RpetcParseResult {
  const payloadSha256 = crypto.createHash('sha256').update(xmlContent).digest('hex');
  const cessions: ParsedRpetcCession[] = [];
  const warnings: string[] = [];

  const trimmed = xmlContent.replace(/^\uFEFF/, '').trim();
  if (
    trimmed.length === 0 ||
    looksLikeHtml(trimmed) ||
    !RECOGNIZED_RPETC_XML_ROOT_RE.test(trimmed)
  ) {
    warnings.push(
      'UNRECOGNIZED_RPETC_XML: payload does not contain a recognized SII RPETC/AEC XML envelope (<AEC>, <EnvioAEC>, <Cesiones>, <DTECedido>, or <Cesion>)',
    );
    return { query: null, cessions: [], warnings, payloadSha256 };
  }

  const blocks = xmlContent.match(/<Cesion\b[\s\S]*?<\/Cesion>/gi) ?? [];
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    try {
      const idDte = extractXmlTag(block, 'IdDTE') ?? block;
      const cesionario = extractXmlTag(block, 'Cesionario') ?? block;

      const issuerRut = normalizeRut(extractXmlTag(idDte, 'RUTEmisor') ?? '');
      const rawDocType = extractXmlTag(idDte, 'TipoDTE') ?? '';
      const documentType = mapSiiDocType(rawDocType);
      if (documentType === 'other') {
        warnings.push(
          `XML Cesion #${i + 1}: unknown SII document type "${rawDocType}" mapped to "other"`,
        );
      }
      const folio = canonicalizeFolio(extractXmlTag(idDte, 'Folio') ?? '');
      const cessionaireRut = normalizeRut(extractXmlTag(cesionario, 'RUT') ?? '');
      const cessionaireName = extractXmlTag(cesionario, 'RazonSocial') ?? '';
      const fechaStr =
        extractXmlTag(block, 'FchCesion') ??
        extractXmlTag(block, 'TmstCesion') ??
        extractXmlTag(idDte, 'FchEmis') ??
        '';

      cessions.push(
        ParsedRpetcCessionSchema.parse({
          issuerRut,
          documentType,
          folio,
          cessionaireRut,
          cessionaireName,
          effectiveAt: parseChileanDate(fechaStr),
          rawHash: crypto.createHash('sha256').update(block).digest('hex'),
        }),
      );
    } catch (err) {
      warnings.push(
        `XML Cesion #${i + 1} skipped: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return { query: null, cessions, warnings, payloadSha256, hasZeroRows: cessions.length === 0 };
}
