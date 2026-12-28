import { z } from 'zod';

/**
 * Three strictly separated data domains:
 * - `case_dossier`: entity-local financial documents & originals (authorized domain only, bounded retention).
 * - `audit_ledger`: immutable append-only audit trail holding opaque references & digests (never raw deletable originals).
 * - `technical_output`: operational channels (logs, traces, metrics, alerts, support, prompts, CI) with ZERO private data.
 */
export const DataDomainSchema = z.enum(['case_dossier', 'audit_ledger', 'technical_output']);
export type DataDomain = z.infer<typeof DataDomainSchema>;

export const OutputChannelSchema = z.enum([
  'provider_errors',
  'traces',
  'metrics',
  'analytics',
  'dead_letter_queue',
  'operational_backups',
  'mcp_output',
  'assistant_prompts',
  'external_alerts',
  'support_views',
  'ci_artifacts',
]);
export type OutputChannel = z.infer<typeof OutputChannelSchema>;

export const ExecutionOutcomeSchema = z.enum(['success', 'parse_error', 'cancelled', 'retry']);
export type ExecutionOutcome = z.infer<typeof ExecutionOutcomeSchema>;

export const TechnicalReasonCodeSchema = z.enum([
  'OK',
  'INVALID_JSON',
  'SCHEMA_MISMATCH',
  'UNSUPPORTED_FORMAT',
  'UPSTREAM_TIMEOUT',
  'UPSTREAM_UNAVAILABLE',
  'UPSTREAM_REJECTED',
  'RATE_LIMITED',
  'OPERATION_CANCELLED',
  'PERMISSION_REVOKED',
  'RETRY_SCHEDULED',
  'RETRY_EXHAUSTED',
  'BACKUP_VERIFIED',
  'BACKUP_FAILED',
  'REDACTION_APPLIED',
  'CONTRACT_DRIFT',
]);
export type TechnicalReasonCode = z.infer<typeof TechnicalReasonCodeSchema>;

export const TechnicalStageSchema = z.enum([
  'ingest',
  'parse',
  'evaluate',
  'reconcile',
  'export',
  'sync',
  'mcp',
  'assistant',
  'backup',
  'notify',
  'ci',
]);
export type TechnicalStage = z.infer<typeof TechnicalStageSchema>;

const CorrelationIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{7,63}$/, 'Expected opaque correlation identifier');

const OpaqueHashRefSchema = z
  .string()
  .regex(/^[0-9a-f]{16,64}$/, 'Expected opaque hex digest reference');

const IsoUtcTimestampSchema = z
  .string()
  .datetime({ offset: false, precision: 3 })
  .refine((v) => v.endsWith('Z'), 'Expected UTC ISO timestamp');

const CodeTokenSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_.:-]{1,63}$/, 'Expected bounded machine code');

const UUID_SEGMENT_RE =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const RUT_SEGMENT_RE = /\b\d{1,2}\.?\d{3}\.?\d{3}-[0-9kK]\b/g;
const NUMERIC_ID_SEGMENT_RE = /\/[0-9]{2,}(?=\/|$)/g;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

// Non-global validation patterns (zero regex lastIndex state across repeated .test() calls).
const UUID_TEST_RE =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i;
const RUT_TEST_RE = /\b\d{1,2}\.?\d{3}\.?\d{3}-[0-9kK]\b/;

/**
 * Strips origins, query strings, fragments, UUIDs, Chilean RUTs, emails, and numeric IDs
 * from a URL or path, producing a safe parameterized route template.
 */
