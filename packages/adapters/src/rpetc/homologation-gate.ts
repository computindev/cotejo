import crypto from 'node:crypto';
import type { Obligation } from '@cotejo/core';
import { z } from 'zod';
import { isValidRut, normalizeRut } from '../rut.js';
import {
  IsoCalendarDateSchema,
  IsoUtcTimestampSchema,
  NormalizedRutSchema,
  RPETC_CONTRACT_MANIFEST,
  RPETC_CONTRACT_VERSION,
  RPETC_ENVIRONMENTS,
  RPETC_OPEN_UNKNOWNS,
  RpetcDebtorCessionRecordSchema,
  RpetcEnvironmentSchema,
  type RpetcEnvironment,
} from './contract.js';
import {
  RPETC_CANDIDATE_API_FORMATS,
  RpetcEvidenceChannelSchema,
  RpetcEvidenceFormatSchema,
  appendSegmentToDossier,
  createLocalRpetcDossier,
  evaluateDossierWithSingleEngine,
  renderSyntheticRpetcPayload,
  validateAndNormalizeRpetcDownload,
  type DossierPriorDecision,
  type NormalizedRpetcSegment,
  type RpetcEvidenceChannel,
  type RpetcEvidenceFormat,
  type RpetcFormatPolicy,
  type RpetcLocalDossier,
  type RpetcRawDownloadInput,
  type SyntheticRpetcSegmentFacts,
} from './evidence-parity.js';

export const RPETC_HOMOLOGATION_SCHEMA_ID = 'cotejo.rpetc_homologation_matrix.v1' as const;

const OpaqueRefSchema = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/, 'Expected opaque reference');
const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/, 'Expected 64-char lowercase SHA-256 hex');

// ---------------------------------------------------------------------------
// 1. Formal Environment Authorization Profile (Criterion 1)
// ---------------------------------------------------------------------------

export const RPETC_AUTHORIZATION_REQUIREMENTS = [
  'available_environment',
  'client_onboarding',
  'holder_representation',
  'allowed_destinations',
  'minimum_permissions',
  'quotas_and_rate_limits',
  'validity_window',
  'revocation_semantics',
] as const;

export const RpetcAuthorizationRequirementSchema = z.enum(RPETC_AUTHORIZATION_REQUIREMENTS);
export type RpetcAuthorizationRequirement = z.infer<typeof RpetcAuthorizationRequirementSchema>;

export const RpetcConfirmationStatusSchema = z.enum(['confirmed', 'unconfirmed', 'denied']);
export type RpetcConfirmationStatus = z.infer<typeof RpetcConfirmationStatusSchema>;

export const RpetcAuthorizationItemSchema = z
  .object({
    requirement: RpetcAuthorizationRequirementSchema,
    status: RpetcConfirmationStatusSchema,
    evidenceRef: OpaqueRefSchema.nullable(),
    noteEs: z.string().trim().min(5).max(300),
  })
  .strict();
export type RpetcAuthorizationItem = z.infer<typeof RpetcAuthorizationItemSchema>;

export const RpetcEnvironmentAuthorizationProfileSchema = z
  .object({
    environment: RpetcEnvironmentSchema,
    apiBaseUrl: z.string().url(),
    authReferenceHost: z.string().min(3).max(128),
    thirdPartyCredentialsAuthorized: z.literal(false),
    items: z.array(RpetcAuthorizationItemSchema),
    openUnknownIds: z.array(OpaqueRefSchema),
  })
  .strict()
  .superRefine((data, ctx) => {
    const seenReq = new Set<string>();
    data.items.forEach((item, idx) => {
      if (seenReq.has(item.requirement)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['items', idx, 'requirement'],
          message: `Duplicate authorization requirement "${item.requirement}"`,
        });
      }
      seenReq.add(item.requirement);
    });
    const seenUnk = new Set<string>();
    data.openUnknownIds.forEach((id, idx) => {
      if (seenUnk.has(id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['openUnknownIds', idx],
          message: `Duplicate open unknown id "${id}"`,
        });
      }
      seenUnk.add(id);
    });
  });
export type RpetcEnvironmentAuthorizationProfile = z.infer<
  typeof RpetcEnvironmentAuthorizationProfileSchema
>;

export const DEFAULT_RPETC_ENVIRONMENT_AUTHORIZATION_PROFILES: Readonly<
  Record<RpetcEnvironment, RpetcEnvironmentAuthorizationProfile>
> = Object.freeze({
  certification: RpetcEnvironmentAuthorizationProfileSchema.parse({
    environment: 'certification',
    apiBaseUrl: RPETC_ENVIRONMENTS.certification.apiBaseUrl,
    authReferenceHost: RPETC_ENVIRONMENTS.certification.authReferenceHost,
    thirdPartyCredentialsAuthorized: false,
    items: [
      {
        requirement: 'available_environment',
        status: 'confirmed',
        evidenceRef: 'sii-ref:apicert-maullin-v1',
        noteEs: 'Ambiente oficial de certificación SII fijado en apicert.sii.cl / maullin.sii.cl.',
      },
      {
        requirement: 'client_onboarding',
        status: 'unconfirmed',
        evidenceRef: null,
        noteEs:
          'Sin confirmar: procedimiento formal de alta del titular y habilitación del cliente en el portal autenticado de certificación SII.',
      },
      {
        requirement: 'holder_representation',
        status: 'unconfirmed',
        evidenceRef: null,
        noteEs:
          'Sin confirmar (UNK-RPETC-02): regla exacta del SII para delegar consultas rol DEUDOR a usuario autorizado vs representante legal.',
      },
      {
        requirement: 'allowed_destinations',
        status: 'confirmed',
        evidenceRef: 'cotejo-connector:closed-catalog-v1',
        noteEs:
          'Conector local restringido a hosts fijos oficiales sin redirecciones ni destinos libres (#10).',
      },
      {
        requirement: 'minimum_permissions',
        status: 'confirmed',
        evidenceRef: 'cotejo-rpetc:scopes-v1',
        noteEs:
          'Permisos mínimos cerrados a rpetc:debtor:report:create, status y download; prohibida ampliación (#7/#10).',
      },
      {
        requirement: 'quotas_and_rate_limits',
        status: 'unconfirmed',
        evidenceRef: null,
        noteEs:
          'Sin confirmar (UNK-RPETC-04): cuotas efectivas, límite de tasa y TTL oficial de descarga en certificación SII.',
      },
      {
        requirement: 'validity_window',
        status: 'confirmed',
        evidenceRef: 'cotejo-rpetc:ttl-anchor-v1',
        noteEs:
          'Vigencia anclada en corte/descarga sin auto-renovación por reimportación ni tokens de renovación (#10/#13).',
      },
      {
        requirement: 'revocation_semantics',
        status: 'unconfirmed',
        evidenceRef: null,
        noteEs:
          'Sin confirmar (UNK-RPETC-05): propagación en SII al revocar usuario autorizado con tareas asíncronas en curso.',
      },
    ],
    openUnknownIds: RPETC_OPEN_UNKNOWNS.map((u) => u.id),
  }),
  production: RpetcEnvironmentAuthorizationProfileSchema.parse({
    environment: 'production',
    apiBaseUrl: RPETC_ENVIRONMENTS.production.apiBaseUrl,
    authReferenceHost: RPETC_ENVIRONMENTS.production.authReferenceHost,
    thirdPartyCredentialsAuthorized: false,
    items: [
      {
        requirement: 'available_environment',
        status: 'confirmed',
        evidenceRef: 'sii-ref:api-palena-v1',
        noteEs: 'Ambiente oficial de producción SII fijado en api.sii.cl / palena.sii.cl.',
      },
      {
        requirement: 'client_onboarding',
        status: 'unconfirmed',
        evidenceRef: null,
        noteEs:
          'Sin confirmar: alta productiva del cliente en SII sujeta a homologación previa en certificación.',
      },
      {
        requirement: 'holder_representation',
        status: 'unconfirmed',
        evidenceRef: null,
        noteEs:
          'Sin confirmar (UNK-RPETC-02): acreditación oficial del representante legal o usuario autorizado en producción.',
      },
      {
        requirement: 'allowed_destinations',
        status: 'confirmed',
        evidenceRef: 'cotejo-connector:closed-catalog-v1',
        noteEs: 'Conector local restringido únicamente a api.sii.cl / palena.sii.cl sin redirecciones.',
      },
      {
        requirement: 'minimum_permissions',
        status: 'confirmed',
        evidenceRef: 'cotejo-rpetc:scopes-v1',
        noteEs: 'Solo consulta rol DEUDOR (create/status/download); sin emisión ni revocación de cesiones.',
      },
      {
        requirement: 'quotas_and_rate_limits',
        status: 'unconfirmed',
        evidenceRef: null,
        noteEs: 'Sin confirmar (UNK-RPETC-04): cuotas productivas y ventanas máximas en SII.',
      },
      {
        requirement: 'validity_window',
        status: 'confirmed',
        evidenceRef: 'cotejo-rpetc:ttl-anchor-v1',
        noteEs: 'Caducidad estricta por corte/descarga; datos caducados no reviven ni se renuevan localmente.',
      },
      {
        requirement: 'revocation_semantics',
        status: 'unconfirmed',
        evidenceRef: null,
        noteEs: 'Sin confirmar (UNK-RPETC-05): revocación inmediata en producción SII y tareas en vuelo.',
      },
    ],
    openUnknownIds: RPETC_OPEN_UNKNOWNS.map((u) => u.id),
  }),
});

export interface EnvironmentAuthorizationEvaluation {
  readonly environment: RpetcEnvironment;
  readonly authorized: boolean;
  readonly confirmedRequirements: readonly RpetcAuthorizationRequirement[];
  readonly unconfirmedRequirements: readonly RpetcAuthorizationRequirement[];
  readonly deniedRequirements: readonly RpetcAuthorizationRequirement[];
  readonly openUnknownIds: readonly string[];
  readonly blockingReasons: readonly string[];
}

