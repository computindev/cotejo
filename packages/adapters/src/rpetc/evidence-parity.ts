import crypto from 'node:crypto';
import {
  DEFAULT_MAX_SNAPSHOT_AGE_MS,
  evaluateCessionControl,
  resolveRpetcCoverage,
  rpetcCoveredDays,
  type CessionAssessment,
  type CessionEvidence,
  type DocumentType,
  type Obligation,
  type PriorDecision,
  type SourceCoverageStatus,
  type SourceSnapshot,
} from '@cotejo/core';
import { z } from 'zod';
import { canonicalizeFolio } from '../folio.js';
import { isValidRut, normalizeRut } from '../rut.js';
import { mapSiiDocType } from '../sii-rcv-parser.js';
import {
  IsoCalendarDateSchema,
  IsoUtcTimestampSchema,
  NormalizedRutSchema,
  RPETC_CONTRACT_MANIFEST,
  RPETC_CONTRACT_VERSION,
  RPETC_MAX_REPORT_WINDOW_DAYS,
  RpetcDebtorCessionRecordSchema,
  RpetcDownloadReportResponseSchema,
  RpetcEnvironmentSchema,
  calendarDaysInclusive,
  computeRecordsSha256,
  type RpetcDebtorCessionRecord,
  type RpetcEnvironment,
} from './contract.js';

export const RPETC_EVIDENCE_PARITY_SCHEMA_ID = 'cotejo.rpetc_evidence_parity.v1' as const;

const DAY_MS = 24 * 60 * 60 * 1000;
const OpaqueIdSchema = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/, 'Expected opaque identifier');
const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/i, 'Expected 64-char SHA-256 hex');

export const RPETC_INGESTION_LIMITS = Object.freeze({
  maxPayloadBytes: 10 * 1024 * 1024, // 10 MiB hard default ceiling
  maxLineCount: 200_000,
  maxLineLengthChars: 16_384,
  maxRecordCount: 100_000,
  maxWindowDays: RPETC_MAX_REPORT_WINDOW_DAYS,
  defaultMaxSnapshotAgeMs: DEFAULT_MAX_SNAPSHOT_AGE_MS,
});

export interface RpetcIngestionLimits {
  readonly maxPayloadBytes?: number;
  readonly maxLineCount?: number;
  readonly maxLineLengthChars?: number;
  readonly maxRecordCount?: number;
  readonly maxWindowDays?: number;
  readonly maxSnapshotAgeMs?: number;
}

export const RpetcEvidenceChannelSchema = z.enum(['portal_file', 'rpetc_api']);
export type RpetcEvidenceChannel = z.infer<typeof RpetcEvidenceChannelSchema>;

export const RpetcEvidenceFormatSchema = z.enum([
  'portal_txt',
  'api_txt',
  'api_json',
  'api_xml',
]);
export type RpetcEvidenceFormat = z.infer<typeof RpetcEvidenceFormatSchema>;

export const RPETC_CANDIDATE_API_FORMATS = Object.freeze([
  'api_txt',
  'api_json',
  'api_xml',
] as const satisfies readonly RpetcEvidenceFormat[]);

export const RpetcQueryRoleSchema = z.enum(['DEUDOR', 'CEDENTE', 'CESIONARIO']);
export type RpetcQueryRole = z.infer<typeof RpetcQueryRoleSchema>;

export const RpetcDownloadClassificationSchema = z.enum([
  'complete_with_records',
  'attested_empty',
  'empty_unverified',
  'incomplete',
  'filtered',
  'unapproved_format',
]);
export type RpetcDownloadClassification = z.infer<typeof RpetcDownloadClassificationSchema>;

export const RpetcValidationReasonSchema = z.enum([
  'UNAPPROVED_FORMAT',
  'UNSUPPORTED_FORMAT',
  'UNCONFIRMED_TXT_LAYOUT',
  'FORMAT_NOT_CORROBORATED',
  'EXTENSION_CONTENT_MISMATCH',
  'HTML_PAYLOAD_REJECTED',
  'COMPRESSED_PAYLOAD_REJECTED',
  'PAYLOAD_TOO_LARGE',
  'EMPTY_PAYLOAD_UNVERIFIED',
  'BYTE_LENGTH_MISMATCH_TRUNCATED',
  'LINE_COUNT_MISMATCH_TRUNCATED',
  'RECORD_COUNT_MISMATCH_TRUNCATED',
  'SHA256_MISMATCH',
  'LINE_LIMIT_EXCEEDED',
  'LINE_TOO_LONG',
  'RECORD_LIMIT_EXCEEDED',
  'NULL_BYTE_DETECTED',
  'TRUNCATED_ROW_OR_COLUMN_MISMATCH',
  'TRUNCATED_JSON_PAYLOAD',
  'TRUNCATED_XML_PAYLOAD',
  'MALFORMED_HEADER',
  'MISSING_QUERY_METADATA',
  'INFERRED_COVERAGE_FORBIDDEN',
  'METADATA_PAYLOAD_MISMATCH',
  'INVALID_WINDOW_RANGE',
  'WINDOW_EXCEEDS_MAX_DAYS',
  'INVALID_OR_FUTURE_CUTOFF',
  'TEMPORAL_ORDER_VIOLATION',
  'NON_DEBTOR_ROLE',
  'FILTERED_QUERY_NO_ABSENCE_PROOF',
  'PARTIAL_ROW_ERRORS',
  'CROSS_ENTITY_MIX_REJECTED',
  'EMPTY_NOT_ATTESTED',
  'MISSING_INSCRIPTION_DATE',
]);
export type RpetcValidationReason = z.infer<typeof RpetcValidationReasonSchema>;

export interface RpetcFormatApprovalEntry {
  readonly format: RpetcEvidenceFormat;
  readonly channel: RpetcEvidenceChannel;
  readonly corroborated: boolean;
  readonly enabled: boolean;
}

export type RpetcFormatPolicy = Readonly<Record<RpetcEvidenceFormat, RpetcFormatApprovalEntry>>;

/**
 * Default fail-closed format policy: only the official portal TXT baseline is enabled.
 * API candidate formats (`api_txt`, `api_json`, `api_xml`) stay disabled until corroborated
 * by a zero-material-divergence synthetic parity matrix run.
 */
export const DEFAULT_RPETC_FORMAT_POLICY: RpetcFormatPolicy = Object.freeze({
  portal_txt: Object.freeze({
    format: 'portal_txt',
    channel: 'portal_file',
    corroborated: true,
    enabled: true,
  }),
  api_txt: Object.freeze({
    format: 'api_txt',
    channel: 'rpetc_api',
    corroborated: false,
    enabled: false,
  }),
  api_json: Object.freeze({
    format: 'api_json',
    channel: 'rpetc_api',
    corroborated: false,
    enabled: false,
  }),
  api_xml: Object.freeze({
    format: 'api_xml',
    channel: 'rpetc_api',
    corroborated: false,
    enabled: false,
  }),
});

export const RpetcQueryFiltersSchema = z
  .object({
    cedentRut: z.string().trim().min(1).nullable().optional(),
    cessionaireRut: z.string().trim().min(1).nullable().optional(),
    folio: z.string().trim().min(1).nullable().optional(),
    documentType: z.string().trim().min(1).nullable().optional(),
  })
  .strict();
export type RpetcQueryFilters = z.infer<typeof RpetcQueryFiltersSchema>;

export const RpetcDownloadInputMetadataSchema = z
  .object({
    segmentId: OpaqueIdSchema,
    legalEntityId: OpaqueIdSchema,
    expectedDebtorRut: NormalizedRutSchema,
    channel: RpetcEvidenceChannelSchema,
    declaredFormat: z.string().trim().min(1),
    fileName: z.string().trim().min(1).max(260).optional(),
    sourceRef: z.string().trim().min(1).max(260),
    role: RpetcQueryRoleSchema.optional(),
    periodFrom: IsoCalendarDateSchema.optional(),
    periodTo: IsoCalendarDateSchema.optional(),
    filters: RpetcQueryFiltersSchema.optional(),
    compressed: z.boolean().optional(),
    declaredByteLength: z.number().int().nonnegative().optional(),
    declaredLineCount: z.number().int().nonnegative().optional(),
    declaredRecordCount: z.number().int().nonnegative().optional(),
    declaredSha256: Sha256HexSchema.optional(),
    attestedEmpty: z.boolean().optional(),
    taskId: OpaqueIdSchema.nullable().optional(),
    environment: RpetcEnvironmentSchema.nullable().optional(),
    actorRut: NormalizedRutSchema.nullable().optional(),
    reportCutoffAt: IsoUtcTimestampSchema.nullable().optional(),
    generatedAt: IsoUtcTimestampSchema.nullable().optional(),
    downloadedAt: IsoUtcTimestampSchema.nullable().optional(),
    ingestedAt: IsoUtcTimestampSchema,
    declaredValidUntil: IsoUtcTimestampSchema.nullable().optional(),
  })
  .strict();
export type RpetcDownloadInputMetadata = z.infer<typeof RpetcDownloadInputMetadataSchema>;

export interface RpetcRawDownloadInput {
  readonly metadata: RpetcDownloadInputMetadata;
  readonly payload: string | Uint8Array;
}

export interface NormalizeRpetcDownloadOptions {
  readonly formatPolicy?: RpetcFormatPolicy;
  /** When true (default), candidate formats not corroborated/enabled in policy fail as `unapproved_format`. */
  readonly enforceCorroboratedFormat?: boolean;
  readonly limits?: RpetcIngestionLimits;
}

export interface UnifiedRpetcCessionRecord {
  readonly issuerRut: string;
  readonly debtorRut: string;
  readonly documentType: DocumentType;
  readonly folio: string;
  readonly amountClp: number;
  readonly cedentRut: string;
  readonly cessionaireRut: string;
  readonly cessionaireName: string;
  readonly dteIssuedOn: string;
  readonly cessionExecutedAt: string;
  /** Official SII RPETC inscription timestamp when explicitly present; null when absent in source (never fabricated). */
  readonly inscribedAt: string | null;
  readonly inscribedAtExplicit: boolean;
  readonly inscriptionStatus: 'inscribed' | 'pending_notification' | 'revoked_by_court';
  readonly rawHash: string;
}

export interface NormalizedRpetcSegment {
  readonly segmentId: string;
  readonly legalEntityId: string;
  readonly debtorRut: string;
  readonly channel: RpetcEvidenceChannel;
  readonly declaredFormat: string;
  readonly format: RpetcEvidenceFormat | null;
  readonly formatCorroborated: boolean;
  readonly sourceRef: string;
  readonly taskId: string | null;
  readonly environment: RpetcEnvironment | null;
  readonly actorRut: string | null;
  readonly payloadSha256: string;
  readonly byteLength: number;
  readonly classification: RpetcDownloadClassification;
  readonly coverageStatus: SourceCoverageStatus;
  readonly role: RpetcQueryRole | null;
  readonly filtersApplied: readonly string[];
  readonly periodFrom: string | null;
  readonly periodTo: string | null;
  readonly reportCutoffAt: string | null;
  readonly generatedAt: string | null;
  readonly downloadedAt: string | null;
  readonly ingestedAt: string;
  readonly validUntil: string | null;
  readonly reasons: readonly RpetcValidationReason[];
  readonly warnings: readonly string[];
  readonly records: readonly UnifiedRpetcCessionRecord[];
}

// ---------------------------------------------------------------------------
// Section 1: Pre-normalization transport, magic-byte & format validation
// ---------------------------------------------------------------------------

const COMPRESSED_EXTENSIONS = /\.(?:gz|gzip|zip|bz2|xz|zst|7z|rar|tar)$/i;
const HTML_SNIFF_RE = /<(?:!doctype\s+html|html|head|body|form|script)\b/i;

function hasCompressedMagicBytes(bytes: Uint8Array): boolean {
  if (bytes.length < 2) return false;
  // gzip: 1F 8B
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) return true;
  // zip: PK\x03\x04 or PK\x05\x06 or PK\x07\x08
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07) &&
    (bytes[3] === 0x04 || bytes[3] === 0x06 || bytes[3] === 0x08)
  ) {
    return true;
  }
  // bzip2: BZh
  if (bytes.length >= 3 && bytes[0] === 0x42 && bytes[1] === 0x5a && bytes[2] === 0x68) return true;
  // zstd: 28 B5 2F FD
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x28 &&
    bytes[1] === 0xb5 &&
    bytes[2] === 0x2f &&
    bytes[3] === 0xfd
  ) {
    return true;
  }
  return false;
}