export function parameterizeRoutePath(rawUrlOrPath: string): string {
  if (typeof rawUrlOrPath !== 'string' || rawUrlOrPath.trim().length === 0) {
    return '/unmatched';
  }
  let cleaned = rawUrlOrPath.trim();
  // Strip scheme + authority if a full URL was passed.
  cleaned = cleaned.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*/, '');
  // Strip query string and fragment before anything else.
  cleaned = cleaned.split(/[?#]/, 1)[0] ?? '';
  cleaned = cleaned.replace(EMAIL_RE, ':email');
  cleaned = cleaned.replace(UUID_SEGMENT_RE, ':id');
  cleaned = cleaned.replace(RUT_SEGMENT_RE, ':rut');
  cleaned = cleaned.replace(NUMERIC_ID_SEGMENT_RE, '/:num');
  if (!cleaned.startsWith('/')) {
    cleaned = `/${cleaned}`;
  }
  cleaned = cleaned.replace(/\/{2,}/g, '/');
  if (cleaned.length > 160) {
    cleaned = cleaned.slice(0, 160);
  }
  return cleaned || '/unmatched';
}

export const ParameterizedRouteTemplateSchema = z
  .string()
  .min(1)
  .max(160)
  .regex(/^\/[a-zA-Z0-9/_:-]*$/, 'Route template may contain only path segments and :param placeholders')
  .refine((v) => !v.includes('?') && !v.includes('#') && !v.includes('://'), {
    message: 'Route template must not contain URLs, query parameters or fragments',
  })
  .refine((v) => !UUID_TEST_RE.test(v) && !RUT_TEST_RE.test(v), {
    message: 'Route template must parameterize UUIDs and RUTs',
  });

const BaseOutputFields = {
  v: z.literal(1),
  at: IsoUtcTimestampSchema,
  correlationId: CorrelationIdSchema,
  outcome: ExecutionOutcomeSchema,
  stage: TechnicalStageSchema,
  reasonCode: TechnicalReasonCodeSchema,
};

export const ProviderErrorOutputSchema = z.object({
  ...BaseOutputFields,
  channel: z.literal('provider_errors'),
  providerCode: CodeTokenSchema,
  httpStatus: z.number().int().min(100).max(599).nullable(),
  retryable: z.boolean(),
  attempt: z.number().int().positive().max(100),
}).strict();

export const TraceOutputSchema = z.object({
  ...BaseOutputFields,
  channel: z.literal('traces'),
  spanCode: CodeTokenSchema,
  routeTemplate: ParameterizedRouteTemplateSchema,
  durationMs: z.number().nonnegative().max(86_400_000),
}).strict();

export const MetricOutputSchema = z.object({
  ...BaseOutputFields,
  channel: z.literal('metrics'),
  metricName: CodeTokenSchema,
  routeTemplate: ParameterizedRouteTemplateSchema,
  value: z.number().finite().nonnegative(),
  unit: z.enum(['count', 'ms', 'bytes']),
}).strict();

export const AnalyticsOutputSchema = z.object({
  ...BaseOutputFields,
  channel: z.literal('analytics'),
  eventCode: CodeTokenSchema,
  routeTemplate: ParameterizedRouteTemplateSchema,
  actorKind: z.enum(['human', 'agent', 'worker']),
}).strict();

export const DeadLetterQueueOutputSchema = z.object({
  ...BaseOutputFields,
  channel: z.literal('dead_letter_queue'),
  jobKind: CodeTokenSchema,
  caseRefHash: OpaqueHashRefSchema,
  attempt: z.number().int().positive().max(100),
  retryable: z.boolean(),
}).strict();

export const OperationalBackupOutputSchema = z.object({
  ...BaseOutputFields,
  channel: z.literal('operational_backups'),
  backupId: CorrelationIdSchema,
  archiveSha256: OpaqueHashRefSchema,
  retentionClass: z.enum(['audit_only', 'encrypted_local_dossier']),
  sizeBytes: z.number().int().nonnegative(),
}).strict();

export const McpOutputSchema = z.object({
  ...BaseOutputFields,
  channel: z.literal('mcp_output'),
  toolName: CodeTokenSchema,
  caseRefHash: OpaqueHashRefSchema.nullable(),
  scopeCode: CodeTokenSchema,
}).strict();

export const AssistantPromptOutputSchema = z.object({
  ...BaseOutputFields,
  channel: z.literal('assistant_prompts'),
  intentCode: CodeTokenSchema,
  promptTemplateVersion: CodeTokenSchema,
  containsClientDocuments: z.literal(false),
}).strict();

export const ExternalAlertOutputSchema = z.object({
  ...BaseOutputFields,
  channel: z.literal('external_alerts'),
  severity: z.enum(['info', 'warning', 'critical']),
  routeTemplate: ParameterizedRouteTemplateSchema,
  runbookCode: CodeTokenSchema,
}).strict();

export const SupportViewOutputSchema = z.object({
  ...BaseOutputFields,
  channel: z.literal('support_views'),
  caseRefHash: OpaqueHashRefSchema,
  routeTemplate: ParameterizedRouteTemplateSchema,
  httpStatus: z.number().int().min(100).max(599).nullable(),
}).strict();

export const CiArtifactOutputSchema = z.object({
  ...BaseOutputFields,
  channel: z.literal('ci_artifacts'),
  jobCode: CodeTokenSchema,
  commitSha: z.string().regex(/^[0-9a-f]{7,40}$/),
  artifactDigest: OpaqueHashRefSchema,
  syntheticOnly: z.literal(true),
}).strict();

export const ChannelOutputEventSchema = z.discriminatedUnion('channel', [
  ProviderErrorOutputSchema,
  TraceOutputSchema,
  MetricOutputSchema,
  AnalyticsOutputSchema,
  DeadLetterQueueOutputSchema,
  OperationalBackupOutputSchema,
  McpOutputSchema,
  AssistantPromptOutputSchema,
  ExternalAlertOutputSchema,
  SupportViewOutputSchema,
  CiArtifactOutputSchema,
]);
export type ChannelOutputEvent = z.infer<typeof ChannelOutputEventSchema>;

const CHANNEL_SCHEMAS: Readonly<Record<OutputChannel, z.ZodObject<any, 'strict'>>> = Object.freeze({
  provider_errors: ProviderErrorOutputSchema,
  traces: TraceOutputSchema,
  metrics: MetricOutputSchema,
  analytics: AnalyticsOutputSchema,
  dead_letter_queue: DeadLetterQueueOutputSchema,
  operational_backups: OperationalBackupOutputSchema,
  mcp_output: McpOutputSchema,
  assistant_prompts: AssistantPromptOutputSchema,
  external_alerts: ExternalAlertOutputSchema,
  support_views: SupportViewOutputSchema,
  ci_artifacts: CiArtifactOutputSchema,
});

export interface OutputChannelGovernance {
  readonly channel: OutputChannel;
  readonly domain: 'technical_output';
  readonly purpose: string;
  readonly audience: string;
  readonly location: string;
  readonly retentionDays: number;
  readonly ownerRole: string;
  readonly allowedFields: readonly string[];
  readonly allowsPrivateData: false;
}

export const OUTPUT_CHANNEL_CONTRACTS: Readonly<Record<OutputChannel, OutputChannelGovernance>> =
  Object.freeze({
    provider_errors: Object.freeze({
      channel: 'provider_errors',
      domain: 'technical_output',
      purpose: 'Diagnosticar fallos de conectividad y contratos de proveedores por código',
      audience: 'Operación técnica',
      location: 'Registro técnico local estructurado',
      retentionDays: 30,
      ownerRole: 'platform_ops',
      allowedFields: Object.keys(ProviderErrorOutputSchema.shape).sort(),
      allowsPrivateData: false,
    }),
    traces: Object.freeze({
      channel: 'traces',
      domain: 'technical_output',
      purpose: 'Correlacionar latencia y etapas de ejecución por plantilla de ruta',
      audience: 'Operación técnica',
      location: 'Trazas técnicas locales',
      retentionDays: 14,
      ownerRole: 'platform_ops',
      allowedFields: Object.keys(TraceOutputSchema.shape).sort(),
      allowsPrivateData: false,
    }),
    metrics: Object.freeze({
      channel: 'metrics',
      domain: 'technical_output',
      purpose: 'Medir tasas de éxito, error, cancelación y reintentos sin identificadores',
      audience: 'Operación técnica',
      location: 'Serie temporal de métricas',
      retentionDays: 90,
      ownerRole: 'platform_ops',
      allowedFields: Object.keys(MetricOutputSchema.shape).sort(),
      allowsPrivateData: false,
    }),
    analytics: Object.freeze({
      channel: 'analytics',
      domain: 'technical_output',
      purpose: 'Medir uso agregado de pantallas y flujos por código de evento',
      audience: 'Producto / ingeniería',
      location: 'Registro de analítica agregada',
      retentionDays: 90,
      ownerRole: 'product_eng',
      allowedFields: Object.keys(AnalyticsOutputSchema.shape).sort(),
      allowsPrivateData: false,
    }),
    dead_letter_queue: Object.freeze({
      channel: 'dead_letter_queue',
      domain: 'technical_output',
      purpose: 'Reintentar o inspeccionar tareas fallidas por referencia opaca y código',
      audience: 'Operación técnica',
      location: 'Cola de fallos local',
      retentionDays: 14,
      ownerRole: 'platform_ops',
      allowedFields: Object.keys(DeadLetterQueueOutputSchema.shape).sort(),
      allowsPrivateData: false,
    }),
    operational_backups: Object.freeze({
      channel: 'operational_backups',
      domain: 'technical_output',
      purpose: 'Acreditar integridad y clase de retención de respaldos sin exponer contenido',
      audience: 'Administración de infraestructura',
      location: 'Manifiesto de respaldos locales',
      retentionDays: 180,
      ownerRole: 'infra_admin',
      allowedFields: Object.keys(OperationalBackupOutputSchema.shape).sort(),
      allowsPrivateData: false,
    }),
    mcp_output: Object.freeze({
      channel: 'mcp_output',
      domain: 'technical_output',
      purpose: 'Registrar invocaciones y bloqueos MCP por herramienta y alcance',
      audience: 'Operación y seguridad',
      location: 'Registro técnico MCP',
      retentionDays: 30,
      ownerRole: 'security_ops',
      allowedFields: Object.keys(McpOutputSchema.shape).sort(),
      allowsPrivateData: false,
    }),
    assistant_prompts: Object.freeze({
      channel: 'assistant_prompts',
      domain: 'technical_output',
      purpose: 'Auditar clasificación de intención del asistente sin documentos ni texto libre',
      audience: 'Ingeniería de producto',
      location: 'Registro técnico del asistente local',
      retentionDays: 14,
      ownerRole: 'product_eng',
      allowedFields: Object.keys(AssistantPromptOutputSchema.shape).sort(),
      allowsPrivateData: false,
    }),
    external_alerts: Object.freeze({
      channel: 'external_alerts',
      domain: 'technical_output',
      purpose: 'Notificar incidentes operativos por severidad, correlación y runbook',
      audience: 'Guardia operativa',
      location: 'Canal externo de alertas',
      retentionDays: 30,
      ownerRole: 'platform_ops',
      allowedFields: Object.keys(ExternalAlertOutputSchema.shape).sort(),
      allowsPrivateData: false,
    }),
    support_views: Object.freeze({
      channel: 'support_views',
      domain: 'technical_output',
      purpose: 'Permitir soporte técnico por correlación y referencia opaca sin leer expedientes',
      audience: 'Soporte técnico',
      location: 'Pantalla de diagnóstico',
      retentionDays: 30,
      ownerRole: 'support_ops',
      allowedFields: Object.keys(SupportViewOutputSchema.shape).sort(),
      allowsPrivateData: false,
    }),
    ci_artifacts: Object.freeze({
      channel: 'ci_artifacts',
      domain: 'technical_output',
      purpose: 'Publicar resultados de pruebas sintéticas vinculados al commit',
      audience: 'Colaboradores del repositorio público',
      location: 'Artefactos de CI',
      retentionDays: 30,
      ownerRole: 'release_eng',
      allowedFields: Object.keys(CiArtifactOutputSchema.shape).sort(),
      allowsPrivateData: false,
    }),
  });

export type ChannelOutputBuildResult =
  | { readonly ok: true; readonly event: ChannelOutputEvent }
  | {
      readonly ok: false;
      readonly errorCode: 'INVALID_CHANNEL' | 'UNKNOWN_FIELD_REJECTED' | 'INVALID_FIELD_VALUE';
      readonly rejectedFields: readonly string[];
    };

/**
 * Strictly validates an output event against its channel's positive field allowlist.
 * REJECTS unknown fields BEFORE creating the event (never silently passes or echoes values).
 */
export function buildChannelOutputEvent(rawInput: unknown): ChannelOutputBuildResult {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    return { ok: false, errorCode: 'INVALID_CHANNEL', rejectedFields: [] };
  }
  const candidate = rawInput as Record<string, unknown>;
  const channelParse = OutputChannelSchema.safeParse(candidate.channel);
  if (!channelParse.success) {
    return { ok: false, errorCode: 'INVALID_CHANNEL', rejectedFields: ['channel'] };
  }
  const channel = channelParse.data;
  const schema = CHANNEL_SCHEMAS[channel];
  const allowedKeys = new Set(Object.keys(schema.shape));
  const unknownKeys = Object.keys(candidate).filter((k) => !allowedKeys.has(k));
  if (unknownKeys.length > 0) {
    return {
      ok: false,
      errorCode: 'UNKNOWN_FIELD_REJECTED',
      rejectedFields: unknownKeys.sort(),
    };
  }
  const parsed = schema.safeParse(candidate);
  if (!parsed.success) {
    const failedPaths = [
      ...new Set(parsed.error.issues.map((i) => i.path.join('.') || 'root')),
    ].sort();
    return {
      ok: false,
      errorCode: 'INVALID_FIELD_VALUE',
      rejectedFields: failedPaths,
    };
  }
  return { ok: true, event: parsed.data as ChannelOutputEvent };
}