export function evaluateEnvironmentAuthorization(
  rawProfile: RpetcEnvironmentAuthorizationProfile,
): EnvironmentAuthorizationEvaluation {
  const profile = RpetcEnvironmentAuthorizationProfileSchema.parse(rawProfile);
  const expectedEnv = RPETC_ENVIRONMENTS[profile.environment];
  const blockingReasons = new Set<string>();

  if (
    profile.apiBaseUrl !== expectedEnv.apiBaseUrl ||
    profile.authReferenceHost !== expectedEnv.authReferenceHost
  ) {
    blockingReasons.add('DESTINATION_HOST_MISMATCH');
  }

  const byReq = new Map(profile.items.map((item) => [item.requirement, item]));
  const confirmedRequirements: RpetcAuthorizationRequirement[] = [];
  const unconfirmedRequirements: RpetcAuthorizationRequirement[] = [];
  const deniedRequirements: RpetcAuthorizationRequirement[] = [];

  for (const req of RPETC_AUTHORIZATION_REQUIREMENTS) {
    const entry = byReq.get(req);
    if (!entry) {
      unconfirmedRequirements.push(req);
      blockingReasons.add(`UNCONFIRMED_REQUIREMENT:${req}`);
    } else if (entry.status === 'confirmed') {
      if (!entry.evidenceRef) {
        unconfirmedRequirements.push(req);
        blockingReasons.add(`MISSING_EVIDENCE_REF:${req}`);
      } else {
        confirmedRequirements.push(req);
      }
    } else if (entry.status === 'denied') {
      deniedRequirements.push(req);
      blockingReasons.add(`DENIED_REQUIREMENT:${req}`);
    } else {
      unconfirmedRequirements.push(req);
      blockingReasons.add(`UNCONFIRMED_REQUIREMENT:${req}`);
    }
  }

  if (profile.openUnknownIds.length > 0) {
    blockingReasons.add('OPEN_CONTRACT_UNKNOWNS_REMAIN');
  }

  return {
    environment: profile.environment,
    authorized: blockingReasons.size === 0,
    confirmedRequirements,
    unconfirmedRequirements,
    deniedRequirements,
    openUnknownIds: [...profile.openUnknownIds],
    blockingReasons: Array.from(blockingReasons).sort(),
  };
}

// ---------------------------------------------------------------------------
// 2. Controlled Parallel Observation (Criteria 2 & 3)
// ---------------------------------------------------------------------------

export const REQUIRED_CONTRAST_DIMENSIONS = [
  'same_rut_window_cutoff',
  'date_semantics',
  'month_boundaries',
  'filters',
  'format_integrity',
  'attested_empty_vs_unverified_empty',
  'rectifications',
  'late_changes',
] as const;

export const RpetcContrastDimensionSchema = z.enum(REQUIRED_CONTRAST_DIMENSIONS);
export type RpetcContrastDimension = z.infer<typeof RpetcContrastDimensionSchema>;

export const RpetcHolderAuthorizationSchema = z
  .object({
    authorizationId: OpaqueRefSchema,
    environment: RpetcEnvironmentSchema,
    debtorRut: NormalizedRutSchema,
    actorRut: NormalizedRutSchema,
    representationRole: z.enum(['legal_representative', 'authorized_user_sii']),
    authorizedByHolder: z.boolean(),
    holderIdentityAccredited: z.boolean(),
    grantedAt: IsoUtcTimestampSchema,
    validUntil: IsoUtcTimestampSchema,
    revoked: z.boolean(),
  })
  .strict();
export type RpetcHolderAuthorization = z.infer<typeof RpetcHolderAuthorizationSchema>;

export const HomologationDiscrepancyCodeSchema = z.enum([
  'CONTRAST_SCOPE_MISMATCH',
  'CHANNEL_OR_FORMAT_MISMATCH',
  'ENVIRONMENT_PROVENANCE_MISMATCH',
  'ACTOR_MISMATCH',
  'FILTER_MISMATCH',
  'DOSSIER_SEGMENT_REJECTED',
  'API_TRANSPORT_ERROR',
  'CLASSIFICATION_MISMATCH',
  'COVERAGE_STATUS_MISMATCH',
  'VERDICT_RESULT_MISMATCH',
  'VERDICT_REASON_MISMATCH',
  'VALID_UNTIL_MISMATCH',
  'INVALIDATED_DECISIONS_MISMATCH',
  'RECORD_COUNT_MISMATCH',
  'RECORD_CONTENT_MISMATCH',
  'INSCRIPTION_DATE_MISMATCH',
  'RECTIFICATION_CONTRADICTION_DETECTED',
]);
export type HomologationDiscrepancyCode = z.infer<typeof HomologationDiscrepancyCodeSchema>;

export interface ControlledContrastObservation {
  readonly observationId: string;
  readonly dimension: RpetcContrastDimension;
  readonly legalEntityId: string;
  readonly debtorRut: string;
  readonly periodFrom: string;
  readonly periodTo: string;
  readonly reportCutoffAt: string;
  readonly obligations: readonly Obligation[];
  readonly priorDecisions?: readonly DossierPriorDecision[];
  readonly portalDownloads: readonly RpetcRawDownloadInput[];
  readonly apiDownloads: readonly RpetcRawDownloadInput[];
  readonly asOfRecordedAt: Date;
  readonly apiLatencyMs: number;
  readonly apiTransportErrorCode?: string | null;
}

export interface ObservationContrastResult {
  readonly observationId: string;
  readonly dimension: RpetcContrastDimension;
  readonly apiLatencyMs: number;
  readonly transportError: boolean;
  readonly materialDiscrepancy: boolean;
  readonly discrepancyCodes: readonly HomologationDiscrepancyCode[];
}

export interface ParallelObservationSummary {
  readonly environment: RpetcEnvironment;
  readonly apiFormat: Exclude<RpetcEvidenceFormat, 'portal_txt'>;
  readonly evaluatedAt: string;
  readonly holderAuthorizationValid: boolean;
  readonly holderIdentityAccredited: boolean;
  readonly holderAuthorizationGrantedAt: string | null;
  readonly holderAuthorizationValidUntil: string | null;
  readonly environmentAuthorized: boolean;
  readonly payrollDecisionsMutated: false;
  readonly baselineDecisionsDigestBefore: string;
  readonly baselineDecisionsDigestAfter: string;
  readonly sampleCount: number;
  readonly errorCount: number;
  readonly materialDiscrepancyCount: number;
  readonly latencyP50Ms: number;
  readonly latencyP95Ms: number;
  readonly latencyMaxMs: number;
  readonly coveredDimensions: readonly RpetcContrastDimension[];
  readonly missingDimensions: readonly RpetcContrastDimension[];
  readonly discrepancyCodes: readonly HomologationDiscrepancyCode[];
  readonly results: readonly ObservationContrastResult[];
  readonly sourceCanBeEnabled: boolean;
  readonly blockingReasons: readonly string[];
}

function sha256Canonical(value: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

function canonicalDecisionsSnapshot(decisions: readonly DossierPriorDecision[]) {
  return decisions.map((d) => ({
    id: d.id,
    obligationId: d.obligationId,
    assessmentId: d.assessmentId,
    assessmentResult: d.assessmentResult,
    action: d.action,
    status: d.status,
    recordedAt: d.recordedAt.toISOString(),
  }));
}

function percentileMs(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.max(0, Math.round(sorted[idx]!));
}

function buildCorroborationTestPolicy(
  apiFormat: Exclude<RpetcEvidenceFormat, 'portal_txt'>,
): RpetcFormatPolicy {
  return {
    portal_txt: { format: 'portal_txt', channel: 'portal_file', corroborated: true, enabled: true },
    api_txt: {
      format: 'api_txt',
      channel: 'rpetc_api',
      corroborated: apiFormat === 'api_txt',
      enabled: apiFormat === 'api_txt',
    },
    api_json: {
      format: 'api_json',
      channel: 'rpetc_api',
      corroborated: apiFormat === 'api_json',
      enabled: apiFormat === 'api_json',
    },
    api_xml: {
      format: 'api_xml',
      channel: 'rpetc_api',
      corroborated: apiFormat === 'api_xml',
      enabled: apiFormat === 'api_xml',
    },
  };
}

function canonicalRecordKey(r: NormalizedRpetcSegment['records'][number]): string {
  return `${r.issuerRut}|${r.documentType}|${r.folio}`;
}

function buildRawDownloadFromSyntheticFacts(input: {
  readonly format: RpetcEvidenceFormat;
  readonly legalEntityId: string;
  readonly debtorRut: string;
  readonly segment: SyntheticRpetcSegmentFacts;
  readonly taskId?: string;
  readonly environment?: RpetcEnvironment;
  readonly actorRut?: string;
}): RpetcRawDownloadInput {
  const rendered = renderSyntheticRpetcPayload(input.debtorRut, input.segment, input.format);
  const channel: RpetcEvidenceChannel =
    input.format === 'portal_txt' ? 'portal_file' : 'rpetc_api';
  const attestedEmpty =
    input.segment.records.length === 0 && input.segment.faultByFormat?.[input.format] === undefined;

  return {
    metadata: {
      segmentId: input.segment.segmentId,
      legalEntityId: input.legalEntityId,
      expectedDebtorRut: input.debtorRut,
      channel,
      declaredFormat: input.format,
      fileName: rendered.fileName,
      sourceRef:
        channel === 'portal_file'
          ? `portal://${rendered.fileName}`
          : `rpetc-api://${input.environment ?? 'certification'}/${rendered.fileName}`,
      role: input.segment.role ?? 'DEUDOR',
      periodFrom: input.segment.periodFrom,
      periodTo: input.segment.periodTo,
      ...(input.segment.filters ? { filters: input.segment.filters } : {}),
      ...(rendered.declaredByteLength !== undefined
        ? { declaredByteLength: rendered.declaredByteLength }
        : {}),
      ...(rendered.declaredLineCount !== undefined
        ? { declaredLineCount: rendered.declaredLineCount }
        : {}),
      attestedEmpty,
      ...(channel === 'rpetc_api'
        ? {
            taskId: input.taskId ?? `task-${input.segment.segmentId}`,
            environment: input.environment ?? 'certification',
            actorRut: input.actorRut ?? '11111111-1',
          }
        : {}),
      reportCutoffAt: input.segment.reportCutoffAt,
      downloadedAt: input.segment.downloadedAt,
      ingestedAt: input.segment.ingestedAt,
    },
    payload: rendered.payload,
  };
}

function parseIsoDayNumber(iso: string | null | undefined): number | null {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const [yStr, mStr, dStr] = iso.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() + 1 !== m ||
    dt.getUTCDate() !== d
  ) {
    return null;
  }
  return Math.floor(dt.getTime() / 86_400_000);
}

