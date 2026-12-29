import crypto from 'node:crypto';
import { z } from 'zod';
import { canonicalizeFolio } from '../folio.js';
import { isValidRut, normalizeRut } from '../rut.js';

export const RPETC_CONTRACT_SCHEMA_ID = 'cotejo.sii_rpetc_debtor_contract.v1' as const;
export const RPETC_CONTRACT_VERSION = '1.0.0' as const;
export const RPETC_CONTRACT_UPDATED_ON = '2026-12-28' as const;
export const RPETC_MAX_REPORT_WINDOW_DAYS = 31 as const;

export const RpetcEnvironmentSchema = z.enum(['certification', 'production']);
export type RpetcEnvironment = z.infer<typeof RpetcEnvironmentSchema>;

export const RpetcOperationSchema = z.enum([
  'create_debtor_report',
  'get_report_status',
  'download_report',
]);
export type RpetcOperation = z.infer<typeof RpetcOperationSchema>;

export const RPETC_OUT_OF_SCOPE_OPERATIONS = Object.freeze([
  'sii_rcv_purchases_ledger',
  'sii_rcv_sales_ledger',
  'rpetc_point_lookup_by_folio',
  'rpetc_submit_aec_cession',
  'rpetc_revoke_cession',
  'rpetc_cedent_or_cessionaire_bulk_export',
] as const);

export const RpetcDebtorScopeSchema = z.enum([
  'rpetc:debtor:report:create',
  'rpetc:debtor:report:status',
  'rpetc:debtor:report:download',
]);
export type RpetcDebtorScope = z.infer<typeof RpetcDebtorScopeSchema>;

export const RPETC_OPERATION_REQUIRED_SCOPE: Readonly<Record<RpetcOperation, RpetcDebtorScope>> =
  Object.freeze({
    create_debtor_report: 'rpetc:debtor:report:create',
    get_report_status: 'rpetc:debtor:report:status',
    download_report: 'rpetc:debtor:report:download',
  });

export const RPETC_ENVIRONMENTS = Object.freeze({
  certification: Object.freeze({
    environment: 'certification' as const,
    apiBaseUrl: 'https://apicert.sii.cl',
    authReferenceHost: 'maullin.sii.cl',
    purpose: 'Homologación y pruebas con set sintético en ambiente de certificación SII',
  }),
  production: Object.freeze({
    environment: 'production' as const,
    apiBaseUrl: 'https://api.sii.cl',
    authReferenceHost: 'palena.sii.cl',
    purpose: 'Registro oficial de producción SII (requiere cierre de #10, #13 y #18)',
  }),
});

export interface RpetcOfficialSource {
  readonly id: string;
  readonly title: string;
  readonly authority: string;
  readonly publicReference: string;
  readonly scopeNote: string;
}

export const RPETC_OFFICIAL_SOURCES: readonly RpetcOfficialSource[] = Object.freeze([
  Object.freeze({
    id: 'ley-19983',
    title: 'Ley N° 19.983 (modificada por Leyes 20.219 y 20.956)',
    authority: 'Congreso Nacional de Chile / BCN',
    publicReference: 'https://www.bcn.cl/leychile/navegar?idNorma=233421',
    scopeNote: 'Regula la transferencia del crédito en facturas y la notificación al deudor vía RPETC (Art. 9).',
  }),
  Object.freeze({
    id: 'ds-93-2005',
    title: 'Decreto Supremo N° 93/2005 (Reglamento del Art. 9 Ley 19.983)',
    authority: 'Ministerio de Hacienda',
    publicReference: 'https://www.bcn.cl/leychile/navegar?idNorma=237308',
    scopeNote: 'Reglamento del Registro Público Electrónico de Transferencia de Créditos administrado por el SII.',
  }),
  Object.freeze({
    id: 'sii-res-14-2005',
    title: 'Resolución Exenta SII N° 14/2005 y Circulares N° 23/2005 y N° 56/2013',
    authority: 'Servicio de Impuestos Internos (SII)',
    publicReference: 'https://www.sii.cl/factura_electronica/',
    scopeNote: 'Normativa pública de operación del RPETC, Archivo Electrónico de Cesión (AEC) y roles habilitados.',
  }),
  Object.freeze({
    id: 'sii-api-rpetc-portal',
    title: 'Documentación pública de Factura Electrónica y API RPETC (referencia de catálogo)',
    authority: 'Servicio de Impuestos Internos (SII)',
    publicReference: 'https://www.sii.cl/servicios_online/1039-1183.html',
    scopeNote: 'Proyección limpia sin copiar Swagger crudo ni valores de autorización; detalles autenticados quedan como incógnita.',
  }),
]);