// ---------------------------------------------------------------------------
// Authorized original persistence & retention separation (Criterion 3)
// ---------------------------------------------------------------------------

export const OriginalStorageRecordSchema = z.object({
  storageDomain: z.enum(['entity_local_dossier', 'external_cloud', 'technical_logs', 'support_bucket']),
  /** Immutable reference stored in `audit_ledger`; survives purge of raw originals. */
  auditReferenceHash: OpaqueHashRefSchema,
  /** Deletable original artifact reference stored ONLY in `entity_local_dossier`. */
  deletableOriginalRef: CorrelationIdSchema,
  storedAt: z.date(),
  retentionDays: z.number().int().positive().max(3650),
  ledgerMutatedOnPurge: z.literal(false),
}).strict();
export type OriginalStorageRecord = z.infer<typeof OriginalStorageRecordSchema>;

export interface OriginalRetentionEvaluation {
  readonly decision: 'retain' | 'eligible_for_purge' | 'unauthorized_domain';
  readonly expiresAt: Date | null;
  readonly preservesAuditLedger: true;
}

export function evaluateOriginalRetention(
  rawRecord: unknown,
  evaluatedAt: Date,
): OriginalRetentionEvaluation {
  const parsed = OriginalStorageRecordSchema.safeParse(rawRecord);
  if (!parsed.success || Number.isNaN(evaluatedAt.getTime())) {
    return { decision: 'unauthorized_domain', expiresAt: null, preservesAuditLedger: true };
  }
  const rec = parsed.data;
  if (rec.storageDomain !== 'entity_local_dossier') {
    return { decision: 'unauthorized_domain', expiresAt: null, preservesAuditLedger: true };
  }
  const expiresAt = new Date(rec.storedAt.getTime() + rec.retentionDays * 86_400_000);
  return {
    decision: evaluatedAt.getTime() >= expiresAt.getTime() ? 'eligible_for_purge' : 'retain',
    expiresAt,
    preservesAuditLedger: true,
  };
}