function coversObservationWindowContiguously(
  intervals: readonly { readonly periodFrom: string | null | undefined; readonly periodTo: string | null | undefined }[],
  obsPeriodFrom: string,
  obsPeriodTo: string,
): boolean {
  const obsFromDay = parseIsoDayNumber(obsPeriodFrom);
  const obsToDay = parseIsoDayNumber(obsPeriodTo);
  if (obsFromDay === null || obsToDay === null || obsFromDay > obsToDay || intervals.length === 0) {
    return false;
  }
  const parsed: Array<{ from: number; to: number }> = [];
  for (const iv of intervals) {
    const from = parseIsoDayNumber(iv.periodFrom);
    const to = parseIsoDayNumber(iv.periodTo);
    if (from === null || to === null || from > to || from < obsFromDay || to > obsToDay) {
      return false;
    }
    parsed.push({ from, to });
  }
  parsed.sort((a, b) => a.from - b.from || a.to - b.to);
  if (parsed[0]!.from !== obsFromDay) return false;
  let coveredThrough = parsed[0]!.to;
  for (let i = 1; i < parsed.length; i += 1) {
    const next = parsed[i]!;
    if (next.from > coveredThrough + 1) {
      return false; // Interior gap detected
    }
    if (next.to > coveredThrough) coveredThrough = next.to;
  }
  return coveredThrough === obsToDay;
}

function canonicalizeFiltersApplied(filtersApplied: readonly string[]): string[] {
  const canonical = new Set<string>();
  for (const raw of filtersApplied) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 0) {
      canonical.add(trimmed.toLowerCase());
      continue;
    }
    const rawKey = trimmed.slice(0, eq).trim().toLowerCase();
    let val = trimmed.slice(eq + 1).trim();
    let key = rawKey;
    if (
      rawKey === 'cedente' ||
      rawKey === 'cedentrut' ||
      rawKey === 'filtrocedente' ||
      rawKey === 'rutcedente'
    ) {
      key = 'cedentRut';
      if (isValidRut(val)) val = normalizeRut(val);
    } else if (
      rawKey === 'cesionario' ||
      rawKey === 'cessionairerut' ||
      rawKey === 'filtrocesionario' ||
      rawKey === 'rutcesionario'
    ) {
      key = 'cessionaireRut';
      if (isValidRut(val)) val = normalizeRut(val);
    } else if (rawKey === 'folio' || rawKey === 'filtrofolio') {
      key = 'folio';
    } else if (
      rawKey === 'documenttype' ||
      rawKey === 'tipodoc' ||
      rawKey === 'filtrotipodoc' ||
      rawKey === 'tipodte'
    ) {
      key = 'documentType';
      val = val.toLowerCase();
    }
    canonical.add(`${key}=${val}`);
  }
  return Array.from(canonical).sort();
}

function compareSegmentsAndVerdicts(
  portalSegments: readonly NormalizedRpetcSegment[],
  apiSegments: readonly NormalizedRpetcSegment[],
  obs: ControlledContrastObservation,
  portalContradiction: boolean,
  apiContradiction: boolean,
  portalExplanation: ReturnType<typeof evaluateDossierWithSingleEngine>,
  apiExplanation: ReturnType<typeof evaluateDossierWithSingleEngine>,
): HomologationDiscrepancyCode[] {
  const codes = new Set<HomologationDiscrepancyCode>();

  if (portalContradiction !== apiContradiction || apiContradiction) {
    codes.add('RECTIFICATION_CONTRADICTION_DETECTED');
  }

  if (portalSegments.length === 0 || apiSegments.length === 0 || portalSegments.length !== apiSegments.length) {
    codes.add('CONTRAST_SCOPE_MISMATCH');
    if (portalSegments.length !== apiSegments.length) {
      codes.add('RECORD_COUNT_MISMATCH');
    }
  }

  const pairCount = Math.min(portalSegments.length, apiSegments.length);
  for (let i = 0; i < pairCount; i += 1) {
    const p = portalSegments[i]!;
    const a = apiSegments[i]!;
    if (
      p.legalEntityId !== a.legalEntityId ||
      p.debtorRut !== a.debtorRut ||
      p.periodFrom !== a.periodFrom ||
      p.periodTo !== a.periodTo ||
      p.reportCutoffAt !== a.reportCutoffAt
    ) {
      codes.add('CONTRAST_SCOPE_MISMATCH');
    }
    const pFilters = canonicalizeFiltersApplied(p.filtersApplied);
    const aFilters = canonicalizeFiltersApplied(a.filtersApplied);
    if (
      pFilters.length !== aFilters.length ||
      pFilters.some((entry, idx) => entry !== aFilters[idx])
    ) {
      codes.add('FILTER_MISMATCH');
    }
    if (p.classification !== a.classification) codes.add('CLASSIFICATION_MISMATCH');
    if (p.coverageStatus !== a.coverageStatus) codes.add('COVERAGE_STATUS_MISMATCH');
    if (p.validUntil !== a.validUntil) codes.add('VALID_UNTIL_MISMATCH');
    if (p.records.length !== a.records.length) {
      codes.add('RECORD_COUNT_MISMATCH');
    } else {
      const buildMultisetByContent = (records: NormalizedRpetcSegment['records']) => {
        const groups = new Map<string, (string | null)[]>();
        for (const r of records) {
          const sig = [
            canonicalRecordKey(r),
            String(r.amountClp),
            r.cedentRut,
            r.cessionaireRut,
            r.dteIssuedOn,
            r.cessionExecutedAt,
            r.inscriptionStatus,
          ].join('|');
          const list = groups.get(sig);
          if (list) list.push(r.inscribedAt);
          else groups.set(sig, [r.inscribedAt]);
        }
        return groups;
      };

      const pGroups = buildMultisetByContent(p.records);
      const aGroups = buildMultisetByContent(a.records);
      if (pGroups.size !== aGroups.size) {
        codes.add('RECORD_CONTENT_MISMATCH');
      }
      for (const [sig, pDates] of pGroups) {
        const aDates = aGroups.get(sig);
        if (!aDates || aDates.length !== pDates.length) {
          codes.add('RECORD_CONTENT_MISMATCH');
          continue;
        }
        const sortedP = [...pDates].sort((x, y) => (x ?? '').localeCompare(y ?? ''));
        const sortedA = [...aDates].sort((x, y) => (x ?? '').localeCompare(y ?? ''));
        if (sortedP.some((val, idx) => val !== sortedA[idx])) {
          codes.add('INSCRIPTION_DATE_MISMATCH');
        }
      }
      for (const sig of aGroups.keys()) {
        if (!pGroups.has(sig)) {
          codes.add('RECORD_CONTENT_MISMATCH');
        }
      }
    }
  }

  const pVerdictById = new Map(portalExplanation.documents.map((v) => [v.obligationId, v]));
  const aVerdictById = new Map(apiExplanation.documents.map((v) => [v.obligationId, v]));
  for (const obl of obs.obligations) {
    const pv = pVerdictById.get(obl.id);
    const av = aVerdictById.get(obl.id);
    if (!pv || !av) {
      codes.add('VERDICT_RESULT_MISMATCH');
      continue;
    }
    if (pv.assessment.result !== av.assessment.result) codes.add('VERDICT_RESULT_MISMATCH');
    if (pv.assessment.reasonCode !== av.assessment.reasonCode) codes.add('VERDICT_REASON_MISMATCH');
    const pValid = pv.assessment.cleanValidUntil?.toISOString() ?? null;
    const aValid = av.assessment.cleanValidUntil?.toISOString() ?? null;
    if (pValid !== aValid) codes.add('VALID_UNTIL_MISMATCH');
    const pInv = [...pv.invalidatedPriorDecisionIds].sort().join(',');
    const aInv = [...av.invalidatedPriorDecisionIds].sort().join(',');
    if (pInv !== aInv) codes.add('INVALIDATED_DECISIONS_MISMATCH');
  }

  return Array.from(codes).sort();
}

/**
 * Runs a controlled parallel shadow observation contrasting portal baseline files against a
 * candidate RPETC API format for the exact same RUT, interval, and cutoff — WITHOUT modifying
 * any payroll decision.
 */