export interface RpetcOpenUnknown {
  readonly id: string;
  readonly topic: string;
  readonly impact: string;
  readonly blocksAutomaticChannel: boolean;
  readonly verificationTarget: '#10' | '#13' | '#18';
}

export const RPETC_OPEN_UNKNOWNS: readonly RpetcOpenUnknown[] = Object.freeze([
  Object.freeze({
    id: 'UNK-RPETC-01',
    topic: 'Rutas REST exactas, cabeceras y códigos HTTP/negocio del portal autenticado API RPETC',
    impact: 'Impide activar tráfico real sin verificación contra la especificación oficial autenticada en certificación.',
    blocksAutomaticChannel: true,
    verificationTarget: '#18',
  }),
  Object.freeze({
    id: 'UNK-RPETC-02',
    topic: 'Regla exacta del SII para aceptar usuario autorizado vs representante legal en consultas de rol deudor',
    impact: 'Sin evidencia oficial de qué delegación acepta el SII para rol deudor, la vía automática permanece desactivada.',
    blocksAutomaticChannel: true,
    verificationTarget: '#10',
  }),
  Object.freeze({
    id: 'UNK-RPETC-03',
    topic: 'Criterio exacto de fecha de corte del informe (zona horaria CLT/CLST y latencia de indexación)',
    impact: 'Condiciona la paridad entre informe automático y archivo descargado del portal antes de habilitar #13 y #18.',
    blocksAutomaticChannel: true,
    verificationTarget: '#13',
  }),
  Object.freeze({
    id: 'UNK-RPETC-04',
    topic: 'Ventana máxima por tarea, límites de tasa y TTL oficial de descarga del archivo generado',
    impact: 'Define el tamaño de partición y la política de reintento sin duplicación en #11 y #18.',
    blocksAutomaticChannel: true,
    verificationTarget: '#18',
  }),
  Object.freeze({
    id: 'UNK-RPETC-05',
    topic: 'Semántica de revocación inmediata en SII al retirar un usuario autorizado con tareas en curso',
    impact: 'Requiere prueba controlada en certificación (#10 y #18) antes de conectar un RUT productivo.',
    blocksAutomaticChannel: true,
    verificationTarget: '#18',
  }),
]);

export const RPETC_CONTRACT_MANIFEST = Object.freeze({
  schemaId: RPETC_CONTRACT_SCHEMA_ID,
  contractVersion: RPETC_CONTRACT_VERSION,
  updatedOn: RPETC_CONTRACT_UPDATED_ON,
  defaultChannel: 'manual_file_upload' as const,
  automaticChannelEnabled: false as const,
  requiresManualReviewOnChange: true as const,
  environments: RPETC_ENVIRONMENTS,
  operations: Object.freeze(['create_debtor_report', 'get_report_status', 'download_report'] as const),
  outOfScopeOperations: RPETC_OUT_OF_SCOPE_OPERATIONS,
  dateRoles: Object.freeze([
    'dteIssuedOn',
    'cessionExecutedAt',
    'inscribedAt',
    'taskCreatedAt',
    'reportCutoffAt',
  ] as const),
  officialSources: RPETC_OFFICIAL_SOURCES,
  openUnknowns: RPETC_OPEN_UNKNOWNS,
});

// ---------------------------------------------------------------------------
// Strict primitive validators (zero wall-clock, zero network)
// ---------------------------------------------------------------------------

const IsoDatePattern = /^\d{4}-\d{2}-\d{2}$/;

export function isValidIsoCalendarDate(value: string): boolean {
  if (!IsoDatePattern.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number) as [number, number, number];
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
}

export function calendarDaysInclusive(from: string, to: string): number {
  const [fy, fm, fd] = from.split('-').map(Number) as [number, number, number];
  const [ty, tm, td] = to.split('-').map(Number) as [number, number, number];
  const startMs = Date.UTC(fy, fm - 1, fd);
  const endMs = Date.UTC(ty, tm - 1, td);
  return Math.floor((endMs - startMs) / 86_400_000) + 1;
}