// ---------------------------------------------------------------------------
// Pure JS canary leakage checker (zero Node imports for packages/core purity)
// ---------------------------------------------------------------------------

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function utf8ToBase64(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!;
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    const triplet = (b0 << 16) | ((b1 ?? 0) << 8) | (b2 ?? 0);
    out += B64_ALPHABET[(triplet >> 18) & 63];
    out += B64_ALPHABET[(triplet >> 12) & 63];
    out += b1 === undefined ? '=' : B64_ALPHABET[(triplet >> 6) & 63];
    out += b2 === undefined ? '=' : B64_ALPHABET[triplet & 63];
  }
  return out;
}

export interface CanaryCheckResult {
  readonly leaked: boolean;
  readonly leakedKeys: readonly string[];
}

/**
 * Checks that NO canary value (in raw, case-folded, base64, base64url, URL-encoded,
 * or JSON-escaped form) appears in a serialized output. Never echoes canary values.
 */
export function checkCanaryLeakage(
  serializedOutput: string,
  canaries: Readonly<Record<string, string>>,
): CanaryCheckResult {
  const leakedKeys: string[] = [];
  const lowerOutput = serializedOutput.toLowerCase();

  for (const [key, value] of Object.entries(canaries)) {
    if (!value) continue;
    const candidates = new Set<string>([value, value.toLowerCase()]);
    if (value.length >= 4) {
      const b64 = utf8ToBase64(value);
      candidates.add(b64);
      candidates.add(b64.replace(/=+$/, ''));
      candidates.add(b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
      const urlEnc = encodeURIComponent(value);
      candidates.add(urlEnc);
      candidates.add(urlEnc.toLowerCase());
      candidates.add(urlEnc.replaceAll('%20', '+'));
      candidates.add(JSON.stringify(value).slice(1, -1));
    }
    for (const needle of candidates) {
      if (needle.length > 0 && (serializedOutput.includes(needle) || lowerOutput.includes(needle.toLowerCase()))) {
        leakedKeys.push(key);
        break;
      }
    }
  }

  return { leaked: leakedKeys.length > 0, leakedKeys: leakedKeys.sort() };
}