export function runControlledParallelObservation(input: {
  readonly environmentProfile: RpetcEnvironmentAuthorizationProfile;
  readonly holderAuthorization: RpetcHolderAuthorization | null;
  readonly apiFormat: Exclude<RpetcEvidenceFormat, 'portal_txt'>;
  readonly baselinePayrollDecisions: readonly DossierPriorDecision[];
  readonly observations: readonly ControlledContrastObservation[];
  readonly evaluatedAt: Date;
}): ParallelObservationSummary {
  const envEval = evaluateEnvironmentAuthorization(input.environmentProfile);
  const evaluatedAtMs = input.evaluatedAt.getTime();
  const baselineDecisionsDigestBefore = sha256Canonical(
    canonicalDecisionsSnapshot(input.baselinePayrollDecisions),
  );

  // Clone baseline decisions defensively so observation can never mutate caller's payroll state
  const frozenBaselineDecisions: readonly DossierPriorDecision[] = input.baselinePayrollDecisions.map(
    (d) => ({ ...d, recordedAt: new Date(d.recordedAt.getTime()) }),
  );

  const blockingReasons = new Set<string>(envEval.blockingReasons);

  let holderAuthorizationValid = false;
  let holderIdentityAccredited = false;
  let authorizedDebtorRut: string | null = null;
  let authorizedActorRut: string | null = null;
  let holderAuthorizationGrantedAt: string | null = null;
  let holderAuthorizationValidUntil: string | null = null;
  if (!input.holderAuthorization) {
    blockingReasons.add('HOLDER_AUTHORIZATION_MISSING');
  } else {
    const auth = RpetcHolderAuthorizationSchema.parse(input.holderAuthorization);
    authorizedDebtorRut = auth.debtorRut;
    authorizedActorRut = auth.actorRut;
    holderIdentityAccredited = auth.holderIdentityAccredited;
    holderAuthorizationGrantedAt = auth.grantedAt;
    holderAuthorizationValidUntil = auth.validUntil;
    const validFromMs = Date.parse(auth.grantedAt);
    const validUntilMs = Date.parse(auth.validUntil);
    const withinWindow =
      Number.isFinite(evaluatedAtMs) &&
      Number.isFinite(validFromMs) &&
      Number.isFinite(validUntilMs) &&
      evaluatedAtMs >= validFromMs &&
      evaluatedAtMs < validUntilMs;
    const envMatches = auth.environment === input.environmentProfile.environment;

    if (!auth.authorizedByHolder) blockingReasons.add('HOLDER_AUTHORIZATION_NOT_GRANTED');
    if (!auth.holderIdentityAccredited) blockingReasons.add('HOLDER_IDENTITY_NOT_ACCREDITED');
    if (auth.revoked) blockingReasons.add('HOLDER_AUTHORIZATION_REVOKED');
    if (!withinWindow) blockingReasons.add('HOLDER_AUTHORIZATION_EXPIRED');
    if (!envMatches) blockingReasons.add('HOLDER_AUTHORIZATION_ENVIRONMENT_MISMATCH');

    holderAuthorizationValid =
      auth.authorizedByHolder &&
      auth.holderIdentityAccredited &&
      !auth.revoked &&
      withinWindow &&
      envMatches;
  }

  const formatPolicy = buildCorroborationTestPolicy(input.apiFormat);
  const results: ObservationContrastResult[] = [];
  const coveredDimSet = new Set<RpetcContrastDimension>();
  const allDiscrepancyCodes = new Set<HomologationDiscrepancyCode>();
  const latencies: number[] = [];
  let errorCount = 0;
  let materialDiscrepancyCount = 0;

  for (const obs of input.observations) {
    coveredDimSet.add(obs.dimension);
    latencies.push(obs.apiLatencyMs);

    const obsCodes = new Set<HomologationDiscrepancyCode>();
    const normalizedObsRut = isValidRut(obs.debtorRut) ? normalizeRut(obs.debtorRut) : null;
    if (!normalizedObsRut || (authorizedDebtorRut && normalizedObsRut !== authorizedDebtorRut)) {
      obsCodes.add('CONTRAST_SCOPE_MISMATCH');
    }

    if (obs.apiTransportErrorCode) {
      errorCount += 1;
      obsCodes.add('API_TRANSPORT_ERROR');
    }

    // Verify all portal & API downloads match the observation's exact legalEntityId, RUT,
    // contiguous window span (zero interior gaps), cutoff, expected channel/format,
    // evaluated environment provenance, and authorized actor.
    const checkDownloads = (
      downloads: readonly RpetcRawDownloadInput[],
      side: 'portal' | 'api',
    ) => {
      for (const dl of downloads) {
        if (side === 'portal') {
          if (dl.metadata.channel !== 'portal_file' || dl.metadata.declaredFormat !== 'portal_txt') {
            obsCodes.add('CHANNEL_OR_FORMAT_MISMATCH');
          }
          if (
            dl.metadata.environment != null &&
            dl.metadata.environment !== input.environmentProfile.environment
          ) {
            obsCodes.add('ENVIRONMENT_PROVENANCE_MISMATCH');
          }
        } else {
          if (dl.metadata.channel !== 'rpetc_api' || dl.metadata.declaredFormat !== input.apiFormat) {
            obsCodes.add('CHANNEL_OR_FORMAT_MISMATCH');
          }
          if (dl.metadata.environment !== input.environmentProfile.environment) {
            obsCodes.add('ENVIRONMENT_PROVENANCE_MISMATCH');
          }
          const dlActorRut =
            dl.metadata.actorRut && isValidRut(dl.metadata.actorRut)
              ? normalizeRut(dl.metadata.actorRut)
              : null;
          if (!dlActorRut || (authorizedActorRut && dlActorRut !== authorizedActorRut)) {
            obsCodes.add('ACTOR_MISMATCH');
          }
        }

        if (dl.metadata.legalEntityId !== obs.legalEntityId) {
          obsCodes.add('CONTRAST_SCOPE_MISMATCH');
        }

        const metaRut = isValidRut(dl.metadata.expectedDebtorRut)
          ? normalizeRut(dl.metadata.expectedDebtorRut)
          : null;
        if (metaRut !== normalizedObsRut) {
          obsCodes.add('CONTRAST_SCOPE_MISMATCH');
        }
        if (
          dl.metadata.reportCutoffAt &&
          obs.dimension === 'same_rut_window_cutoff' &&
          dl.metadata.reportCutoffAt !== obs.reportCutoffAt
        ) {
          obsCodes.add('CONTRAST_SCOPE_MISMATCH');
        }
      }
      if (
        downloads.length > 0 &&
        !coversObservationWindowContiguously(
          downloads.map((dl) => ({
            periodFrom: dl.metadata.periodFrom,
            periodTo: dl.metadata.periodTo,
          })),
          obs.periodFrom,
          obs.periodTo,
        )
      ) {
        obsCodes.add('CONTRAST_SCOPE_MISMATCH');
      }
    };
    checkDownloads(obs.portalDownloads, 'portal');
    checkDownloads(obs.apiDownloads, 'api');
    if (
      obs.portalDownloads.length === 0 ||
      obs.apiDownloads.length === 0 ||
      obs.portalDownloads.length !== obs.apiDownloads.length
    ) {
      obsCodes.add('CONTRAST_SCOPE_MISMATCH');
    } else {
      for (let i = 0; i < obs.portalDownloads.length; i += 1) {
        const pm = obs.portalDownloads[i]!.metadata;
        const am = obs.apiDownloads[i]!.metadata;
        if (
          pm.periodFrom !== am.periodFrom ||
          pm.periodTo !== am.periodTo ||
          pm.reportCutoffAt !== am.reportCutoffAt
        ) {
          obsCodes.add('CONTRAST_SCOPE_MISMATCH');
        }
      }
    }

    const portalSegments: NormalizedRpetcSegment[] = obs.portalDownloads.map((dl) =>
      validateAndNormalizeRpetcDownload(dl, { formatPolicy }),
    );
    const apiSegments: NormalizedRpetcSegment[] = obs.apiDownloads.map((dl) =>
      validateAndNormalizeRpetcDownload(dl, { formatPolicy }),
    );
    for (const seg of portalSegments) {
      if (seg.legalEntityId !== obs.legalEntityId) {
        obsCodes.add('CONTRAST_SCOPE_MISMATCH');
      }
      if (seg.channel !== 'portal_file' || seg.format !== 'portal_txt') {
        obsCodes.add('CHANNEL_OR_FORMAT_MISMATCH');
      }
    }
    for (const seg of apiSegments) {
      if (seg.legalEntityId !== obs.legalEntityId) {
        obsCodes.add('CONTRAST_SCOPE_MISMATCH');
      }
      if (seg.channel !== 'rpetc_api' || seg.format !== input.apiFormat) {
        obsCodes.add('CHANNEL_OR_FORMAT_MISMATCH');
      }
      if (seg.environment !== input.environmentProfile.environment) {
        obsCodes.add('ENVIRONMENT_PROVENANCE_MISMATCH');
      }
      if (!seg.actorRut || (authorizedActorRut && seg.actorRut !== authorizedActorRut)) {
        obsCodes.add('ACTOR_MISMATCH');
      }
    }
    if (
      portalSegments.length > 0 &&
      portalSegments.every((s) => s.coverageStatus === 'complete') &&
      !coversObservationWindowContiguously(portalSegments, obs.periodFrom, obs.periodTo)
    ) {
      obsCodes.add('CONTRAST_SCOPE_MISMATCH');
    }
    if (
      apiSegments.length > 0 &&
      apiSegments.every((s) => s.coverageStatus === 'complete') &&
      !coversObservationWindowContiguously(apiSegments, obs.periodFrom, obs.periodTo)
    ) {
      obsCodes.add('CONTRAST_SCOPE_MISMATCH');
    }

    const decisionsForObs = obs.priorDecisions ?? frozenBaselineDecisions;
    const safeRut = normalizedObsRut ?? '76111222-8';
    let portalDossier = createLocalRpetcDossier({
      dossierId: `dossier-portal-${obs.observationId}`,
      legalEntityId: obs.legalEntityId,
      debtorRut: safeRut,
      priorDecisions: decisionsForObs,
    });
    let portalContradiction = false;
    for (const seg of portalSegments) {
      const appended = appendSegmentToDossier(portalDossier, seg);
      portalDossier = appended.dossier;
      if (!appended.ok) {
        if (appended.contradictions.length > 0) portalContradiction = true;
        else obsCodes.add('DOSSIER_SEGMENT_REJECTED');
      }
    }

    let apiDossier = createLocalRpetcDossier({
      dossierId: `dossier-api-${obs.observationId}`,
      legalEntityId: obs.legalEntityId,
      debtorRut: safeRut,
      priorDecisions: decisionsForObs,
    });
    let apiContradiction = false;
    for (const seg of apiSegments) {
      const appended = appendSegmentToDossier(apiDossier, seg);
      apiDossier = appended.dossier;
      if (!appended.ok) {
        if (appended.contradictions.length > 0) apiContradiction = true;
        else obsCodes.add('DOSSIER_SEGMENT_REJECTED');
      }
    }

    const portalVerdicts = evaluateDossierWithSingleEngine({
      dossier: portalDossier,
      obligations: obs.obligations,
      asOfRecordedAt: obs.asOfRecordedAt,
    });
    const apiVerdicts = evaluateDossierWithSingleEngine({
      dossier: apiDossier,
      obligations: obs.obligations,
      asOfRecordedAt: obs.asOfRecordedAt,
    });

    const diffCodes = compareSegmentsAndVerdicts(
      portalSegments,
      apiSegments,
      obs,
      portalContradiction,
      apiContradiction,
      portalVerdicts,
      apiVerdicts,
    );
    for (const code of diffCodes) obsCodes.add(code);

    const sortedObsCodes = Array.from(obsCodes).sort();
    const isMaterial = sortedObsCodes.length > 0;
    if (isMaterial) {
      materialDiscrepancyCount += 1;
      for (const c of sortedObsCodes) allDiscrepancyCodes.add(c);
    }

    results.push({
      observationId: obs.observationId,
      dimension: obs.dimension,
      apiLatencyMs: obs.apiLatencyMs,
      transportError: Boolean(obs.apiTransportErrorCode),
      materialDiscrepancy: isMaterial,
      discrepancyCodes: sortedObsCodes,
    });
  }

  const missingDimensions = REQUIRED_CONTRAST_DIMENSIONS.filter((d) => !coveredDimSet.has(d));
  if (missingDimensions.length > 0) blockingReasons.add('MISSING_REQUIRED_CONTRAST_DIMENSIONS');
  if (errorCount > 0) blockingReasons.add('OBSERVATION_TRANSPORT_ERRORS');
  if (materialDiscrepancyCount > 0) blockingReasons.add('MATERIAL_PARITY_DISCREPANCY');

  const baselineDecisionsDigestAfter = sha256Canonical(
    canonicalDecisionsSnapshot(input.baselinePayrollDecisions),
  );
  if (baselineDecisionsDigestBefore !== baselineDecisionsDigestAfter) {
    throw new Error('INVARIANT_VIOLATION: parallel observation mutated baseline payroll decisions');
  }

  return {
    environment: input.environmentProfile.environment,
    apiFormat: input.apiFormat,
    evaluatedAt: input.evaluatedAt.toISOString(),
    holderAuthorizationValid,
    holderIdentityAccredited,
    holderAuthorizationGrantedAt,
    holderAuthorizationValidUntil,
    environmentAuthorized: envEval.authorized,
    payrollDecisionsMutated: false,
    baselineDecisionsDigestBefore,
    baselineDecisionsDigestAfter,
    sampleCount: input.observations.length,
    errorCount,
    materialDiscrepancyCount,
    latencyP50Ms: percentileMs(latencies, 50),
    latencyP95Ms: percentileMs(latencies, 95),
    latencyMaxMs: latencies.length > 0 ? Math.max(...latencies) : 0,
    coveredDimensions: Array.from(coveredDimSet).sort(),
    missingDimensions,
    discrepancyCodes: Array.from(allDiscrepancyCodes).sort(),
    results,
    sourceCanBeEnabled: blockingReasons.size === 0,
    blockingReasons: Array.from(blockingReasons).sort(),
  };
}