function sniffExtensionMismatch(
  fileName: string | undefined,
  declaredFormat: RpetcEvidenceFormat,
  trimmedText: string,
): boolean {
  if (!fileName) return false;
  const lower = fileName.toLowerCase();
  const isTxtFormat = declaredFormat === 'portal_txt' || declaredFormat === 'api_txt';
  if (isTxtFormat) {
    if (!lower.endsWith('.txt') && !lower.endsWith('.csv')) return true;
    if (trimmedText.startsWith('{') || trimmedText.startsWith('[') || trimmedText.startsWith('<')) {
      return true;
    }
  }
  if (declaredFormat === 'api_json') {
    if (!lower.endsWith('.json')) return true;
    if (trimmedText.length > 0 && !trimmedText.startsWith('{') && !trimmedText.startsWith('[')) {
      return true;
    }
  }
  if (declaredFormat === 'api_xml') {
    if (!lower.endsWith('.xml')) return true;
    if (trimmedText.length > 0 && !trimmedText.startsWith('<')) {
      return true;
    }
  }
  return false;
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
 * Parses explicit ISO UTC (`2026-11-14T16:05:12.000Z`), YYYY-MM-DD HH:MM(:SS),
 * or Chilean DD-MM-YYYY / DD/MM/YYYY (with optional HH:MM(:SS)) into canonical ISO UTC.
 * Never falls back to wall-clock.
 */
function parseExplicitTimestampUtc(raw: string): string {
  const s = raw.trim();
  if (!s) throw new Error('empty timestamp');

  // Strict ISO UTC with optional fractional seconds
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(s)) {
    const dt = new Date(s);
    if (Number.isNaN(dt.getTime())) throw new Error(`invalid ISO timestamp: ${s}`);
    return dt.toISOString();
  }

  // YYYY-MM-DD [HH:MM[:SS]]
  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
  if (isoMatch) {
    const y = Number(isoMatch[1]);
    const m = Number(isoMatch[2]);
    const d = Number(isoMatch[3]);
    const hh = isoMatch[4] ? Number(isoMatch[4]) : 0;
    const mm = isoMatch[5] ? Number(isoMatch[5]) : 0;
    const ss = isoMatch[6] ? Number(isoMatch[6]) : 0;
    const dt = new Date(Date.UTC(y, m - 1, d, hh, mm, ss));
    if (
      dt.getUTCFullYear() !== y ||
      dt.getUTCMonth() !== m - 1 ||
      dt.getUTCDate() !== d ||
      dt.getUTCHours() !== hh ||
      dt.getUTCMinutes() !== mm ||
      dt.getUTCSeconds() !== ss
    ) {
      throw new Error(`invalid calendar timestamp: ${s}`);
    }
    return dt.toISOString();
  }

  // DD-MM-YYYY or DD/MM/YYYY [HH:MM[:SS]]
  const clMatch = /^(\d{2})[-/](\d{2})[-/](\d{4})(?:[ T](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
  if (clMatch) {
    const d = Number(clMatch[1]);
    const m = Number(clMatch[2]);
    const y = Number(clMatch[3]);
    const hh = clMatch[4] ? Number(clMatch[4]) : 0;
    const mm = clMatch[5] ? Number(clMatch[5]) : 0;
    const ss = clMatch[6] ? Number(clMatch[6]) : 0;
    const dt = new Date(Date.UTC(y, m - 1, d, hh, mm, ss));
    if (
      dt.getUTCFullYear() !== y ||
      dt.getUTCMonth() !== m - 1 ||
      dt.getUTCDate() !== d ||
      dt.getUTCHours() !== hh ||
      dt.getUTCMinutes() !== mm ||
      dt.getUTCSeconds() !== ss
    ) {
      throw new Error(`invalid Chilean timestamp: ${s}`);
    }
    return dt.toISOString();
  }

  throw new Error(`unrecognized timestamp format: ${s}`);
}

function parseExplicitCalendarDay(raw: string): string {
  const s = raw.trim();
  const ddmmyyyy = /^(\d{2})(\d{2})(\d{4})$/.exec(s);
  if (ddmmyyyy) {
    const iso = `${ddmmyyyy[3]}-${ddmmyyyy[2]}-${ddmmyyyy[1]}`;
    return IsoCalendarDateSchema.parse(iso);
  }
  const cl = /^(\d{2})[-/](\d{2})[-/](\d{4})$/.exec(s);
  if (cl) {
    const iso = `${cl[3]}-${cl[2]}-${cl[1]}`;
    return IsoCalendarDateSchema.parse(iso);
  }
  const isoDay = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  if (isoDay) {
    return IsoCalendarDateSchema.parse(isoDay[1]);
  }
  throw new Error(`invalid calendar date: ${s}`);
}

function parseClpAmount(raw: string): number {
  const cleaned = raw.trim().replace(/[$.\s]/g, '').replace(/,0+$/, '');
  if (!/^\d+$/.test(cleaned)) {
    throw new Error(`invalid CLP amount: ${raw}`);
  }
  const n = Number(cleaned);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new Error(`unsafe CLP amount: ${raw}`);
  }
  return n;
}

function mapInscriptionStatus(raw: string): 'inscribed' | 'pending_notification' | 'revoked_by_court' {
  const norm = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase();
  if (norm === 'revoked_by_court' || norm.includes('revoc') || norm.includes('anul')) {
    return 'revoked_by_court';
  }
  if (norm === 'pending_notification' || norm.includes('pendiente')) {
    return 'pending_notification';
  }
  return 'inscribed';
}

function mapContractDocTypeToCore(docType: string): DocumentType {
  if (
    docType === 'dte_33' ||
    docType === 'dte_34' ||
    docType === 'dte_61' ||
    docType === 'dte_56' ||
    docType === 'dte_39' ||
    docType === 'other'
  ) {
    return docType;
  }
  if (docType === 'dte_43' || docType === 'dte_46') return 'other';
  return mapSiiDocType(docType);
}

/** SII TXT joins multiple emails in MAIL_* columns with `;`. */
function splitSiiTxtLine(line: string): string[] {
  const cells: string[] = [];
  for (const cell of line.split(';')) {
    if (cell.includes('@') && cells.at(-1)?.includes('@')) {
      cells[cells.length - 1] += `,${cell}`;
    } else {
      cells.push(cell.trim());
    }
  }
  return cells;
}

interface ParsedFormatOutput {
  readonly payloadDebtorRut: string | null;
  readonly payloadRole: RpetcQueryRole | null;
  readonly payloadPeriodFrom: string | null;
  readonly payloadPeriodTo: string | null;
  readonly payloadCutoffAt: string | null;
  readonly payloadFilters: string[];
  readonly attestedEmptyFromPayload: boolean;
  readonly records: UnifiedRpetcCessionRecord[];
  readonly reasons: RpetcValidationReason[];
  readonly warnings: string[];
}

const UNCONDITIONAL_TXT_QUERY_KEYS = new Set([
  'DATOS_CONSULTA',
  'RUT',
  'TIPO_CONSULTA',
  'DESDE_DDMMAAAA',
  'HASTA_DDMMAAAA',
]);

const UNCONDITIONAL_XML_QUERY_TAGS = new Set([
  'rutdeudor',
  'tipoconsulta',
  'desde',
  'hasta',
  'fechacorte',
]);

function parseDatosConsultaLine(line: string): {
  debtorRut: string | null;
  role: RpetcQueryRole | null;
  periodFrom: string | null;
  periodTo: string | null;
  filters: string[];
  valid: boolean;
} {
  const params = new Map<string, string>();
  const filters: string[] = [];
  for (const part of line.split(';')) {
    const trimmedPart = part.trim();
    if (!trimmedPart) continue;
    const eq = trimmedPart.indexOf('=');
    const k = (eq >= 0 ? trimmedPart.slice(0, eq) : trimmedPart).trim().toUpperCase();
    const v = (eq >= 0 ? trimmedPart.slice(eq + 1) : '').trim();
    if (!k) continue;
    params.set(k, v);
    if (
      !UNCONDITIONAL_TXT_QUERY_KEYS.has(k) &&
      v.length > 0 &&
      !/^null$/i.test(v) &&
      v !== '*'
    ) {
      filters.push(`${k}=${v}`);
    }
  }
  try {
    const rawRut = params.get('RUT') ?? '';
    const debtorRut = rawRut && isValidRut(rawRut) ? normalizeRut(rawRut) : null;
    const rawRole = (params.get('TIPO_CONSULTA') ?? '').toUpperCase();
    const parsedRole = RpetcQueryRoleSchema.safeParse(rawRole);
    const periodFrom = params.has('DESDE_DDMMAAAA')
      ? parseExplicitCalendarDay(params.get('DESDE_DDMMAAAA') ?? '')
      : null;
    const periodTo = params.has('HASTA_DDMMAAAA')
      ? parseExplicitCalendarDay(params.get('HASTA_DDMMAAAA') ?? '')
      : null;
    const valid = Boolean(debtorRut && parsedRole.success && periodFrom && periodTo);
    return {
      debtorRut,
      role: parsedRole.success ? parsedRole.data : null,
      periodFrom,
      periodTo,
      filters,
      valid,
    };
  } catch {
    return {
      debtorRut: null,
      role: null,
      periodFrom: null,
      periodTo: null,
      filters,
      valid: false,
    };
  }
}

function parseTxtPayload(
  text: string,
  expectedDebtorRut: string,
  limits: Required<RpetcIngestionLimits>,
): ParsedFormatOutput {
  const reasons: RpetcValidationReason[] = [];
  const warnings: string[] = [];
  const records: UnifiedRpetcCessionRecord[] = [];

  const rawLines = text.split(/\r?\n/);
  // Trim trailing single empty line from final CRLF/LF without dropping interior blank lines
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }
  const lines = rawLines.map((l) => l.trim()).filter((l) => l.length > 0);

  if (lines.length > limits.maxLineCount) {
    reasons.push('LINE_LIMIT_EXCEEDED');
    return {
      payloadDebtorRut: null,
      payloadRole: null,
      payloadPeriodFrom: null,
      payloadPeriodTo: null,
      payloadCutoffAt: null,
      payloadFilters: [],
      attestedEmptyFromPayload: false,
      records: [],
      reasons,
      warnings: [`TXT line count ${lines.length} exceeds limit ${limits.maxLineCount}`],
    };
  }

  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i]!.length > limits.maxLineLengthChars) {
      reasons.push('LINE_TOO_LONG');
      return {
        payloadDebtorRut: null,
        payloadRole: null,
        payloadPeriodFrom: null,
        payloadPeriodTo: null,
        payloadCutoffAt: null,
        payloadFilters: [],
        attestedEmptyFromPayload: false,
        records: [],
        reasons,
        warnings: [`TXT line ${i + 1} length exceeds limit ${limits.maxLineLengthChars}`],
      };
    }
  }

  const hasQueryLine = /^DATOS_CONSULTA\s*;/i.test(lines[0] ?? '');
  if (!hasQueryLine) {
    reasons.push('MISSING_QUERY_METADATA', 'INFERRED_COVERAGE_FORBIDDEN');
  }
  const parsedQuery = hasQueryLine
    ? parseDatosConsultaLine(lines[0]!)
    : {
        debtorRut: null,
        role: null,
        periodFrom: null,
        periodTo: null,
        filters: [] as string[],
        valid: false,
      };
  if (hasQueryLine && !parsedQuery.valid) {
    reasons.push('MISSING_QUERY_METADATA');
    warnings.push('DATOS_CONSULTA header is malformed or missing RUT/TIPO_CONSULTA/period');
  }

  const dataSection = hasQueryLine ? lines.slice(1) : lines;
  if (dataSection.length === 0) {
    reasons.push('MALFORMED_HEADER');
    return {
      payloadDebtorRut: parsedQuery.debtorRut,
      payloadRole: parsedQuery.role,
      payloadPeriodFrom: parsedQuery.periodFrom,
      payloadPeriodTo: parsedQuery.periodTo,
      payloadCutoffAt: null,
      payloadFilters: parsedQuery.filters,
      attestedEmptyFromPayload: false,
      records: [],
      reasons,
      warnings: ['Missing TXT column header row'],
    };
  }

  const headerLine = dataSection[0]!;
  if (!headerLine.includes(';')) {
    reasons.push('MALFORMED_HEADER');
    return {
      payloadDebtorRut: parsedQuery.debtorRut,
      payloadRole: parsedQuery.role,
      payloadPeriodFrom: parsedQuery.periodFrom,
      payloadPeriodTo: parsedQuery.periodTo,
      payloadCutoffAt: null,
      payloadFilters: parsedQuery.filters,
      attestedEmptyFromPayload: false,
      records: [],
      reasons,
      warnings: ['Expected semicolon-delimited SII TXT header'],
    };
  }

  const headers = headerLine.split(';').map(normalizeHeader);
  const isOfficialSiiTxtLayout =
    headers.includes('vendedor') &&
    headers.includes('estado_cesion') &&
    headers.includes('deudor') &&
    headers.includes('folio_doc') &&
    headers.includes('cesionario');
  const findCol = (aliases: readonly string[], exclude: readonly number[] = []): number => {
    const exact = headers.findIndex(
      (h, idx) => !exclude.includes(idx) && aliases.some((a) => h === a),
    );
    if (exact >= 0) return exact;
    return headers.findIndex(
      (h, idx) => !exclude.includes(idx) && aliases.some((a) => h.includes(a)),
    );
  };

  const colIssuer = findCol(['vendedor', 'rut_emisor', 'emisor']);
  const colDebtor = findCol(['deudor', 'rut_deudor']);
  const colDocType = findCol(['tipo_doc', 'tipo_dte', 'tipo_documento']);
  const colFolio = findCol(['folio_doc', 'folio']);
  const colIssuedOn = findCol(['fch_emis_dte', 'fch_emis', 'fecha_emision']);
  const colAmount = findCol(['mnt_total', 'monto_total', 'mnt_cesion', 'monto']);
  const colCedent = findCol(['cedente', 'rut_cedente']);
  const colCessRut = findCol(['cesionario', 'rut_cesionario']);
  const colCessName = findCol(
    ['rz_cesionario', 'razon_social_cesionario', 'nombre_cesionario'],
    [colCessRut],
  );
  const colCessionDate = findCol(['fch_cesion', 'fecha_cesion']);
  const colInscribedDate = findCol([
    'fch_inscripcion',
    'fecha_inscripcion',
    'fch_anotacion',
    'fecha_anotacion',
  ]);
  const colState = findCol(['estado_cesion', 'estado']);

  if (
    colIssuer < 0 ||
    colDocType < 0 ||
    colFolio < 0 ||
    colCessRut < 0 ||
    colCessName < 0 ||
    colCessionDate < 0
  ) {
    reasons.push('MALFORMED_HEADER');
    return {
      payloadDebtorRut: parsedQuery.debtorRut,
      payloadRole: parsedQuery.role,
      payloadPeriodFrom: parsedQuery.periodFrom,
      payloadPeriodTo: parsedQuery.periodTo,
      payloadCutoffAt: null,
      payloadFilters: parsedQuery.filters,
      attestedEmptyFromPayload: false,
      records: [],
      reasons,
      warnings: [`Missing required TXT columns. Headers found: ${headers.join(', ')}`],
    };
  }

  if (!isOfficialSiiTxtLayout) {
    reasons.push('UNCONFIRMED_TXT_LAYOUT');
    warnings.push(
      'RPETC_UNCONFIRMED_LAYOUT: non-official TXT column layout cannot prove company-wide absence of cessions',
    );
  }

  const rowCount = dataSection.length - 1;
  if (rowCount > limits.maxRecordCount) {
    reasons.push('RECORD_LIMIT_EXCEEDED');
    return {
      payloadDebtorRut: parsedQuery.debtorRut,
      payloadRole: parsedQuery.role,
      payloadPeriodFrom: parsedQuery.periodFrom,
      payloadPeriodTo: parsedQuery.periodTo,
      payloadCutoffAt: null,
      payloadFilters: parsedQuery.filters,
      attestedEmptyFromPayload: false,
      records: [],
      reasons,
      warnings: [`TXT record count ${rowCount} exceeds limit ${limits.maxRecordCount}`],
    };
  }

  if (rowCount === 0) {
    return {
      payloadDebtorRut: parsedQuery.debtorRut,
      payloadRole: parsedQuery.role,
      payloadPeriodFrom: parsedQuery.periodFrom,
      payloadPeriodTo: parsedQuery.periodTo,
      payloadCutoffAt: null,
      payloadFilters: parsedQuery.filters,
      attestedEmptyFromPayload: parsedQuery.valid && isOfficialSiiTxtLayout,
      records: [],
      reasons,
      warnings,
    };
  }

  for (let i = 1; i < dataSection.length; i += 1) {
    const rawLine = dataSection[i]!;
    const cells = splitSiiTxtLine(rawLine);
    if (cells.length !== headers.length) {
      reasons.push('TRUNCATED_ROW_OR_COLUMN_MISMATCH');
      warnings.push(
        `Row ${i + 1}: expected ${headers.length} columns, found ${cells.length}`,
      );
      continue;
    }

    try {
      const rawIssuer = cells[colIssuer] ?? '';
      if (!isValidRut(rawIssuer)) throw new Error(`invalid issuer RUT: ${rawIssuer}`);
      const issuerRut = normalizeRut(rawIssuer);

      const rawRowDebtor = colDebtor >= 0 ? (cells[colDebtor] ?? '') : '';
      let rowDebtorRut = parsedQuery.debtorRut ?? expectedDebtorRut;
      if (rawRowDebtor) {
        if (!isValidRut(rawRowDebtor)) throw new Error(`invalid debtor RUT: ${rawRowDebtor}`);
        rowDebtorRut = normalizeRut(rawRowDebtor);
      }

      if (rowDebtorRut !== expectedDebtorRut) {
        reasons.push('CROSS_ENTITY_MIX_REJECTED');
        warnings.push(`Row ${i + 1}: debtor RUT ${rowDebtorRut} does not match ${expectedDebtorRut}`);
        continue;
      }

      const rawCessRut = cells[colCessRut] ?? '';
      if (!isValidRut(rawCessRut)) throw new Error(`invalid cessionaire RUT: ${rawCessRut}`);
      const cessionaireRut = normalizeRut(rawCessRut);

      const rawCedent = colCedent >= 0 && cells[colCedent] ? cells[colCedent]! : rawIssuer;
      if (!isValidRut(rawCedent)) throw new Error(`invalid cedent RUT: ${rawCedent}`);
      const cedentRut = normalizeRut(rawCedent);

      const cessionaireName = (cells[colCessName] ?? '').trim();
      if (!cessionaireName) throw new Error('empty cessionaireName');

      const folio = canonicalizeFolio(cells[colFolio] ?? '');
      if (!folio) throw new Error('empty folio');

      const documentType = mapSiiDocType(cells[colDocType] ?? '');
      const amountClp = colAmount >= 0 && cells[colAmount] ? parseClpAmount(cells[colAmount]!) : 0;
      const cessionExecutedAt = parseExplicitTimestampUtc(cells[colCessionDate] ?? '');
      let dteIssuedOn: string;
      if (colIssuedOn >= 0) {
        if (!cells[colIssuedOn]) throw new Error('empty dteIssuedOn');
        dteIssuedOn = parseExplicitCalendarDay(cells[colIssuedOn]!);
      } else {
        dteIssuedOn = cessionExecutedAt.slice(0, 10);
      }

      let inscribedAt: string | null = null;
      let inscribedAtExplicit = false;
      if (colInscribedDate >= 0 && (cells[colInscribedDate] ?? '').trim().length > 0) {
        inscribedAt = parseExplicitTimestampUtc(cells[colInscribedDate]!);
        inscribedAtExplicit = true;
      }

      const issuedStartMs = Date.parse(`${dteIssuedOn}T00:00:00.000Z`);
      const cessionMs = Date.parse(cessionExecutedAt);
      if (cessionMs < issuedStartMs) {
        throw new Error('cessionExecutedAt precedes dteIssuedOn');
      }
      if (inscribedAt !== null && Date.parse(inscribedAt) < cessionMs) {
        throw new Error('inscribedAt precedes cessionExecutedAt');
      }

      const inscriptionStatus =
        colState >= 0 && cells[colState]
          ? mapInscriptionStatus(cells[colState]!)
          : 'inscribed';

      records.push({
        issuerRut,
        debtorRut: rowDebtorRut,
        documentType,
        folio,
        amountClp,
        cedentRut,
        cessionaireRut,
        cessionaireName,
        dteIssuedOn,
        cessionExecutedAt,
        inscribedAt,
        inscribedAtExplicit,
        inscriptionStatus,
        rawHash: crypto.createHash('sha256').update(rawLine, 'utf8').digest('hex'),
      });
    } catch (err) {
      reasons.push('PARTIAL_ROW_ERRORS');
      warnings.push(`Row ${i + 1}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    payloadDebtorRut: parsedQuery.debtorRut,
    payloadRole: parsedQuery.role,
    payloadPeriodFrom: parsedQuery.periodFrom,
    payloadPeriodTo: parsedQuery.periodTo,
    payloadCutoffAt: null,
    payloadFilters: parsedQuery.filters,
    attestedEmptyFromPayload: false,
    records,
    reasons,
    warnings,
  };
}

function parseJsonPayload(
  text: string,
  expectedDebtorRut: string,
  limits: Required<RpetcIngestionLimits>,
): ParsedFormatOutput {
  const reasons: RpetcValidationReason[] = [];
  const warnings: string[] = [];

  let rawObj: unknown;
  try {
    rawObj = JSON.parse(text);
  } catch (err) {
    return {
      payloadDebtorRut: null,
      payloadRole: null,
      payloadPeriodFrom: null,
      payloadPeriodTo: null,
      payloadCutoffAt: null,
      payloadFilters: [],
      attestedEmptyFromPayload: false,
      records: [],
      reasons: ['TRUNCATED_JSON_PAYLOAD'],
      warnings: [`Invalid JSON payload: ${err instanceof Error ? err.message : String(err)}`],
    };
  }

  if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) {
    return {
      payloadDebtorRut: null,
      payloadRole: null,
      payloadPeriodFrom: null,
      payloadPeriodTo: null,
      payloadCutoffAt: null,
      payloadFilters: [],
      attestedEmptyFromPayload: false,
      records: [],
      reasons: ['MALFORMED_HEADER'],
      warnings: ['JSON payload root must be an object'],
    };
  }

  const obj = rawObj as Record<string, unknown>;
  const safePeriodFrom = IsoCalendarDateSchema.safeParse(obj.periodFrom);
  const safePeriodTo = IsoCalendarDateSchema.safeParse(obj.periodTo);
  const safeCutoffAt = IsoUtcTimestampSchema.safeParse(obj.reportCutoffAt);
  const validPeriodFrom = safePeriodFrom.success ? safePeriodFrom.data : null;
  const validPeriodTo = safePeriodTo.success ? safePeriodTo.data : null;
  const validCutoffAt = safeCutoffAt.success ? safeCutoffAt.data : null;

  const payloadFilters: string[] = [];
  if (obj.filters && typeof obj.filters === 'object' && !Array.isArray(obj.filters)) {
    for (const [k, v] of Object.entries(obj.filters as Record<string, unknown>)) {
      if (v !== null && v !== undefined && String(v).trim().length > 0) {
        payloadFilters.push(`${k}=${String(v).trim()}`);
      }
    }
  }

  const rawRecords = Array.isArray(obj.records) ? obj.records : null;
  if (rawRecords && rawRecords.length > limits.maxRecordCount) {
    return {
      payloadDebtorRut: typeof obj.debtorRut === 'string' && isValidRut(obj.debtorRut) ? normalizeRut(obj.debtorRut) : null,
      payloadRole: 'DEUDOR',
      payloadPeriodFrom: validPeriodFrom,
      payloadPeriodTo: validPeriodTo,
      payloadCutoffAt: validCutoffAt,
      payloadFilters,
      attestedEmptyFromPayload: false,
      records: [],
      reasons: ['RECORD_LIMIT_EXCEEDED'],
      warnings: [`JSON record count ${rawRecords.length} exceeds limit ${limits.maxRecordCount}`],
    };
  }

  // Check cross-entity RUT before strict schema rejection so exact reason surfaces
  if (typeof obj.debtorRut === 'string' && isValidRut(obj.debtorRut)) {
    const normDebtor = normalizeRut(obj.debtorRut);
    if (normDebtor !== expectedDebtorRut) {
      return {
        payloadDebtorRut: normDebtor,
        payloadRole: 'DEUDOR',
        payloadPeriodFrom: validPeriodFrom,
        payloadPeriodTo: validPeriodTo,
        payloadCutoffAt: validCutoffAt,
        payloadFilters,
        attestedEmptyFromPayload: false,
        records: [],
        reasons: ['CROSS_ENTITY_MIX_REJECTED'],
        warnings: [`JSON debtorRut ${normDebtor} does not match expected ${expectedDebtorRut}`],
      };
    }
  }
  if (rawRecords) {
    for (let i = 0; i < rawRecords.length; i += 1) {
      const r = rawRecords[i];
      if (r && typeof r === 'object' && typeof (r as Record<string, unknown>).debtorRut === 'string') {
        const rawR = (r as Record<string, unknown>).debtorRut as string;
        if (isValidRut(rawR) && normalizeRut(rawR) !== expectedDebtorRut) {
          return {
            payloadDebtorRut: expectedDebtorRut,
            payloadRole: 'DEUDOR',
            payloadPeriodFrom: validPeriodFrom,
            payloadPeriodTo: validPeriodTo,
            payloadCutoffAt: validCutoffAt,
            payloadFilters,
            attestedEmptyFromPayload: false,
            records: [],
            reasons: ['CROSS_ENTITY_MIX_REJECTED'],
            warnings: [`JSON record[${i}] debtorRut ${normalizeRut(rawR)} does not match ${expectedDebtorRut}`],
          };
        }
      }
    }
  }

  // Strip optional `filters` / `role` envelope extensions only when inspecting the strict v1 contract body
  const declaredRole =
    typeof obj.role === 'string'
      ? RpetcQueryRoleSchema.safeParse(obj.role.toUpperCase())
      : ({ success: true, data: 'DEUDOR' as const } as const);
  const candidateBody = { ...obj };
  delete candidateBody.filters;
  delete candidateBody.role;

  const toUnifiedJsonRecord = (rec: RpetcDebtorCessionRecord): UnifiedRpetcCessionRecord => ({
    issuerRut: rec.issuerRut,
    debtorRut: rec.debtorRut,
    documentType: mapContractDocTypeToCore(rec.documentType),
    folio: rec.folio,
    amountClp: rec.amountClp,
    cedentRut: rec.cedentRut,
    cessionaireRut: rec.cessionaireRut,
    cessionaireName: rec.cessionaireName,
    dteIssuedOn: rec.dteIssuedOn,
    cessionExecutedAt: rec.cessionExecutedAt,
    inscribedAt: rec.inscribedAt,
    inscribedAtExplicit: true,
    inscriptionStatus: rec.inscriptionStatus,
    rawHash: crypto.createHash('sha256').update(JSON.stringify(rec), 'utf8').digest('hex'),
  });

  const parsed = RpetcDownloadReportResponseSchema.safeParse(candidateBody);
  if (!parsed.success) {
    // Retain independently valid positive debtor cessions even when the whole report fails
    // schema validation (e.g. an unrelated row has an invalid field), keeping coverage partial.
    const salvagedRecords: UnifiedRpetcCessionRecord[] = [];
    if (rawRecords && declaredRole.success && declaredRole.data === 'DEUDOR') {
      for (const rawRow of rawRecords) {
        const parsedRow = RpetcDebtorCessionRecordSchema.safeParse(rawRow);
        if (parsedRow.success && parsedRow.data.debtorRut === expectedDebtorRut) {
          salvagedRecords.push(toUnifiedJsonRecord(parsedRow.data));
        }
      }
    }
    return {
      payloadDebtorRut:
        typeof obj.debtorRut === 'string' && isValidRut(obj.debtorRut)
          ? normalizeRut(obj.debtorRut)
          : null,
      payloadRole: declaredRole.success ? declaredRole.data : null,
      payloadPeriodFrom: validPeriodFrom,
      payloadPeriodTo: validPeriodTo,
      payloadCutoffAt: validCutoffAt,
      payloadFilters,
      attestedEmptyFromPayload: false,
      records: salvagedRecords,
      reasons: ['PARTIAL_ROW_ERRORS'],
      warnings: parsed.error.issues.map((iss) => `${iss.path.join('.') || 'root'}: ${iss.message}`),
    };
  }

  const report = parsed.data;
  const expectedRecordsDigest = computeRecordsSha256(report.records);
  if (report.payloadSha256 !== expectedRecordsDigest) {
    reasons.push('SHA256_MISMATCH');
    warnings.push('JSON report payloadSha256 does not match canonical records digest');
  }

  const records: UnifiedRpetcCessionRecord[] = report.records.map(toUnifiedJsonRecord);

  return {
    payloadDebtorRut: report.debtorRut,
    payloadRole: declaredRole.success ? declaredRole.data : null,
    payloadPeriodFrom: report.periodFrom,
    payloadPeriodTo: report.periodTo,
    payloadCutoffAt: report.reportCutoffAt,
    payloadFilters,
    attestedEmptyFromPayload: records.length === 0 && reasons.length === 0,
    records,
    reasons,
    warnings,
  };
}

function decodeXmlEntities(raw: string): string {
  return raw.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (full, entity: string) => {
    switch (entity) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      default: {
        const isHex = entity.startsWith('#x');
        const codePoint = Number.parseInt(entity.slice(isHex ? 2 : 1), isHex ? 16 : 10);
        if (
          !Number.isInteger(codePoint) ||
          codePoint < 0x09 ||
          codePoint > 0x10ffff ||
          (codePoint >= 0xd800 && codePoint <= 0xdfff)
        ) {
          return full;
        }
        return String.fromCodePoint(codePoint);
      }
    }
  });
}

function extractXmlBlock(block: string, tag: string): string | null {
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i');
  const m = re.exec(block);
  return m?.[1]?.trim() ?? null;
}

function extractXmlTag(block: string, tag: string): string | null {
  const raw = extractXmlBlock(block, tag);
  return raw === null ? null : decodeXmlEntities(raw).trim();
}

function validateXmlWellFormedness(
  xml: string,
):
  | { readonly ok: true; readonly rootTag: string; readonly sanitizedXml: string }
  | { readonly ok: false; readonly error: string } {
  let i = 0;
  const n = xml.length;
  const stack: string[] = [];
  const sanitizedParts: string[] = [];
  let rootTag: string | null = null;
  let rootClosed = false;
  let datosConsultaCount = 0;
  let cesionesCount = 0;

  const skipWhitespace = () => {
    while (i < n && /\s/.test(xml[i]!)) i += 1;
  };

  skipWhitespace();
  if (xml.startsWith('<?', i)) {
    const endDecl = xml.indexOf('?>', i + 2);
    if (endDecl < 0) return { ok: false, error: 'unclosed XML declaration' };
    i = endDecl + 2;
  }

  while (i < n) {
    if (xml[i] === '<') {
      if (xml.startsWith('<!--', i)) {
        const endComment = xml.indexOf('-->', i + 4);
        if (endComment < 0) return { ok: false, error: 'unclosed XML comment' };
        if (xml.slice(i + 4, endComment).includes('--')) {
          return { ok: false, error: 'invalid -- inside XML comment' };
        }
        i = endComment + 3;
        continue;
      }
      if (xml.startsWith('<![CDATA[', i)) {
        if (stack.length === 0) return { ok: false, error: 'CDATA outside root element' };
        const endCdata = xml.indexOf(']]>', i + 9);
        if (endCdata < 0) return { ok: false, error: 'unclosed CDATA section' };
        const cdataText = xml.slice(i + 9, endCdata);
        if (
          (stack[stack.length - 1] === 'RpetcDeudorReporte' ||
            stack[stack.length - 1] === 'Cesiones') &&
          cdataText.trim().length > 0
        ) {
          return {
            ok: false,
            error: `unexpected non-whitespace CDATA inside <${stack[stack.length - 1]}>`,
          };
        }
        sanitizedParts.push(escapeXml(cdataText));
        i = endCdata + 3;
        continue;
      }
      if (xml.startsWith('<?', i)) {
        const endPi = xml.indexOf('?>', i + 2);
        if (endPi < 0) return { ok: false, error: 'unclosed processing instruction' };
        i = endPi + 2;
        continue;
      }
      if (xml.startsWith('<!', i)) {
        return { ok: false, error: 'DOCTYPE or entity declarations are not allowed' };
      }

      if (xml[i + 1] === '/') {
        const closeEnd = xml.indexOf('>', i + 2);
        if (closeEnd < 0) return { ok: false, error: 'unclosed closing tag' };
        const closeName = xml.slice(i + 2, closeEnd).trim();
        if (!/^[A-Za-z_][A-Za-z0-9_.:-]*$/.test(closeName)) {
          return { ok: false, error: `invalid closing tag name: ${closeName}` };
        }
        const expected = stack.pop();
        if (expected !== closeName) {
          return {
            ok: false,
            error: `mismatched closing tag </${closeName}> (expected </${expected ?? 'none'}>)`,
          };
        }
        if (stack.length === 0) rootClosed = true;
        sanitizedParts.push(`</${closeName}>`);
        i = closeEnd + 1;
        continue;
      }

      if (rootClosed) {
        return { ok: false, error: 'unexpected second root element' };
      }
      const tagStart = i;
      i += 1;
      const nameStart = i;
      while (i < n && /[A-Za-z0-9_.:-]/.test(xml[i]!)) i += 1;
      const tagName = xml.slice(nameStart, i);
      if (!/^[A-Za-z_][A-Za-z0-9_.:-]*$/.test(tagName)) {
        return { ok: false, error: `invalid opening tag name at offset ${nameStart}` };
      }

      let selfClosing = false;
      let tagTerminated = false;
      while (i < n) {
        skipWhitespace();
        if (xml[i] === '>') {
          tagTerminated = true;
          i += 1;
          break;
        }
        if (xml[i] === '/' && xml[i + 1] === '>') {
          selfClosing = true;
          tagTerminated = true;
          i += 2;
          break;
        }
        const attrStart = i;
        while (i < n && /[A-Za-z0-9_.:-]/.test(xml[i]!)) i += 1;
        if (i === attrStart) return { ok: false, error: `malformed attribute in <${tagName}>` };
        skipWhitespace();
        if (xml[i] !== '=') return { ok: false, error: `expected = in attribute of <${tagName}>` };
        i += 1;
        skipWhitespace();
        const quote = xml[i];
        if (quote !== '"' && quote !== "'") {
          return { ok: false, error: `unquoted attribute in <${tagName}>` };
        }
        i += 1;
        while (i < n && xml[i] !== quote) {
          if (xml[i] === '<') return { ok: false, error: `unescaped < in attribute of <${tagName}>` };
          i += 1;
        }
        if (i >= n) return { ok: false, error: `unclosed attribute quote in <${tagName}>` };
        i += 1;
      }
      if (!tagTerminated) {
        return { ok: false, error: `unclosed opening tag <${tagName}>` };
      }

      if (rootTag === null) {
        if (tagName !== 'RpetcDeudorReporte' && tagName !== 'Cesiones') {
          return { ok: false, error: `unrecognized root element <${tagName}>` };
        }
        rootTag = tagName;
      } else if (stack.length === 1 && stack[0] === 'RpetcDeudorReporte') {
        if (tagName === 'DatosConsulta') datosConsultaCount += 1;
        else if (tagName === 'Cesiones') cesionesCount += 1;
        else {
          return { ok: false, error: `unexpected child <${tagName}> inside <RpetcDeudorReporte>` };
        }
      } else if (stack[stack.length - 1] === 'Cesiones') {
        if (tagName !== 'Cesion' && !(rootTag === 'Cesiones' && tagName === 'DatosConsulta')) {
          return { ok: false, error: `unexpected child <${tagName}> inside <Cesiones>` };
        }
        if (rootTag === 'Cesiones' && tagName === 'DatosConsulta') datosConsultaCount += 1;
      }

      sanitizedParts.push(xml.slice(tagStart, i));
      if (!selfClosing) {
        stack.push(tagName);
      } else if (stack.length === 0) {
        rootClosed = true;
      }
      continue;
    }

    const textStart = i;
    while (i < n && xml[i] !== '<') {
      i += 1;
    }
    const textChunk = xml.slice(textStart, i);
    if (textChunk.includes(']]>')) {
      return { ok: false, error: 'forbidden ]]> sequence in XML text' };
    }
    if ((stack.length === 0 || rootClosed) && textChunk.trim().length > 0) {
      return { ok: false, error: 'unexpected text outside root element' };
    }
    if (
      (stack[stack.length - 1] === 'RpetcDeudorReporte' || stack[stack.length - 1] === 'Cesiones') &&
      textChunk.trim().length > 0
    ) {
      return {
        ok: false,
        error: `unexpected non-whitespace text inside <${stack[stack.length - 1]}>`,
      };
    }
    sanitizedParts.push(textChunk);
  }

  if (!rootTag || !rootClosed || stack.length > 0) {
    return {
      ok: false,
      error: `unclosed XML element(s): ${stack.join(', ') || 'missing root'}`,
    };
  }
  if (rootTag === 'RpetcDeudorReporte' && (datosConsultaCount !== 1 || cesionesCount !== 1)) {
    return {
      ok: false,
      error: 'RpetcDeudorReporte requires exactly one <DatosConsulta> and one <Cesiones> element',
    };
  }
  if (rootTag === 'Cesiones' && datosConsultaCount > 1) {
    return {
      ok: false,
      error: 'Cesiones cannot contain multiple <DatosConsulta> elements',
    };
  }
  return { ok: true, rootTag, sanitizedXml: sanitizedParts.join('') };
}

function parseXmlPayload(
  text: string,
  expectedDebtorRut: string,
  limits: Required<RpetcIngestionLimits>,
): ParsedFormatOutput {
  const reasons: RpetcValidationReason[] = [];
  const warnings: string[] = [];
  const records: UnifiedRpetcCessionRecord[] = [];

  const structureCheck = validateXmlWellFormedness(text);
  if (!structureCheck.ok) {
    const isUnrecognizedRoot = structureCheck.error.startsWith('unrecognized root element');
    return {
      payloadDebtorRut: null,
      payloadRole: null,
      payloadPeriodFrom: null,
      payloadPeriodTo: null,
      payloadCutoffAt: null,
      payloadFilters: [],
      attestedEmptyFromPayload: false,
      records: [],
      reasons: [isUnrecognizedRoot ? 'MALFORMED_HEADER' : 'TRUNCATED_XML_PAYLOAD'],
      warnings: [`Malformed or truncated XML payload: ${structureCheck.error}`],
    };
  }

  const xmlText = structureCheck.sanitizedXml;
  const queryBlock = extractXmlBlock(xmlText, 'DatosConsulta');
  let payloadDebtorRut: string | null = null;
  let payloadRole: RpetcQueryRole | null = null;
  let payloadPeriodFrom: string | null = null;
  let payloadPeriodTo: string | null = null;
  let payloadCutoffAt: string | null = null;
  const payloadFilters: string[] = [];
  let queryValid = false;

  if (!queryBlock) {
    reasons.push('MISSING_QUERY_METADATA', 'INFERRED_COVERAGE_FORBIDDEN');
  } else {
    try {
      const rawRut = extractXmlTag(queryBlock, 'RutDeudor') ?? '';
      payloadDebtorRut = rawRut && isValidRut(rawRut) ? normalizeRut(rawRut) : null;
      const rawRole = (extractXmlTag(queryBlock, 'TipoConsulta') ?? '').toUpperCase();
      const parsedRole = RpetcQueryRoleSchema.safeParse(rawRole);
      payloadRole = parsedRole.success ? parsedRole.data : null;
      const rawFrom = extractXmlTag(queryBlock, 'Desde');
      const rawTo = extractXmlTag(queryBlock, 'Hasta');
      payloadPeriodFrom = rawFrom ? parseExplicitCalendarDay(rawFrom) : null;
      payloadPeriodTo = rawTo ? parseExplicitCalendarDay(rawTo) : null;
      const rawCutoff = extractXmlTag(queryBlock, 'FechaCorte');
      payloadCutoffAt = rawCutoff ? parseExplicitTimestampUtc(rawCutoff) : null;

      for (const match of queryBlock.matchAll(/<([A-Za-z0-9_:-]+)(?:\s[^>]*)?>([\s\S]*?)<\/\1>/g)) {
        const tagName = match[1]!;
        const tagValue = decodeXmlEntities(match[2] ?? '').trim();
        if (
          !UNCONDITIONAL_XML_QUERY_TAGS.has(tagName.toLowerCase()) &&
          tagValue.length > 0 &&
          !/^null$/i.test(tagValue) &&
          tagValue !== '*'
        ) {
          payloadFilters.push(`${tagName}=${tagValue}`);
        }
      }
      queryValid = Boolean(payloadDebtorRut && payloadRole && payloadPeriodFrom && payloadPeriodTo);
      if (!queryValid) reasons.push('MISSING_QUERY_METADATA');
    } catch (err) {
      reasons.push('MISSING_QUERY_METADATA');
      warnings.push(`Malformed <DatosConsulta>: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const openCesionCount = (xmlText.match(/<Cesion\b/gi) ?? []).length;
  const blocks = xmlText.match(/<Cesion\b[\s\S]*?<\/Cesion>/gi) ?? [];
  if (openCesionCount !== blocks.length) {
    reasons.push('TRUNCATED_XML_PAYLOAD');
    warnings.push(
      `XML truncated inside <Cesion>: found ${openCesionCount} opening tags vs ${blocks.length} closing tags`,
    );
  }

  if (blocks.length > limits.maxRecordCount) {
    reasons.push('RECORD_LIMIT_EXCEEDED');
    return {
      payloadDebtorRut,
      payloadRole,
      payloadPeriodFrom,
      payloadPeriodTo,
      payloadCutoffAt,
      payloadFilters,
      attestedEmptyFromPayload: false,
      records: [],
      reasons,
      warnings: [`XML record count ${blocks.length} exceeds limit ${limits.maxRecordCount}`],
    };
  }

  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    try {
      const idDte = extractXmlBlock(block, 'IdDTE') ?? block;
      const cesionario = extractXmlBlock(block, 'Cesionario') ?? block;

      const rawIssuer = extractXmlTag(idDte, 'RUTEmisor') ?? '';
      if (!isValidRut(rawIssuer)) throw new Error(`invalid RUTEmisor: ${rawIssuer}`);
      const issuerRut = normalizeRut(rawIssuer);

      const rawDebtor = extractXmlTag(block, 'RUTDeudor') ?? payloadDebtorRut ?? '';
      if (!isValidRut(rawDebtor)) throw new Error(`invalid RUTDeudor: ${rawDebtor}`);
      const debtorRut = normalizeRut(rawDebtor);
      if (debtorRut !== expectedDebtorRut) {
        reasons.push('CROSS_ENTITY_MIX_REJECTED');
        warnings.push(`XML Cesion #${i + 1}: RUTDeudor ${debtorRut} does not match ${expectedDebtorRut}`);
        continue;
      }

      const rawCedent = extractXmlTag(block, 'RUTCedente') ?? rawIssuer;
      if (!isValidRut(rawCedent)) throw new Error(`invalid RUTCedente: ${rawCedent}`);
      const cedentRut = normalizeRut(rawCedent);

      const rawCessRut = extractXmlTag(cesionario, 'RUT') ?? '';
      if (!isValidRut(rawCessRut)) throw new Error(`invalid Cesionario RUT: ${rawCessRut}`);
      const cessionaireRut = normalizeRut(rawCessRut);

      const cessionaireName = (extractXmlTag(cesionario, 'RazonSocial') ?? '').trim();
      if (!cessionaireName) throw new Error('empty RazonSocial');

      const documentType = mapSiiDocType(extractXmlTag(idDte, 'TipoDTE') ?? '');
      const folio = canonicalizeFolio(extractXmlTag(idDte, 'Folio') ?? '');
      if (!folio) throw new Error('empty Folio');

      const rawAmount = extractXmlTag(idDte, 'MntTotal') ?? '0';
      const amountClp = parseClpAmount(rawAmount);

      const rawCessionDate = extractXmlTag(block, 'FchCesion') ?? '';
      const cessionExecutedAt = parseExplicitTimestampUtc(rawCessionDate);
      const rawIssued = extractXmlTag(idDte, 'FchEmis');
      const dteIssuedOn = rawIssued ? parseExplicitCalendarDay(rawIssued) : cessionExecutedAt.slice(0, 10);

      const rawInscribed =
        extractXmlTag(block, 'FchInscripcion') ?? extractXmlTag(block, 'FchAnotacion');
      const inscribedAt = rawInscribed ? parseExplicitTimestampUtc(rawInscribed) : null;
      const inscribedAtExplicit = inscribedAt !== null;

      const issuedStartMs = Date.parse(`${dteIssuedOn}T00:00:00.000Z`);
      const cessionMs = Date.parse(cessionExecutedAt);
      if (cessionMs < issuedStartMs) throw new Error('FchCesion precedes FchEmis');
      if (inscribedAt !== null && Date.parse(inscribedAt) < cessionMs) {
        throw new Error('FchInscripcion precedes FchCesion');
      }

      const rawState = extractXmlTag(block, 'EstadoCesion') ?? 'inscribed';
      const inscriptionStatus = mapInscriptionStatus(rawState);

      records.push({
        issuerRut,
        debtorRut,
        documentType,
        folio,
        amountClp,
        cedentRut,
        cessionaireRut,
        cessionaireName,
        dteIssuedOn,
        cessionExecutedAt,
        inscribedAt,
        inscribedAtExplicit,
        inscriptionStatus,
        rawHash: crypto.createHash('sha256').update(block, 'utf8').digest('hex'),
      });
    } catch (err) {
      reasons.push('PARTIAL_ROW_ERRORS');
      warnings.push(`XML Cesion #${i + 1}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    payloadDebtorRut,
    payloadRole,
    payloadPeriodFrom,
    payloadPeriodTo,
    payloadCutoffAt,
    payloadFilters,
    attestedEmptyFromPayload: queryValid && blocks.length === 0 && reasons.length === 0,
    records,
    reasons,
    warnings,
  };
}

function dedupeReasons(list: readonly RpetcValidationReason[]): RpetcValidationReason[] {
  return [...new Set(list)];
}

/**
 * Validates transport limits, metadata, compression, format policy, role/filter rules,
 * cross-entity boundaries, and temporal order BEFORE normalizing an RPETC download
 * from either the portal file channel or the RPETC API channel.
 *
 * Fail-closed: NEVER promotes inferred, truncated, unverified-empty, filtered, or
 * unapproved-format downloads to `complete`.
 */
export function validateAndNormalizeRpetcDownload(
  input: RpetcRawDownloadInput,
  options: NormalizeRpetcDownloadOptions = {},
): NormalizedRpetcSegment {
  const formatPolicy = options.formatPolicy ?? DEFAULT_RPETC_FORMAT_POLICY;
  const enforceCorroboratedFormat = options.enforceCorroboratedFormat ?? true;
  const limits: Required<RpetcIngestionLimits> = {
    maxPayloadBytes: options.limits?.maxPayloadBytes ?? RPETC_INGESTION_LIMITS.maxPayloadBytes,
    maxLineCount: options.limits?.maxLineCount ?? RPETC_INGESTION_LIMITS.maxLineCount,
    maxLineLengthChars:
      options.limits?.maxLineLengthChars ?? RPETC_INGESTION_LIMITS.maxLineLengthChars,
    maxRecordCount: options.limits?.maxRecordCount ?? RPETC_INGESTION_LIMITS.maxRecordCount,
    maxWindowDays: options.limits?.maxWindowDays ?? RPETC_INGESTION_LIMITS.maxWindowDays,
    maxSnapshotAgeMs:
      options.limits?.maxSnapshotAgeMs ?? RPETC_INGESTION_LIMITS.defaultMaxSnapshotAgeMs,
  };

  const meta = RpetcDownloadInputMetadataSchema.parse(input.metadata);
  const bytes =
    typeof input.payload === 'string'
      ? new TextEncoder().encode(input.payload)
      : input.payload;
  const byteLength = bytes.byteLength;
  const payloadSha256 = crypto.createHash('sha256').update(bytes).digest('hex');

  const reasons: RpetcValidationReason[] = [];
  const warnings: string[] = [];

  const parsedFormat = RpetcEvidenceFormatSchema.safeParse(meta.declaredFormat);
  const format: RpetcEvidenceFormat | null = parsedFormat.success ? parsedFormat.data : null;
  const policyEntry = format ? formatPolicy[format] : null;
  const formatCorroborated = Boolean(policyEntry?.corroborated);

  const buildRejected = (
    classification: RpetcDownloadClassification,
    coverageStatus: SourceCoverageStatus,
    extra: Partial<NormalizedRpetcSegment> = {},
  ): NormalizedRpetcSegment => ({
    segmentId: meta.segmentId,
    legalEntityId: meta.legalEntityId,
    debtorRut: meta.expectedDebtorRut,
    channel: meta.channel,
    declaredFormat: meta.declaredFormat,
    format,
    formatCorroborated,
    sourceRef: meta.sourceRef,
    taskId: meta.taskId ?? null,
    environment: meta.environment ?? null,
    actorRut: meta.actorRut ?? null,
    payloadSha256,
    byteLength,
    classification,
    coverageStatus,
    role: meta.role ?? null,
    filtersApplied: [],
    periodFrom: meta.periodFrom ?? null,
    periodTo: meta.periodTo ?? null,
    reportCutoffAt: meta.reportCutoffAt ?? null,
    generatedAt: meta.generatedAt ?? null,
    downloadedAt: meta.downloadedAt ?? null,
    ingestedAt: meta.ingestedAt,
    validUntil: null,
    reasons: dedupeReasons(reasons),
    warnings,
    records: [],
    ...extra,
  });

  // 1. Pre-normalization compression & transport-limit checks on raw bytes
  if (
    meta.compressed === true ||
    hasCompressedMagicBytes(bytes) ||
    (meta.fileName && COMPRESSED_EXTENSIONS.test(meta.fileName))
  ) {
    reasons.push('COMPRESSED_PAYLOAD_REJECTED');
    warnings.push('Compressed payloads are rejected; only uncompressed official formats are accepted');
    return buildRejected('incomplete', 'partial');
  }

  if (byteLength > limits.maxPayloadBytes) {
    reasons.push('PAYLOAD_TOO_LARGE');
    warnings.push(`Payload size ${byteLength} exceeds maxPayloadBytes ${limits.maxPayloadBytes}`);
    return buildRejected('incomplete', 'partial');
  }

  if (meta.declaredByteLength !== undefined && meta.declaredByteLength !== byteLength) {
    reasons.push('BYTE_LENGTH_MISMATCH_TRUNCATED');
    warnings.push(
      `Declared fileSize ${meta.declaredByteLength} bytes does not match actual ${byteLength} bytes`,
    );
    return buildRejected('incomplete', 'partial');
  }

  if (meta.declaredSha256 !== undefined && meta.declaredSha256.toLowerCase() !== payloadSha256) {
    reasons.push('SHA256_MISMATCH');
    warnings.push('Declared SHA-256 does not match actual payload bytes');
    return buildRejected('incomplete', 'partial');
  }

  if (bytes.includes(0x00)) {
    reasons.push('NULL_BYTE_DETECTED');
    warnings.push('Binary NUL byte detected in text RPETC payload');
    return buildRejected('incomplete', 'partial');
  }

  // 2. Format policy & channel alignment check
  if (!format) {
    reasons.push('UNSUPPORTED_FORMAT', 'UNAPPROVED_FORMAT');
    warnings.push(`Format '${meta.declaredFormat}' is not a supported RPETC format`);
    return buildRejected('unapproved_format', 'partial');
  }

  if (policyEntry && policyEntry.channel !== meta.channel) {
    reasons.push('UNAPPROVED_FORMAT', 'METADATA_PAYLOAD_MISMATCH');
    warnings.push(
      `Format '${format}' belongs to channel '${policyEntry.channel}', not '${meta.channel}'`,
    );
    return buildRejected('unapproved_format', 'partial');
  }

  if (enforceCorroboratedFormat && (!policyEntry?.enabled || !policyEntry.corroborated)) {
    reasons.push('FORMAT_NOT_CORROBORATED', 'UNAPPROVED_FORMAT');
    warnings.push(`Candidate format '${format}' is not corroborated/enabled in format policy`);
    return buildRejected('unapproved_format', 'partial');
  }

  let decoded: string;
  if (format === 'api_json' || format === 'api_xml') {
    try {
      decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/, '');
    } catch {
      reasons.push(format === 'api_json' ? 'TRUNCATED_JSON_PAYLOAD' : 'TRUNCATED_XML_PAYLOAD');
      warnings.push(`Invalid or truncated UTF-8 byte sequence in ${format} payload`);
      return buildRejected('incomplete', 'partial');
    }
  } else {
    try {
      decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/, '');
    } catch {
      decoded = new TextDecoder('windows-1252').decode(bytes).replace(/^\uFEFF/, '');
    }
  }
  const trimmed = decoded.trim();

  // 3. Empty payload check (distinguish attested empty API status vs unverified 0-byte payload)
  if (trimmed.length === 0) {
    if (meta.channel === 'rpetc_api' && meta.attestedEmpty === true) {
      // API status='empty' can arrive with 0-byte body ONLY if explicit metadata attests
      // role=DEUDOR, periodFrom..periodTo, reportCutoffAt, downloadedAt, and zero filters.
      return finalizeValidatedSegment(
        meta,
        format,
        formatCorroborated,
        payloadSha256,
        byteLength,
        {
          payloadDebtorRut: meta.expectedDebtorRut,
          payloadRole: meta.role ?? null,
          payloadPeriodFrom: meta.periodFrom ?? null,
          payloadPeriodTo: meta.periodTo ?? null,
          payloadCutoffAt: meta.reportCutoffAt ?? null,
          payloadFilters: [],
          attestedEmptyFromPayload: true,
          records: [],
          reasons: [],
          warnings: [],
        },
        limits,
      );
    }
    reasons.push('EMPTY_PAYLOAD_UNVERIFIED');
    warnings.push('Zero-byte or whitespace-only payload without official empty attestation');
    return buildRejected('empty_unverified', 'partial');
  }

  // 4. HTML error-page & file-extension sniff check ("extension never proves real format")
  if (HTML_SNIFF_RE.test(trimmed)) {
    reasons.push('HTML_PAYLOAD_REJECTED', 'UNAPPROVED_FORMAT');
    warnings.push('HTML document detected instead of official RPETC data');
    return buildRejected('unapproved_format', 'partial');
  }

  if (sniffExtensionMismatch(meta.fileName, format, trimmed)) {
    reasons.push('EXTENSION_CONTENT_MISMATCH', 'UNAPPROVED_FORMAT');
    warnings.push(
      `File extension '${meta.fileName}' contradicts actual content for declared format '${format}'`,
    );
    return buildRejected('unapproved_format', 'partial');
  }

  // 5. Line-count transport check (for tabular formats or when declaredLineCount is supplied)
  if (meta.declaredLineCount !== undefined) {
    const rawLines = decoded.split(/\r?\n/);
    if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();
    const actualNonEmptyLines = rawLines.filter((l) => l.trim().length > 0).length;
    if (meta.declaredLineCount !== actualNonEmptyLines) {
      reasons.push('LINE_COUNT_MISMATCH_TRUNCATED');
      warnings.push(
        `Declared cantidadDeLineas ${meta.declaredLineCount} does not match actual ${actualNonEmptyLines} lines`,
      );
      return buildRejected('incomplete', 'partial');
    }
  }

  // 6. Format-specific deterministic parse
  const parsed =
    format === 'portal_txt' || format === 'api_txt'
      ? parseTxtPayload(decoded, meta.expectedDebtorRut, limits)
      : format === 'api_json'
        ? parseJsonPayload(trimmed, meta.expectedDebtorRut, limits)
        : parseXmlPayload(trimmed, meta.expectedDebtorRut, limits);

  return finalizeValidatedSegment(
    meta,
    format,
    formatCorroborated,
    payloadSha256,
    byteLength,
    parsed,
    limits,
  );
}

function finalizeValidatedSegment(
  meta: RpetcDownloadInputMetadata,
  format: RpetcEvidenceFormat,
  formatCorroborated: boolean,
  payloadSha256: string,
  byteLength: number,
  parsed: ParsedFormatOutput,
  limits: Required<RpetcIngestionLimits>,
): NormalizedRpetcSegment {
  const reasons: RpetcValidationReason[] = [...parsed.reasons];
  const warnings: string[] = [...parsed.warnings];

  // Collect explicit filters from both metadata and payload header
  const filtersApplied: string[] = [...parsed.payloadFilters];
  if (meta.filters) {
    if (meta.filters.cedentRut) filtersApplied.push(`cedentRut=${meta.filters.cedentRut}`);
    if (meta.filters.cessionaireRut) {
      filtersApplied.push(`cessionaireRut=${meta.filters.cessionaireRut}`);
    }
    if (meta.filters.folio) filtersApplied.push(`folio=${meta.filters.folio}`);
    if (meta.filters.documentType) filtersApplied.push(`documentType=${meta.filters.documentType}`);
  }

  // Cross-entity check between metadata and payload header
  if (parsed.payloadDebtorRut && parsed.payloadDebtorRut !== meta.expectedDebtorRut) {
    reasons.push('CROSS_ENTITY_MIX_REJECTED');
    warnings.push(
      `Payload debtor RUT ${parsed.payloadDebtorRut} does not match expected ${meta.expectedDebtorRut}`,
    );
  }
  if (reasons.includes('CROSS_ENTITY_MIX_REJECTED')) {
    return {
      segmentId: meta.segmentId,
      legalEntityId: meta.legalEntityId,
      debtorRut: meta.expectedDebtorRut,
      channel: meta.channel,
      declaredFormat: meta.declaredFormat,
      format,
      formatCorroborated,
      sourceRef: meta.sourceRef,
      taskId: meta.taskId ?? null,
      environment: meta.environment ?? null,
      actorRut: meta.actorRut ?? null,
      payloadSha256,
      byteLength,
      classification: 'incomplete',
      coverageStatus: 'failed',
      role: parsed.payloadRole ?? meta.role ?? null,
      filtersApplied,
      periodFrom: parsed.payloadPeriodFrom ?? meta.periodFrom ?? null,
      periodTo: parsed.payloadPeriodTo ?? meta.periodTo ?? null,
      reportCutoffAt: parsed.payloadCutoffAt ?? meta.reportCutoffAt ?? null,
      generatedAt: meta.generatedAt ?? null,
      downloadedAt: meta.downloadedAt ?? null,
      ingestedAt: meta.ingestedAt,
      validUntil: null,
      reasons: dedupeReasons(reasons),
      warnings,
      records: [],
    };
  }

  // Role verification & cross-check
  const effectiveRole: RpetcQueryRole | null = parsed.payloadRole ?? meta.role ?? null;
  if (parsed.payloadRole && meta.role && parsed.payloadRole !== meta.role) {
    reasons.push('METADATA_PAYLOAD_MISMATCH');
    warnings.push(`Declared role ${meta.role} contradicts payload role ${parsed.payloadRole}`);
  }
  if (!effectiveRole) {
    reasons.push('MISSING_QUERY_METADATA', 'INFERRED_COVERAGE_FORBIDDEN');
  } else if (effectiveRole !== 'DEUDOR') {
    reasons.push('NON_DEBTOR_ROLE');
  }

  if (filtersApplied.length > 0) {
    reasons.push('FILTERED_QUERY_NO_ABSENCE_PROOF');
  }

  // Period verification (never inferred from row min/max)
  const effectivePeriodFrom = parsed.payloadPeriodFrom ?? meta.periodFrom ?? null;
  const effectivePeriodTo = parsed.payloadPeriodTo ?? meta.periodTo ?? null;
  if (
    (parsed.payloadPeriodFrom && meta.periodFrom && parsed.payloadPeriodFrom !== meta.periodFrom) ||
    (parsed.payloadPeriodTo && meta.periodTo && parsed.payloadPeriodTo !== meta.periodTo)
  ) {
    reasons.push('METADATA_PAYLOAD_MISMATCH');
    warnings.push(
      `Declared period ${meta.periodFrom}..${meta.periodTo} contradicts payload period ${parsed.payloadPeriodFrom}..${parsed.payloadPeriodTo}`,
    );
  }
  if (!effectivePeriodFrom || !effectivePeriodTo) {
    reasons.push('MISSING_QUERY_METADATA', 'INFERRED_COVERAGE_FORBIDDEN');
  } else if (
    !IsoCalendarDateSchema.safeParse(effectivePeriodFrom).success ||
    !IsoCalendarDateSchema.safeParse(effectivePeriodTo).success
  ) {
    reasons.push('INVALID_WINDOW_RANGE');
  } else {
    const span = calendarDaysInclusive(effectivePeriodFrom, effectivePeriodTo);
    if (span < 1) {
      reasons.push('INVALID_WINDOW_RANGE');
    } else if (span > limits.maxWindowDays) {
      reasons.push('WINDOW_EXCEEDS_MAX_DAYS');
    }
  }

  // Record count transport check
  if (meta.declaredRecordCount !== undefined && meta.declaredRecordCount !== parsed.records.length) {
    reasons.push('RECORD_COUNT_MISMATCH_TRUNCATED');
    warnings.push(
      `Declared recordCount ${meta.declaredRecordCount} does not match parsed ${parsed.records.length} records`,
    );
  }

  // Cutoff, download, ingestion and validity timestamp separation
  const effectiveCutoffAt = parsed.payloadCutoffAt ?? meta.reportCutoffAt ?? null;
  if (parsed.payloadCutoffAt && meta.reportCutoffAt && parsed.payloadCutoffAt !== meta.reportCutoffAt) {
    reasons.push('METADATA_PAYLOAD_MISMATCH');
    warnings.push(
      `Declared reportCutoffAt ${meta.reportCutoffAt} contradicts payload cutoff ${parsed.payloadCutoffAt}`,
    );
  }

  const downloadedAt = meta.downloadedAt ?? null;
  const ingestedMs = Date.parse(meta.ingestedAt);
  let validUntil: string | null = null;

  if (!effectiveCutoffAt || !downloadedAt) {
    reasons.push('INVALID_OR_FUTURE_CUTOFF', 'INFERRED_COVERAGE_FORBIDDEN');
    warnings.push('Missing explicit reportCutoffAt or downloadedAt; cannot prove freshness or cutoff');
  } else {
    const cutoffMs = Date.parse(effectiveCutoffAt);
    const downloadedMs = Date.parse(downloadedAt);
    if (!Number.isFinite(cutoffMs) || !Number.isFinite(downloadedMs) || !Number.isFinite(ingestedMs)) {
      reasons.push('INVALID_OR_FUTURE_CUTOFF');
      warnings.push('Non-finite cutoff, download, or ingestion timestamp');
    } else {
      if (downloadedMs < cutoffMs) {
        reasons.push('TEMPORAL_ORDER_VIOLATION');
        warnings.push('downloadedAt precedes reportCutoffAt');
      }
      if (ingestedMs < downloadedMs) {
        reasons.push('TEMPORAL_ORDER_VIOLATION');
        warnings.push('ingestedAt precedes downloadedAt');
      }
      if (cutoffMs > ingestedMs) {
        reasons.push('INVALID_OR_FUTURE_CUTOFF');
        warnings.push('reportCutoffAt is in the future relative to ingestedAt');
      }

      for (const rec of parsed.records) {
        const legalTs = rec.inscribedAt ?? rec.cessionExecutedAt;
        if (Date.parse(legalTs) > cutoffMs) {
          reasons.push('TEMPORAL_ORDER_VIOLATION');
          warnings.push(`Record folio ${rec.folio} timestamp ${legalTs} exceeds reportCutoffAt ${effectiveCutoffAt}`);
        }
      }

      // Re-importing old bytes later NEVER renews validity: anchored on original cutoff & download!
      const candidates = [
        cutoffMs + limits.maxSnapshotAgeMs,
        downloadedMs + limits.maxSnapshotAgeMs,
      ];
      if (meta.declaredValidUntil) {
        const declaredMs = Date.parse(meta.declaredValidUntil);
        if (Number.isFinite(declaredMs)) candidates.push(declaredMs);
      }
      validUntil = new Date(Math.min(...candidates)).toISOString();
    }
  }

  // Determine final classification & coverageStatus (strict fail-closed priority)
  const uniqueReasons = dedupeReasons(reasons);

  const hasIncompleteReasons = uniqueReasons.some(
    (r) =>
      r !== 'NON_DEBTOR_ROLE' &&
      r !== 'FILTERED_QUERY_NO_ABSENCE_PROOF' &&
      r !== 'UNCONFIRMED_TXT_LAYOUT' &&
      r !== 'UNAPPROVED_FORMAT' &&
      r !== 'EMPTY_NOT_ATTESTED' &&
      r !== 'MISSING_INSCRIPTION_DATE',
  );
  const isUnconfirmedLayout = uniqueReasons.includes('UNCONFIRMED_TXT_LAYOUT');
  const isFilteredOrWrongRole =
    uniqueReasons.includes('NON_DEBTOR_ROLE') ||
    uniqueReasons.includes('FILTERED_QUERY_NO_ABSENCE_PROOF');

  let classification: RpetcDownloadClassification;
  let coverageStatus: SourceCoverageStatus;

  if (hasIncompleteReasons) {
    classification = 'incomplete';
    coverageStatus = 'partial';
  } else if (isUnconfirmedLayout) {
    uniqueReasons.push('UNAPPROVED_FORMAT');
    classification = 'unapproved_format';
    coverageStatus = 'partial';
  } else if (isFilteredOrWrongRole) {
    classification = 'filtered';
    coverageStatus = 'partial';
  } else if (parsed.records.length === 0) {
    const emptyAttested =
      meta.attestedEmpty === false
        ? false
        : parsed.attestedEmptyFromPayload || meta.attestedEmpty === true;
    if (emptyAttested) {
      classification = 'attested_empty';
      coverageStatus = 'complete';
    } else {
      uniqueReasons.push('EMPTY_NOT_ATTESTED');
      classification = 'empty_unverified';
      coverageStatus = 'partial';
    }
  } else {
    classification = 'complete_with_records';
    coverageStatus = 'complete';
  }

  // Non-debtor role rows belong to cedent/cessionaire views and must not be injected as debtor cessions
  const retainedRecords = effectiveRole === 'DEUDOR' ? parsed.records : [];

  return {
    segmentId: meta.segmentId,
    legalEntityId: meta.legalEntityId,
    debtorRut: meta.expectedDebtorRut,
    channel: meta.channel,
    declaredFormat: meta.declaredFormat,
    format,
    formatCorroborated,
    sourceRef: meta.sourceRef,
    taskId: meta.taskId ?? null,
    environment: meta.environment ?? null,
    actorRut: meta.actorRut ?? null,
    payloadSha256,
    byteLength,
    classification,
    coverageStatus,
    role: effectiveRole,
    filtersApplied,
    periodFrom: effectivePeriodFrom,
    periodTo: effectivePeriodTo,
    reportCutoffAt: effectiveCutoffAt,
    generatedAt: meta.generatedAt ?? null,
    downloadedAt,
    ingestedAt: meta.ingestedAt,
    validUntil,
    reasons: dedupeReasons(uniqueReasons),
    warnings,
    records: retainedRecords,
  };
}

// ---------------------------------------------------------------------------
// Section 2: Local Dossier Segment Ledger (Cross-Entity & Overlap Guards)
// ---------------------------------------------------------------------------

export interface DossierPriorDecision extends PriorDecision {
  /** Obligation this prior decision applies to (prevents cross-obligation invalidation). */
  readonly obligationId: string;
}

export interface RpetcOverlapContradiction {
  readonly existingSegmentId: string;
  readonly incomingSegmentId: string;
  readonly overlapFrom: string;
  readonly overlapTo: string;
  /** Bitemporal visibility timestamp (`incoming.ingestedAt`) so historical T1 queries stay immutable. */
  readonly detectedAt: string;
  readonly code:
    | 'SAME_CUTOFF_CESSION_SET_MISMATCH'
    | 'SAME_CUTOFF_CESSION_FIELD_MISMATCH'
    | 'NEWER_COMPLETE_DROPPED_CESSION'
    | 'OLDER_SEGMENT_CONFLICTS_WITH_NEWER_COMPLETE';
  readonly detail: string;
}

export interface RpetcLocalDossier {
  readonly dossierId: string;
  readonly legalEntityId: string;
  readonly debtorRut: string;
  readonly segments: readonly NormalizedRpetcSegment[];
  /**
   * Segments rejected due to contradictory overlap whose positive debtor cessions
   * MUST still be retained as blocking evidence once visible at `asOfRecordedAt`.
   */
  readonly quarantinedSegments: readonly NormalizedRpetcSegment[];
  readonly priorDecisions: readonly DossierPriorDecision[];
  readonly contradictions: readonly RpetcOverlapContradiction[];
  readonly automationState: 'manual_only' | 'observation';
}

export type AppendSegmentResult =
  | {
      readonly ok: true;
      readonly dossier: RpetcLocalDossier;
      readonly lateArrivalDetected: boolean;
    }
  | {
      readonly ok: false;
      readonly rejectionCode: 'CROSS_ENTITY_MIX_REJECTED' | 'CONTRADICTORY_OVERLAP_REJECTED';
      readonly message: string;
      readonly dossier: RpetcLocalDossier;
      readonly contradictions: readonly RpetcOverlapContradiction[];
    };

export function createLocalRpetcDossier(input: {
  readonly dossierId: string;
  readonly legalEntityId: string;
  readonly debtorRut: string;
  readonly priorDecisions?: readonly DossierPriorDecision[] | undefined;
}): RpetcLocalDossier {
  return {
    dossierId: OpaqueIdSchema.parse(input.dossierId),
    legalEntityId: OpaqueIdSchema.parse(input.legalEntityId),
    debtorRut: NormalizedRutSchema.parse(input.debtorRut),
    segments: [],
    quarantinedSegments: [],
    priorDecisions: [...(input.priorDecisions ?? [])],
    contradictions: [],
    automationState: 'manual_only',
  };
}

function recordIdentityKey(rec: UnifiedRpetcCessionRecord): string {
  return `${rec.issuerRut}|${rec.documentType}|${rec.folio}|${rec.cessionExecutedAt}`;
}

function recordLegalDay(rec: UnifiedRpetcCessionRecord): string {
  return (rec.inscribedAt ?? rec.cessionExecutedAt).slice(0, 10);
}

function recordInOverlap(rec: UnifiedRpetcCessionRecord, from: string, to: string): boolean {
  const day = recordLegalDay(rec);
  return day >= from && day <= to;
}

function sameMaterialRecord(a: UnifiedRpetcCessionRecord, b: UnifiedRpetcCessionRecord): boolean {
  return (
    a.issuerRut === b.issuerRut &&
    a.debtorRut === b.debtorRut &&
    a.documentType === b.documentType &&
    a.folio === b.folio &&
    a.amountClp === b.amountClp &&
    a.cessionaireRut === b.cessionaireRut &&
    a.dteIssuedOn === b.dteIssuedOn &&
    a.cessionExecutedAt === b.cessionExecutedAt &&
    a.inscribedAt === b.inscribedAt &&
    a.inscriptionStatus === b.inscriptionStatus
  );
}

function detectSegmentOverlapContradictions(
  existing: NormalizedRpetcSegment,
  incoming: NormalizedRpetcSegment,
): { contradictions: RpetcOverlapContradiction[]; lateArrivalDetected: boolean } {
  const contradictions: RpetcOverlapContradiction[] = [];
  let lateArrivalDetected = false;

  if (
    existing.coverageStatus !== 'complete' ||
    incoming.coverageStatus !== 'complete' ||
    !existing.periodFrom ||
    !existing.periodTo ||
    !incoming.periodFrom ||
    !incoming.periodTo ||
    !existing.reportCutoffAt ||
    !incoming.reportCutoffAt
  ) {
    return { contradictions, lateArrivalDetected };
  }

  const existingCovered = rpetcCoveredDays(segmentToCoreSnapshot(existing));
  const incomingCovered = rpetcCoveredDays(segmentToCoreSnapshot(incoming));
  if (!existingCovered || !incomingCovered) {
    return { contradictions, lateArrivalDetected };
  }

  const overlapFrom =
    existingCovered.from > incomingCovered.from ? existingCovered.from : incomingCovered.from;
  const overlapTo =
    existingCovered.to < incomingCovered.to ? existingCovered.to : incomingCovered.to;
  if (overlapFrom > overlapTo) {
    return { contradictions, lateArrivalDetected };
  }

  const existingInOverlap = existing.records.filter((r) => recordInOverlap(r, overlapFrom, overlapTo));
  const incomingInOverlap = incoming.records.filter((r) => recordInOverlap(r, overlapFrom, overlapTo));
  const existingByKey = new Map(existingInOverlap.map((r) => [recordIdentityKey(r), r]));
  const incomingByKey = new Map(incomingInOverlap.map((r) => [recordIdentityKey(r), r]));

  const existingCutoffMs = Date.parse(existing.reportCutoffAt);
  const incomingCutoffMs = Date.parse(incoming.reportCutoffAt);

  if (existingCutoffMs === incomingCutoffMs) {
    // At the exact same cutoff, overlapping segments MUST agree completely.
    for (const [key, eRec] of existingByKey) {
      const iRec = incomingByKey.get(key);
      if (!iRec) {
        contradictions.push({
          existingSegmentId: existing.segmentId,
          incomingSegmentId: incoming.segmentId,
          overlapFrom,
          overlapTo,
          detectedAt: incoming.ingestedAt,
          code: 'SAME_CUTOFF_CESSION_SET_MISMATCH',
          detail: `Cession ${key} present in ${existing.segmentId} is missing in ${incoming.segmentId} at identical cutoff ${existing.reportCutoffAt}`,
        });
      } else if (!sameMaterialRecord(eRec, iRec)) {
        contradictions.push({
          existingSegmentId: existing.segmentId,
          incomingSegmentId: incoming.segmentId,
          overlapFrom,
          overlapTo,
          detectedAt: incoming.ingestedAt,
          code: 'SAME_CUTOFF_CESSION_FIELD_MISMATCH',
          detail: `Cession ${key} differs in material fields between ${existing.segmentId} and ${incoming.segmentId} at identical cutoff ${existing.reportCutoffAt}`,
        });
      }
    }
    for (const key of incomingByKey.keys()) {
      if (!existingByKey.has(key)) {
        contradictions.push({
          existingSegmentId: existing.segmentId,
          incomingSegmentId: incoming.segmentId,
          overlapFrom,
          overlapTo,
          detectedAt: incoming.ingestedAt,
          code: 'SAME_CUTOFF_CESSION_SET_MISMATCH',
          detail: `Cession ${key} present in ${incoming.segmentId} is missing in ${existing.segmentId} at identical cutoff ${existing.reportCutoffAt}`,
        });
      }
    }
    return { contradictions, lateArrivalDetected };
  }

  if (incomingCutoffMs > existingCutoffMs) {
    // Incoming is a newer cutoff:
    // 1. A previously inscribed cession cannot vanish silently in a newer complete report.
    for (const [key, eRec] of existingByKey) {
      if (eRec.inscriptionStatus === 'revoked_by_court') continue;
      const iRec = incomingByKey.get(key);
      if (!iRec) {
        contradictions.push({
          existingSegmentId: existing.segmentId,
          incomingSegmentId: incoming.segmentId,
          overlapFrom,
          overlapTo,
          detectedAt: incoming.ingestedAt,
          code: 'NEWER_COMPLETE_DROPPED_CESSION',
          detail: `Newer complete segment ${incoming.segmentId} silently dropped previously confirmed cession ${key} from ${existing.segmentId}`,
        });
      } else if (
        iRec.inscriptionStatus !== 'revoked_by_court' &&
        !sameMaterialRecord(eRec, iRec)
      ) {
        contradictions.push({
          existingSegmentId: existing.segmentId,
          incomingSegmentId: incoming.segmentId,
          overlapFrom,
          overlapTo,
          detectedAt: incoming.ingestedAt,
          code: 'SAME_CUTOFF_CESSION_FIELD_MISMATCH',
          detail: `Newer segment ${incoming.segmentId} mutated material fields of existing cession ${key}`,
        });
      }
    }
    // 2. A newly appearing cession at a later cutoff (in overlap or executed/issued within prior coverage)
    // is a legitimate late arrival that must be accepted so the single engine forces review.
    const existingAllKeys = new Set(existing.records.map(recordIdentityKey));
    for (const rec of incoming.records) {
      const key = recordIdentityKey(rec);
      if (existingAllKeys.has(key)) continue;
      if (
        recordInOverlap(rec, overlapFrom, overlapTo) ||
        rec.dteIssuedOn <= existingCovered.to ||
        Date.parse(rec.cessionExecutedAt) <= existingCutoffMs
      ) {
        lateArrivalDetected = true;
      }
    }
    return { contradictions, lateArrivalDetected };
  }

  // incomingCutoffMs < existingCutoffMs (out-of-order upload of an older segment):
  // Any cession present in the older segment that was absent from the already-ingested newer
  // complete segment means the newer complete segment missed a confirmed cession -> contradiction!
  for (const [key, iRec] of incomingByKey) {
    if (iRec.inscriptionStatus === 'revoked_by_court') continue;
    const eRec = existingByKey.get(key);
    if (!eRec) {
      contradictions.push({
        existingSegmentId: existing.segmentId,
        incomingSegmentId: incoming.segmentId,
        overlapFrom,
        overlapTo,
        detectedAt: incoming.ingestedAt,
        code: 'OLDER_SEGMENT_CONFLICTS_WITH_NEWER_COMPLETE',
        detail: `Older segment ${incoming.segmentId} contains cession ${key} absent from newer complete segment ${existing.segmentId}`,
      });
    } else if (
      eRec.inscriptionStatus !== 'revoked_by_court' &&
      !sameMaterialRecord(eRec, iRec)
    ) {
      contradictions.push({
        existingSegmentId: existing.segmentId,
        incomingSegmentId: incoming.segmentId,
        overlapFrom,
        overlapTo,
        detectedAt: incoming.ingestedAt,
        code: 'SAME_CUTOFF_CESSION_FIELD_MISMATCH',
        detail: `Older segment ${incoming.segmentId} conflicts with material fields of ${key} in ${existing.segmentId}`,
      });
    }
  }

  return { contradictions, lateArrivalDetected };
}

/**
 * Appends a normalized RPETC segment to the local dossier while enforcing:
 * 1. Strict single-entity isolation (`CROSS_ENTITY_MIX_REJECTED`).
 * 2. Contradictory overlap detection (`CONTRADICTORY_OVERLAP_REJECTED` -> puts automation in `observation`).
 * 3. Legitimate late arrivals are accepted and flagged so the single engine forces human review.
 */
export function appendSegmentToDossier(
  dossier: RpetcLocalDossier,
  segment: NormalizedRpetcSegment,
): AppendSegmentResult {
  if (
    segment.legalEntityId !== dossier.legalEntityId ||
    segment.debtorRut !== dossier.debtorRut ||
    segment.reasons.includes('CROSS_ENTITY_MIX_REJECTED') ||
    segment.records.some((r) => r.debtorRut !== dossier.debtorRut)
  ) {
    return {
      ok: false,
      rejectionCode: 'CROSS_ENTITY_MIX_REJECTED',
      message: `Segment ${segment.segmentId} (${segment.legalEntityId} / ${segment.debtorRut}) cannot be mixed into dossier ${dossier.legalEntityId} / ${dossier.debtorRut}`,
      dossier,
      contradictions: [],
    };
  }

  const sameIdExisting = dossier.segments.find((s) => s.segmentId === segment.segmentId);
  if (sameIdExisting) {
    const sameList = (a: readonly string[], b: readonly string[]) =>
      a.length === b.length && [...a].sort().every((v, idx) => v === [...b].sort()[idx]);
    const isExactReplay =
      sameIdExisting.payloadSha256 === segment.payloadSha256 &&
      sameIdExisting.channel === segment.channel &&
      sameIdExisting.declaredFormat === segment.declaredFormat &&
      sameIdExisting.classification === segment.classification &&
      sameIdExisting.coverageStatus === segment.coverageStatus &&
      sameIdExisting.role === segment.role &&
      sameIdExisting.periodFrom === segment.periodFrom &&
      sameIdExisting.periodTo === segment.periodTo &&
      sameIdExisting.reportCutoffAt === segment.reportCutoffAt &&
      sameIdExisting.downloadedAt === segment.downloadedAt &&
      sameIdExisting.validUntil === segment.validUntil &&
      sameList(sameIdExisting.filtersApplied, segment.filtersApplied) &&
      sameList(sameIdExisting.reasons, segment.reasons);
    if (isExactReplay) {
      return { ok: true, dossier, lateArrivalDetected: false };
    }
    const idContradiction: RpetcOverlapContradiction = {
      existingSegmentId: sameIdExisting.segmentId,
      incomingSegmentId: segment.segmentId,
      overlapFrom: sameIdExisting.periodFrom ?? segment.periodFrom ?? 'unknown',
      overlapTo: sameIdExisting.periodTo ?? segment.periodTo ?? 'unknown',
      detectedAt: segment.ingestedAt,
      code: 'SAME_CUTOFF_CESSION_FIELD_MISMATCH',
      detail: `Duplicate segmentId ${segment.segmentId} received with conflicting payload or coverage metadata`,
    };
    return {
      ok: false,
      rejectionCode: 'CONTRADICTORY_OVERLAP_REJECTED',
      message: idContradiction.detail,
      dossier: {
        ...dossier,
        quarantinedSegments: [...dossier.quarantinedSegments, segment],
        contradictions: [...dossier.contradictions, idContradiction],
        automationState: 'observation',
      },
      contradictions: [idContradiction],
    };
  }

  const foundContradictions: RpetcOverlapContradiction[] = [];
  let lateArrivalDetected = false;
  for (const existing of dossier.segments) {
    const check = detectSegmentOverlapContradictions(existing, segment);
    foundContradictions.push(...check.contradictions);
    if (check.lateArrivalDetected) lateArrivalDetected = true;
  }

  if (foundContradictions.length > 0) {
    const updatedDossier: RpetcLocalDossier = {
      ...dossier,
      quarantinedSegments: [...dossier.quarantinedSegments, segment],
      contradictions: [...dossier.contradictions, ...foundContradictions],
      automationState: 'observation',
    };
    return {
      ok: false,
      rejectionCode: 'CONTRADICTORY_OVERLAP_REJECTED',
      message: `Segment ${segment.segmentId} contradicts existing dossier evidence (${foundContradictions[0]!.code})`,
      dossier: updatedDossier,
      contradictions: foundContradictions,
    };
  }

  return {
    ok: true,
    dossier: {
      ...dossier,
      segments: [...dossier.segments, segment],
    },
    lateArrivalDetected,
  };
}

// ---------------------------------------------------------------------------
// Section 3: Single-Engine Projection (`evaluateCessionControl`) & Explanation
// ---------------------------------------------------------------------------

export function segmentToCoreSnapshot(segment: NormalizedRpetcSegment): SourceSnapshot {
  const effectiveAt = new Date(segment.reportCutoffAt ?? segment.ingestedAt);
  const recordedAt = new Date(segment.ingestedAt);
  const validUntil = new Date(segment.validUntil ?? 0);
  const hasWindow = Boolean(segment.periodFrom && segment.periodTo);
  const windowStart = hasWindow ? new Date(`${segment.periodFrom}T00:00:00.000Z`) : null;
  const windowEnd = hasWindow
    ? new Date(Date.parse(`${segment.periodTo}T00:00:00.000Z`) + DAY_MS)
    : null;

  return {
    id: segment.segmentId,
    source: 'sii_rpetc',
    status: segment.coverageStatus,
    effectiveAt,
    recordedAt,
    validUntil,
    windowStart,
    windowEnd,
  };
}

export interface UnifiedObligationDecision {
  readonly obligationId: string;
  readonly folio: string;
  readonly documentType: DocumentType;
  readonly assessment: CessionAssessment;
  readonly requiresHumanReview: boolean;
  readonly distinctInscriptionAndCessionDates: boolean;
  readonly matchingCessions: readonly UnifiedRpetcCessionRecord[];
  /** Prior decisions for this obligation are ALWAYS preserved intact; invalidated IDs are surfaced separately. */
  readonly preservedPriorDecisions: readonly DossierPriorDecision[];
  readonly invalidatedPriorDecisionIds: readonly string[];
}

export interface DossierSegmentCoverageExplanation {
  readonly segmentId: string;
  readonly channel: RpetcEvidenceChannel;
  readonly format: RpetcEvidenceFormat | null;
  readonly sourceRef: string;
  readonly taskId: string | null;
  readonly payloadSha256: string;
  readonly classification: RpetcDownloadClassification;
  readonly role: RpetcQueryRole | null;
  readonly filtersApplied: readonly string[];
  readonly periodFrom: string | null;
  readonly periodTo: string | null;
  readonly effectiveCoveredDays: { readonly from: string; readonly to: string } | null;
  readonly reportCutoffAt: string | null;
  readonly downloadedAt: string | null;
  readonly ingestedAt: string;
  readonly validUntil: string | null;
  readonly expired: boolean;
  readonly usableForCoverage: boolean;
  readonly reasons: readonly RpetcValidationReason[];
}

export interface DossierCoverageExplanation {
  readonly dossierId: string;
  readonly legalEntityId: string;
  readonly debtorRut: string;
  readonly evaluatedAt: string;
  readonly automationState: 'manual_only' | 'observation';
  readonly coveredRoles: readonly RpetcQueryRole[];
  readonly coveredDayRanges: readonly { readonly from: string; readonly to: string }[];
  readonly segments: readonly DossierSegmentCoverageExplanation[];
  readonly documents: readonly UnifiedObligationDecision[];
  readonly contradictions: readonly RpetcOverlapContradiction[];
}

function mergeInclusiveDayRanges(
  ranges: readonly { readonly from: string; readonly to: string }[],
): { readonly from: string; readonly to: string }[] {
  if (ranges.length === 0) return [];
  const sorted = [...ranges].sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
  const merged: { from: string; to: string }[] = [{ ...sorted[0]! }];
  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i]!;
    const prev = merged[merged.length - 1]!;
    const prevEndPlusOne = new Date(Date.parse(`${prev.to}T00:00:00.000Z`) + DAY_MS)
      .toISOString()
      .slice(0, 10);
    if (cur.from <= prevEndPlusOne) {
      if (cur.to > prev.to) prev.to = cur.to;
    } else {
      merged.push({ ...cur });
    }
  }
  return merged;
}

/**
 * Evaluates all obligations in the local dossier using the SINGLE authoritative
 * `@cotejo/core` engine (`evaluateCessionControl`), and explains covered days,
 * roles, provenance, and preserved prior decisions.
 */
export function evaluateDossierWithSingleEngine(input: {
  readonly dossier: RpetcLocalDossier;
  readonly obligations: readonly Obligation[];
  readonly asOfRecordedAt: Date;
  readonly evaluatedAt?: Date;
  readonly maxSnapshotAgeMs?: number;
}): DossierCoverageExplanation {
  const {
    dossier,
    obligations,
    asOfRecordedAt,
    evaluatedAt = asOfRecordedAt,
    maxSnapshotAgeMs = DEFAULT_MAX_SNAPSHOT_AGE_MS,
  } = input;

  const visibleContradictions = dossier.contradictions.filter(
    (c) => Date.parse(c.detectedAt) <= asOfRecordedAt.getTime(),
  );
  // Once any unresolved contradiction is visible at `asOfRecordedAt`, NO segment (not even a
  // later empty segment) may restore `clean` coverage until the contradiction is explicitly resolved.
  const hasVisibleContradiction = visibleContradictions.length > 0;
  const snapshots: SourceSnapshot[] = dossier.segments.map((seg) => {
    const snap = segmentToCoreSnapshot(seg);
    return hasVisibleContradiction ? { ...snap, status: 'partial' } : snap;
  });
  const obligationByTuple = new Map<string, Obligation>();
  for (const obl of obligations) {
    const key = `${normalizeRut(obl.issuerRut)}|${obl.documentType}|${canonicalizeFolio(obl.folio)}`;
    obligationByTuple.set(key, obl);
  }

  const rawProjectedByObligation = new Map<
    string,
    Array<{ readonly evidence: CessionEvidence; readonly record: UnifiedRpetcCessionRecord }>
  >();

  // Include positive debtor cessions from both accepted segments AND quarantined contradictory
  // segments (once historically visible) so an observed cession can never be erased.
  for (const seg of [...dossier.segments, ...dossier.quarantinedSegments]) {
    if (Date.parse(seg.ingestedAt) > asOfRecordedAt.getTime()) continue;
    for (const rec of seg.records) {
      const tupleKey = `${rec.issuerRut}|${rec.documentType}|${rec.folio}`;
      const obl = obligationByTuple.get(tupleKey);
      if (!obl) continue;
      const legalTimestamp = rec.inscribedAt ?? rec.cessionExecutedAt;
      const list = rawProjectedByObligation.get(obl.id) ?? [];
      list.push({
        evidence: {
          id: `ces:${seg.segmentId}:${rec.issuerRut}:${rec.documentType}:${rec.folio}:${legalTimestamp}`,
          obligationId: obl.id,
          sourceSnapshotId: seg.segmentId,
          cessionaireRut: rec.cessionaireRut,
          cessionaireName: rec.cessionaireName,
          effectiveAt: new Date(legalTimestamp),
          recordedAt: new Date(seg.ingestedAt),
        },
        record: rec,
      });
      rawProjectedByObligation.set(obl.id, list);
    }
  }

  // Order each obligation's visible cessions by legal chronology (`effectiveAt` -> `cessionExecutedAt`)
  // and align the chronologically latest cession's effective visibility timestamp with the obligation's
  // latest visible ingestion so out-of-order monthly imports never misidentify a former assignee as current.
  const coreCessions: CessionEvidence[] = [];
  const recordsByObligationId = new Map<string, UnifiedRpetcCessionRecord[]>();
  for (const [oblId, entries] of rawProjectedByObligation) {
    entries.sort(
      (a, b) =>
        a.evidence.effectiveAt.getTime() - b.evidence.effectiveAt.getTime() ||
        Date.parse(a.record.cessionExecutedAt) - Date.parse(b.record.cessionExecutedAt) ||
        a.evidence.recordedAt.getTime() - b.evidence.recordedAt.getTime(),
    );
    const maxRecordedMs = Math.max(...entries.map((e) => e.evidence.recordedAt.getTime()));
    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i]!;
      const isChronologicallyLatest = i === entries.length - 1;
      coreCessions.push(
        isChronologicallyLatest && entry.evidence.recordedAt.getTime() < maxRecordedMs
          ? { ...entry.evidence, recordedAt: new Date(maxRecordedMs) }
          : entry.evidence,
      );
    }
    recordsByObligationId.set(
      oblId,
      entries.map((e) => e.record),
    );
  }

  const nowMs = evaluatedAt.getTime();
  const segmentExplanations: DossierSegmentCoverageExplanation[] = dossier.segments.map((seg) => {
    const snap = segmentToCoreSnapshot(seg);
    const effectiveCoveredDays =
      seg.coverageStatus === 'complete' ? rpetcCoveredDays(snap) : null;
    const deadlineMs = Math.min(
      snap.validUntil.getTime(),
      snap.recordedAt.getTime() + maxSnapshotAgeMs,
      snap.effectiveAt.getTime() + maxSnapshotAgeMs,
    );
    const expired = deadlineMs < nowMs;
    const usableForCoverage =
      seg.coverageStatus === 'complete' &&
      !hasVisibleContradiction &&
      seg.role === 'DEUDOR' &&
      seg.filtersApplied.length === 0 &&
      !expired &&
      effectiveCoveredDays !== null &&
      snap.recordedAt.getTime() <= asOfRecordedAt.getTime();

    return {
      segmentId: seg.segmentId,
      channel: seg.channel,
      format: seg.format,
      sourceRef: seg.sourceRef,
      taskId: seg.taskId,
      payloadSha256: seg.payloadSha256,
      classification: seg.classification,
      role: seg.role,
      filtersApplied: seg.filtersApplied,
      periodFrom: seg.periodFrom,
      periodTo: seg.periodTo,
      effectiveCoveredDays,
      reportCutoffAt: seg.reportCutoffAt,
      downloadedAt: seg.downloadedAt,
      ingestedAt: seg.ingestedAt,
      validUntil: seg.validUntil,
      expired,
      usableForCoverage,
      reasons: seg.reasons,
    };
  });

  const usableRanges = segmentExplanations
    .filter((s) => s.usableForCoverage && s.effectiveCoveredDays !== null)
    .map((s) => s.effectiveCoveredDays!);
  const coveredDayRanges = mergeInclusiveDayRanges(usableRanges);
  const coveredRoles: RpetcQueryRole[] = usableRanges.length > 0 ? ['DEUDOR'] : [];

  const priorDecisionsByObligation = new Map<string, DossierPriorDecision[]>();
  for (const dec of dossier.priorDecisions) {
    const list = priorDecisionsByObligation.get(dec.obligationId) ?? [];
    list.push(dec);
    priorDecisionsByObligation.set(dec.obligationId, list);
  }

  const documents: UnifiedObligationDecision[] = obligations.map((obligation) => {
    const obligationPriorDecisions = priorDecisionsByObligation.get(obligation.id) ?? [];
    const assessment = evaluateCessionControl({
      obligation,
      asOfRecordedAt,
      evaluatedAt,
      snapshots,
      cessions: coreCessions,
      priorDecisions: obligationPriorDecisions,
      maxSnapshotAgeMs,
    });
    const matchingCessions = recordsByObligationId.get(obligation.id) ?? [];
    const distinctInscriptionAndCessionDates = matchingCessions.some(
      (c) => c.inscribedAt !== null && c.inscribedAt !== c.cessionExecutedAt,
    );
    const requiresHumanReview =
      assessment.result !== 'clean' ||
      assessment.invalidatesPriorDecisionIds.length > 0 ||
      visibleContradictions.length > 0;

    return {
      obligationId: obligation.id,
      folio: obligation.folio,
      documentType: obligation.documentType,
      assessment,
      requiresHumanReview,
      distinctInscriptionAndCessionDates,
      matchingCessions,
      preservedPriorDecisions: obligationPriorDecisions,
      invalidatedPriorDecisionIds: assessment.invalidatesPriorDecisionIds,
    };
  });

  return {
    dossierId: dossier.dossierId,
    legalEntityId: dossier.legalEntityId,
    debtorRut: dossier.debtorRut,
    evaluatedAt: evaluatedAt.toISOString(),
    automationState: visibleContradictions.length > 0 ? 'observation' : 'manual_only',
    coveredRoles,
    coveredDayRanges,
    segments: segmentExplanations,
    documents,
    contradictions: visibleContradictions,
  };
}

// ---------------------------------------------------------------------------
// Section 4: Deterministic Synthetic Format Renderers & Portal/API Parity Matrix
// ---------------------------------------------------------------------------

export type SyntheticParityFault =
  | 'truncate_payload'
  | 'drop_first_record'
  | 'omit_inscription_date'
  | 'shift_cessionaire_rut'
  | 'wrong_declared_line_count';

export interface SyntheticRpetcSegmentFacts {
  readonly segmentId: string;
  readonly role?: RpetcQueryRole;
  readonly periodFrom: string;
  readonly periodTo: string;
  readonly reportCutoffAt: string;
  readonly generatedAt?: string;
  readonly downloadedAt: string;
  readonly ingestedAt: string;
  readonly records: readonly RpetcDebtorCessionRecord[];
  readonly filters?: RpetcQueryFilters;
  /** Optional fault injection per format to test truncation / divergence / observation mode. */
  readonly faultByFormat?: Partial<Record<RpetcEvidenceFormat, SyntheticParityFault>>;
}

export interface SyntheticParityScenario {
  readonly scenarioId: string;
  readonly title: string;
  readonly legalEntityId: string;
  readonly debtorRut: string;
  readonly obligations: readonly Obligation[];
  readonly priorDecisions?: readonly DossierPriorDecision[];
  readonly segments: readonly SyntheticRpetcSegmentFacts[];
  readonly asOfRecordedAt: Date;
  readonly evaluatedAt?: Date;
}

const TXT_PARITY_HEADER =
  'VENDEDOR;ESTADO_CESION;DEUDOR;MAIL_DEUDOR;TIPO_DOC;NOMBRE_DOC;FOLIO_DOC;FCH_EMIS_DTE;MNT_TOTAL;CEDENTE;RZ_CEDENTE;MAIL_CEDENTE;CESIONARIO;RZ_CESIONARIO;MAIL_CESIONARIO;FCH_CESION;FCH_INSCRIPCION;MNT_CESION;FCH_VENCIMIENTO';

function formatDdmmyyyy(isoDay: string): string {
  const [y, m, d] = isoDay.split('-');
  return `${d}${m}${y}`;
}

function docTypeCode(docType: RpetcDebtorCessionRecord['documentType']): string {
  switch (docType) {
    case 'dte_33':
      return '33';
    case 'dte_34':
      return '34';
    case 'dte_43':
      return '43';
    case 'dte_46':
      return '46';
    default:
      return '99';
  }
}

function renderTxtFromFacts(
  debtorRut: string,
  seg: SyntheticRpetcSegmentFacts,
  fault?: SyntheticParityFault,
): { payload: string; declaredLineCount?: number; declaredByteLength?: number } {
  const role = seg.role ?? 'DEUDOR';
  const filterParts: string[] = [];
  if (seg.filters?.cedentRut) filterParts.push(`CEDENTE=${seg.filters.cedentRut}`);
  if (seg.filters?.cessionaireRut) filterParts.push(`CESIONARIO=${seg.filters.cessionaireRut}`);
  if (seg.filters?.folio) filterParts.push(`FOLIO=${seg.filters.folio}`);
  const filterSuffix = filterParts.length > 0 ? `;${filterParts.join(';')}` : '';

  const queryLine = `DATOS_CONSULTA; RUT=${debtorRut};TIPO_CONSULTA=${role};DESDE_DDMMAAAA=${formatDdmmyyyy(seg.periodFrom)};HASTA_DDMMAAAA=${formatDdmmyyyy(seg.periodTo)}${filterSuffix}`;
  const records =
    fault === 'drop_first_record' ? seg.records.slice(1) : seg.records;

  const header =
    fault === 'omit_inscription_date'
      ? TXT_PARITY_HEADER.replace(';FCH_INSCRIPCION', '')
      : TXT_PARITY_HEADER;

  const rows = records.map((rec) => {
    const cessRut = fault === 'shift_cessionaire_rut' ? '76000099-K' : rec.cessionaireRut;
    const statusLabel =
      rec.inscriptionStatus === 'revoked_by_court'
        ? 'Cesion Revocada'
        : rec.inscriptionStatus === 'pending_notification'
          ? 'Notificacion Pendiente'
          : 'Cesion Vigente';
    const baseCols = [
      rec.issuerRut,
      statusLabel,
      rec.debtorRut,
      'deudor@example.test',
      docTypeCode(rec.documentType),
      rec.documentType === 'dte_34' ? 'Factura Exenta' : 'Factura Electronica',
      rec.folio,
      rec.dteIssuedOn,
      String(rec.amountClp),
      rec.cedentRut,
      'Proveedor Sintetico SpA',
      'cedente@example.test',
      cessRut,
      rec.cessionaireName,
      'uno@factoring.example;dos@factoring.example',
      rec.cessionExecutedAt,
    ];
    if (fault !== 'omit_inscription_date') {
      baseCols.push(rec.inscribedAt);
    }
    baseCols.push(String(rec.amountClp), '2026-12-31');
    return baseCols.join(';');
  });

  const fullPayload = [queryLine, header, ...rows, ''].join('\r\n');
  if (fault === 'truncate_payload') {
    const fullBytes = new TextEncoder().encode(fullPayload).byteLength;
    // Cut mid-line so both byteLength and column structure fail closed
    return {
      payload: fullPayload.slice(0, Math.max(12, Math.floor(fullPayload.length * 0.65))),
      declaredByteLength: fullBytes,
    };
  }
  if (fault === 'wrong_declared_line_count') {
    return {
      payload: fullPayload,
      declaredLineCount: 2 + rows.length + 5,
    };
  }
  return { payload: fullPayload };
}

function renderApiJsonFromFacts(
  debtorRut: string,
  seg: SyntheticRpetcSegmentFacts,
  fault?: SyntheticParityFault,
): { payload: string; declaredByteLength?: number } {
  const baseRecords =
    fault === 'drop_first_record'
      ? seg.records.slice(1)
      : seg.records.map((rec) =>
          fault === 'shift_cessionaire_rut'
            ? { ...rec, cessionaireRut: '76000099-K' }
            : rec,
        );

  const records = baseRecords.map((rec) => RpetcDebtorCessionRecordSchema.parse(rec));
  const envelope: Record<string, unknown> = {
    contractVersion: RPETC_CONTRACT_VERSION,
    environment: 'certification',
    debtorRut,
    taskId: `task-${seg.segmentId}`,
    periodFrom: seg.periodFrom,
    periodTo: seg.periodTo,
    taskCreatedAt: seg.generatedAt ?? seg.reportCutoffAt,
    reportCutoffAt: seg.reportCutoffAt,
    downloadedAt: seg.downloadedAt,
    formatVersion: 'rpetc.debtor_report.v1',
    payloadSha256: computeRecordsSha256(records),
    records:
      fault === 'omit_inscription_date'
        ? records.map(({ inscribedAt: _omitted, ...rest }) => rest)
        : records,
  };
  if (seg.role && seg.role !== 'DEUDOR') envelope.role = seg.role;
  if (seg.filters) envelope.filters = seg.filters;

  const fullPayload = JSON.stringify(envelope);
  if (fault === 'truncate_payload') {
    return {
      payload: fullPayload.slice(0, Math.max(12, Math.floor(fullPayload.length * 0.6))),
      declaredByteLength: new TextEncoder().encode(fullPayload).byteLength,
    };
  }
  return { payload: fullPayload };
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function renderApiXmlFromFacts(
  debtorRut: string,
  seg: SyntheticRpetcSegmentFacts,
  fault?: SyntheticParityFault,
): { payload: string; declaredByteLength?: number } {
  const role = seg.role ?? 'DEUDOR';
  const records = fault === 'drop_first_record' ? seg.records.slice(1) : seg.records;

  const filterXml = [
    seg.filters?.cedentRut ? `<FiltroCedente>${escapeXml(seg.filters.cedentRut)}</FiltroCedente>` : '',
    seg.filters?.cessionaireRut
      ? `<FiltroCesionario>${escapeXml(seg.filters.cessionaireRut)}</FiltroCesionario>`
      : '',
    seg.filters?.folio ? `<FiltroFolio>${escapeXml(seg.filters.folio)}</FiltroFolio>` : '',
  ]
    .filter(Boolean)
    .join('');

  const cessionsXml = records
    .map((rec) => {
      const cessRut = fault === 'shift_cessionaire_rut' ? '76000099-K' : rec.cessionaireRut;
      const inscribedTag =
        fault === 'omit_inscription_date'
          ? ''
          : `<FchInscripcion>${escapeXml(rec.inscribedAt)}</FchInscripcion>`;
      return [
        '<Cesion>',
        `<IdDTE><RUTEmisor>${escapeXml(rec.issuerRut)}</RUTEmisor><TipoDTE>${docTypeCode(rec.documentType)}</TipoDTE><Folio>${escapeXml(rec.folio)}</Folio><FchEmis>${escapeXml(rec.dteIssuedOn)}</FchEmis><MntTotal>${rec.amountClp}</MntTotal></IdDTE>`,
        `<RUTDeudor>${escapeXml(rec.debtorRut)}</RUTDeudor>`,
        `<RUTCedente>${escapeXml(rec.cedentRut)}</RUTCedente>`,
        `<Cesionario><RUT>${escapeXml(cessRut)}</RUT><RazonSocial>${escapeXml(rec.cessionaireName)}</RazonSocial></Cesionario>`,
        `<FchCesion>${escapeXml(rec.cessionExecutedAt)}</FchCesion>`,
        inscribedTag,
        `<EstadoCesion>${escapeXml(rec.inscriptionStatus)}</EstadoCesion>`,
        '</Cesion>',
      ].join('');
    })
    .join('');

  const fullPayload = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<RpetcDeudorReporte>',
    `<DatosConsulta><RutDeudor>${escapeXml(debtorRut)}</RutDeudor><TipoConsulta>${escapeXml(role)}</TipoConsulta><Desde>${escapeXml(seg.periodFrom)}</Desde><Hasta>${escapeXml(seg.periodTo)}</Hasta><FechaCorte>${escapeXml(seg.reportCutoffAt)}</FechaCorte>${filterXml}</DatosConsulta>`,
    `<Cesiones>${cessionsXml}</Cesiones>`,
    '</RpetcDeudorReporte>',
  ].join('\n');

  if (fault === 'truncate_payload') {
    return {
      payload: fullPayload.slice(0, Math.max(20, Math.floor(fullPayload.length * 0.65))),
      declaredByteLength: new TextEncoder().encode(fullPayload).byteLength,
    };
  }
  return { payload: fullPayload };
}

export function renderSyntheticRpetcPayload(
  debtorRut: string,
  seg: SyntheticRpetcSegmentFacts,
  format: RpetcEvidenceFormat,
): { payload: string; fileName: string; declaredByteLength?: number; declaredLineCount?: number } {
  const fault = seg.faultByFormat?.[format];
  if (format === 'portal_txt' || format === 'api_txt') {
    const rendered = renderTxtFromFacts(debtorRut, seg, fault);
    return {
      ...rendered,
      fileName: `${seg.segmentId}-${format}.txt`,
    };
  }
  if (format === 'api_json') {
    const rendered = renderApiJsonFromFacts(debtorRut, seg, fault);
    return {
      ...rendered,
      fileName: `${seg.segmentId}-${format}.json`,
    };
  }
  const rendered = renderApiXmlFromFacts(debtorRut, seg, fault);
  return {
    ...rendered,
    fileName: `${seg.segmentId}-${format}.xml`,
  };
}

export type RpetcParityDivergenceCode =
  | 'SEGMENT_CLASSIFICATION_MISMATCH'
  | 'COVERAGE_STATUS_MISMATCH'
  | 'CESSION_SET_MISMATCH'
  | 'CESSIONAIRE_MISMATCH'
  | 'INSCRIPTION_DATE_MISMATCH'
  | 'CESSION_DATE_MISMATCH'
  | 'CONTROL_RESULT_MISMATCH'
  | 'REASON_CODE_MISMATCH'
  | 'VALID_UNTIL_MISMATCH'
  | 'INVALIDATED_DECISIONS_MISMATCH'
  | 'APPEND_OUTCOME_MISMATCH';

export interface RpetcParityDivergence {
  readonly scenarioId: string;
  readonly format: RpetcEvidenceFormat;
  readonly severity: 'material';
  readonly code: RpetcParityDivergenceCode;
  readonly targetId: string;
  readonly portalValue: string;
  readonly apiValue: string;
}

export interface RpetcFormatScenarioComparison {
  readonly scenarioId: string;
  readonly title: string;
  readonly format: RpetcEvidenceFormat;
  readonly matched: boolean;
  readonly portalExplanation: DossierCoverageExplanation;
  readonly apiExplanation: DossierCoverageExplanation;
  readonly divergences: readonly RpetcParityDivergence[];
}

export interface RpetcFormatCorroborationSummary {
  readonly format: RpetcEvidenceFormat;
  readonly corroborated: boolean;
  readonly enabled: boolean;
  readonly passedScenarios: readonly string[];
  readonly failedScenarios: readonly string[];
  readonly divergences: readonly RpetcParityDivergence[];
}

export interface RpetcParityMatrixReport {
  readonly schemaId: typeof RPETC_EVIDENCE_PARITY_SCHEMA_ID;
  readonly baselineFormat: 'portal_txt';
  readonly testedFormats: readonly RpetcEvidenceFormat[];
  readonly comparisons: readonly RpetcFormatScenarioComparison[];
  readonly formatSummaries: readonly RpetcFormatCorroborationSummary[];
  readonly derivedFormatPolicy: RpetcFormatPolicy;
  readonly enabledFormats: readonly RpetcEvidenceFormat[];
  readonly disabledFormats: readonly RpetcEvidenceFormat[];
  readonly totalMaterialDivergences: number;
  readonly automaticChannelStatus: 'observation' | 'manual_only_pending_live_verification';
  readonly automationBlocked: boolean;
  readonly blockReasons: readonly string[];
}

function executeScenarioInFormat(
  scenario: SyntheticParityScenario,
  format: RpetcEvidenceFormat,
): {
  readonly explanation: DossierCoverageExplanation;
  readonly appendRejected: boolean;
} {
  const channel: RpetcEvidenceChannel = format === 'portal_txt' ? 'portal_file' : 'rpetc_api';
  let dossier = createLocalRpetcDossier({
    dossierId: `${scenario.scenarioId}-${format}`,
    legalEntityId: scenario.legalEntityId,
    debtorRut: scenario.debtorRut,
    priorDecisions: scenario.priorDecisions,
  });

  let appendRejected = false;
  for (const seg of scenario.segments) {
    const rendered = renderSyntheticRpetcPayload(scenario.debtorRut, seg, format);
    const normalized = validateAndNormalizeRpetcDownload(
      {
        metadata: {
          segmentId: seg.segmentId,
          legalEntityId: scenario.legalEntityId,
          expectedDebtorRut: scenario.debtorRut,
          channel,
          declaredFormat: format,
          fileName: rendered.fileName,
          sourceRef: `${channel}:${rendered.fileName}`,
          role: seg.role ?? 'DEUDOR',
          periodFrom: seg.periodFrom,
          periodTo: seg.periodTo,
          filters: seg.filters,
          declaredByteLength: rendered.declaredByteLength,
          declaredLineCount: rendered.declaredLineCount,
          taskId: channel === 'rpetc_api' ? `task-${seg.segmentId}` : null,
          environment: channel === 'rpetc_api' ? 'certification' : null,
          actorRut: channel === 'rpetc_api' ? '11111111-1' : null,
          reportCutoffAt: seg.reportCutoffAt,
          generatedAt: seg.generatedAt ?? seg.reportCutoffAt,
          downloadedAt: seg.downloadedAt,
          ingestedAt: seg.ingestedAt,
        },
        payload: rendered.payload,
      },
      {
        // Parity evaluation explicitly tests candidate formats before policy promotion.
        enforceCorroboratedFormat: false,
      },
    );

    const appended = appendSegmentToDossier(dossier, normalized);
    dossier = appended.dossier;
    if (!appended.ok) appendRejected = true;
  }

  const explanation = evaluateDossierWithSingleEngine({
    dossier,
    obligations: scenario.obligations,
    asOfRecordedAt: scenario.asOfRecordedAt,
    evaluatedAt: scenario.evaluatedAt ?? scenario.asOfRecordedAt,
  });

  return { explanation, appendRejected };
}

function compareScenarioExecutions(
  scenario: SyntheticParityScenario,
  format: RpetcEvidenceFormat,
  portal: ReturnType<typeof executeScenarioInFormat>,
  api: ReturnType<typeof executeScenarioInFormat>,
): RpetcFormatScenarioComparison {
  const divergences: RpetcParityDivergence[] = [];

  if (portal.appendRejected !== api.appendRejected) {
    divergences.push({
      scenarioId: scenario.scenarioId,
      format,
      severity: 'material',
      code: 'APPEND_OUTCOME_MISMATCH',
      targetId: scenario.scenarioId,
      portalValue: String(portal.appendRejected),
      apiValue: String(api.appendRejected),
    });
  }

  const portalSegs = new Map(portal.explanation.segments.map((s) => [s.segmentId, s]));
  const apiSegs = new Map(api.explanation.segments.map((s) => [s.segmentId, s]));
  for (const segSpec of scenario.segments) {
    const pSeg = portalSegs.get(segSpec.segmentId);
    const aSeg = apiSegs.get(segSpec.segmentId);
    if (!pSeg || !aSeg) continue;
    if (pSeg.classification !== aSeg.classification) {
      divergences.push({
        scenarioId: scenario.scenarioId,
        format,
        severity: 'material',
        code: 'SEGMENT_CLASSIFICATION_MISMATCH',
        targetId: segSpec.segmentId,
        portalValue: pSeg.classification,
        apiValue: aSeg.classification,
      });
    }
    if (pSeg.usableForCoverage !== aSeg.usableForCoverage) {
      divergences.push({
        scenarioId: scenario.scenarioId,
        format,
        severity: 'material',
        code: 'COVERAGE_STATUS_MISMATCH',
        targetId: segSpec.segmentId,
        portalValue: String(pSeg.usableForCoverage),
        apiValue: String(aSeg.usableForCoverage),
      });
    }
  }

  const portalDocs = new Map(portal.explanation.documents.map((d) => [d.obligationId, d]));
  const apiDocs = new Map(api.explanation.documents.map((d) => [d.obligationId, d]));

  for (const obl of scenario.obligations) {
    const pDoc = portalDocs.get(obl.id)!;
    const aDoc = apiDocs.get(obl.id)!;

    if (pDoc.assessment.result !== aDoc.assessment.result) {
      divergences.push({
        scenarioId: scenario.scenarioId,
        format,
        severity: 'material',
        code: 'CONTROL_RESULT_MISMATCH',
        targetId: obl.id,
        portalValue: pDoc.assessment.result,
        apiValue: aDoc.assessment.result,
      });
    }
    if (pDoc.assessment.reasonCode !== aDoc.assessment.reasonCode) {
      divergences.push({
        scenarioId: scenario.scenarioId,
        format,
        severity: 'material',
        code: 'REASON_CODE_MISMATCH',
        targetId: obl.id,
        portalValue: pDoc.assessment.reasonCode,
        apiValue: aDoc.assessment.reasonCode,
      });
    }
    const pValid = pDoc.assessment.cleanValidUntil?.toISOString() ?? 'null';
    const aValid = aDoc.assessment.cleanValidUntil?.toISOString() ?? 'null';
    if (pValid !== aValid) {
      divergences.push({
        scenarioId: scenario.scenarioId,
        format,
        severity: 'material',
        code: 'VALID_UNTIL_MISMATCH',
        targetId: obl.id,
        portalValue: pValid,
        apiValue: aValid,
      });
    }
    const pInv = [...pDoc.invalidatedPriorDecisionIds].sort().join(',');
    const aInv = [...aDoc.invalidatedPriorDecisionIds].sort().join(',');
    if (pInv !== aInv) {
      divergences.push({
        scenarioId: scenario.scenarioId,
        format,
        severity: 'material',
        code: 'INVALIDATED_DECISIONS_MISMATCH',
        targetId: obl.id,
        portalValue: pInv,
        apiValue: aInv,
      });
    }

    // Compare normalized cession facts per obligation
    if (pDoc.matchingCessions.length !== aDoc.matchingCessions.length) {
      divergences.push({
        scenarioId: scenario.scenarioId,
        format,
        severity: 'material',
        code: 'CESSION_SET_MISMATCH',
        targetId: obl.id,
        portalValue: String(pDoc.matchingCessions.length),
        apiValue: String(aDoc.matchingCessions.length),
      });
    } else {
      const sortCessions = (list: readonly UnifiedRpetcCessionRecord[]) =>
        [...list].sort((x, y) =>
          (x.inscribedAt ?? x.cessionExecutedAt).localeCompare(y.inscribedAt ?? y.cessionExecutedAt) ||
          x.cessionaireRut.localeCompare(y.cessionaireRut),
        );
      const pList = sortCessions(pDoc.matchingCessions);
      const aList = sortCessions(aDoc.matchingCessions);
      for (let i = 0; i < pList.length; i += 1) {
        const pc = pList[i]!;
        const ac = aList[i]!;
        if (pc.cessionaireRut !== ac.cessionaireRut || pc.cessionaireName !== ac.cessionaireName) {
          divergences.push({
            scenarioId: scenario.scenarioId,
            format,
            severity: 'material',
            code: 'CESSIONAIRE_MISMATCH',
            targetId: obl.id,
            portalValue: `${pc.cessionaireRut} (${pc.cessionaireName})`,
            apiValue: `${ac.cessionaireRut} (${ac.cessionaireName})`,
          });
        }
        if (pc.inscribedAt !== ac.inscribedAt || pc.inscribedAtExplicit !== ac.inscribedAtExplicit) {
          divergences.push({
            scenarioId: scenario.scenarioId,
            format,
            severity: 'material',
            code: 'INSCRIPTION_DATE_MISMATCH',
            targetId: obl.id,
            portalValue: `${pc.inscribedAt ?? 'null'}(explicit=${pc.inscribedAtExplicit})`,
            apiValue: `${ac.inscribedAt ?? 'null'}(explicit=${ac.inscribedAtExplicit})`,
          });
        }
        if (pc.cessionExecutedAt !== ac.cessionExecutedAt) {
          divergences.push({
            scenarioId: scenario.scenarioId,
            format,
            severity: 'material',
            code: 'CESSION_DATE_MISMATCH',
            targetId: obl.id,
            portalValue: pc.cessionExecutedAt,
            apiValue: ac.cessionExecutedAt,
          });
        }
      }
    }
  }

  return {
    scenarioId: scenario.scenarioId,
    title: scenario.title,
    format,
    matched: divergences.length === 0,
    portalExplanation: portal.explanation,
    apiExplanation: api.explanation,
    divergences,
  };
}

/**
 * Runs the full Portal TXT vs API candidate formats (`api_txt`, `api_json`, `api_xml`)
 * synthetic parity matrix.
 *
 * - Enables ONLY candidate formats with ZERO material divergences across all scenarios.
 * - Any material divergence puts `automaticChannelStatus` into `'observation'` (`automationBlocked: true`).
 * - Even with zero divergences, respects `RPETC_CONTRACT_MANIFEST.automaticChannelEnabled === false`
 *   until live certification verification (#18) closes.
 */
export function runRpetcParityMatrix(
  scenarios: readonly SyntheticParityScenario[],
  candidateFormats: readonly RpetcEvidenceFormat[] = RPETC_CANDIDATE_API_FORMATS,
): RpetcParityMatrixReport {
  const uniqueCandidates = [...new Set(candidateFormats)].filter(
    (f): f is RpetcEvidenceFormat => f !== 'portal_txt',
  );

  const comparisons: RpetcFormatScenarioComparison[] = [];
  const portalByScenario = new Map<string, ReturnType<typeof executeScenarioInFormat>>();

  for (const scenario of scenarios) {
    portalByScenario.set(scenario.scenarioId, executeScenarioInFormat(scenario, 'portal_txt'));
  }

  const formatSummaries: RpetcFormatCorroborationSummary[] = [];
  const policyEntries: Record<RpetcEvidenceFormat, RpetcFormatApprovalEntry> = {
    portal_txt: DEFAULT_RPETC_FORMAT_POLICY.portal_txt,
    api_txt: DEFAULT_RPETC_FORMAT_POLICY.api_txt,
    api_json: DEFAULT_RPETC_FORMAT_POLICY.api_json,
    api_xml: DEFAULT_RPETC_FORMAT_POLICY.api_xml,
  };

  for (const format of uniqueCandidates) {
    const passedScenarios: string[] = [];
    const failedScenarios: string[] = [];
    const formatDivergences: RpetcParityDivergence[] = [];

    for (const scenario of scenarios) {
      const portalExec = portalByScenario.get(scenario.scenarioId)!;
      const apiExec = executeScenarioInFormat(scenario, format);
      const cmp = compareScenarioExecutions(scenario, format, portalExec, apiExec);
      comparisons.push(cmp);
      if (cmp.matched) {
        passedScenarios.push(scenario.scenarioId);
      } else {
        failedScenarios.push(scenario.scenarioId);
        formatDivergences.push(...cmp.divergences);
      }
    }

    const corroborated = scenarios.length > 0 && failedScenarios.length === 0;
    formatSummaries.push({
      format,
      corroborated,
      enabled: corroborated,
      passedScenarios,
      failedScenarios,
      divergences: formatDivergences,
    });
    policyEntries[format] = Object.freeze({
      format,
      channel: 'rpetc_api',
      corroborated,
      enabled: corroborated,
    });
  }

  const derivedFormatPolicy: RpetcFormatPolicy = Object.freeze(policyEntries);
  const allFormats: readonly RpetcEvidenceFormat[] = ['portal_txt', 'api_txt', 'api_json', 'api_xml'];
  const enabledFormats = allFormats.filter((f) => derivedFormatPolicy[f].enabled);
  const disabledFormats = allFormats.filter((f) => !derivedFormatPolicy[f].enabled);
  const totalMaterialDivergences = formatSummaries.reduce(
    (sum, s) => sum + s.divergences.length,
    0,
  );

  const blockReasons: string[] = [];
  if (totalMaterialDivergences > 0) {
    blockReasons.push('MATERIAL_PARITY_DIVERGENCE');
  }
  if (!RPETC_CONTRACT_MANIFEST.automaticChannelEnabled) {
    blockReasons.push('AUTOMATIC_CHANNEL_PENDING_LIVE_CERTIFICATION');
  }

  const automaticChannelStatus =
    totalMaterialDivergences > 0
      ? 'observation'
      : 'manual_only_pending_live_verification';

  return {
    schemaId: RPETC_EVIDENCE_PARITY_SCHEMA_ID,
    baselineFormat: 'portal_txt',
    testedFormats: uniqueCandidates,
    comparisons,
    formatSummaries,
    derivedFormatPolicy,
    enabledFormats,
    disabledFormats,
    totalMaterialDivergences,
    automaticChannelStatus,
    automationBlocked: true,
    blockReasons,
  };
}

/**
 * Built-in closing-evidence synthetic parity scenarios required by Issue #13:
 * 1. Split month (`mes partido`): Oct + Nov files covering issue date -> cutoff without gaps.
 * 2. Distinct inscription vs cession date (`inscribedAt !== cessionExecutedAt`).
 * 3. Truncation (`truncamiento`): byte/row truncation fails closed in both portal and API.
 * 4. Attested empty result (`resultado vacío`): clean only when full period is attested & fresh.
 * 5. Late arrival after prior approval (`ingreso tardío`): forces `LATE_CESSION_DETECTED` and preserves prior decision.
 */
export function buildClosingEvidenceParityScenarios(): readonly SyntheticParityScenario[] {
  const legalEntityId = 'entity-parity-01';
  const debtorRut = '76000001-9';
  const issuerRut = '76000002-7';
  const cessionaireRut = '76000003-5';

  // Scenario 1: Split month (Oct 2026 + Nov 2026) covering an invoice issued Oct 15 through Nov 20
  const splitMonthObligation: Obligation = {
    id: 'obl-split-month-1001',
    issuerRut,
    folio: '1001',
    documentType: 'dte_33',
    amountClp: 2_450_000,
    issuedAt: new Date('2026-10-15T00:00:00.000Z'),
    effectiveAt: new Date('2026-10-15T00:00:00.000Z'),
    recordedAt: new Date('2026-10-16T12:00:00.000Z'),
  };

  // Scenario 2: Inscription date (Nov 22) distinct from cession execution date (Nov 14)
  const distinctDatesObligation: Obligation = {
    id: 'obl-distinct-dates-1002',
    issuerRut,
    folio: '1002',
    documentType: 'dte_33',
    amountClp: 3_100_000,
    issuedAt: new Date('2026-11-05T00:00:00.000Z'),
    effectiveAt: new Date('2026-11-05T00:00:00.000Z'),
    recordedAt: new Date('2026-11-06T10:00:00.000Z'),
  };

  // Scenario 3: Truncation on both channels -> must produce identical incomplete / missing_evidence
  const truncationObligation: Obligation = {
    id: 'obl-truncation-1003',
    issuerRut,
    folio: '1003',
    documentType: 'dte_33',
    amountClp: 1_900_000,
    issuedAt: new Date('2026-11-03T00:00:00.000Z'),
    effectiveAt: new Date('2026-11-03T00:00:00.000Z'),
    recordedAt: new Date('2026-11-04T09:00:00.000Z'),
  };

  // Scenario 4: Attested empty result (zero cessions across full period, fresh cutoff)
  const attestedEmptyObligation: Obligation = {
    id: 'obl-empty-1004',
    issuerRut,
    folio: '1004',
    documentType: 'dte_34',
    amountClp: 850_000,
    issuedAt: new Date('2026-11-02T00:00:00.000Z'),
    effectiveAt: new Date('2026-11-02T00:00:00.000Z'),
    recordedAt: new Date('2026-11-03T09:00:00.000Z'),
  };

  // Scenario 5: Late arrival after T1 clean & prior human approval -> invalidates & preserves prior decision
  const lateArrivalObligation: Obligation = {
    id: 'obl-late-arrival-1005',
    issuerRut,
    folio: '1005',
    documentType: 'dte_33',
    amountClp: 4_200_000,
    issuedAt: new Date('2026-11-01T00:00:00.000Z'),
    effectiveAt: new Date('2026-11-01T00:00:00.000Z'),
    recordedAt: new Date('2026-11-02T09:00:00.000Z'),
  };

  const priorApproval: DossierPriorDecision = {
    id: 'dec-prior-approval-1005',
    obligationId: lateArrivalObligation.id,
    assessmentId: 'asm-t1-clean-1005',
    assessmentResult: 'clean',
    action: 'approve_for_payment',
    status: 'active',
    recordedAt: new Date('2026-11-25T15:10:00.000Z'),
  };

  return [
    {
      scenarioId: 'split_month_coverage',
      title: 'Mes partido (octubre + noviembre) cubriendo emisión hasta corte sin huecos',
      legalEntityId,
      debtorRut,
      obligations: [splitMonthObligation],
      segments: [
        {
          segmentId: 'seg-split-202610',
          periodFrom: '2026-10-01',
          periodTo: '2026-10-31',
          reportCutoffAt: '2026-11-20T14:00:00.000Z',
          downloadedAt: '2026-11-20T14:01:00.000Z',
          ingestedAt: '2026-11-20T14:02:00.000Z',
          records: [],
        },
        {
          segmentId: 'seg-split-202611',
          periodFrom: '2026-11-01',
          periodTo: '2026-11-20',
          reportCutoffAt: '2026-11-20T14:00:00.000Z',
          downloadedAt: '2026-11-20T14:01:00.000Z',
          ingestedAt: '2026-11-20T14:03:00.000Z',
          records: [],
        },
      ],
      asOfRecordedAt: new Date('2026-11-20T15:00:00.000Z'),
    },
    {
      scenarioId: 'distinct_inscription_and_cession_date',
      title: 'Fecha de inscripción en RPETC distinta de fecha de cesión',
      legalEntityId,
      debtorRut,
      obligations: [distinctDatesObligation],
      segments: [
        {
          segmentId: 'seg-distinct-202611',
          periodFrom: '2026-11-01',
          periodTo: '2026-11-25',
          reportCutoffAt: '2026-11-25T16:00:00.000Z',
          downloadedAt: '2026-11-25T16:01:00.000Z',
          ingestedAt: '2026-11-25T16:02:00.000Z',
          records: [
            RpetcDebtorCessionRecordSchema.parse({
              issuerRut,
              debtorRut,
              documentType: 'dte_33',
              folio: '1002',
              amountClp: 3_100_000,
              cedentRut: issuerRut,
              cessionaireRut,
              cessionaireName: 'Factoring Austral Sintético S.A.',
              dteIssuedOn: '2026-11-05',
              cessionExecutedAt: '2026-11-14T13:15:00.000Z',
              inscribedAt: '2026-11-22T18:40:00.000Z',
              inscriptionStatus: 'inscribed',
            }),
          ],
        },
      ],
      asOfRecordedAt: new Date('2026-11-25T16:30:00.000Z'),
    },
    {
      scenarioId: 'truncation_detected',
      title: 'Truncamiento detectado antes de normalizar: fail-closed idéntico',
      legalEntityId,
      debtorRut,
      obligations: [truncationObligation],
      segments: [
        {
          segmentId: 'seg-trunc-202611',
          periodFrom: '2026-11-01',
          periodTo: '2026-11-25',
          reportCutoffAt: '2026-11-25T16:00:00.000Z',
          downloadedAt: '2026-11-25T16:01:00.000Z',
          ingestedAt: '2026-11-25T16:02:00.000Z',
          records: [
            RpetcDebtorCessionRecordSchema.parse({
              issuerRut,
              debtorRut,
              documentType: 'dte_33',
              folio: '1099',
              amountClp: 990_000,
              cedentRut: issuerRut,
              cessionaireRut,
              cessionaireName: 'Factoring Norte Sintético S.A.',
              dteIssuedOn: '2026-11-02',
              cessionExecutedAt: '2026-11-10T10:00:00.000Z',
              inscribedAt: '2026-11-11T10:00:00.000Z',
              inscriptionStatus: 'inscribed',
            }),
          ],
          faultByFormat: {
            portal_txt: 'truncate_payload',
            api_txt: 'truncate_payload',
            api_json: 'truncate_payload',
            api_xml: 'truncate_payload',
          },
        },
      ],
      asOfRecordedAt: new Date('2026-11-25T16:30:00.000Z'),
    },
    {
      scenarioId: 'attested_empty_result',
      title: 'Resultado vacío acreditado (ausencia oficial en período vigente)',
      legalEntityId,
      debtorRut,
      obligations: [attestedEmptyObligation],
      segments: [
        {
          segmentId: 'seg-empty-202611',
          periodFrom: '2026-11-01',
          periodTo: '2026-11-25',
          reportCutoffAt: '2026-11-25T16:00:00.000Z',
          downloadedAt: '2026-11-25T16:01:00.000Z',
          ingestedAt: '2026-11-25T16:02:00.000Z',
          records: [],
        },
      ],
      asOfRecordedAt: new Date('2026-11-25T16:30:00.000Z'),
    },
    {
      scenarioId: 'late_arrival_after_approval',
      title: 'Ingreso tardío tras aprobación previa: invalida y conserva decisión anterior',
      legalEntityId,
      debtorRut,
      obligations: [lateArrivalObligation],
      priorDecisions: [priorApproval],
      segments: [
        {
          segmentId: 'seg-late-t1',
          periodFrom: '2026-11-01',
          periodTo: '2026-11-25',
          reportCutoffAt: '2026-11-25T15:00:00.000Z',
          downloadedAt: '2026-11-25T15:01:00.000Z',
          ingestedAt: '2026-11-25T15:02:00.000Z',
          records: [],
        },
        {
          segmentId: 'seg-late-t2',
          periodFrom: '2026-11-01',
          periodTo: '2026-11-26',
          reportCutoffAt: '2026-11-26T15:00:00.000Z',
          downloadedAt: '2026-11-26T15:01:00.000Z',
          ingestedAt: '2026-11-26T15:02:00.000Z',
          records: [
            RpetcDebtorCessionRecordSchema.parse({
              issuerRut,
              debtorRut,
              documentType: 'dte_33',
              folio: '1005',
              amountClp: 4_200_000,
              cedentRut: issuerRut,
              cessionaireRut,
              cessionaireName: 'Factoring Pacífico Sintético S.A.',
              dteIssuedOn: '2026-11-01',
              cessionExecutedAt: '2026-11-18T11:00:00.000Z',
              inscribedAt: '2026-11-26T09:15:00.000Z',
              inscriptionStatus: 'inscribed',
            }),
          ],
        },
      ],
      asOfRecordedAt: new Date('2026-11-26T15:30:00.000Z'),
    },
  ];
}

// Re-export coverage helper reference for diagnostic tests without duplicating logic.
export { resolveRpetcCoverage };