export const IsoCalendarDateSchema = z
  .string()
  .regex(IsoDatePattern, 'Expected YYYY-MM-DD calendar date')
  .refine(isValidIsoCalendarDate, 'Invalid calendar date');

export const IsoUtcTimestampSchema = z
  .string()
  .datetime({ offset: false, precision: 3 })
  .refine((v) => v.endsWith('Z'), 'Timestamp must be UTC with Z suffix');

export const NormalizedRutSchema = z
  .string()
  .min(3)
  .max(20)
  .transform((raw, ctx) => {
    if (!isValidRut(raw)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Invalid Chilean RUT (Modulo-11 check failed)',
      });
      return z.NEVER;
    }
    return normalizeRut(raw);
  });

const OpaqueIdSchema = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/, 'Expected opaque identifier');
const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/, 'Expected 64-char lowercase SHA-256 hex');

// ---------------------------------------------------------------------------
// Identity, representation & permission separation (Criterion 2)
// ---------------------------------------------------------------------------

export const RpetcCertificateActorSchema = z.object({
  actorRut: NormalizedRutSchema,
  certificateSerialHash: Sha256HexSchema,
  certificateEnvironment: RpetcEnvironmentSchema,
}).strict();
export type RpetcCertificateActor = z.infer<typeof RpetcCertificateActorSchema>;

export const RpetcDebtorEntitySchema = z.object({
  legalEntityId: OpaqueIdSchema,
  debtorRut: NormalizedRutSchema,
}).strict();
export type RpetcDebtorEntity = z.infer<typeof RpetcDebtorEntitySchema>;

export const RpetcRepresentationKindSchema = z.enum([
  'self_natural_person',
  'legal_representative',
  'authorized_user',
  'mandatary',
]);
export type RpetcRepresentationKind = z.infer<typeof RpetcRepresentationKindSchema>;

export const RpetcRepresentationSchema = z.object({
  kind: RpetcRepresentationKindSchema,
  verificationStatus: z.enum(['verified_official', 'unverified']),
  verifiedAt: IsoUtcTimestampSchema.nullable(),
  evidenceRef: OpaqueIdSchema.nullable(),
  revocationChannel: z.enum([
    'sii_portal_authorized_users',
    'certificate_revocation',
    'local_permission_revocation',
  ]),
}).strict();
export type RpetcRepresentation = z.infer<typeof RpetcRepresentationSchema>;

export const RpetcPermissionGrantSchema = z.object({
  grantId: OpaqueIdSchema,
  environment: RpetcEnvironmentSchema,
  debtorRut: NormalizedRutSchema,
  actorRut: NormalizedRutSchema,
  scopes: z.array(z.string().min(1)).min(1),
  status: z.enum(['active', 'revoked']),
  grantedAt: IsoUtcTimestampSchema,
  validUntil: IsoUtcTimestampSchema,
  revokedAt: IsoUtcTimestampSchema.nullable(),
}).strict();
export type RpetcPermissionGrant = z.infer<typeof RpetcPermissionGrantSchema>;

export const RpetcAccessContextSchema = z.object({
  certificateActor: RpetcCertificateActorSchema,
  debtorEntity: RpetcDebtorEntitySchema,
  representation: RpetcRepresentationSchema,
  permission: RpetcPermissionGrantSchema,
  executionMode: z.enum(['offline_simulator', 'live_automatic']),
}).strict();
export type RpetcAccessContext = z.infer<typeof RpetcAccessContextSchema>;

export const RpetcAccessBlockCodeSchema = z.enum([
  'AUTOMATIC_CHANNEL_DISABLED',
  'ENVIRONMENT_MISMATCH',
  'CERTIFICATE_ENVIRONMENT_MISMATCH',
  'DEBTOR_MISMATCH',
  'ACTOR_MISMATCH',
  'REPRESENTATION_UNVERIFIED',
  'REPRESENTATION_SELF_MISMATCH',
  'PERMISSION_REVOKED',
  'PERMISSION_EXPIRED',
  'PERMISSION_NOT_YET_VALID',
  'MISSING_REQUIRED_SCOPE',
  'FORBIDDEN_SCOPE',
]);
export type RpetcAccessBlockCode = z.infer<typeof RpetcAccessBlockCodeSchema>;