// ---------------------------------------------------------------------------
// 3. Pause by Version, Device & Company + Manual File Fallback (Criterion 4)
// ---------------------------------------------------------------------------

export const RpetcPauseReasonSchema = z.enum([
  'PAUSED_BY_VERSION',
  'PAUSED_BY_DEVICE',
  'PAUSED_BY_ENTITY',
]);
export type RpetcPauseReason = z.infer<typeof RpetcPauseReasonSchema>;

export const RpetcPausePolicySchema = z
  .object({
    pausedVersions: z.array(OpaqueRefSchema).default([]),
    pausedDeviceIds: z.array(OpaqueRefSchema).default([]),
    pausedEntityIds: z.array(OpaqueRefSchema).default([]),
    pausedDebtorRuts: z.array(NormalizedRutSchema).default([]),
  })
  .strict();
export type RpetcPausePolicy = z.infer<typeof RpetcPausePolicySchema>;

export interface PauseFallbackEvaluation {
  readonly automaticChannelAllowed: boolean;
  readonly activeChannel: 'rpetc_api' | 'manual_file_upload';
  readonly pauseReasons: readonly RpetcPauseReason[];
}

export function evaluateAutomaticSourcePause(input: {
  readonly policy: RpetcPausePolicy;
  readonly connectorVersion: string;
  readonly deviceId: string;
  readonly legalEntityId: string;
  readonly debtorRut: string;
}): PauseFallbackEvaluation {
  const policy = RpetcPausePolicySchema.parse(input.policy);
  const normRut = normalizeRut(input.debtorRut);
  const reasons: RpetcPauseReason[] = [];

  if (policy.pausedVersions.includes(input.connectorVersion)) {
    reasons.push('PAUSED_BY_VERSION');
  }
  if (policy.pausedDeviceIds.includes(input.deviceId)) {
    reasons.push('PAUSED_BY_DEVICE');
  }
  if (
    policy.pausedEntityIds.includes(input.legalEntityId) ||
    policy.pausedDebtorRuts.includes(normRut)
  ) {
    reasons.push('PAUSED_BY_ENTITY');
  }

  const automaticChannelAllowed = reasons.length === 0;
  return {
    automaticChannelAllowed,
    activeChannel: automaticChannelAllowed ? 'rpetc_api' : 'manual_file_upload',
    pauseReasons: reasons,
  };
}

export interface PauseFallbackDrillResult {
  readonly versionPauseVerified: boolean;
  readonly devicePauseVerified: boolean;
  readonly entityPauseVerified: boolean;
  readonly provenancePreserved: boolean;
  readonly expiredDataNotRenewed: boolean;
  readonly manualFallbackRestoredClean: boolean;
  readonly dossier: RpetcLocalDossier;
}

/**
 * Rehearses pausing automatic RPETC by version, by device, and by company, then returning
 * to manual files on the same dossier while verifying:
 * 1. Prior provenance (channel, format, sourceRef, taskId, environment, actorRut, payloadSha256)
 *    is 100% preserved.
 * 2. Re-importing expired data with a newer `ingestedAt` NEVER renews expired TTL (`missing_evidence`).
 * 3. Only a genuinely fresh manual portal download restores `clean`.
 */
export function rehearsePauseAndManualFallback(): PauseFallbackDrillResult {
  const legalEntityId = 'ent-pause-drill-01';
  const debtorRut = '76111222-8';
  const issuerRut = '76086428-5';
  const actorRut = '11111111-1';
  const connectorVersion = '0.1.0-homologation';
  const deviceId = 'dev-pause-drill-01';

  const vPause = evaluateAutomaticSourcePause({
    policy: {
      pausedVersions: [connectorVersion],
      pausedDeviceIds: [],
      pausedEntityIds: [],
      pausedDebtorRuts: [],
    },
    connectorVersion,
    deviceId,
    legalEntityId,
    debtorRut,
  });
  const dPause = evaluateAutomaticSourcePause({
    policy: {
      pausedVersions: [],
      pausedDeviceIds: [deviceId],
      pausedEntityIds: [],
      pausedDebtorRuts: [],
    },
    connectorVersion,
    deviceId,
    legalEntityId,
    debtorRut,
  });
  const ePause = evaluateAutomaticSourcePause({
    policy: {
      pausedVersions: [],
      pausedDeviceIds: [],
      pausedEntityIds: [legalEntityId],
      pausedDebtorRuts: [],
    },
    connectorVersion,
    deviceId,
    legalEntityId,
    debtorRut,
  });

  const versionPauseVerified =
    !vPause.automaticChannelAllowed &&
    vPause.activeChannel === 'manual_file_upload' &&
    vPause.pauseReasons.includes('PAUSED_BY_VERSION');
  const devicePauseVerified =
    !dPause.automaticChannelAllowed &&
    dPause.activeChannel === 'manual_file_upload' &&
    dPause.pauseReasons.includes('PAUSED_BY_DEVICE');
  const entityPauseVerified =
    !ePause.automaticChannelAllowed &&
    ePause.activeChannel === 'manual_file_upload' &&
    ePause.pauseReasons.includes('PAUSED_BY_ENTITY');

  const obl: Obligation = {
    id: 'obl-pause-drill-01',
    issuerRut,
    folio: '4001',
    documentType: 'dte_33',
    amountClp: 1_500_000,
    issuedAt: new Date('2026-11-05T00:00:00.000Z'),
    effectiveAt: new Date('2026-11-05T00:00:00.000Z'),
    recordedAt: new Date('2026-11-06T09:00:00.000Z'),
  };

  // Start with a prior API segment from T1 that has already expired by T_fallback
  const expiredFacts: SyntheticRpetcSegmentFacts = {
    segmentId: 'seg-api-expired-t1',
    periodFrom: '2026-11-01',
    periodTo: '2026-11-20',
    reportCutoffAt: '2026-11-20T12:00:00.000Z',
    downloadedAt: '2026-11-20T12:01:00.000Z',
    ingestedAt: '2026-11-20T12:02:00.000Z',
    records: [],
  };
  const expiredApiRaw = buildRawDownloadFromSyntheticFacts({
    format: 'api_json',
    legalEntityId,
    debtorRut,
    segment: expiredFacts,
    taskId: 'task-rpetc-cert-001',
    environment: 'certification',
    actorRut,
  });
  const expiredApiSeg = validateAndNormalizeRpetcDownload(expiredApiRaw, {
    formatPolicy: buildCorroborationTestPolicy('api_json'),
  });

  let dossier = createLocalRpetcDossier({
    dossierId: 'dossier-pause-fallback-drill',
    legalEntityId,
    debtorRut,
  });
  dossier = appendSegmentToDossier(dossier, expiredApiSeg).dossier;

  // T_fallback is 48 hours later -> prior API segment is expired!
  const tFallback = new Date('2026-11-22T15:00:00.000Z');

  // Re-importing the OLD expired portal file with a fresh ingestedAt MUST NOT renew its TTL!
  const staleManualRaw = buildRawDownloadFromSyntheticFacts({
    format: 'portal_txt',
    legalEntityId,
    debtorRut,
    segment: {
      ...expiredFacts,
      segmentId: 'seg-manual-stale-reimport',
      ingestedAt: '2026-11-22T14:55:00.000Z',
    },
  });
  const staleManualSeg = validateAndNormalizeRpetcDownload(staleManualRaw);
  dossier = appendSegmentToDossier(dossier, staleManualSeg).dossier;

  const evalWhileExpired = evaluateDossierWithSingleEngine({
    dossier,
    obligations: [obl],
    asOfRecordedAt: tFallback,
  });
  const expiredDataNotRenewed =
    evalWhileExpired.documents[0]?.assessment.result === 'missing_evidence' &&
    evalWhileExpired.documents[0]?.assessment.cleanValidUntil === null;

  // Now upload a genuinely fresh manual portal_txt covering through 2026-11-22 -> restores clean
  const freshManualRaw = buildRawDownloadFromSyntheticFacts({
    format: 'portal_txt',
    legalEntityId,
    debtorRut,
    segment: {
      segmentId: 'seg-manual-fresh-t2',
      periodFrom: '2026-11-01',
      periodTo: '2026-11-22',
      reportCutoffAt: '2026-11-22T14:50:00.000Z',
      downloadedAt: '2026-11-22T14:51:00.000Z',
      ingestedAt: '2026-11-22T14:58:00.000Z',
      records: [],
    },
  });
  const freshManualSeg = validateAndNormalizeRpetcDownload(freshManualRaw);
  dossier = appendSegmentToDossier(dossier, freshManualSeg).dossier;

  const evalAfterFreshManual = evaluateDossierWithSingleEngine({
    dossier,
    obligations: [obl],
    asOfRecordedAt: tFallback,
  });
  const manualFallbackRestoredClean =
    evalAfterFreshManual.documents[0]?.assessment.result === 'clean' &&
    evalAfterFreshManual.documents[0]?.assessment.cleanValidUntil !== null;

  // Verify the original expired API segment's provenance is still 100% intact in the dossier
  const keptApiSeg = dossier.segments.find((s) => s.segmentId === 'seg-api-expired-t1');
  const provenancePreserved = Boolean(
    keptApiSeg &&
      keptApiSeg.channel === 'rpetc_api' &&
      keptApiSeg.format === 'api_json' &&
      keptApiSeg.taskId === 'task-rpetc-cert-001' &&
      keptApiSeg.environment === 'certification' &&
      keptApiSeg.actorRut === actorRut &&
      keptApiSeg.payloadSha256 === expiredApiSeg.payloadSha256 &&
      dossier.segments.some((s) => s.segmentId === 'seg-manual-fresh-t2' && s.channel === 'portal_file'),
  );

  return {
    versionPauseVerified,
    devicePauseVerified,
    entityPauseVerified,
    provenancePreserved,
    expiredDataNotRenewed,
    manualFallbackRestoredClean,
    dossier,
  };
}

