import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  activateCapabilityCatalog,
  applyReceiptCurrencyLookup,
  BUILT_IN_CAPABILITY_CATALOG,
  CapabilityAccessModeSchema,
  CapabilityAvailabilityStatusSchema,
  CapabilityDomainSchema,
  parseBankStatement,
  parseSiiRcvCsv,
  parseSiiRpetcCsv,
  parseSiiRpetcXml,
  queryCapabilityCatalog,
  sniffFinancialFile,
  summarizeBankReading,
  verifyReviewReceiptOffline,
  type BankRowNotRead,
  type SniffedFinancialFile,
} from '@cotejo/adapters';
import {
  ControlResultSchema,
  DocumentTypeSchema,
  ReceiptAudienceSchema,
  SignedReviewReceiptSchema,
  type ControlResult,
} from '@cotejo/core';
import { CliError, CotejoHttpClient, type FetchLike } from './http-client.js';

export const CLI_VERSION = '0.0.1';
export const DEFAULT_COTEJO_URL = 'http://127.0.0.1:4100';

export const EXIT_CODES = {
  OK: 0,
  ERROR: 1,
  EXCEPTIONS_FOUND: 2,
} as const;

export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];

export interface CliDeps {
  env?: Record<string, string | undefined>;
  fetchImpl?: FetchLike;
  readFile?: (filePath: string) => Promise<string | Uint8Array>;
  writeFile?: (filePath: string, content: string) => Promise<void>;
  stdout?: (text: string) => void;
  stderr?: (text: string) => void;
}

export type CheckFileKindOption = 'auto' | 'rcv' | 'rpetc-csv' | 'rpetc-xml' | 'bank';
export type DetectedFileKind = 'rcv' | 'rpetc-csv' | 'rpetc-xml' | 'bank-csv' | 'bank-ofx';

export interface ErrorEnvelope {
  ok: false;
  error: string;
  code: string;
  status?: number | undefined;
  detail?: unknown;
}

const AssessmentSummarySchema = z
  .object({
    /** Null for an invoice ceded before its first check. */
    id: z.string().nullable(),
    result: ControlResultSchema,
    reasonCode: z.string(),
    summary: z.string().optional(),
    cleanValidUntil: z.string().nullable().optional(),
    recordedAt: z.string().nullable().optional(),
  })
  .passthrough();

const ControlQueueItemSchema = z
  .object({
    obligationId: z.string(),
    issuerRut: z.string().optional(),
    folio: z.string().optional(),
    documentType: z.string().optional(),
    amountClp: z.number().optional(),
    latestAssessment: AssessmentSummarySchema.nullable().optional(),
  })
  .passthrough();

const QueueResponseSchema = z
  .object({
    count: z.number().int().nonnegative().optional(),
    items: z.array(ControlQueueItemSchema),
  })
  .passthrough();

const ReconciliationResponseSchema = z
  .object({
    count: z.number().int().nonnegative().optional(),
    latestBankSnapshot: z.record(z.unknown()).nullable().optional(),
    items: z.array(ControlQueueItemSchema),
  })
  .passthrough();

const DuplicatesResponseSchema = z
  .object({
    count: z.number().int().nonnegative().optional(),
    windowDays: z.number().int().nonnegative().optional(),
    latestRcvSnapshot: z.record(z.unknown()).nullable().optional(),
    items: z.array(ControlQueueItemSchema),
  })
  .passthrough();

const ClaimWindowResponseSchema = z
  .object({
    count: z.number().int().nonnegative().optional(),
    latestRcvSnapshot: z.record(z.unknown()).nullable().optional(),
    items: z.array(ControlQueueItemSchema),
  })
  .passthrough();