export interface RpetcAccessReadiness {
  readonly allowed: boolean;
  readonly blockers: readonly RpetcAccessBlockCode[];
}

/**
 * Pure, fail-closed access readiness evaluator separating certificate actor,
 * debtor entity, representation, environment, and scoped permission.
 */
export function evaluateRpetcAccessReadiness(
  rawContext: unknown,
  targetEnvironment: RpetcEnvironment,
  operation: RpetcOperation,
  evaluatedAt: Date,
): RpetcAccessReadiness {
  const parsed = RpetcAccessContextSchema.safeParse(rawContext);
  if (!parsed.success || Number.isNaN(evaluatedAt.getTime())) {
    return { allowed: false, blockers: ['REPRESENTATION_UNVERIFIED'] };
  }

  const ctx = parsed.data;
  const blockers = new Set<RpetcAccessBlockCode>();

  if (ctx.executionMode === 'live_automatic' && !RPETC_CONTRACT_MANIFEST.automaticChannelEnabled) {
    blockers.add('AUTOMATIC_CHANNEL_DISABLED');
  }
  if (ctx.permission.environment !== targetEnvironment) {
    blockers.add('ENVIRONMENT_MISMATCH');
  }
  if (ctx.certificateActor.certificateEnvironment !== targetEnvironment) {
    blockers.add('CERTIFICATE_ENVIRONMENT_MISMATCH');
  }
  if (ctx.permission.debtorRut !== ctx.debtorEntity.debtorRut) {
    blockers.add('DEBTOR_MISMATCH');
  }
  if (ctx.permission.actorRut !== ctx.certificateActor.actorRut) {
    blockers.add('ACTOR_MISMATCH');
  }
  if (
    ctx.representation.verificationStatus !== 'verified_official' ||
    !ctx.representation.verifiedAt ||
    !ctx.representation.evidenceRef ||
    Date.parse(ctx.representation.verifiedAt) > evaluatedAt.getTime()
  ) {
    blockers.add('REPRESENTATION_UNVERIFIED');
  }
  if (
    ctx.representation.kind === 'self_natural_person' &&
    ctx.certificateActor.actorRut !== ctx.debtorEntity.debtorRut
  ) {
    blockers.add('REPRESENTATION_SELF_MISMATCH');
  }
  if (ctx.permission.status !== 'active' || ctx.permission.revokedAt !== null) {
    blockers.add('PERMISSION_REVOKED');
  }
  const grantedMs = Date.parse(ctx.permission.grantedAt);
  const validUntilMs = Date.parse(ctx.permission.validUntil);
  if (grantedMs > evaluatedAt.getTime()) {
    blockers.add('PERMISSION_NOT_YET_VALID');
  }
  if (validUntilMs <= evaluatedAt.getTime()) {
    blockers.add('PERMISSION_EXPIRED');
  }

  const allowedScopeSet = new Set<string>(RpetcDebtorScopeSchema.options);
  for (const scope of ctx.permission.scopes) {
    if (!allowedScopeSet.has(scope)) {
      blockers.add('FORBIDDEN_SCOPE');
    }
  }
  const requiredScope = RPETC_OPERATION_REQUIRED_SCOPE[operation];
  if (!ctx.permission.scopes.includes(requiredScope)) {
    blockers.add('MISSING_REQUIRED_SCOPE');
  }

  return {
    allowed: blockers.size === 0,
    blockers: [...blockers],
  };
}

// ---------------------------------------------------------------------------
// Debtor report operations & 5-date separation (Criterion 3)
// ---------------------------------------------------------------------------

export const RpetcCreateDebtorReportRequestSchema = z.object({
  contractVersion: z.literal(RPETC_CONTRACT_VERSION),
  operation: z.literal('create_debtor_report'),
  environment: RpetcEnvironmentSchema,
  role: z.literal('debtor'),
  debtorRut: NormalizedRutSchema,
  actorRut: NormalizedRutSchema,
  periodFrom: IsoCalendarDateSchema,
  periodTo: IsoCalendarDateSchema,
  idempotencyKey: OpaqueIdSchema,
}).strict().superRefine((val, ctx) => {
  const span = calendarDaysInclusive(val.periodFrom, val.periodTo);
  if (span < 1) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['periodTo'],
      message: 'periodTo must be on or after periodFrom',
    });
  } else if (span > RPETC_MAX_REPORT_WINDOW_DAYS) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['periodTo'],
      message: `Report window cannot exceed ${RPETC_MAX_REPORT_WINDOW_DAYS} inclusive days`,
    });
  }
});
export type RpetcCreateDebtorReportRequest = z.infer<typeof RpetcCreateDebtorReportRequestSchema>;