// ---------------------------------------------------------------------------
// 4. Independent Scope Matrix & Public Aggregated Report (Closing Evidence)
// ---------------------------------------------------------------------------

export const HomologationDecisionSchema = z.enum(['habilitado', 'limitado', 'pendiente']);
export type HomologationDecision = z.infer<typeof HomologationDecisionSchema>;

export const PublicHomologationCellSchema = z
  .object({
    environment: RpetcEnvironmentSchema,
    format: RpetcEvidenceFormatSchema,
    channel: RpetcEvidenceChannelSchema,
    decision: HomologationDecisionSchema,
    automaticEnabled: z.boolean(),
    reasons: z.array(z.string().min(1).max(120)),
    restrictionsEs: z.array(z.string().min(5).max(300)),
    aggregateMetrics: z
      .object({
        sampleCount: z.number().int().nonnegative(),
        errorCount: z.number().int().nonnegative(),
        materialDiscrepancyCount: z.number().int().nonnegative(),
        latencyP50Ms: z.number().int().nonnegative(),
        latencyP95Ms: z.number().int().nonnegative(),
        latencyMaxMs: z.number().int().nonnegative(),
        coveredDimensionCount: z.number().int().nonnegative(),
        requiredDimensionCount: z.number().int().positive(),
      })
      .strict(),
  })
  .strict();
export type PublicHomologationCell = z.infer<typeof PublicHomologationCellSchema>;

export const PublicRpetcHomologationReportSchema = z
  .object({
    schemaId: z.literal(RPETC_HOMOLOGATION_SCHEMA_ID),
    contractVersion: z.string().min(1),
    evaluatedAt: IsoUtcTimestampSchema,
    thirdPartyCredentialsAuthorized: z.literal(false),
    payrollDecisionsMutated: z.literal(false),
    contractAutomaticChannelEnabled: z.boolean(),
    unconfirmedPoints: z.array(z.string().min(3).max(200)),
    pauseFallbackVerification: z
      .object({
        versionPauseVerified: z.boolean(),
        devicePauseVerified: z.boolean(),
        entityPauseVerified: z.boolean(),
        provenancePreserved: z.boolean(),
        expiredDataNotRenewed: z.boolean(),
        manualFallbackRestoredClean: z.boolean(),
      })
      .strict(),
    cells: z.array(PublicHomologationCellSchema),
    reportSha256: Sha256HexSchema,
  })
  .strict();
export type PublicRpetcHomologationReport = z.infer<typeof PublicRpetcHomologationReportSchema>;

export function evaluateRpetcHomologationMatrix(input: {
  readonly environmentProfiles: Readonly<Record<RpetcEnvironment, RpetcEnvironmentAuthorizationProfile>>;
  readonly observationsByCell: readonly ParallelObservationSummary[];
  readonly pauseFallback: PauseFallbackDrillResult;
  readonly activePausePolicy?: RpetcPausePolicy;
  readonly holderAuthorizationsByEnv?: Partial<Record<RpetcEnvironment, RpetcHolderAuthorization | null>>;
  readonly contractAutomaticChannelEnabled?: boolean;
  readonly evaluatedAt: string;
}): PublicRpetcHomologationReport {
  const matrixEvaluatedAt = IsoUtcTimestampSchema.parse(input.evaluatedAt);
  const matrixEvaluatedAtMs = Date.parse(matrixEvaluatedAt);
  const contractAutoEnabled =
    input.contractAutomaticChannelEnabled ?? RPETC_CONTRACT_MANIFEST.automaticChannelEnabled;

  // Reject duplicate (environment, format) observation summaries fail-closed
  const obsMap = new Map<string, ParallelObservationSummary>();
  for (const obs of input.observationsByCell) {
    const key = `${obs.environment}|${obs.apiFormat}`;
    if (obsMap.has(key)) {
      throw new Error(`DUPLICATE_HOMOLOGATION_CELL: duplicate observation summary for ${key}`);
    }
    obsMap.set(key, obs);
  }

  const pauseOk =
    input.pauseFallback.versionPauseVerified &&
    input.pauseFallback.devicePauseVerified &&
    input.pauseFallback.entityPauseVerified &&
    input.pauseFallback.provenancePreserved &&
    input.pauseFallback.expiredDataNotRenewed &&
    input.pauseFallback.manualFallbackRestoredClean;

  const hasActiveGlobalPause = Boolean(
    input.activePausePolicy &&
      (input.activePausePolicy.pausedVersions.length > 0 ||
        input.activePausePolicy.pausedDeviceIds.length > 0 ||
        input.activePausePolicy.pausedEntityIds.length > 0 ||
        input.activePausePolicy.pausedDebtorRuts.length > 0),
  );

  const environments: readonly RpetcEnvironment[] = ['certification', 'production'];
  const allFormats: readonly RpetcEvidenceFormat[] = ['portal_txt', ...RPETC_CANDIDATE_API_FORMATS];
  const unconfirmedSet = new Set<string>();
  const cells: PublicHomologationCell[] = [];

  for (const env of environments) {
    const envEval = evaluateEnvironmentAuthorization(input.environmentProfiles[env]);
    for (const req of envEval.unconfirmedRequirements) {
      unconfirmedSet.add(`${env}:${req}`);
    }
    for (const unk of envEval.openUnknownIds) {
      unconfirmedSet.add(`${env}:${unk}`);
    }

    for (const format of allFormats) {
      const channel: RpetcEvidenceChannel = format === 'portal_txt' ? 'portal_file' : 'rpetc_api';

      if (format === 'portal_txt') {
        const decision: HomologationDecision = pauseOk ? 'habilitado' : 'limitado';
        cells.push({
          environment: env,
          format,
          channel,
          decision,
          automaticEnabled: false,
          reasons: pauseOk
            ? ['MANUAL_FILE_BASELINE_VERIFIED']
            : ['PAUSE_FALLBACK_VERIFICATION_INCOMPLETE'],
          restrictionsEs: pauseOk
            ? ['Canal manual oficial por archivo del portal SII; no depende de conector automático.']
            : ['Verificar ensayo de pausa y retorno a archivos antes de liberar.'],
          aggregateMetrics: {
            sampleCount: 0,
            errorCount: 0,
            materialDiscrepancyCount: 0,
            latencyP50Ms: 0,
            latencyP95Ms: 0,
            latencyMaxMs: 0,
            coveredDimensionCount: REQUIRED_CONTRAST_DIMENSIONS.length,
            requiredDimensionCount: REQUIRED_CONTRAST_DIMENSIONS.length,
          },
        });
        continue;
      }

      const summary = obsMap.get(`${env}|${format}`);
      const reasons = new Set<string>();
      const restrictions = new Set<string>();

      if (!contractAutoEnabled) {
        reasons.add('CONTRACT_AUTOMATIC_CHANNEL_DISABLED');
        restrictions.add(
          'El manifiesto de contrato mantiene automaticChannelEnabled=false hasta completar homologación real con autorización del titular.',
        );
      }
      if (!envEval.authorized) {
        for (const r of envEval.blockingReasons) reasons.add(r);
        restrictions.add(
          `Persisten puntos sin confirmar en el ambiente ${env} (${envEval.unconfirmedRequirements.join(', ') || 'incógnitas abiertas'}).`,
        );
      }
      if (!pauseOk) {
        reasons.add('PAUSE_FALLBACK_VERIFICATION_INCOMPLETE');
        restrictions.add(
          'La pausa por versión, dispositivo y empresa o el retorno a archivos sin renovar caducados no está verificado.',
        );
      }
      if (hasActiveGlobalPause) {
        reasons.add('AUTOMATIC_SOURCE_PAUSED');
        restrictions.add('Existe una pausa activa; la operación continúa por carga manual de archivos.');
      }

      if (!summary) {
        reasons.add('NO_PARALLEL_OBSERVATION_RECORDED');
        restrictions.add(
          'Falta contraste controlado API vs portal con autorización del titular para este formato y entorno.',
        );
        cells.push({
          environment: env,
          format,
          channel,
          decision: 'pendiente',
          automaticEnabled: false,
          reasons: Array.from(reasons).sort(),
          restrictionsEs: Array.from(restrictions),
          aggregateMetrics: {
            sampleCount: 0,
            errorCount: 0,
            materialDiscrepancyCount: 0,
            latencyP50Ms: 0,
            latencyP95Ms: 0,
            latencyMaxMs: 0,
            coveredDimensionCount: 0,
            requiredDimensionCount: REQUIRED_CONTRAST_DIMENSIONS.length,
          },
        });
        continue;
      }

      for (const r of summary.blockingReasons) reasons.add(r);

      const summaryGrantedAtMs = summary.holderAuthorizationGrantedAt
        ? Date.parse(summary.holderAuthorizationGrantedAt)
        : Number.NaN;
      const summaryValidUntilMs = summary.holderAuthorizationValidUntil
        ? Date.parse(summary.holderAuthorizationValidUntil)
        : Number.NaN;
      const summaryWindowValidNow =
        Number.isFinite(summaryGrantedAtMs) &&
        Number.isFinite(summaryValidUntilMs) &&
        matrixEvaluatedAtMs >= summaryGrantedAtMs &&
        matrixEvaluatedAtMs < summaryValidUntilMs;

      let holderAuthValidNow = summary.holderAuthorizationValid && summaryWindowValidNow;
      let holderIdentityAccreditedNow = summary.holderIdentityAccredited;

      if (summary.holderAuthorizationValid && !summaryWindowValidNow) {
        reasons.add('HOLDER_AUTHORIZATION_EXPIRED');
        restrictions.add(
          'La autorización del titular expiró o no está vigente a la fecha de evaluación de la matriz; prohibido habilitar fuente automática.',
        );
      }

      if (input.holderAuthorizationsByEnv && env in input.holderAuthorizationsByEnv) {
        const currentAuthRaw = input.holderAuthorizationsByEnv[env];
        if (!currentAuthRaw) {
          holderAuthValidNow = false;
          holderIdentityAccreditedNow = false;
          reasons.add('HOLDER_AUTHORIZATION_MISSING');
        } else {
          const currentAuth = RpetcHolderAuthorizationSchema.parse(currentAuthRaw);
          const curFromMs = Date.parse(currentAuth.grantedAt);
          const curUntilMs = Date.parse(currentAuth.validUntil);
          const curWithinWindow =
            Number.isFinite(curFromMs) &&
            Number.isFinite(curUntilMs) &&
            matrixEvaluatedAtMs >= curFromMs &&
            matrixEvaluatedAtMs < curUntilMs;
          const curEnvMatches = currentAuth.environment === env;
          if (!currentAuth.authorizedByHolder) reasons.add('HOLDER_AUTHORIZATION_NOT_GRANTED');
          if (!currentAuth.holderIdentityAccredited) reasons.add('HOLDER_IDENTITY_NOT_ACCREDITED');
          if (currentAuth.revoked) reasons.add('HOLDER_AUTHORIZATION_REVOKED');
          if (!curWithinWindow) reasons.add('HOLDER_AUTHORIZATION_EXPIRED');
          if (!curEnvMatches) reasons.add('HOLDER_AUTHORIZATION_ENVIRONMENT_MISMATCH');

          holderIdentityAccreditedNow =
            holderIdentityAccreditedNow && currentAuth.holderIdentityAccredited;
          holderAuthValidNow =
            holderAuthValidNow &&
            currentAuth.authorizedByHolder &&
            currentAuth.holderIdentityAccredited &&
            !currentAuth.revoked &&
            curWithinWindow &&
            curEnvMatches;
        }
      }

      if (!holderAuthValidNow || !holderIdentityAccreditedNow) {
        restrictions.add(
          'Identidad o autorización vigente del titular no acreditada; prohibido habilitar fuente automática.',
        );
      }
      if (summary.materialDiscrepancyCount > 0) {
        restrictions.add(
          `Se registraron ${summary.materialDiscrepancyCount} discrepancia(s) material(es) API vs portal; la ruta manual se mantiene obligatoria.`,
        );
      }
      if (summary.errorCount > 0) {
        restrictions.add(
          `Se registraron ${summary.errorCount} error(es) de transporte durante la observación paralela.`,
        );
      }
      if (summary.missingDimensions.length > 0) {
        restrictions.add(
          `Cobertura de contraste incompleta; faltan dimensiones: ${summary.missingDimensions.join(', ')}.`,
        );
      }

      const hardBlock =
        !holderAuthValidNow ||
        !holderIdentityAccreditedNow ||
        summary.materialDiscrepancyCount > 0 ||
        summary.errorCount > 0 ||
        !pauseOk;

      let decision: HomologationDecision;
      let automaticEnabled = false;
      if (
        !hardBlock &&
        contractAutoEnabled &&
        envEval.authorized &&
        summary.missingDimensions.length === 0 &&
        !hasActiveGlobalPause
      ) {
        decision = 'habilitado';
        automaticEnabled = true;
      } else if (
        !hardBlock &&
        summary.sampleCount > 0 &&
        summary.materialDiscrepancyCount === 0 &&
        summary.errorCount === 0
      ) {
        // Controlled observation passed with zero discrepancies, but live/contract/env/pause restrictions keep automatic channel off
        decision = 'limitado';
        automaticEnabled = false;
      } else {
        decision = 'pendiente';
        automaticEnabled = false;
      }

      cells.push({
        environment: env,
        format,
        channel,
        decision,
        automaticEnabled,
        reasons: Array.from(reasons).sort(),
        restrictionsEs: Array.from(restrictions),
        aggregateMetrics: {
          sampleCount: summary.sampleCount,
          errorCount: summary.errorCount,
          materialDiscrepancyCount: summary.materialDiscrepancyCount,
          latencyP50Ms: summary.latencyP50Ms,
          latencyP95Ms: summary.latencyP95Ms,
          latencyMaxMs: summary.latencyMaxMs,
          coveredDimensionCount: summary.coveredDimensions.length,
          requiredDimensionCount: REQUIRED_CONTRAST_DIMENSIONS.length,
        },
      });
    }
  }

  const unsignedReport = {
    schemaId: RPETC_HOMOLOGATION_SCHEMA_ID,
    contractVersion: RPETC_CONTRACT_VERSION,
    evaluatedAt: matrixEvaluatedAt,
    thirdPartyCredentialsAuthorized: false as const,
    payrollDecisionsMutated: false as const,
    contractAutomaticChannelEnabled: contractAutoEnabled,
    unconfirmedPoints: Array.from(unconfirmedSet).sort(),
    pauseFallbackVerification: {
      versionPauseVerified: input.pauseFallback.versionPauseVerified,
      devicePauseVerified: input.pauseFallback.devicePauseVerified,
      entityPauseVerified: input.pauseFallback.entityPauseVerified,
      provenancePreserved: input.pauseFallback.provenancePreserved,
      expiredDataNotRenewed: input.pauseFallback.expiredDataNotRenewed,
      manualFallbackRestoredClean: input.pauseFallback.manualFallbackRestoredClean,
    },
    cells,
  };

  return PublicRpetcHomologationReportSchema.parse({
    ...unsignedReport,
    reportSha256: sha256Canonical(unsignedReport),
  });
}