const PoliciesResponseSchema = z
  .object({
    count: z.number().int().nonnegative().optional(),
    policies: z.array(
      z
        .object({
          ruleKey: z.string(),
          version: z.number().optional(),
          mode: z.string(),
          shadowMatches: z.number().optional(),
          shadowConflicts: z.number().optional(),
          definition: z.record(z.unknown()).optional(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

const HealthResponseSchema = z
  .object({
    ok: z.boolean(),
    service: z.string().optional(),
    version: z.string().optional(),
  })
  .passthrough();

const McpToolsListResultSchema = z
  .object({
    tools: z.array(
      z
        .object({
          name: z.string(),
          description: z.string().optional(),
          inputSchema: z.unknown().optional(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

const McpToolCallResultSchema = z
  .object({
    content: z
      .array(
        z
          .object({
            type: z.string(),
            text: z.string().optional(),
          })
          .passthrough(),
      )
      .default([]),
    isError: z.boolean().optional(),
  })
  .passthrough();

const CheckFileKindSchema = z.enum(['auto', 'rcv', 'rpetc-csv', 'rpetc-xml', 'bank']);

const HexSha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
const HexFingerprintSchema = z.string().regex(/^[0-9a-f]{16}$/);

const SignedAuditBundleSchema = z
  .object({
    payload: z
      .object({
        schemaVersion: z.literal('cotejo.audit_bundle.v1'),
        exportedAt: z.string().min(1),
        asOfRecordedAt: z.string().min(1),
        tenantId: z.string().uuid(),
        legalEntityId: z.string().uuid(),
        issuerLabel: z.string().min(1),
        obligation: z.object({
          id: z.string().uuid(),
          issuerRut: z.string().min(1),
          folio: z.string().min(1),
          documentType: DocumentTypeSchema,
          amountClp: z.number().int().nonnegative(),
          issuedAt: z.string().min(1),
          recordedAt: z.string().min(1),
        }),
        ingestions: z.array(
          z.object({
            id: z.string().uuid(),
            source: z.string(),
            rawHash: z.string(),
            isDuplicate: z.boolean(),
            recordedAt: z.string().min(1),
          }),
        ),
        linkedCreditNotes: z.array(
          z.object({
            linkId: z.string().uuid(),
            creditNoteObligationId: z.string().uuid(),
            issuerRut: z.string().min(1),
            folio: z.string().min(1),
            documentType: DocumentTypeSchema,
            amountClp: z.number().int().nonnegative(),
            issuedAt: z.string().min(1),
            linkedAt: z.string().min(1),
          }),
        ),
        assessments: z.array(
          z.object({
            id: z.string().uuid(),
            controlKey: z.string().min(1),
            result: z.string().min(1),
            reasonCode: z.string().min(1),
            summary: z.string(),
            cleanValidUntil: z.string().nullable(),
            recordedAt: z.string().min(1),
          }),
        ),
        evidence: z.array(
          z.object({
            id: z.string().uuid(),
            kind: z.string().min(1),
            sourceSnapshotId: z.string().uuid(),
            payload: z.unknown(),
            effectiveAt: z.string().min(1),
            recordedAt: z.string().min(1),
          }),
        ),
        decisions: z.array(
          z.object({
            id: z.string().uuid(),
            assessmentId: z.string().uuid(),
            actorId: z.string().min(1),
            action: z.string().min(1),
            rationale: z.string(),
            recordedAt: z.string().min(1),
            events: z.array(
              z.object({
                id: z.string().uuid(),
                status: z.string().min(1),
                causedByAssessmentId: z.string().uuid().nullable(),
                reason: z.string(),
                recordedAt: z.string().min(1),
              }),
            ),
          }),
        ),
      })
      .strict(),
    integrity: z
      .object({
        algorithm: z.literal('HMAC-SHA256'),
        payloadSha256: HexSha256Schema,
        signature: HexSha256Schema,
        keyFingerprint: HexFingerprintSchema,
      })
      .strict(),
  })
  .strict();

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function canonicalizeJson(value: unknown): string {
  if (value === null) {
    return 'null';
  }
  const valueType = typeof value;
  if (valueType === 'boolean' || valueType === 'string') {
    return JSON.stringify(value);
  }
  if (valueType === 'number') {
    return Number.isFinite(value as number) ? JSON.stringify(value) : 'null';
  }
  if (valueType === 'undefined' || valueType === 'function' || valueType === 'symbol') {
    return 'null';
  }
  if (valueType === 'bigint') {
    return JSON.stringify((value as bigint).toString());
  }
  if (
    typeof value === 'object' &&
    value !== null &&
    'toJSON' in value &&
    typeof (value as { toJSON?: unknown }).toJSON === 'function'
  ) {
    return canonicalizeJson((value as { toJSON: () => unknown }).toJSON());
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => {
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') {
        return 'null';
      }
      return canonicalizeJson(item);
    });
    return `[${items.join(',')}]`;
  }

  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort(compareCodeUnits);
  const parts: string[] = [];
  for (const key of keys) {
    const entryValue = record[key];
    if (
      entryValue === undefined ||
      typeof entryValue === 'function' ||
      typeof entryValue === 'symbol'
    ) {
      continue;
    }
    parts.push(`${JSON.stringify(key)}:${canonicalizeJson(entryValue)}`);
  }
  return `{${parts.join(',')}}`;
}

function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

function hmacSha256Hex(secret: string, message: string): string {
  return crypto.createHmac('sha256', secret).update(message, 'utf8').digest('hex');
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length || a.length % 2 !== 0) {
    return false;
  }
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

export interface OfflineBundleVerificationResult {
  valid: boolean;
  reason: 'OK' | 'OK_HASH_ONLY' | 'INVALID_SCHEMA' | 'PAYLOAD_HASH_MISMATCH' | 'SIGNATURE_MISMATCH';
  hmacVerified: boolean;
  payloadSha256?: string | undefined;
  computedSha256?: string | undefined;
  keyFingerprint?: string | undefined;
  obligationId?: string | undefined;
  folio?: string | undefined;
  asOfRecordedAt?: string | undefined;
}

export function verifyAuditBundleOffline(
  bundle: unknown,
  signingSecret?: string,
): OfflineBundleVerificationResult {
  const parsed = SignedAuditBundleSchema.safeParse(bundle);
  if (!parsed.success) {
    return {
      valid: false,
      reason: 'INVALID_SCHEMA',
      hmacVerified: false,
    };
  }

  const rawPayload = (bundle as { payload: unknown }).payload;
  const computedSha256 = sha256Hex(canonicalizeJson(rawPayload));
  const { payload, integrity } = parsed.data;

  if (!timingSafeEqualHex(computedSha256, integrity.payloadSha256)) {
    return {
      valid: false,
      reason: 'PAYLOAD_HASH_MISMATCH',
      hmacVerified: false,
      payloadSha256: integrity.payloadSha256,
      computedSha256,
      keyFingerprint: integrity.keyFingerprint,
      obligationId: payload.obligation.id,
      folio: payload.obligation.folio,
      asOfRecordedAt: payload.asOfRecordedAt,
    };
  }

  if (signingSecret !== undefined) {
    if (signingSecret.length === 0) {
      return {
        valid: false,
        reason: 'SIGNATURE_MISMATCH',
        hmacVerified: false,
        payloadSha256: integrity.payloadSha256,
        computedSha256,
        keyFingerprint: integrity.keyFingerprint,
        obligationId: payload.obligation.id,
        folio: payload.obligation.folio,
        asOfRecordedAt: payload.asOfRecordedAt,
      };
    }

    const expectedSig = hmacSha256Hex(
      signingSecret,
      `${computedSha256}:${payload.tenantId}:${payload.legalEntityId}:${payload.asOfRecordedAt}`,
    );
    const expectedFingerprint = hmacSha256Hex(
      signingSecret,
      'cotejo:audit-bundle:key-fingerprint:v1',
    ).slice(0, 16);

    if (
      !timingSafeEqualHex(expectedSig, integrity.signature) ||
      !timingSafeEqualHex(expectedFingerprint, integrity.keyFingerprint)
    ) {
      return {
        valid: false,
        reason: 'SIGNATURE_MISMATCH',
        hmacVerified: false,
        payloadSha256: integrity.payloadSha256,
        computedSha256,
        keyFingerprint: integrity.keyFingerprint,
        obligationId: payload.obligation.id,
        folio: payload.obligation.folio,
        asOfRecordedAt: payload.asOfRecordedAt,
      };
    }

    return {
      valid: true,
      reason: 'OK',
      hmacVerified: true,
      payloadSha256: integrity.payloadSha256,
      computedSha256,
      keyFingerprint: integrity.keyFingerprint,
      obligationId: payload.obligation.id,
      folio: payload.obligation.folio,
      asOfRecordedAt: payload.asOfRecordedAt,
    };
  }

  return {
    valid: true,
    reason: 'OK_HASH_ONLY',
    hmacVerified: false,
    payloadSha256: integrity.payloadSha256,
    computedSha256,
    keyFingerprint: integrity.keyFingerprint,
    obligationId: payload.obligation.id,
    folio: payload.obligation.folio,
    asOfRecordedAt: payload.asOfRecordedAt,
  };
}

interface ParsedArgs {
  command: string | null;
  positionals: string[];
  global: {
    url?: string | undefined;
    apiKey?: string | undefined;
    cookie?: string | undefined;
    pretty: boolean;
    help: boolean;
    version: boolean;
  };
  flags: Map<string, string | boolean>;
}

const VALUE_FLAGS = new Set([
  'url',
  'api-key',
  'cookie',
  'window-days',
  'as-of',
  'args',
  'kind',
  'limit',
  'sample',
  'out',
  'secret',
  'domain',
  'access-mode',
  'availability',
  'operation',
  'verify-manifest',
  'trust-store',
  'status-url',
  'audience',
  'control-key',
]);

const BOOLEAN_FLAGS = new Set([
  'pretty',
  'help',
  'version',
  'all',
  'include-archived',
  'no-examples',
  'check-currency',
  'require-current',
]);

const ALLOWED_COMMAND_FLAGS: Record<string, ReadonlySet<string>> = {
  health: new Set(),
  queue: new Set(['all', 'limit']),
  reconciliation: new Set(['all', 'limit']),
  duplicates: new Set(['all', 'window-days', 'limit']),
  'claim-window': new Set(['all', 'limit']),
  audit: new Set(['as-of']),
  'audit-bundle': new Set(['as-of', 'out']),
  'verify-bundle': new Set(['secret']),
  'review-receipt': new Set(['as-of', 'audience', 'control-key', 'out']),
  'verify-receipt': new Set([
    'trust-store',
    'as-of',
    'check-currency',
    'status-url',
    'require-current',
  ]),
  policies: new Set(['include-archived']),
  'mcp-tools': new Set(),
  'mcp-call': new Set(['args']),
  'check-file': new Set(['kind', 'sample']),
  catalog: new Set(['domain', 'access-mode', 'availability', 'operation', 'no-examples', 'verify-manifest']),
};

export function renderHelpText(): string {
  return [
    `cotejo v${CLI_VERSION} — AX-First Robot CLI for Cotejo (Read-Only & Offline Inspection)`,
    '',
    'Usage:',
    '  cotejo <command> [arguments] [options]',
    '',
    'Commands:',
    '  health                                          Check server health (GET /api/health)',
    '  queue [--all] [--limit N]                       Inspect Control #1 cession queue (exit 2 on exceptions)',
    '  reconciliation [--all] [--limit N]              Inspect Control #2 bank reconciliation (exit 2 on exceptions)',
    '  duplicates [--all] [--window-days N]            Inspect Control #3 duplicate queue (exit 2 on exceptions)',
    '  claim-window [--all] [--limit N]                Inspect Control #4 8-day SII claim window (exit 2 on exceptions)',
    '  audit <obligationId> [--as-of ISO]              Fetch bitemporal obligation audit pack',
    '  audit-bundle <id> [--as-of ISO] [--out <path>]  Download signed tamper-evident bitemporal audit bundle',
    '  verify-bundle <path> [--secret <secret>]        100% offline SHA-256 + HMAC-SHA256 audit bundle verification',
    '  review-receipt <id> [--audience <aud>]          Download portable Ed25519 review receipt (cotejo.review_receipt.v1)',
    '          [--control-key <key>] [--as-of ISO] [--out <path>]',
    '  verify-receipt <path> --trust-store <store>     Standalone Ed25519 receipt verifier (zero account offline; optional --check-currency)',
    '          [--as-of ISO] [--check-currency] [--status-url <url>] [--require-current]',
    '  policies [--include-archived]                   List versioned policy rules',
    '  mcp-tools                                       List read-only / draft tools from POST /mcp',
    '  mcp-call <toolName> [--args \'<json>\']           Invoke a read-only / draft tool via POST /mcp',
    '  check-file <path> [--kind <kind>]               100% offline parser & sanity check (auto|rcv|rpetc-csv|rpetc-xml|bank)',
    '  catalog [--domain <d>] [--access-mode <m>]      100% offline versioned capability catalog (zero account/network/secrets)',
    '          [--availability <s>] [--operation <id>]',
    '          [--no-examples] [--verify-manifest <p>]',
    '',
    'Global Options:',
    `  --url <baseUrl>        API base URL (env: COTEJO_URL, default: ${DEFAULT_COTEJO_URL})`,
    '  --api-key <key>        MCP Bearer API key (env: COTEJO_API_KEY)',
    '  --cookie <cookie>      Session Cookie header for human /api/* endpoints (env: COTEJO_COOKIE)',
    '  --pretty               Render human-readable table/summary output (default: compact JSON)',
    '  -h, --help             Show this help message',
    '  -v, --version          Print CLI version',
    '',
    'Exit Codes:',
    '  0  Clean / OK',
    '  1  Usage, network, authentication, file, or parse error',
    '  2  Exceptions/missing_evidence found, audit bundle verification failed, or a checked file the upload would refuse',
  ].join('\n');
}

function parseArgv(argv: readonly string[]): ParsedArgs {
  const global: ParsedArgs['global'] = {
    pretty: false,
    help: false,
    version: false,
  };
  const flags = new Map<string, string | boolean>();
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;

    if (token === '--') {
      for (let j = i + 1; j < argv.length; j += 1) {
        positionals.push(argv[j]!);
      }
      break;
    }

    if (token === '-h' || token === '--help') {
      global.help = true;
      continue;
    }
    if (token === '-v' || token === '--version') {
      global.version = true;
      continue;
    }

    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      const rawName = eqIdx >= 0 ? token.slice(2, eqIdx) : token.slice(2);
      const inlineValue = eqIdx >= 0 ? token.slice(eqIdx + 1) : undefined;

      if (BOOLEAN_FLAGS.has(rawName)) {
        if (inlineValue !== undefined) {
          throw new CliError(
            'USAGE_ERROR',
            `Flag --${rawName} does not take a value (received "${inlineValue}").`,
          );
        }
        if (rawName === 'pretty') {
          global.pretty = true;
        } else {
          flags.set(rawName, true);
        }
        continue;
      }

      if (VALUE_FLAGS.has(rawName)) {
        let value: string | undefined = inlineValue;
        if (value === undefined) {
          const next = argv[i + 1];
          if (next === undefined) {
            throw new CliError('USAGE_ERROR', `Missing required value for --${rawName}.`);
          }
          value = next;
          i += 1;
        }
        if (rawName === 'url') {
          global.url = value;
        } else if (rawName === 'api-key') {
          global.apiKey = value;
        } else if (rawName === 'cookie') {
          global.cookie = value;
        } else {
          flags.set(rawName, value);
        }
        continue;
      }

      throw new CliError('USAGE_ERROR', `Unknown flag "--${rawName}". Run with --help for usage.`);
    }

    if (token.startsWith('-') && token.length > 1) {
      throw new CliError('USAGE_ERROR', `Unknown short flag "${token}". Run with --help for usage.`);
    }

    positionals.push(token);
  }

  const command = positionals[0] ?? null;
  const restPositionals = positionals.slice(1);

  if (command && ALLOWED_COMMAND_FLAGS[command]) {
    const allowed = ALLOWED_COMMAND_FLAGS[command]!;
    for (const flagName of flags.keys()) {
      if (!allowed.has(flagName)) {
        throw new CliError(
          'USAGE_ERROR',
          `Flag --${flagName} is not supported by command "${command}".`,
        );
      }
    }
  }

  return {
    command,
    positionals: restPositionals,
    global,
    flags,
  };
}

function parseNonNegativeIntFlag(
  flags: Map<string, string | boolean>,
  name: string,
  min = 0,
): number | undefined {
  const raw = flags.get(name);
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) {
    throw new CliError('USAGE_ERROR', `Flag --${name} must be an integer >= ${min}.`);
  }
  const value = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(value) || value < min) {
    throw new CliError('USAGE_ERROR', `Flag --${name} must be an integer >= ${min}.`);
  }
  return value;
}

interface VerdictCounts {
  exceptionCount: number;
  missingEvidenceCount: number;
  cleanCount: number;
  notApplicableCount: number;
  hasExceptions: boolean;
}

function countItemVerdicts(
  items: readonly Array<{ latestAssessment?: { result: ControlResult } | null | undefined }>[number][],
): VerdictCounts {
  let exceptionCount = 0;
  let missingEvidenceCount = 0;
  let cleanCount = 0;
  let notApplicableCount = 0;

  for (const item of items) {
    const verdict = item.latestAssessment?.result ?? 'missing_evidence';
    if (verdict === 'exception') {
      exceptionCount += 1;
    } else if (verdict === 'missing_evidence') {
      missingEvidenceCount += 1;
    } else if (verdict === 'clean') {
      cleanCount += 1;
    } else {
      notApplicableCount += 1;
    }
  }

  return {
    exceptionCount,
    missingEvidenceCount,
    cleanCount,
    notApplicableCount,
    hasExceptions: exceptionCount > 0 || missingEvidenceCount > 0,
  };
}

const SNIFFED_KIND_TO_CLI = {
  sii_rcv_csv: 'rcv',
  sii_rpetc_csv: 'rpetc-csv',
  sii_rpetc_xml: 'rpetc-xml',
  bank_csv: 'bank',
  bank_ofx: 'bank',
} as const;

/** Decodes the file and resolves its kind with the same sniffer the web uploads use. */
function resolveOfflineFile(
  filePath: string,
  raw: string | Uint8Array,
  requestedKind: CheckFileKindOption,
): { content: string; kind: Exclude<CheckFileKindOption, 'auto'>; sniffed: SniffedFinancialFile } {
  const sniffed = sniffFinancialFile({
    filename: path.basename(filePath),
    ...(typeof raw === 'string' ? { contentText: raw } : { bytes: raw }),
  });
  if (sniffed.decodedText === null) {
    throw new CliError('PARSE_ERROR', sniffed.guidance ?? 'File could not be decoded.', {
      detail: { reasonCode: sniffed.reasonCode, guidance: sniffed.guidance },
    });
  }
  if (requestedKind !== 'auto') {
    return { content: sniffed.decodedText, kind: requestedKind, sniffed };
  }
  if (sniffed.kind === 'unsupported' || sniffed.kind === 'unknown') {
    throw new CliError(
      'PARSE_ERROR',
      `${sniffed.guidance ?? 'Could not auto-detect file kind.'} (--kind rcv|rpetc-csv|rpetc-xml|bank)`,
      { detail: { reasonCode: sniffed.reasonCode, guidance: sniffed.guidance } },
    );
  }
  return { content: sniffed.decodedText, kind: SNIFFED_KIND_TO_CLI[sniffed.kind], sniffed };
}

export interface CheckFileSummary {
  /** False when the web upload would refuse this file. */
  ok: boolean;
  command: 'check-file';
  path: string;
  reasonCode: SniffedFinancialFile['reasonCode'];
  guidance: string | null;
  coveredPeriod: SniffedFinancialFile['coveredPeriod'];
  /** Company the file belongs to. The caller must compare it: this command knows no company. */
  holderRut: string | null;
  kind: DetectedFileKind;
  rowCount: number;
  payloadSha256: string;
  warnings: string[];
  /** Bank statements only: what was read, to compare with the bank. */
  reading?: ReturnType<typeof summarizeBankReading>;
  /** Bank statements and purchases. In purchases, any of these may be a lost credit note. */
  notRead?: BankRowNotRead[];
  deduplicatedFitIds?: string[] | undefined;
  sampleRows: Array<Record<string, unknown>>;
}

function serializeCheckFile(
  filePath: string,
  raw: string | Uint8Array,
  requestedKind: CheckFileKindOption,
  sampleLimit: number,
): CheckFileSummary {
  const { content, kind: effectiveKind, sniffed } = resolveOfflineFile(
    filePath,
    raw,
    requestedKind,
  );
  const base = {
    ok: sniffed.reasonCode === null,
    command: 'check-file' as const,
    path: filePath,
    reasonCode: sniffed.reasonCode,
    guidance: sniffed.guidance,
    coveredPeriod: sniffed.coveredPeriod,
    holderRut: sniffed.detectedHolderRut,
  };

  try {
    if (effectiveKind === 'rcv') {
      // The sniffer also knows the other sheets of an Excel file.
      const parsed =
        sniffed.purchases ?? parseSiiRcvCsv(content, { filename: path.basename(filePath) });
      if (parsed.error) {
        throw new CliError('PARSE_ERROR', parsed.error.guidanceEs, {
          detail: { reasonCode: parsed.error.code, guidance: parsed.error.guidanceEs },
        });
      }
      return {
        ...base,
        kind: 'rcv',
        rowCount: parsed.rows.length,
        payloadSha256: parsed.payloadSha256,
        warnings: parsed.warnings,
        notRead: parsed.notRead,
        sampleRows: parsed.rows.slice(0, sampleLimit).map((r) => ({
          issuerRut: r.issuerRut,
          issuerName: r.issuerName,
          documentType: r.documentType,
          folio: r.folio,
          amountClp: r.amountClp,
          issuedAt: r.issuedAt.toISOString(),
          rawHash: r.rawHash,
        })),
      };
    }

    if (effectiveKind === 'rpetc-csv') {
      const parsed = parseSiiRpetcCsv(content);
      return {
        ...base,
        kind: 'rpetc-csv',
        rowCount: parsed.cessions.length,
        payloadSha256: parsed.payloadSha256,
        warnings: parsed.warnings,
        sampleRows: parsed.cessions.slice(0, sampleLimit).map((c) => ({
          issuerRut: c.issuerRut,
          documentType: c.documentType,
          folio: c.folio,
          cessionaireRut: c.cessionaireRut,
          cessionaireName: c.cessionaireName,
          effectiveAt: c.effectiveAt.toISOString(),
          rawHash: c.rawHash,
        })),
      };
    }

    if (effectiveKind === 'rpetc-xml') {
      const parsed = parseSiiRpetcXml(content);
      return {
        ...base,
        kind: 'rpetc-xml',
        rowCount: parsed.cessions.length,
        payloadSha256: parsed.payloadSha256,
        warnings: parsed.warnings,
        sampleRows: parsed.cessions.slice(0, sampleLimit).map((c) => ({
          issuerRut: c.issuerRut,
          documentType: c.documentType,
          folio: c.folio,
          cessionaireRut: c.cessionaireRut,
          cessionaireName: c.cessionaireName,
          effectiveAt: c.effectiveAt.toISOString(),
          rawHash: c.rawHash,
        })),
      };
    }

    // The sniffer also knows the other sheets of an Excel file.
    const parsed = sniffed.bank ?? parseBankStatement(content);
    return {
      ...base,
      kind: parsed.format === 'ofx' ? 'bank-ofx' : 'bank-csv',
      rowCount: parsed.transactions.length,
      payloadSha256: parsed.payloadSha256,
      warnings: parsed.warnings,
      reading: summarizeBankReading(parsed),
      notRead: parsed.notRead,
      deduplicatedFitIds: parsed.deduplicatedFitIds,
      sampleRows: parsed.transactions.slice(0, sampleLimit).map((tx) => ({
        fitId: tx.fitId,
        direction: tx.direction,
        amountClp: tx.amountClp,
        postedAt: tx.postedAt.toISOString(),
        counterpartyRut: tx.counterpartyRut,
        counterpartyName: tx.counterpartyName,
        referenceFolio: tx.referenceFolio,
        description: tx.description,
      })),
    };
  } catch (err) {
    if (err instanceof CliError) throw err;
    throw new CliError(
      'PARSE_ERROR',
      `Failed to parse ${filePath} as ${effectiveKind}: ${err instanceof Error ? err.message : String(err)}`,
      { detail: { reasonCode: sniffed.reasonCode, guidance: sniffed.guidance } },
    );
  }
}

function formatTable(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const widths = headers.map((h, colIdx) => {
    let max = h.length;
    for (const row of rows) {
      const cell = row[colIdx] ?? '';
      if (cell.length > max) max = cell.length;
    }
    return max;
  });

  const padRow = (cells: readonly string[]) =>
    cells.map((cell, idx) => cell.padEnd(widths[idx] ?? cell.length)).join('  ');

  const separator = widths.map((w) => '-'.repeat(w)).join('  ');
  return [padRow(headers), separator, ...rows.map(padRow)].join('\n');
}

function formatClp(amount: number | undefined): string {
  if (amount === undefined) return '-';
  return `$${amount.toLocaleString('en-US')}`;
}

function renderPrettyOutput(payload: Record<string, unknown>): string {
  const command = payload['command'];

  if (command === 'health') {
    const service = String(payload['service'] ?? 'cotejo-server');
    const version = String(payload['version'] ?? 'unknown');
    const url = String(payload['url'] ?? '');
    return `OK  ${service} v${version} (${url})`;
  }

  if (
    command === 'queue' ||
    command === 'reconciliation' ||
    command === 'duplicates' ||
    command === 'claim-window'
  ) {
    const title =
      command === 'queue'
        ? 'Cotejo Cession Queue'
        : command === 'reconciliation'
          ? 'Cotejo Bank Reconciliation'
          : command === 'duplicates'
            ? 'Cotejo Duplicate Obligations'
            : 'Cotejo 8-Day SII Claim Window (Ley 19.983)';
    const filter = String(payload['filter'] ?? 'exceptions');
    const count = Number(payload['count'] ?? 0);
    const exCount = Number(payload['exceptionCount'] ?? 0);
    const missCount = Number(payload['missingEvidenceCount'] ?? 0);
    const items = Array.isArray(payload['items'])
      ? (payload['items'] as Array<Record<string, unknown>>)
      : [];

    const header = `${title} [${filter}] — ${count} item(s) (${exCount} exception, ${missCount} missing_evidence)`;
    if (items.length === 0) {
      return `${header}\nNo matching items.`;
    }

    if (command === 'claim-window') {
      const rows = items.map((item) => {
        const assessment = (item['latestAssessment'] ?? null) as Record<string, unknown> | null;
        const irrevocable = Boolean(item['irrevocablyAccepted']);
        const daysRem = item['daysRemaining'];
        const countdown = irrevocable
          ? 'IRREVOCABLE'
          : typeof daysRem === 'number'
            ? `${daysRem}d`
            : '-';
        const flags: string[] = [];
        if (item['isCeded'] === true) flags.push('CEDED');
        if (typeof item['linkedCreditNoteCount'] === 'number' && item['linkedCreditNoteCount'] > 0) {
          flags.push(`NC:${item['linkedCreditNoteCount']}`);
        }
        return [
          String(item['obligationId'] ?? '').slice(0, 12),
          String(item['issuerRut'] ?? '-'),
          String(item['documentType'] ?? '-'),
          String(item['folio'] ?? '-'),
          formatClp(typeof item['amountClp'] === 'number' ? item['amountClp'] : undefined),
          countdown,
          flags.length > 0 ? flags.join(',') : '-',
          String(assessment?.['result'] ?? 'missing_evidence'),
          String(assessment?.['reasonCode'] ?? 'NO_ASSESSMENT'),
        ];
      });

      return `${header}\n\n${formatTable(
        ['OBLIGATION', 'ISSUER RUT', 'DOC', 'FOLIO', 'AMOUNT CLP', 'WINDOW', 'LEY 19.983', 'VERDICT', 'REASON'],
        rows,
      )}`;
    }

    const rows = items.map((item) => {
      const assessment = (item['latestAssessment'] ?? null) as Record<string, unknown> | null;
      return [
        String(item['obligationId'] ?? '').slice(0, 12),
        String(item['issuerRut'] ?? '-'),
        String(item['documentType'] ?? '-'),
        String(item['folio'] ?? '-'),
        formatClp(typeof item['amountClp'] === 'number' ? item['amountClp'] : undefined),
        String(assessment?.['result'] ?? 'missing_evidence'),
        String(assessment?.['reasonCode'] ?? 'NO_ASSESSMENT'),
      ];
    });

    return `${header}\n\n${formatTable(
      ['OBLIGATION', 'ISSUER RUT', 'DOC', 'FOLIO', 'AMOUNT CLP', 'VERDICT', 'REASON'],
      rows,
    )}`;
  }

  if (command === 'policies') {
    const policies = Array.isArray(payload['policies'])
      ? (payload['policies'] as Array<Record<string, unknown>>)
      : [];
    const header = `Cotejo Policies — ${policies.length} rule(s)`;
    if (policies.length === 0) {
      return `${header}\nNo policies found.`;
    }
    const rows = policies.map((p) => {
      const def = (p['definition'] ?? null) as Record<string, unknown> | null;
      return [
        String(p['ruleKey'] ?? '-'),
        `v${String(p['version'] ?? '?')}`,
        String(p['mode'] ?? '-'),
        String(p['shadowMatches'] ?? 0),
        String(p['shadowConflicts'] ?? 0),
        String(def?.['recommendedAction'] ?? '-'),
      ];
    });
    return `${header}\n\n${formatTable(
      ['RULE KEY', 'VER', 'MODE', 'MATCHES', 'CONFLICTS', 'RECOMMENDED ACTION'],
      rows,
    )}`;
  }

  if (command === 'mcp-tools') {
    const tools = Array.isArray(payload['tools'])
      ? (payload['tools'] as Array<Record<string, unknown>>)
      : [];
    const header = `Cotejo MCP Tools (Read-Only + Draft-Only) — ${tools.length} tool(s)`;
    if (tools.length === 0) {
      return `${header}\nNo tools registered.`;
    }
    const rows = tools.map((t) => [
      String(t['name'] ?? '-'),
      String(t['description'] ?? '').slice(0, 80),
    ]);
    return `${header}\n\n${formatTable(['TOOL', 'DESCRIPTION'], rows)}`;
  }

  if (command === 'check-file') {
    const kind = String(payload['kind'] ?? 'unknown');
    const period = payload['coveredPeriod'] as SniffedFinancialFile['coveredPeriod'];
    const filePath = String(payload['path'] ?? '');
    const rowCount = Number(payload['rowCount'] ?? 0);
    const sha = String(payload['payloadSha256'] ?? '');
    const warnings = Array.isArray(payload['warnings'])
      ? (payload['warnings'] as string[])
      : [];
    const sampleRows = Array.isArray(payload['sampleRows'])
      ? (payload['sampleRows'] as Array<Record<string, unknown>>)
      : [];

    const lines = [
      `Offline Check ${payload['ok'] ? 'OK' : 'FAILED'}: ${filePath}`,
      ...(payload['ok'] ? [] : [`  Reason:   ${payload['reasonCode']}: ${payload['guidance']}`]),
      ...(payload['ok'] && payload['guidance'] ? [`  Notice:   ${payload['guidance']}`] : []),
      `  Kind:     ${kind}`,
      `  Company:  ${payload['holderRut'] ?? 'not stated in the file'}`,
      ...(period ? [`  Period:   ${period.from} to ${period.to}`] : []),
      `  Rows:     ${rowCount}`,
      `  SHA-256:  ${sha}`,
      `  Warnings: ${warnings.length}`,
    ];
    if (warnings.length > 0) {
      for (const w of warnings.slice(0, 5)) {
        lines.push(`    - ${w}`);
      }
    }
    if (sampleRows.length > 0) {
      lines.push('');
      lines.push(`Sample (${sampleRows.length} of ${rowCount}):`);
      lines.push(JSON.stringify(sampleRows, null, 2));
    }
    return lines.join('\n');
  }

  if (command === 'audit-bundle') {
    const savedTo = String(payload['savedTo'] ?? '');
    const folio = String(payload['folio'] ?? '-');
    const obligationId = String(payload['obligationId'] ?? '-');
    const sha = String(payload['payloadSha256'] ?? '');
    const sig = String(payload['signature'] ?? '');
    return [
      `Signed Audit Bundle Saved: ${savedTo}`,
      `  Obligation: ${obligationId} (Folio ${folio})`,
      `  SHA-256:    ${sha}`,
      `  HMAC:       ${sig}`,
    ].join('\n');
  }

  if (command === 'verify-bundle') {
    const valid = Boolean(payload['valid']);
    const reason = String(payload['reason'] ?? 'UNKNOWN');
    const filePath = String(payload['path'] ?? '');
    const hmacVerified = Boolean(payload['hmacVerified']);
    const computedSha = String(payload['computedSha256'] ?? '-');
    const statusLabel = valid ? 'VALID' : 'INVALID';
    return [
      `Audit Bundle Verification ${statusLabel} [${reason}]: ${filePath}`,
      `  HMAC Verified: ${hmacVerified ? 'yes' : 'no (hash-only)'}`,
      `  Computed SHA:  ${computedSha}`,
    ].join('\n');
  }

  if (command === 'verify-receipt') {
    const local = (payload['localVerification'] ?? {}) as Record<string, unknown>;
    const currency = (payload['currencyVerification'] ?? {}) as Record<string, unknown>;
    const authz = (payload['authorization'] ?? {}) as Record<string, unknown>;
    const filePath = String(payload['path'] ?? '');
    const localOk = Boolean(local['integrityValid']) && Boolean(local['provenanceValid']);
    return [
      `Review Receipt Verification [${localOk ? 'LOCAL_OK' : 'LOCAL_FAILED'} / currency=${String(currency['status'] ?? 'unknown')}]: ${filePath}`,
      `  Issuer Org:             ${String(payload['organizationId'] ?? '-')}`,
      `  Local Integrity/Ed25519:${localOk ? ' valid' : ' INVALID'} (${String(local['reasonCode'] ?? '-')})`,
      `  Locally Expired:        ${Boolean(local['locallyExpired']) ? 'yes' : 'no'}`,
      `  Currency Status:        ${String(currency['status'] ?? 'unknown')} (${String(currency['mode'] ?? 'offline_unconfirmed')})`,
      `  Current Evidence OK:    ${Boolean(authz['mayUseAsCurrentEvidence']) ? 'yes' : `no (${String(authz['blockedReason'] ?? 'blocked')})`}`,
      `  Authorizes Payment:     no (never)`,
      `  Grants Source Files:    no (never)`,
    ].join('\n');
  }

  if (command === 'review-receipt') {
    const savedTo = String(payload['savedTo'] ?? '');
    const receiptId = String(payload['receiptId'] ?? '-');
    const orgId = String(payload['organizationId'] ?? '-');
    const kid = String(payload['kid'] ?? '-');
    return [
      `Portable Review Receipt Saved: ${savedTo}`,
      `  Receipt ID:   ${receiptId}`,
      `  Organization: ${orgId}`,
      `  Key ID (kid): ${kid}`,
    ].join('\n');
  }

  if (command === 'catalog') {
    if (payload['mode'] === 'verify-manifest') {
      const activated = Boolean(payload['activated']);
      const filePath = String(payload['path'] ?? '');
      const statusLabel = activated ? 'ACTIVATED' : 'REJECTED';
      const code = String(payload['code'] ?? 'OK');
      const lines = [
        `Capability Catalog Verification ${statusLabel} [${code}]: ${filePath}`,
      ];
      if (typeof payload['governanceDigest'] === 'string') {
        lines.push(`  Governance SHA: ${payload['governanceDigest']}`);
      }
      if (typeof payload['catalogDigest'] === 'string') {
        lines.push(`  Catalog SHA:    ${payload['catalogDigest']}`);
      }
      if (typeof payload['message'] === 'string') {
        lines.push(`  Detail:         ${payload['message']}`);
      }
      return lines.join('\n');
    }

    const schemaVersion = String(payload['schemaVersion'] ?? '-');
    const catalogVersion = String(payload['catalogVersion'] ?? '-');
    const publishedOn = String(payload['publishedOn'] ?? '-');
    const governance = (payload['governance'] ?? null) as Record<string, unknown> | null;
    const summary = (payload['summary'] ?? null) as Record<string, unknown> | null;
    const byAvail = (summary?.['byAvailabilityStatus'] ?? null) as Record<string, unknown> | null;
    const ops = Array.isArray(payload['operations'])
      ? (payload['operations'] as Array<Record<string, unknown>>)
      : [];

    const header = [
      `Cotejo Capability Catalog (${schemaVersion} · v${catalogVersion} · published ${publishedOn})`,
      `  Discovery: 100% offline — zero account, zero credentials, zero network, zero business actions`,
      `  Summary:   ${String(summary?.['totalOperations'] ?? ops.length)} operation(s) · ${String(byAvail?.['available_file'] ?? 0)} available by file · ${String(summary?.['liveConnectionsVerifiedCount'] ?? 0)} verified live`,
      `  Gov SHA:   ${String(governance?.['reviewRequiredDigest'] ?? '-')}`,
    ].join('\n');

    if (ops.length === 0) {
      return `${header}\n\nNo matching operations.`;
    }

    const rows = ops.map((op) => {
      const source = (op['officialSource'] ?? null) as Record<string, unknown> | null;
      return [
        String(op['operationId'] ?? '-'),
        String(op['domain'] ?? '-'),
        String(op['accessMode'] ?? '-'),
        String(op['availabilityStatus'] ?? '-'),
        op['availableInProduction'] === true ? 'yes' : 'no',
        String(source?.['reviewedOn'] ?? '-'),
        `v${String(op['version'] ?? '?')}`,
      ];
    });

    return `${header}\n\n${formatTable(
      ['OPERATION', 'DOMAIN', 'ACCESS MODE', 'AVAILABILITY', 'PROD', 'REVIEWED', 'VER'],
      rows,
    )}`;
  }

  return JSON.stringify(payload, null, 2);
}

function writeSuccess(
  stdout: (text: string) => void,
  payload: Record<string, unknown>,
  pretty: boolean,
): void {
  const rendered = pretty ? renderPrettyOutput(payload) : JSON.stringify(payload);
  stdout(`${rendered}\n`);
}

function writeError(
  stderr: (text: string) => void,
  err: unknown,
  pretty: boolean,
): void {
  const envelope: ErrorEnvelope =
    err instanceof CliError
      ? {
          ok: false,
          error: err.message,
          code: err.code,
          ...(err.status !== undefined ? { status: err.status } : {}),
          ...(err.detail !== undefined ? { detail: err.detail } : {}),
        }
      : {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          code: 'UNEXPECTED_ERROR',
        };

  const rendered = pretty ? JSON.stringify(envelope, null, 2) : JSON.stringify(envelope);
  stderr(`${rendered}\n`);
}

/**
 * Pure, injectable entrypoint for `@cotejo/cli`.
 * Never calls `process.exit()` — returns deterministic exit code (`0`, `1`, or `2`).
 */
export async function runCli(
  argv: readonly string[],
  deps: CliDeps = {},
): Promise<ExitCode> {
  const env = deps.env ?? process.env;
  const stdout = deps.stdout ?? ((text: string) => process.stdout.write(text));
  const stderr = deps.stderr ?? ((text: string) => process.stderr.write(text));
  const resolveCliPath = (p: string): string => {
    if (path.isAbsolute(p)) return p;
    const initCwd = env['INIT_CWD'];
    return initCwd ? path.resolve(initCwd, p) : p;
  };
  const readFile = deps.readFile ?? ((p: string) => fs.readFile(resolveCliPath(p)));
  const writeFile =
    deps.writeFile ?? ((p: string, content: string) => fs.writeFile(resolveCliPath(p), content, 'utf8'));
  const prettyHint = argv.includes('--pretty');

  try {
    const parsed = parseArgv(argv);
    const pretty = parsed.global.pretty;

    if (parsed.global.help || (!parsed.command && !parsed.global.version)) {
      stdout(`${renderHelpText()}\n`);
      return EXIT_CODES.OK;
    }

    if (parsed.global.version && !parsed.command) {
      const payload = { ok: true, name: '@cotejo/cli', version: CLI_VERSION };
      stdout(
        pretty
          ? `@cotejo/cli v${CLI_VERSION}\n`
          : `${JSON.stringify(payload)}\n`,
      );
      return EXIT_CODES.OK;
    }

    const command = parsed.command!;
    if (!(command in ALLOWED_COMMAND_FLAGS)) {
      throw new CliError(
        'UNKNOWN_COMMAND',
        `Unknown command "${command}". Run with --help to list supported read-only commands.`,
      );
    }

    // 100% OFFLINE capability catalog discovery & manifest verification (zero account, credentials, or network)
    if (command === 'catalog') {
      if (parsed.positionals.length > 0) {
        throw new CliError(
          'USAGE_ERROR',
          `Command "catalog" does not accept positional arguments (received "${parsed.positionals[0]}").`,
        );
      }

      const verifyPath = parsed.flags.get('verify-manifest');
      if (typeof verifyPath === 'string') {
        const incompatible = ['domain', 'access-mode', 'availability', 'operation', 'no-examples'].filter(
          (f) => parsed.flags.has(f),
        );
        if (incompatible.length > 0) {
          throw new CliError(
            'USAGE_ERROR',
            `Flag --verify-manifest cannot be combined with: ${incompatible.map((f) => `--${f}`).join(', ')}.`,
          );
        }

        let rawContent: string;
        try {
          const raw = await readFile(verifyPath);
          rawContent = typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8');
        } catch (err) {
          throw new CliError(
            'FILE_READ_ERROR',
            `Could not read catalog manifest "${verifyPath}": ${err instanceof Error ? err.message : String(err)}`,
          );
        }

        let candidate: unknown;
        try {
          candidate = JSON.parse(rawContent) as unknown;
        } catch (err) {
          throw new CliError(
            'PARSE_ERROR',
            `Could not parse JSON in "${verifyPath}": ${err instanceof Error ? err.message : String(err)}`,
          );
        }

        const activation = activateCapabilityCatalog(candidate, {
          baselineCatalog: BUILT_IN_CAPABILITY_CATALOG,
        });

        if (!activation.ok) {
          writeSuccess(
            stdout,
            {
              ok: false,
              command: 'catalog',
              mode: 'verify-manifest',
              path: verifyPath,
              activated: false,
              code: activation.code,
              message: activation.message,
              ...(activation.issues ? { issues: activation.issues } : {}),
              ...(activation.findings ? { findings: activation.findings } : {}),
              ...(activation.diff ? { diff: activation.diff } : {}),
              ...(activation.expectedDigest ? { expectedDigest: activation.expectedDigest } : {}),
              ...(activation.actualDigest ? { actualDigest: activation.actualDigest } : {}),
            },
            pretty,
          );
          return EXIT_CODES.EXCEPTIONS_FOUND;
        }

        writeSuccess(
          stdout,
          {
            ok: true,
            command: 'catalog',
            mode: 'verify-manifest',
            path: verifyPath,
            activated: true,
            schemaVersion: activation.catalog.schemaVersion,
            catalogVersion: activation.catalog.catalogVersion,
            publishedOn: activation.catalog.publishedOn,
            governanceDigest: activation.governanceDigest,
            catalogDigest: activation.catalogDigest,
          },
          pretty,
        );
        return EXIT_CODES.OK;
      }

      const rawDomain = parsed.flags.get('domain');
      const domain =
        typeof rawDomain === 'string'
          ? (() => {
              const p = CapabilityDomainSchema.safeParse(rawDomain);
              if (!p.success) {
                throw new CliError(
                  'USAGE_ERROR',
                  `Invalid --domain "${rawDomain}". Expected one of: ${CapabilityDomainSchema.options.join(', ')}.`,
                );
              }
              return p.data;
            })()
          : undefined;

      const rawAccessMode = parsed.flags.get('access-mode');
      const accessMode =
        typeof rawAccessMode === 'string'
          ? (() => {
              const p = CapabilityAccessModeSchema.safeParse(rawAccessMode);
              if (!p.success) {
                throw new CliError(
                  'USAGE_ERROR',
                  `Invalid --access-mode "${rawAccessMode}". Expected one of: ${CapabilityAccessModeSchema.options.join(', ')}.`,
                );
              }
              return p.data;
            })()
          : undefined;

      const rawAvailability = parsed.flags.get('availability');
      const availabilityStatus =
        typeof rawAvailability === 'string'
          ? (() => {
              const p = CapabilityAvailabilityStatusSchema.safeParse(rawAvailability);
              if (!p.success) {
                throw new CliError(
                  'USAGE_ERROR',
                  `Invalid --availability "${rawAvailability}". Expected one of: ${CapabilityAvailabilityStatusSchema.options.join(', ')}.`,
                );
              }
              return p.data;
            })()
          : undefined;

      const rawOperation = parsed.flags.get('operation');
      const operationId = typeof rawOperation === 'string' ? rawOperation : undefined;
      const includeExamples = parsed.flags.get('no-examples') !== true;

      const result = queryCapabilityCatalog({
        domain,
        accessMode,
        availabilityStatus,
        operationId,
        includeExamples,
      });

      if (operationId !== undefined && result.operations.length === 0) {
        throw new CliError(
          'OPERATION_NOT_FOUND',
          `Unknown capability operation "${operationId}". Run "cotejo catalog" to list registered operations.`,
        );
      }

      writeSuccess(
        stdout,
        {
          ok: true,
          command: 'catalog',
          ...result,
        },
        pretty,
      );
      return EXIT_CODES.OK;
    }

    // 100% OFFLINE command (zero network/server required)
    if (command === 'check-file') {
      const filePath = parsed.positionals[0];
      if (!filePath) {
        throw new CliError(
          'USAGE_ERROR',
          'Missing required file path. Usage: cotejo check-file <path> [--kind auto|rcv|rpetc-csv|rpetc-xml|bank]',
        );
      }

      const rawKind = parsed.flags.get('kind');
      const kindParsed = CheckFileKindSchema.safeParse(rawKind ?? 'auto');
      if (!kindParsed.success) {
        throw new CliError(
          'USAGE_ERROR',
          `Invalid --kind "${String(rawKind)}". Expected one of: auto, rcv, rpetc-csv, rpetc-xml, bank.`,
        );
      }

      const sampleLimit = parseNonNegativeIntFlag(parsed.flags, 'sample', 0) ?? 5;

      let content: string | Uint8Array;
      try {
        content = await readFile(filePath);
      } catch (err) {
        throw new CliError(
          'FILE_READ_ERROR',
          `Could not read file "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      const summary = serializeCheckFile(filePath, content, kindParsed.data, sampleLimit);
      writeSuccess(stdout, { ...summary }, pretty);
      return summary.ok ? EXIT_CODES.OK : EXIT_CODES.EXCEPTIONS_FOUND;
    }

    // 100% OFFLINE tamper-evident audit bundle verification (zero network/server required)
    if (command === 'verify-bundle') {
      const filePath = parsed.positionals[0];
      if (!filePath) {
        throw new CliError(
          'USAGE_ERROR',
          'Missing required file path. Usage: cotejo verify-bundle <filepath> [--secret <secret>]',
        );
      }

      let rawContent: string;
      try {
        const raw = await readFile(filePath);
        rawContent = typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8');
      } catch (err) {
        throw new CliError(
          'FILE_READ_ERROR',
          `Could not read file "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      let parsedBundle: unknown;
      try {
        parsedBundle = JSON.parse(rawContent) as unknown;
      } catch (err) {
        throw new CliError(
          'PARSE_ERROR',
          `Could not parse JSON in "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      const hasSecretFlag = parsed.flags.has('secret');
      const secret = hasSecretFlag
        ? String(parsed.flags.get('secret'))
        : env['COTEJO_SIGNING_SECRET'];

      const verification = verifyAuditBundleOffline(parsedBundle, secret);
      const output: Record<string, unknown> = {
        ok: verification.valid,
        command: 'verify-bundle',
        path: filePath,
        valid: verification.valid,
        reason: verification.reason,
        hmacVerified: verification.hmacVerified,
        ...(verification.payloadSha256 !== undefined
          ? { payloadSha256: verification.payloadSha256 }
          : {}),
        ...(verification.computedSha256 !== undefined
          ? { computedSha256: verification.computedSha256 }
          : {}),
        ...(verification.keyFingerprint !== undefined
          ? { keyFingerprint: verification.keyFingerprint }
          : {}),
        ...(verification.obligationId !== undefined
          ? { obligationId: verification.obligationId }
          : {}),
        ...(verification.folio !== undefined ? { folio: verification.folio } : {}),
        ...(verification.asOfRecordedAt !== undefined
          ? { asOfRecordedAt: verification.asOfRecordedAt }
          : {}),
      };

      writeSuccess(stdout, output, pretty);
      return verification.valid ? EXIT_CODES.OK : EXIT_CODES.EXCEPTIONS_FOUND;
    }

    // Standalone Ed25519 portable review receipt verifier (zero account required offline;
    // optional --check-currency performs authenticated live currency & supersession lookup).
    if (command === 'verify-receipt') {
      const filePath = parsed.positionals[0];
      if (!filePath) {
        throw new CliError(
          'USAGE_ERROR',
          'Missing required receipt path. Usage: cotejo verify-receipt <receipt.json> --trust-store <trust-store.json> [--as-of ISO] [--check-currency] [--status-url URL] [--require-current]',
        );
      }

      const trustStorePath = parsed.flags.get('trust-store');
      if (typeof trustStorePath !== 'string' || trustStorePath.trim().length === 0) {
        throw new CliError(
          'USAGE_ERROR',
          'Missing required --trust-store <filepath>. Explicit issuer trust store is required to prevent unknown-issuer and cross-organization confusion.',
        );
      }

      let evaluatedAt = new Date();
      const asOfRaw = parsed.flags.get('as-of');
      if (typeof asOfRaw === 'string') {
        const parsedMs = Date.parse(asOfRaw);
        if (Number.isNaN(parsedMs)) {
          throw new CliError(
            'USAGE_ERROR',
            `Invalid --as-of timestamp "${asOfRaw}". Provide a valid ISO-8601 timestamp.`,
          );
        }
        evaluatedAt = new Date(parsedMs);
      }

      const readJsonFile = async (p: string, label: string): Promise<unknown> => {
        let rawContent: string;
        try {
          const raw = await readFile(p);
          rawContent = typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8');
        } catch (err) {
          throw new CliError(
            'FILE_READ_ERROR',
            `Could not read ${label} "${p}": ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        try {
          return JSON.parse(rawContent) as unknown;
        } catch (err) {
          throw new CliError(
            'PARSE_ERROR',
            `Could not parse JSON in ${label} "${p}": ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      };

      const parsedReceipt = await readJsonFile(filePath, 'receipt');
      const parsedTrustStore = await readJsonFile(trustStorePath, 'trust store');

      let report = verifyReviewReceiptOffline(parsedReceipt, parsedTrustStore, { evaluatedAt });
      const checkCurrency = parsed.flags.get('check-currency') === true;
      const requireCurrent = parsed.flags.get('require-current') === true;

      if (
        checkCurrency &&
        report.localVerification.integrityValid &&
        report.localVerification.provenanceValid
      ) {
        const validReceipt = SignedReviewReceiptSchema.safeParse(parsedReceipt);
        const rawStatusUrl = parsed.flags.get('status-url');
        const explicitStatusUrl =
          typeof rawStatusUrl === 'string' && rawStatusUrl.trim().length > 0
            ? rawStatusUrl.trim()
            : null;
        const explicitUrl = parsed.global.url?.trim() || null;
        const envUrl = env['COTEJO_URL']?.trim() || null;
        const configuredBaseUrl = explicitUrl ?? envUrl;

        // Security invariant: NEVER forward verifier credentials to a receipt-supplied
        // `issuer.statusEndpoint` without an explicitly configured destination
        // (`--status-url`, `--url`, or `COTEJO_URL`).
        const targetUrlStr =
          explicitStatusUrl ??
          (configuredBaseUrl
            ? `${configuredBaseUrl.replace(/\/+$/, '')}/api/review-receipts/status`
            : null);

        if (!targetUrlStr) {
          report = applyReceiptCurrencyLookup(report, {
            kind: 'unreachable',
            error:
              'CURRENCY_STATUS_ORIGIN_UNTRUSTED: provide --status-url, --url, or COTEJO_URL explicitly; credentials are never forwarded to a receipt-supplied issuer.statusEndpoint.',
          });
        } else {
          try {
            const targetUrl = new URL(targetUrlStr);
            if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
              throw new Error(`Unsupported status URL protocol "${targetUrl.protocol}".`);
            }

            // Ambient env credentials (COTEJO_API_KEY / COTEJO_COOKIE) are bound to
            // COTEJO_URL / --url origin and MUST NOT leak to a different --status-url origin.
            // Evaluate origin match unconditionally so supplying one explicit flag (--api-key
            // or --cookie) NEVER leaks the other ambient credential across origins.
            let envCredOriginMatches = !explicitStatusUrl;
            if (explicitStatusUrl && configuredBaseUrl) {
              try {
                envCredOriginMatches = new URL(configuredBaseUrl).origin === targetUrl.origin;
              } catch {
                envCredOriginMatches = false;
              }
            }

            const hasExplicitCred = Boolean(parsed.global.apiKey || parsed.global.cookie);
            const hasAmbientCred = Boolean(env['COTEJO_API_KEY'] || env['COTEJO_COOKIE']);
            if (!hasExplicitCred && hasAmbientCred && !envCredOriginMatches) {
              report = applyReceiptCurrencyLookup(report, {
                kind: 'unreachable',
                error:
                  'CURRENCY_CREDENTIAL_ORIGIN_MISMATCH: refusing to send ambient COTEJO_API_KEY/COTEJO_COOKIE to an explicit --status-url origin different from COTEJO_URL/--url; pass --api-key or --cookie explicitly.',
              });
            } else {
              const liveClient = new CotejoHttpClient({
                baseUrl: targetUrl.origin,
                apiKey:
                  parsed.global.apiKey ?? (envCredOriginMatches ? env['COTEJO_API_KEY'] : undefined),
                cookie:
                  parsed.global.cookie ?? (envCredOriginMatches ? env['COTEJO_COOKIE'] : undefined),
                fetchImpl: deps.fetchImpl,
              });
              const response = await liveClient.getJson(targetUrl.pathname, {
                obligationId: report.obligationId ?? undefined,
                assessmentId: report.assessmentId ?? undefined,
                controlKey: report.controlKey ?? undefined,
                kid: report.localVerification.kid ?? undefined,
                decisionId:
                  validReceipt.success && validReceipt.data.payload.review.decision
                    ? validReceipt.data.payload.review.decision.decisionId
                    : undefined,
              });
              report = applyReceiptCurrencyLookup(report, { kind: 'response', response });
            }
          } catch (err) {
            report = applyReceiptCurrencyLookup(report, {
              kind: 'unreachable',
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }

      const localPassed =
        report.localVerification.integrityValid &&
        report.localVerification.provenanceValid &&
        !report.localVerification.locallyExpired;
      const passed =
        checkCurrency || requireCurrent
          ? localPassed && report.authorization.mayUseAsCurrentEvidence
          : localPassed;

      writeSuccess(
        stdout,
        {
          ok: passed,
          command: 'verify-receipt',
          path: filePath,
          trustStore: trustStorePath,
          ...report,
        },
        pretty,
      );
      return passed ? EXIT_CODES.OK : EXIT_CODES.EXCEPTIONS_FOUND;
    }

    const baseUrl = parsed.global.url ?? env['COTEJO_URL'] ?? DEFAULT_COTEJO_URL;
    const apiKey = parsed.global.apiKey ?? env['COTEJO_API_KEY'];
    const cookie = parsed.global.cookie ?? env['COTEJO_COOKIE'];

    const client = new CotejoHttpClient({
      baseUrl,
      apiKey,
      cookie,
      fetchImpl: deps.fetchImpl,
    });

    if (command === 'health') {
      const raw = await client.getJson('/api/health');
      const data = HealthResponseSchema.safeParse(raw);
      if (!data.success) {
        throw new CliError('INVALID_RESPONSE', 'Unexpected payload from GET /api/health.', {
          detail: raw,
        });
      }
      writeSuccess(
        stdout,
        {
          ...data.data,
          ok: true,
          command: 'health',
          url: client.baseUrl,
        },
        pretty,
      );
      return data.data.ok ? EXIT_CODES.OK : EXIT_CODES.ERROR;
    }

    if (command === 'queue') {
      const showAll = parsed.flags.get('all') === true;
      const limit = parseNonNegativeIntFlag(parsed.flags, 'limit', 1);
      const raw = await client.getJson('/api/queue', {
        results: showAll ? undefined : 'exception,missing_evidence',
        limit,
      });
      const data = QueueResponseSchema.safeParse(raw);
      if (!data.success) {
        throw new CliError('INVALID_RESPONSE', 'Unexpected payload from GET /api/queue.', {
          detail: raw,
        });
      }
      const verdicts = countItemVerdicts(data.data.items);
      writeSuccess(
        stdout,
        {
          ok: true,
          command: 'queue',
          filter: showAll ? 'all' : 'exceptions',
          count: data.data.count ?? data.data.items.length,
          ...verdicts,
          items: data.data.items,
        },
        pretty,
      );
      return verdicts.hasExceptions ? EXIT_CODES.EXCEPTIONS_FOUND : EXIT_CODES.OK;
    }

    if (command === 'reconciliation') {
      const showAll = parsed.flags.get('all') === true;
      const limit = parseNonNegativeIntFlag(parsed.flags, 'limit', 1);
      const raw = await client.getJson('/api/reconciliation', {
        results: showAll ? undefined : 'exception,missing_evidence',
        limit,
      });
      const data = ReconciliationResponseSchema.safeParse(raw);
      if (!data.success) {
        throw new CliError(
          'INVALID_RESPONSE',
          'Unexpected payload from GET /api/reconciliation.',
          { detail: raw },
        );
      }
      const verdicts = countItemVerdicts(data.data.items);
      writeSuccess(
        stdout,
        {
          ok: true,
          command: 'reconciliation',
          filter: showAll ? 'all' : 'exceptions',
          count: data.data.count ?? data.data.items.length,
          ...verdicts,
          latestBankSnapshot: data.data.latestBankSnapshot ?? null,
          items: data.data.items,
        },
        pretty,
      );
      return verdicts.hasExceptions ? EXIT_CODES.EXCEPTIONS_FOUND : EXIT_CODES.OK;
    }

    if (command === 'duplicates') {
      const showAll = parsed.flags.get('all') === true;
      const windowDays = parseNonNegativeIntFlag(parsed.flags, 'window-days', 0);
      const limit = parseNonNegativeIntFlag(parsed.flags, 'limit', 1);
      const raw = await client.getJson('/api/duplicates', {
        results: showAll ? undefined : 'exception,missing_evidence',
        windowDays,
        limit,
      });
      const data = DuplicatesResponseSchema.safeParse(raw);
      if (!data.success) {
        throw new CliError('INVALID_RESPONSE', 'Unexpected payload from GET /api/duplicates.', {
          detail: raw,
        });
      }
      const verdicts = countItemVerdicts(data.data.items);
      writeSuccess(
        stdout,
        {
          ok: true,
          command: 'duplicates',
          filter: showAll ? 'all' : 'exceptions',
          ...(data.data.windowDays !== undefined
            ? { windowDays: data.data.windowDays }
            : windowDays !== undefined
              ? { windowDays }
              : {}),
          count: data.data.count ?? data.data.items.length,
          ...verdicts,
          latestRcvSnapshot: data.data.latestRcvSnapshot ?? null,
          items: data.data.items,
        },
        pretty,
      );
      return verdicts.hasExceptions ? EXIT_CODES.EXCEPTIONS_FOUND : EXIT_CODES.OK;
    }

    if (command === 'claim-window') {
      const showAll = parsed.flags.get('all') === true;
      const limit = parseNonNegativeIntFlag(parsed.flags, 'limit', 1);
      const raw = await client.getJson('/api/claim-window', {
        results: showAll ? undefined : 'exception,missing_evidence',
        limit,
      });
      const data = ClaimWindowResponseSchema.safeParse(raw);
      if (!data.success) {
        throw new CliError('INVALID_RESPONSE', 'Unexpected payload from GET /api/claim-window.', {
          detail: raw,
        });
      }
      const verdicts = countItemVerdicts(data.data.items);
      writeSuccess(
        stdout,
        {
          ok: true,
          command: 'claim-window',
          filter: showAll ? 'all' : 'exceptions',
          count: data.data.count ?? data.data.items.length,
          ...verdicts,
          latestRcvSnapshot: data.data.latestRcvSnapshot ?? null,
          items: data.data.items,
        },
        pretty,
      );
      return verdicts.hasExceptions ? EXIT_CODES.EXCEPTIONS_FOUND : EXIT_CODES.OK;
    }

    if (command === 'audit') {
      const obligationId = parsed.positionals[0];
      if (!obligationId) {
        throw new CliError(
          'USAGE_ERROR',
          'Missing required obligationId. Usage: cotejo audit <obligationId> [--as-of ISO]',
        );
      }
      const asOfRaw = parsed.flags.get('as-of');
      let asOf: string | undefined;
      if (typeof asOfRaw === 'string') {
        const parsedDate = Date.parse(asOfRaw);
        if (Number.isNaN(parsedDate)) {
          throw new CliError(
            'USAGE_ERROR',
            `Invalid --as-of timestamp "${asOfRaw}". Provide a valid ISO-8601 timestamp.`,
          );
        }
        asOf = asOfRaw;
      }

      const raw = await client.getJson(
        `/api/obligations/${encodeURIComponent(obligationId)}/audit`,
        { asOf },
      );
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new CliError(
          'INVALID_RESPONSE',
          'Unexpected payload from GET /api/obligations/:id/audit.',
          { detail: raw },
        );
      }
      writeSuccess(
        stdout,
        {
          ok: true,
          command: 'audit',
          ...(raw as Record<string, unknown>),
        },
        pretty,
      );
      return EXIT_CODES.OK;
    }

    if (command === 'audit-bundle') {
      const obligationId = parsed.positionals[0];
      if (!obligationId) {
        throw new CliError(
          'USAGE_ERROR',
          'Missing required obligationId. Usage: cotejo audit-bundle <obligationId> [--as-of ISO] [--out <filepath>]',
        );
      }
      const asOfRaw = parsed.flags.get('as-of');
      let asOf: string | undefined;
      if (typeof asOfRaw === 'string') {
        const parsedDate = Date.parse(asOfRaw);
        if (Number.isNaN(parsedDate)) {
          throw new CliError(
            'USAGE_ERROR',
            `Invalid --as-of timestamp "${asOfRaw}". Provide a valid ISO-8601 timestamp.`,
          );
        }
        asOf = asOfRaw;
      }

      const raw = await client.getJson(
        `/api/obligations/${encodeURIComponent(obligationId)}/audit-bundle`,
        { asOf },
      );
      const parsedBundle = SignedAuditBundleSchema.safeParse(raw);
      if (!parsedBundle.success) {
        throw new CliError(
          'INVALID_RESPONSE',
          'Unexpected payload from GET /api/obligations/:id/audit-bundle.',
          { detail: raw },
        );
      }

      const outPath = parsed.flags.get('out');
      if (typeof outPath === 'string') {
        try {
          await writeFile(outPath, `${JSON.stringify(raw, null, 2)}\n`);
        } catch (err) {
          throw new CliError(
            'FILE_WRITE_ERROR',
            `Could not write audit bundle to "${outPath}": ${err instanceof Error ? err.message : String(err)}`,
          );
        }

        writeSuccess(
          stdout,
          {
            ok: true,
            command: 'audit-bundle',
            savedTo: outPath,
            obligationId: parsedBundle.data.payload.obligation.id,
            folio: parsedBundle.data.payload.obligation.folio,
            payloadSha256: parsedBundle.data.integrity.payloadSha256,
            signature: parsedBundle.data.integrity.signature,
          },
          pretty,
        );
        return EXIT_CODES.OK;
      }

      const renderedBundle = pretty ? JSON.stringify(raw, null, 2) : JSON.stringify(raw);
      stdout(`${renderedBundle}\n`);
      return EXIT_CODES.OK;
    }

    if (command === 'review-receipt') {
      const obligationId = parsed.positionals[0];
      if (!obligationId) {
        throw new CliError(
          'USAGE_ERROR',
          'Missing required obligationId. Usage: cotejo review-receipt <obligationId> [--audience external_counterparty|auditor|internal_bpo] [--control-key <key>] [--as-of ISO] [--out <filepath>]',
        );
      }

      const asOfRaw = parsed.flags.get('as-of');
      let asOf: string | undefined;
      if (typeof asOfRaw === 'string') {
        if (Number.isNaN(Date.parse(asOfRaw))) {
          throw new CliError(
            'USAGE_ERROR',
            `Invalid --as-of timestamp "${asOfRaw}". Provide a valid ISO-8601 timestamp.`,
          );
        }
        asOf = asOfRaw;
      }

      const audienceRaw = parsed.flags.get('audience');
      let audience: string | undefined;
      if (typeof audienceRaw === 'string') {
        const parsedAud = ReceiptAudienceSchema.safeParse(audienceRaw);
        if (!parsedAud.success) {
          throw new CliError(
            'USAGE_ERROR',
            `Invalid --audience "${audienceRaw}". Expected one of: external_counterparty, auditor, internal_bpo.`,
          );
        }
        audience = parsedAud.data;
      }

      const controlKeyRaw = parsed.flags.get('control-key');
      const controlKey = typeof controlKeyRaw === 'string' ? controlKeyRaw : undefined;

      const raw = await client.getJson(
        `/api/obligations/${encodeURIComponent(obligationId)}/review-receipt`,
        { asOf, audience, controlKey },
      );
      const parsedReceipt = SignedReviewReceiptSchema.safeParse(raw);
      if (!parsedReceipt.success) {
        throw new CliError(
          'INVALID_RESPONSE',
          'Unexpected payload from GET /api/obligations/:id/review-receipt.',
          { detail: raw },
        );
      }

      const outPath = parsed.flags.get('out');
      if (typeof outPath === 'string') {
        try {
          await writeFile(outPath, `${JSON.stringify(raw, null, 2)}\n`);
        } catch (err) {
          throw new CliError(
            'FILE_WRITE_ERROR',
            `Could not write review receipt to "${outPath}": ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        writeSuccess(
          stdout,
          {
            ok: true,
            command: 'review-receipt',
            savedTo: outPath,
            receiptId: parsedReceipt.data.payload.receiptId,
            organizationId: parsedReceipt.data.payload.issuer.organizationId,
            kid: parsedReceipt.data.proof.kid,
            payloadSha256: parsedReceipt.data.proof.payloadSha256,
          },
          pretty,
        );
        return EXIT_CODES.OK;
      }

      const rendered = pretty ? JSON.stringify(raw, null, 2) : JSON.stringify(raw);
      stdout(`${rendered}\n`);
      return EXIT_CODES.OK;
    }

    if (command === 'policies') {
      const includeArchived = parsed.flags.get('include-archived') === true;
      const raw = await client.getJson('/api/policies', {
        includeArchived,
      });
      const data = PoliciesResponseSchema.safeParse(raw);
      if (!data.success) {
        throw new CliError('INVALID_RESPONSE', 'Unexpected payload from GET /api/policies.', {
          detail: raw,
        });
      }
      writeSuccess(
        stdout,
        {
          ok: true,
          command: 'policies',
          includeArchived,
          count: data.data.count ?? data.data.policies.length,
          policies: data.data.policies,
        },
        pretty,
      );
      return EXIT_CODES.OK;
    }

    if (command === 'mcp-tools') {
      const raw = await client.mcpRequest('tools/list', {});
      const data = McpToolsListResultSchema.safeParse(raw);
      if (!data.success) {
        throw new CliError('INVALID_MCP_RESPONSE', 'Unexpected tools/list result from /mcp.', {
          detail: raw,
        });
      }
      writeSuccess(
        stdout,
        {
          ok: true,
          command: 'mcp-tools',
          count: data.data.tools.length,
          tools: data.data.tools,
        },
        pretty,
      );
      return EXIT_CODES.OK;
    }

    if (command === 'mcp-call') {
      const toolName = parsed.positionals[0];
      if (!toolName) {
        throw new CliError(
          'USAGE_ERROR',
          'Missing required toolName. Usage: cotejo mcp-call <toolName> [--args \'<json>\']',
        );
      }

      const rawArgs = parsed.flags.get('args');
      let toolArgs: Record<string, unknown> = {};
      if (typeof rawArgs === 'string') {
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(rawArgs) as unknown;
        } catch (err) {
          throw new CliError(
            'USAGE_ERROR',
            `Invalid JSON passed to --args: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) {
          throw new CliError('USAGE_ERROR', '--args must be a JSON object (e.g. \'{"limit":10}\').');
        }
        toolArgs = parsedJson as Record<string, unknown>;
      }

      const raw = await client.mcpRequest('tools/call', {
        name: toolName,
        arguments: toolArgs,
      });
      const data = McpToolCallResultSchema.safeParse(raw);
      if (!data.success) {
        throw new CliError('INVALID_MCP_RESPONSE', 'Unexpected tools/call result from /mcp.', {
          detail: raw,
        });
      }

      const firstText = data.data.content.find(
        (c): c is { type: string; text: string } => typeof c.text === 'string',
      )?.text;

      let parsedData: unknown = null;
      if (firstText !== undefined) {
        try {
          parsedData = JSON.parse(firstText) as unknown;
        } catch {
          parsedData = firstText;
        }
      }

      if (data.data.isError) {
        throw new CliError(
          'MCP_TOOL_ERROR',
          firstText ?? `MCP tool "${toolName}" returned an error.`,
          { detail: parsedData ?? data.data },
        );
      }

      writeSuccess(
        stdout,
        {
          ok: true,
          command: 'mcp-call',
          tool: toolName,
          data: parsedData,
          content: data.data.content,
        },
        pretty,
      );
      return EXIT_CODES.OK;
    }

    throw new CliError('UNKNOWN_COMMAND', `Unhandled command "${command}".`);
  } catch (err) {
    writeError(stderr, err, prettyHint);
    return EXIT_CODES.ERROR;
  }
}

export { CliError, CotejoHttpClient, type FetchLike } from './http-client.js';