export const RpetcCreateDebtorReportResponseSchema = z.object({
  contractVersion: z.literal(RPETC_CONTRACT_VERSION),
  environment: RpetcEnvironmentSchema,
  taskId: OpaqueIdSchema,
  debtorRut: NormalizedRutSchema,
  periodFrom: IsoCalendarDateSchema,
  periodTo: IsoCalendarDateSchema,
  status: z.enum(['queued', 'processing']),
  taskCreatedAt: IsoUtcTimestampSchema,
  expiresAt: IsoUtcTimestampSchema,
}).strict().refine(
  (v) => Date.parse(v.expiresAt) > Date.parse(v.taskCreatedAt),
  { message: 'expiresAt must be strictly after taskCreatedAt', path: ['expiresAt'] },
);
export type RpetcCreateDebtorReportResponse = z.infer<typeof RpetcCreateDebtorReportResponseSchema>;

export const RpetcReportStatusRequestSchema = z.object({
  contractVersion: z.literal(RPETC_CONTRACT_VERSION),
  operation: z.literal('get_report_status'),
  environment: RpetcEnvironmentSchema,
  debtorRut: NormalizedRutSchema,
  taskId: OpaqueIdSchema,
}).strict();
export type RpetcReportStatusRequest = z.infer<typeof RpetcReportStatusRequestSchema>;

const StatusBase = {
  contractVersion: z.literal(RPETC_CONTRACT_VERSION),
  environment: RpetcEnvironmentSchema,
  taskId: OpaqueIdSchema,
  debtorRut: NormalizedRutSchema,
  taskCreatedAt: IsoUtcTimestampSchema,
  checkedAt: IsoUtcTimestampSchema,
};

export const RpetcReportStatusResponseSchema = z.discriminatedUnion('status', [
  z.object({
    ...StatusBase,
    status: z.literal('queued'),
    expiresAt: IsoUtcTimestampSchema,
    retryAfterSeconds: z.number().int().positive().max(300),
  }).strict(),
  z.object({
    ...StatusBase,
    status: z.literal('processing'),
    expiresAt: IsoUtcTimestampSchema,
    retryAfterSeconds: z.number().int().positive().max(300),
  }).strict(),
  z.object({
    ...StatusBase,
    status: z.literal('ready'),
    reportCutoffAt: IsoUtcTimestampSchema,
    expiresAt: IsoUtcTimestampSchema,
    downloadToken: OpaqueIdSchema,
    recordCount: z.number().int().safe().nonnegative(),
  }).strict(),
  z.object({
    ...StatusBase,
    status: z.literal('empty'),
    reportCutoffAt: IsoUtcTimestampSchema,
    expiresAt: IsoUtcTimestampSchema,
    recordCount: z.literal(0),
  }).strict(),
  z.object({
    ...StatusBase,
    status: z.literal('expired'),
    expiredAt: IsoUtcTimestampSchema,
  }).strict(),
  z.object({
    ...StatusBase,
    status: z.literal('failed'),
    errorCode: z.enum([
      'UPSTREAM_UNAVAILABLE',
      'RATE_LIMITED',
      'UPSTREAM_REJECTED',
      'DEBTOR_ACCESS_DENIED',
      'INVALID_PERIOD',
    ]),
    retryable: z.boolean(),
  }).strict(),
]);
export type RpetcReportStatusResponse = z.infer<typeof RpetcReportStatusResponseSchema>;

export const RpetcDownloadReportRequestSchema = z.object({
  contractVersion: z.literal(RPETC_CONTRACT_VERSION),
  operation: z.literal('download_report'),
  environment: RpetcEnvironmentSchema,
  debtorRut: NormalizedRutSchema,
  taskId: OpaqueIdSchema,
  downloadToken: OpaqueIdSchema,
}).strict();
export type RpetcDownloadReportRequest = z.infer<typeof RpetcDownloadReportRequestSchema>;

export const RpetcDocumentTypeSchema = z.enum(['dte_33', 'dte_34', 'dte_43', 'dte_46', 'other']);
export type RpetcDocumentType = z.infer<typeof RpetcDocumentTypeSchema>;