// ---------------------------------------------------------------------------
// 5. Deterministic Synthetic Contrast Suite (All 8 Required Dimensions)
// ---------------------------------------------------------------------------

/**
 * Builds deterministic synthetic portal-vs-API contrast observations covering all 8
 * required dimensions (same RUT/window/cutoff, date semantics, month boundaries, filters,
 * format integrity, attested vs unverified empty, rectifications, and late changes).
 * Uses strictly synthetic data (zero real RUTs, credentials, or SII responses).
 */
export function buildSyntheticHomologationContrastObservations(input: {
  readonly apiFormat: Exclude<RpetcEvidenceFormat, 'portal_txt'>;
  readonly environment: RpetcEnvironment;
  readonly injectMaterialDiscrepancy?: boolean;
}): readonly ControlledContrastObservation[] {
  const legalEntityId = 'ent-homologation-synth-01';
  const debtorRut = '76111222-8';
  const issuerRut = '76086428-5';
  const cessionaireRut = '76000003-5';
  const actorRut = '11111111-1';

  const makeObl = (id: string, folio: string, issuedIso: string, amountClp: number): Obligation => ({
    id,
    issuerRut,
    folio,
    documentType: 'dte_33',
    amountClp,
    issuedAt: new Date(`${issuedIso}T00:00:00.000Z`),
    effectiveAt: new Date(`${issuedIso}T00:00:00.000Z`),
    recordedAt: new Date(`${issuedIso}T12:00:00.000Z`),
  });

  const makePair = (
    seg: SyntheticRpetcSegmentFacts,
    opts: { apiFault?: SyntheticRpetcSegmentFacts['faultByFormat']; portalFault?: SyntheticRpetcSegmentFacts['faultByFormat'] } = {},
  ) => {
    const portalRaw = buildRawDownloadFromSyntheticFacts({
      format: 'portal_txt',
      legalEntityId,
      debtorRut,
      segment: { ...seg, ...(opts.portalFault ? { faultByFormat: opts.portalFault } : {}) },
    });
    const apiRaw = buildRawDownloadFromSyntheticFacts({
      format: input.apiFormat,
      legalEntityId,
      debtorRut,
      segment: { ...seg, ...(opts.apiFault ? { faultByFormat: opts.apiFault } : {}) },
      taskId: `task-${seg.segmentId}`,
      environment: input.environment,
      actorRut,
    });
    return { portalRaw, apiRaw };
  };

  // 1. same_rut_window_cutoff
  const o1 = makeObl('obl-hom-1', '7001', '2026-11-03', 1_000_000);
  const p1 = makePair({
    segmentId: 'seg-hom-1',
    periodFrom: '2026-11-01',
    periodTo: '2026-11-20',
    reportCutoffAt: '2026-11-20T15:00:00.000Z',
    downloadedAt: '2026-11-20T15:01:00.000Z',
    ingestedAt: '2026-11-20T15:02:00.000Z',
    records: [],
  });

  // 2. date_semantics (dteIssuedOn < cessionExecutedAt < inscribedAt <= reportCutoffAt)
  const o2 = makeObl('obl-hom-2', '7002', '2026-11-04', 2_300_000);
  const p2 = makePair(
    {
      segmentId: 'seg-hom-2',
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
          folio: '7002',
          amountClp: 2_300_000,
          cedentRut: issuerRut,
          cessionaireRut,
          cessionaireName: 'Factoring Homologacion Sintetico S.A.',
          dteIssuedOn: '2026-11-04',
          cessionExecutedAt: '2026-11-12T10:00:00.000Z',
          inscribedAt: '2026-11-19T17:30:00.000Z',
          inscriptionStatus: 'inscribed',
        }),
      ],
    },
    input.injectMaterialDiscrepancy
      ? { apiFault: { [input.apiFormat]: 'omit_inscription_date' as const } }
      : {},
  );

  // 3. month_boundaries (split October + November)
  const o3 = makeObl('obl-hom-3', '7003', '2026-10-20', 1_750_000);
  const p3a = makePair({
    segmentId: 'seg-hom-3a',
    periodFrom: '2026-10-01',
    periodTo: '2026-10-31',
    reportCutoffAt: '2026-11-20T15:00:00.000Z',
    downloadedAt: '2026-11-20T15:01:00.000Z',
    ingestedAt: '2026-11-20T15:02:00.000Z',
    records: [],
  });
  const p3b = makePair({
    segmentId: 'seg-hom-3b',
    periodFrom: '2026-11-01',
    periodTo: '2026-11-20',
    reportCutoffAt: '2026-11-20T15:00:00.000Z',
    downloadedAt: '2026-11-20T15:01:00.000Z',
    ingestedAt: '2026-11-20T15:03:00.000Z',
    records: [],
  });

  // 4. filters (filtered query NEVER proves absence -> both return partial / missing_evidence)
  const o4 = makeObl('obl-hom-4', '7004', '2026-11-05', 900_000);
  const p4 = makePair({
    segmentId: 'seg-hom-4',
    periodFrom: '2026-11-01',
    periodTo: '2026-11-20',
    reportCutoffAt: '2026-11-20T15:00:00.000Z',
    downloadedAt: '2026-11-20T15:01:00.000Z',
    ingestedAt: '2026-11-20T15:02:00.000Z',
    filters: { folio: '9999' },
    records: [],
  });

  // 5. format_integrity (truncated payload fails identically in both)
  const o5 = makeObl('obl-hom-5', '7005', '2026-11-06', 850_000);
  const p5 = makePair(
    {
      segmentId: 'seg-hom-5',
      periodFrom: '2026-11-01',
      periodTo: '2026-11-20',
      reportCutoffAt: '2026-11-20T15:00:00.000Z',
      downloadedAt: '2026-11-20T15:01:00.000Z',
      ingestedAt: '2026-11-20T15:02:00.000Z',
      records: [
        RpetcDebtorCessionRecordSchema.parse({
          issuerRut,
          debtorRut,
          documentType: 'dte_33',
          folio: '7099',
          amountClp: 850_000,
          cedentRut: issuerRut,
          cessionaireRut,
          cessionaireName: 'Factoring Truncado S.A.',
          dteIssuedOn: '2026-11-06',
          cessionExecutedAt: '2026-11-10T10:00:00.000Z',
          inscribedAt: '2026-11-11T10:00:00.000Z',
          inscriptionStatus: 'inscribed',
        }),
      ],
    },
    {
      portalFault: { portal_txt: 'truncate_payload' },
      apiFault: { [input.apiFormat]: 'truncate_payload' },
    },
  );

  // 6. attested_empty_vs_unverified_empty (attested empty -> clean; unverified 0-byte -> partial)
  const o6 = makeObl('obl-hom-6', '7006', '2026-11-07', 600_000);
  const p6 = makePair({
    segmentId: 'seg-hom-6',
    periodFrom: '2026-11-01',
    periodTo: '2026-11-20',
    reportCutoffAt: '2026-11-20T15:00:00.000Z',
    downloadedAt: '2026-11-20T15:01:00.000Z',
    ingestedAt: '2026-11-20T15:02:00.000Z',
    records: [],
  });
  const o6b = makeObl('obl-hom-6b', '70062', '2026-11-07', 610_000);
  const p6bPortal: RpetcRawDownloadInput = {
    metadata: {
      segmentId: 'seg-hom-6b-portal',
      legalEntityId,
      expectedDebtorRut: debtorRut,
      channel: 'portal_file',
      declaredFormat: 'portal_txt',
      fileName: 'rpetc-empty.txt',
      sourceRef: 'portal://rpetc-empty-unverified',
      role: 'DEUDOR',
      periodFrom: '2026-11-01',
      periodTo: '2026-11-20',
      attestedEmpty: false,
      reportCutoffAt: '2026-11-20T15:00:00.000Z',
      downloadedAt: '2026-11-20T15:01:00.000Z',
      ingestedAt: '2026-11-20T15:02:00.000Z',
    },
    payload: '',
  };
  const p6bApi: RpetcRawDownloadInput = {
    metadata: {
      segmentId: 'seg-hom-6b-api',
      legalEntityId,
      expectedDebtorRut: debtorRut,
      channel: 'rpetc_api',
      declaredFormat: input.apiFormat,
      fileName:
        input.apiFormat === 'api_json'
          ? 'rpetc-empty.json'
          : input.apiFormat === 'api_xml'
            ? 'rpetc-empty.xml'
            : 'rpetc-empty.txt',
      sourceRef: `rpetc-api://${input.environment}/empty-unverified`,
      role: 'DEUDOR',
      periodFrom: '2026-11-01',
      periodTo: '2026-11-20',
      attestedEmpty: false,
      taskId: 'task-seg-hom-6b',
      environment: input.environment,
      actorRut,
      reportCutoffAt: '2026-11-20T15:00:00.000Z',
      downloadedAt: '2026-11-20T15:01:00.000Z',
      ingestedAt: '2026-11-20T15:02:00.000Z',
    },
    payload: '',
  };

  // 7. rectifications (court-revoked cession status reflected identically in portal and API)
  const o7 = makeObl('obl-hom-7', '7007', '2026-11-08', 1_250_000);
  const p7 = makePair({
    segmentId: 'seg-hom-7',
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
        folio: '7007',
        amountClp: 1_250_000,
        cedentRut: issuerRut,
        cessionaireRut,
        cessionaireName: 'Factoring Rectificacion S.A.',
        dteIssuedOn: '2026-11-08',
        cessionExecutedAt: '2026-11-12T10:00:00.000Z',
        inscribedAt: '2026-11-14T11:00:00.000Z',
        inscriptionStatus: 'revoked_by_court',
      }),
    ],
  });

  // 8. late_changes (clean T1 + prior approval -> cession arrives in T2)
  const o8 = makeObl('obl-hom-8', '7008', '2026-11-02', 3_400_000);
  const priorApproval8: DossierPriorDecision = {
    id: 'dec-hom-8',
    obligationId: o8.id,
    assessmentId: 'asm-hom-8-t1',
    assessmentResult: 'clean',
    action: 'approve_for_payment',
    status: 'active',
    recordedAt: new Date('2026-11-25T15:10:00.000Z'),
  };
  const p8a = makePair({
    segmentId: 'seg-hom-8-t1',
    periodFrom: '2026-11-01',
    periodTo: '2026-11-25',
    reportCutoffAt: '2026-11-25T15:00:00.000Z',
    downloadedAt: '2026-11-25T15:01:00.000Z',
    ingestedAt: '2026-11-25T15:02:00.000Z',
    records: [],
  });
  const p8b = makePair({
    segmentId: 'seg-hom-8-t2',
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
        folio: '7008',
        amountClp: 3_400_000,
        cedentRut: issuerRut,
        cessionaireRut,
        cessionaireName: 'Factoring Tardia S.A.',
        dteIssuedOn: '2026-11-02',
        cessionExecutedAt: '2026-11-18T11:00:00.000Z',
        inscribedAt: '2026-11-26T09:15:00.000Z',
        inscriptionStatus: 'inscribed',
      }),
    ],
  });

  return [
    {
      observationId: 'obs-1-same-scope',
      dimension: 'same_rut_window_cutoff',
      legalEntityId,
      debtorRut,
      periodFrom: '2026-11-01',
      periodTo: '2026-11-20',
      reportCutoffAt: '2026-11-20T15:00:00.000Z',
      obligations: [o1],
      portalDownloads: [p1.portalRaw],
      apiDownloads: [p1.apiRaw],
      asOfRecordedAt: new Date('2026-11-20T15:30:00.000Z'),
      apiLatencyMs: 240,
    },
    {
      observationId: 'obs-2-date-semantics',
      dimension: 'date_semantics',
      legalEntityId,
      debtorRut,
      periodFrom: '2026-11-01',
      periodTo: '2026-11-25',
      reportCutoffAt: '2026-11-25T16:00:00.000Z',
      obligations: [o2],
      portalDownloads: [p2.portalRaw],
      apiDownloads: [p2.apiRaw],
      asOfRecordedAt: new Date('2026-11-25T16:30:00.000Z'),
      apiLatencyMs: 310,
    },
    {
      observationId: 'obs-3-month-boundaries',
      dimension: 'month_boundaries',
      legalEntityId,
      debtorRut,
      periodFrom: '2026-10-01',
      periodTo: '2026-11-20',
      reportCutoffAt: '2026-11-20T15:00:00.000Z',
      obligations: [o3],
      portalDownloads: [p3a.portalRaw, p3b.portalRaw],
      apiDownloads: [p3a.apiRaw, p3b.apiRaw],
      asOfRecordedAt: new Date('2026-11-20T15:30:00.000Z'),
      apiLatencyMs: 420,
    },
    {
      observationId: 'obs-4-filters',
      dimension: 'filters',
      legalEntityId,
      debtorRut,
      periodFrom: '2026-11-01',
      periodTo: '2026-11-20',
      reportCutoffAt: '2026-11-20T15:00:00.000Z',
      obligations: [o4],
      portalDownloads: [p4.portalRaw],
      apiDownloads: [p4.apiRaw],
      asOfRecordedAt: new Date('2026-11-20T15:30:00.000Z'),
      apiLatencyMs: 280,
    },
    {
      observationId: 'obs-5-format-integrity',
      dimension: 'format_integrity',
      legalEntityId,
      debtorRut,
      periodFrom: '2026-11-01',
      periodTo: '2026-11-20',
      reportCutoffAt: '2026-11-20T15:00:00.000Z',
      obligations: [o5],
      portalDownloads: [p5.portalRaw],
      apiDownloads: [p5.apiRaw],
      asOfRecordedAt: new Date('2026-11-20T15:30:00.000Z'),
      apiLatencyMs: 295,
    },
    {
      observationId: 'obs-6-attested-empty',
      dimension: 'attested_empty_vs_unverified_empty',
      legalEntityId,
      debtorRut,
      periodFrom: '2026-11-01',
      periodTo: '2026-11-20',
      reportCutoffAt: '2026-11-20T15:00:00.000Z',
      obligations: [o6],
      portalDownloads: [p6.portalRaw],
      apiDownloads: [p6.apiRaw],
      asOfRecordedAt: new Date('2026-11-20T15:30:00.000Z'),
      apiLatencyMs: 210,
    },
    {
      observationId: 'obs-6b-unverified-empty',
      dimension: 'attested_empty_vs_unverified_empty',
      legalEntityId,
      debtorRut,
      periodFrom: '2026-11-01',
      periodTo: '2026-11-20',
      reportCutoffAt: '2026-11-20T15:00:00.000Z',
      obligations: [o6b],
      portalDownloads: [p6bPortal],
      apiDownloads: [p6bApi],
      asOfRecordedAt: new Date('2026-11-20T15:30:00.000Z'),
      apiLatencyMs: 225,
    },
    {
      observationId: 'obs-7-rectifications',
      dimension: 'rectifications',
      legalEntityId,
      debtorRut,
      periodFrom: '2026-11-01',
      periodTo: '2026-11-25',
      reportCutoffAt: '2026-11-25T16:00:00.000Z',
      obligations: [o7],
      portalDownloads: [p7.portalRaw],
      apiDownloads: [p7.apiRaw],
      asOfRecordedAt: new Date('2026-11-25T16:30:00.000Z'),
      apiLatencyMs: 360,
    },
    {
      observationId: 'obs-8-late-changes',
      dimension: 'late_changes',
      legalEntityId,
      debtorRut,
      periodFrom: '2026-11-01',
      periodTo: '2026-11-26',
      reportCutoffAt: '2026-11-26T15:00:00.000Z',
      obligations: [o8],
      priorDecisions: [priorApproval8],
      portalDownloads: [p8a.portalRaw, p8b.portalRaw],
      apiDownloads: [p8a.apiRaw, p8b.apiRaw],
      asOfRecordedAt: new Date('2026-11-26T15:30:00.000Z'),
      apiLatencyMs: 490,
    },
  ];
}
