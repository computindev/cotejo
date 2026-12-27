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

export interface RpetcParseResult {
  cessions: ParsedRpetcCession[];
  warnings: string[];
  payloadSha256: string;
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

/**
 * Parses SII RPETC (Registro Público Electrónico de Transferencia de Créditos) CSV exports.
 * Supports `;` or `,` delimiters with RFC-4180 quote handling.
 *
 * Fail-closed: empty payloads, HTML error pages, and malformed/non-header 1-line payloads
 * emit a `MALFORMED_RPETC_CSV` warning so callers downgrade `complete` -> `partial`
 * (preventing false `clean` verdicts).
 */
export function parseSiiRpetcCsv(csvContent: string): RpetcParseResult {
  const cleanContent = csvContent.replace(/^\uFEFF/, '');
  const payloadSha256 = crypto.createHash('sha256').update(cleanContent).digest('hex');

  const lines = cleanContent
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length === 0) {
    return {
      cessions: [],
      warnings: ['MALFORMED_RPETC_CSV: empty RPETC CSV payload'],
      payloadSha256,
    };
  }

  if (looksLikeHtml(cleanContent)) {
    return {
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

  const colIssuerRut = findCol(['rut_emisor', 'rut_cedente', 'rut_proveedor']);
  const colDocType = findCol(['tipo_dte', 'tipo_doc', 'tipo_documento']);
  const colFolio = findCol(['folio']);
  const colCessRut = findCol(['rut_cesionario', 'rut_factoring']);
  const colCessName = findCol(
    ['razon_social_cesionario', 'nombre_cesionario', 'cesionario'],
    [colCessRut],
  );
  const colDate = findCol(['fecha_cesion', 'fecha_anotacion', 'fecha']);

  if (
    colIssuerRut < 0 ||
    colDocType < 0 ||
    colFolio < 0 ||
    colCessRut < 0 ||
    colCessName < 0 ||
    colDate < 0
  ) {
    return {
      cessions: [],
      warnings: [
        `MALFORMED_RPETC_CSV: Missing required SII RPETC columns. Found headers: ${headers.join(', ')}`,
      ],
      payloadSha256,
    };
  }

  if (lines.length < 2) {
    // Valid header-only RPETC export (zero cessions recorded in period)
    return { cessions: [], warnings: [], payloadSha256 };
  }

  const cessions: ParsedRpetcCession[] = [];
  const warnings: string[] = [];

  for (let idx = 1; idx < lines.length; idx += 1) {
    const rawLine = lines[idx]!;
    const cells = splitCsvLine(rawLine, delimiter);
    try {
      cessions.push(
        ParsedRpetcCessionSchema.parse({
          issuerRut: normalizeRut(cells[colIssuerRut] ?? ''),
          documentType: mapSiiDocType(cells[colDocType] ?? ''),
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

  return { cessions, warnings, payloadSha256 };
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
    return { cessions: [], warnings, payloadSha256 };
  }

  const blocks = xmlContent.match(/<Cesion\b[\s\S]*?<\/Cesion>/gi) ?? [];
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    try {
      const idDte = extractXmlTag(block, 'IdDTE') ?? block;
      const cesionario = extractXmlTag(block, 'Cesionario') ?? block;

      const issuerRut = normalizeRut(extractXmlTag(idDte, 'RUTEmisor') ?? '');
      const documentType = mapSiiDocType(extractXmlTag(idDte, 'TipoDTE') ?? '');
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

  return { cessions, warnings, payloadSha256 };
}