/**
 * Single debtor cession record with explicit separation of all document/cession dates:
 * - `dteIssuedOn`: DTE emission date (YYYY-MM-DD)
 * - `cessionExecutedAt`: when cedent & cessionaire signed/executed the cession (UTC)
 * - `inscribedAt`: when the SII inscribed the cession in the RPETC (UTC)
 * (Task creation `taskCreatedAt` and official `reportCutoffAt` live on the report envelope.)
 */
export const RpetcDebtorCessionRecordSchema = z.object({
  issuerRut: NormalizedRutSchema,
  debtorRut: NormalizedRutSchema,
  documentType: RpetcDocumentTypeSchema,
  folio: z.string().min(1).transform((raw, ctx) => {
    try {
      const canonical = canonicalizeFolio(raw);
      if (canonical.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Folio cannot be empty after canonicalization',
        });
        return z.NEVER;
      }
      return canonical;
    } catch (err) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: err instanceof Error ? err.message : 'Invalid folio',
      });
      return z.NEVER;
    }
  }),
  amountClp: z.number().int().safe().nonnegative(),
  cedentRut: NormalizedRutSchema,
  cessionaireRut: NormalizedRutSchema,
  cessionaireName: z.string().trim().min(1).max(200),
  dteIssuedOn: IsoCalendarDateSchema,
  cessionExecutedAt: IsoUtcTimestampSchema,
  inscribedAt: IsoUtcTimestampSchema,
  inscriptionStatus: z.enum(['inscribed', 'pending_notification', 'revoked_by_court']),
}).strict().superRefine((rec, ctx) => {
  const issuedStartMs = Date.parse(`${rec.dteIssuedOn}T00:00:00.000Z`);
  const cessionMs = Date.parse(rec.cessionExecutedAt);
  const inscribedMs = Date.parse(rec.inscribedAt);
  if (cessionMs < issuedStartMs) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['cessionExecutedAt'],
      message: 'cessionExecutedAt cannot precede dteIssuedOn',
    });
  }
  if (inscribedMs < cessionMs) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['inscribedAt'],
      message: 'inscribedAt cannot precede cessionExecutedAt',
    });
  }
});
export type RpetcDebtorCessionRecord = z.infer<typeof RpetcDebtorCessionRecordSchema>;

export const RpetcDownloadReportResponseSchema = z.object({
  contractVersion: z.literal(RPETC_CONTRACT_VERSION),
  environment: RpetcEnvironmentSchema,
  debtorRut: NormalizedRutSchema,
  taskId: OpaqueIdSchema,
  periodFrom: IsoCalendarDateSchema,
  periodTo: IsoCalendarDateSchema,
  taskCreatedAt: IsoUtcTimestampSchema,
  reportCutoffAt: IsoUtcTimestampSchema,
  downloadedAt: IsoUtcTimestampSchema,
  formatVersion: z.literal('rpetc.debtor_report.v1'),
  payloadSha256: Sha256HexSchema,
  records: z.array(RpetcDebtorCessionRecordSchema),
}).strict().superRefine((report, ctx) => {
  const cutoffMs = Date.parse(report.reportCutoffAt);
  const downloadedMs = Date.parse(report.downloadedAt);
  if (downloadedMs < cutoffMs) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['downloadedAt'],
      message: 'downloadedAt cannot precede reportCutoffAt',
    });
  }
  for (let i = 0; i < report.records.length; i += 1) {
    const rec = report.records[i]!;
    if (rec.debtorRut !== report.debtorRut) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['records', i, 'debtorRut'],
        message: 'Record debtorRut does not match report debtorRut',
      });
    }
    if (Date.parse(rec.inscribedAt) > cutoffMs) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['records', i, 'inscribedAt'],
        message: 'Record inscribedAt cannot exceed reportCutoffAt',
      });
    }
  }
});
export type RpetcDownloadReportResponse = z.infer<typeof RpetcDownloadReportResponseSchema>;

// ---------------------------------------------------------------------------
// Fail-closed coverage projection (never fabricates `complete` / `clean`)
// ---------------------------------------------------------------------------

export interface RpetcCoverageProjection {
  readonly coverageStatus: 'complete' | 'missing' | 'partial';
  readonly effectiveAt: Date | null;
  readonly recordCount: number;
  readonly reason: string;
}

export function projectRpetcDownloadToCoverage(
  report: RpetcDownloadReportResponse | null,
  status: RpetcReportStatusResponse | null,
  evaluatedAt: Date,
): RpetcCoverageProjection {
  if (status) {
    if (status.status === 'empty') {
      const cutoff = new Date(status.reportCutoffAt);
      if (cutoff.getTime() > evaluatedAt.getTime()) {
        return { coverageStatus: 'missing', effectiveAt: null, recordCount: 0, reason: 'FUTURE_CUTOFF' };
      }
      return {
        coverageStatus: 'complete',
        effectiveAt: cutoff,
        recordCount: 0,
        reason: 'CONFIRMED_EMPTY_DEBTOR_REPORT',
      };
    }
    if (status.status !== 'ready') {
      return {
        coverageStatus: 'missing',
        effectiveAt: null,
        recordCount: 0,
        reason: `REPORT_NOT_READY:${status.status}`,
      };
    }
  }
  if (!report) {
    return { coverageStatus: 'missing', effectiveAt: null, recordCount: 0, reason: 'REPORT_NOT_DOWNLOADED' };
  }
  const parsed = RpetcDownloadReportResponseSchema.safeParse(report);
  if (!parsed.success) {
    return { coverageStatus: 'partial', effectiveAt: null, recordCount: 0, reason: 'CONTRACT_VALIDATION_FAILED' };
  }
  if (status && status.status === 'ready') {
    const mismatch =
      parsed.data.taskId !== status.taskId ||
      parsed.data.debtorRut !== status.debtorRut ||
      parsed.data.environment !== status.environment ||
      parsed.data.reportCutoffAt !== status.reportCutoffAt ||
      parsed.data.records.length !== status.recordCount;
    if (mismatch) {
      return {
        coverageStatus: 'partial',
        effectiveAt: null,
        recordCount: 0,
        reason: 'STATUS_DOWNLOAD_MISMATCH',
      };
    }
  }
  const cutoff = new Date(parsed.data.reportCutoffAt);
  if (cutoff.getTime() > evaluatedAt.getTime()) {
    return { coverageStatus: 'missing', effectiveAt: null, recordCount: 0, reason: 'FUTURE_CUTOFF' };
  }
  return {
    coverageStatus: 'complete',
    effectiveAt: cutoff,
    recordCount: parsed.data.records.length,
    reason: parsed.data.records.length === 0 ? 'CONFIRMED_EMPTY_DEBTOR_REPORT' : 'DEBTOR_REPORT_DOWNLOADED',
  };
}

// ---------------------------------------------------------------------------
// Contract change-review fingerprint
// ---------------------------------------------------------------------------

export function computeRpetcContractDescriptor() {
  return {
    schemaId: RPETC_CONTRACT_SCHEMA_ID,
    contractVersion: RPETC_CONTRACT_VERSION,
    defaultChannel: RPETC_CONTRACT_MANIFEST.defaultChannel,
    automaticChannelEnabled: RPETC_CONTRACT_MANIFEST.automaticChannelEnabled,
    maxReportWindowDays: RPETC_MAX_REPORT_WINDOW_DAYS,
    environments: {
      certification: RPETC_ENVIRONMENTS.certification.apiBaseUrl,
      production: RPETC_ENVIRONMENTS.production.apiBaseUrl,
    },
    operations: [...RPETC_CONTRACT_MANIFEST.operations],
    outOfScopeOperations: [...RPETC_OUT_OF_SCOPE_OPERATIONS],
    scopes: [...RpetcDebtorScopeSchema.options],
    dateRoles: [...RPETC_CONTRACT_MANIFEST.dateRoles],
    statusKinds: ['queued', 'processing', 'ready', 'empty', 'expired', 'failed'],
    recordFields: Object.keys(RpetcDebtorCessionRecordSchema._def.schema.shape).sort(),
    openUnknownIds: RPETC_OPEN_UNKNOWNS.map((u) => u.id),
  };
}

export function computeRpetcContractFingerprint(): string {
  const canonical = JSON.stringify(computeRpetcContractDescriptor());
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function computeRecordsSha256(records: readonly RpetcDebtorCessionRecord[]): string {
  return crypto.createHash('sha256').update(JSON.stringify(records), 'utf8').digest('hex');
}
