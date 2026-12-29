import crypto from 'node:crypto';
import { z } from 'zod';
import { isValidIsoCalendarDate } from '../rpetc/contract.js';

export const CAPABILITY_CATALOG_SCHEMA_VERSION = 'cotejo.capability_catalog.v1' as const;
export const CAPABILITY_CATALOG_VERSION = '1.0.0' as const;
export const CAPABILITY_CATALOG_PUBLISHED_ON = '2026-12-28' as const;

export const GOVERNANCE_REVIEW_FIELDS = Object.freeze([
  'permissions',
  'officialSource',
  'destinations',
  'availabilityStatus',
  'accessMode',
  'effects',
] as const);

export type GovernanceReviewField = (typeof GOVERNANCE_REVIEW_FIELDS)[number];

export const CapabilityDomainSchema = z.enum([
  'sii_rcv',
  'sii_rpetc_debtor',
  'bank_statement',
]);
export type CapabilityDomain = z.infer<typeof CapabilityDomainSchema>;

export const CapabilityAccessModeSchema = z.enum([
  'file',
  'simulation',
  'authorized_evaluation',
  'verified_live',
]);
export type CapabilityAccessMode = z.infer<typeof CapabilityAccessModeSchema>;

export const CapabilityAvailabilityStatusSchema = z.enum([
  'available_file',
  'simulation_only',
  'authorized_evaluation',
  'verified_production',
]);
export type CapabilityAvailabilityStatus = z.infer<typeof CapabilityAvailabilityStatusSchema>;

const IsoDatePattern = /^\d{4}-\d{2}-\d{2}$/;
const SemverPattern = /^\d+\.\d+\.\d+$/;
const OperationIdPattern = /^[a-z0-9][a-z0-9._-]{2,80}$/;
const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/, 'Expected 64-char lowercase SHA-256 hex');

const IsoCalendarDateSchema = z
  .string()
  .regex(IsoDatePattern, 'Expected YYYY-MM-DD calendar date')
  .refine(isValidIsoCalendarDate, 'Invalid calendar date');

const PublicHttpsUrlSchema = z
  .string()
  .url('Expected valid URL')
  .refine((raw) => {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== 'https:') return false;
      if (parsed.username || parsed.password) return false;
      const host = parsed.hostname.toLowerCase();
      if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return false;
      if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':')) return false;
      return host.includes('.');
    } catch {
      return false;
    }
  }, 'Expected public HTTPS reference URL without credentials or local/IP hosts');

const PublicHostnameSchema = z
  .string()
  .min(3)
  .max(253)
  .refine((host) => {
    if (host !== host.toLowerCase()) return false;
    if (host.includes('*') || host.includes('/') || host.includes(':') || host.includes('@')) return false;
    if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return false;
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return false;
    return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(host);
  }, 'Expected strict lowercase public hostname (no scheme, wildcard, port, or IP literal)');

export const CapabilityOfficialSourceSchema = z
  .object({
    authority: z.string().min(1).max(160),
    title: z.string().min(1).max(240),
    referenceUrl: PublicHttpsUrlSchema,
    reviewedOn: IsoCalendarDateSchema,
    provenanceNote: z.string().min(1).max(600),
  })
  .strict();
export type CapabilityOfficialSource = z.infer<typeof CapabilityOfficialSourceSchema>;

export const CapabilityCoverageSchema = z
  .object({
    sourceKind: z.enum(['sii_rcv', 'sii_rpetc', 'bank_feed']),
    canYieldClean: z.boolean(),
    defaultCoveragePolicy: z.enum([
      'fail_closed_manual_attestation',
      'fail_closed_derived_proof',
      'never_production_coverage',
    ]),
    limitations: z.array(z.string().min(1)).min(1),
  })
  .strict();
export type CapabilityCoverage = z.infer<typeof CapabilityCoverageSchema>;

export const CapabilityInputSpecSchema = z
  .object({
    formats: z.array(z.string().min(1)).min(1),
    requiredFields: z.array(z.string().min(1)).min(1),
    optionalFields: z.array(z.string().min(1)),
    constraints: z.array(z.string().min(1)).min(1),
  })
  .strict();
export type CapabilityInputSpec = z.infer<typeof CapabilityInputSpecSchema>;

export const CapabilityOutputSpecSchema = z
  .object({
    schemaId: z.string().min(1).max(120),
    fields: z.array(z.string().min(1)).min(1),
    failureModes: z.array(z.string().min(1)).min(1),
  })
  .strict();
export type CapabilityOutputSpec = z.infer<typeof CapabilityOutputSpecSchema>;

export const CapabilityExpirationSchema = z
  .object({
    snapshotTtlHours: z.number().int().positive().nullable(),
    ttlAnchor: z.enum([
      'download_or_cutoff_attested',
      'ingestion_time',
      'report_cutoff_at',
      'not_applicable_simulation',
    ]),
    reimportRenewsTtl: z.literal(false),
    notes: z.string().min(1).max(600),
  })
  .strict();
export type CapabilityExpiration = z.infer<typeof CapabilityExpirationSchema>;

export const CapabilityEffectsSchema = z
  .object({
    duringDiscovery: z.literal('none'),
    whenInvoked: z.enum([
      'local_parse_or_ledger_append',
      'in_memory_simulation_only',
      'external_read_query_disabled',
      'external_read_query_verified',
    ]),
    writesExternalProvider: z.literal(false),
    instructsPayments: z.literal(false),
    summary: z.string().min(1).max(500),
  })
  .strict();
export type CapabilityEffects = z.infer<typeof CapabilityEffectsSchema>;

export const CapabilityPermissionsSchema = z
  .object({
    requiredForDiscovery: z.literal('none'),
    requiredRoles: z.array(z.enum(['owner', 'cfo', 'controller', 'viewer', 'none'])).min(1),
    providerScopes: z.array(z.string().min(1)),
    credentialsRequired: z.enum([
      'none',
      'local_certificate_only_when_enabled',
      'local_vault_credential_fixture_only',
    ]),
    delegationNotes: z.string().min(1).max(600),
  })
  .strict();
export type CapabilityPermissions = z.infer<typeof CapabilityPermissionsSchema>;

export const CapabilityDestinationsSchema = z
  .object({
    networkRequired: z.boolean(),
    allowedHosts: z.array(PublicHostnameSchema),
    redirectPolicy: z.enum(['none', 'deny', 'reauthorize_hop']),
    externalTrafficEnabled: z.boolean(),
  })
  .strict();
export type CapabilityDestinations = z.infer<typeof CapabilityDestinationsSchema>;

export const CapabilitySyntheticExampleSchema = z
  .object({
    syntheticOnly: z.literal(true),
    input: z.record(z.unknown()),
    expectedOutput: z.record(z.unknown()),
    refusalOrMissingCase: z.record(z.unknown()),
  })
  .strict();
export type CapabilitySyntheticExample = z.infer<typeof CapabilitySyntheticExampleSchema>;

export const CapabilityOperationManifestSchema = z
  .object({
    operationId: z.string().regex(OperationIdPattern, 'Expected lowercase operation identifier'),
    domain: CapabilityDomainSchema,
    title: z.string().min(1).max(160),
    version: z.string().regex(SemverPattern, 'Expected semver version X.Y.Z'),
    controlKeys: z.array(z.string().min(1)).min(1),
    officialSource: CapabilityOfficialSourceSchema,
    coverage: CapabilityCoverageSchema,
    accessMode: CapabilityAccessModeSchema,
    availabilityStatus: CapabilityAvailabilityStatusSchema,
    availableInProduction: z.boolean(),
    liveConnectionVerified: z.boolean(),
    inputs: CapabilityInputSpecSchema,
    outputs: CapabilityOutputSpecSchema,
    expiration: CapabilityExpirationSchema,
    effects: CapabilityEffectsSchema,
    permissions: CapabilityPermissionsSchema,
    destinations: CapabilityDestinationsSchema,
    syntheticExample: CapabilitySyntheticExampleSchema,
  })
  .strict()
  .superRefine((op, ctx) => {
    const uniqueHosts = new Set(op.destinations.allowedHosts);
    if (uniqueHosts.size !== op.destinations.allowedHosts.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['destinations', 'allowedHosts'],
        message: 'allowedHosts must not contain duplicates',
      });
    }

    if (op.accessMode === 'file') {
      if (op.availabilityStatus !== 'available_file') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['availabilityStatus'],
          message: 'file accessMode must use availabilityStatus="available_file"',
        });
      }
      if (!op.availableInProduction || op.liveConnectionVerified) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['availableInProduction'],
          message: 'file accessMode must have availableInProduction=true and liveConnectionVerified=false',
        });
      }
      if (
        op.destinations.networkRequired ||
        op.destinations.allowedHosts.length > 0 ||
        op.destinations.externalTrafficEnabled ||
        op.destinations.redirectPolicy !== 'none'
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['destinations'],
          message: 'file accessMode must not require network, declare hosts, or enable external traffic',
        });
      }
      if (op.permissions.credentialsRequired !== 'none') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['permissions', 'credentialsRequired'],
          message: 'file accessMode must have credentialsRequired="none"',
        });
      }
      if (op.effects.whenInvoked !== 'local_parse_or_ledger_append') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['effects', 'whenInvoked'],
          message: 'file accessMode must use effects.whenInvoked="local_parse_or_ledger_append"',
        });
      }
    }

    if (op.accessMode === 'simulation') {
      if (op.availabilityStatus !== 'simulation_only') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['availabilityStatus'],
          message: 'simulation accessMode must use availabilityStatus="simulation_only"',
        });
      }
      if (op.availableInProduction || op.liveConnectionVerified) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['availableInProduction'],
          message: 'simulation adapter MUST NOT present itself as available in production',
        });
      }
      if (op.coverage.canYieldClean || op.coverage.defaultCoveragePolicy !== 'never_production_coverage') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['coverage'],
          message: 'simulation adapter cannot yield production clean coverage',
        });
      }
      if (op.destinations.networkRequired || op.destinations.externalTrafficEnabled) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['destinations'],
          message: 'simulation adapter must not require network or enable external traffic',
        });
      }
      if (op.effects.whenInvoked !== 'in_memory_simulation_only') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['effects', 'whenInvoked'],
          message: 'simulation adapter must use effects.whenInvoked="in_memory_simulation_only"',
        });
      }
    }

    if (op.accessMode === 'authorized_evaluation') {
      if (op.availabilityStatus !== 'authorized_evaluation') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['availabilityStatus'],
          message: 'authorized_evaluation accessMode must use availabilityStatus="authorized_evaluation"',
        });
      }
      if (op.availableInProduction || op.liveConnectionVerified) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['availableInProduction'],
          message: 'authorized_evaluation operation must remain disabled in production until verified',
        });
      }
      if (op.coverage.canYieldClean) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['coverage', 'canYieldClean'],
          message: 'authorized_evaluation operation cannot yield production clean coverage',
        });
      }
      if (op.destinations.externalTrafficEnabled) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['destinations', 'externalTrafficEnabled'],
          message: 'authorized_evaluation operation must keep externalTrafficEnabled=false in OSS defaults',
        });
      }
      if (op.effects.whenInvoked !== 'external_read_query_disabled') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['effects', 'whenInvoked'],
          message: 'authorized_evaluation operation must use effects.whenInvoked="external_read_query_disabled"',
        });
      }
    }

    if (op.accessMode === 'verified_live') {
      if (op.availabilityStatus !== 'verified_production') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['availabilityStatus'],
          message: 'verified_live accessMode must use availabilityStatus="verified_production"',
        });
      }
      if (!op.availableInProduction || !op.liveConnectionVerified) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['liveConnectionVerified'],
          message: 'verified_live accessMode requires availableInProduction=true and liveConnectionVerified=true',
        });
      }
      if (!op.destinations.networkRequired || op.destinations.allowedHosts.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['destinations'],
          message: 'verified_live accessMode must declare explicit allowedHosts',
        });
      }
      if (op.effects.whenInvoked !== 'external_read_query_verified') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['effects', 'whenInvoked'],
          message: 'verified_live accessMode must use effects.whenInvoked="external_read_query_verified"',
        });
      }
    }
  });

export type CapabilityOperationManifest = z.infer<typeof CapabilityOperationManifestSchema>;

export const CapabilityDiscoveryGuaranteesSchema = z
  .object({
    requiresAccount: z.literal(false),
    requiresCredentials: z.literal(false),
    requiresNetwork: z.literal(false),
    executesBusinessActions: z.literal(false),
  })
  .strict();
export type CapabilityDiscoveryGuarantees = z.infer<typeof CapabilityDiscoveryGuaranteesSchema>;

export const CapabilityGovernanceSchema = z
  .object({
    reviewRequiredOnFields: z.array(z.enum(GOVERNANCE_REVIEW_FIELDS)).min(1),
    reviewRequiredDigest: Sha256HexSchema,
    catalogDigest: Sha256HexSchema,
  })
  .strict();
export type CapabilityGovernance = z.infer<typeof CapabilityGovernanceSchema>;

export const CapabilityCatalogSchema = z
  .object({
    schemaVersion: z.literal(CAPABILITY_CATALOG_SCHEMA_VERSION),
    catalogVersion: z.string().regex(SemverPattern, 'Expected semver catalogVersion X.Y.Z'),
    publishedOn: IsoCalendarDateSchema,
    discoveryGuarantees: CapabilityDiscoveryGuaranteesSchema,
    governance: CapabilityGovernanceSchema,
    operations: z.array(CapabilityOperationManifestSchema).min(1),
  })
  .strict()
  .superRefine((catalog, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < catalog.operations.length; i += 1) {
      const id = catalog.operations[i]!.operationId;
      if (seen.has(id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['operations', i, 'operationId'],
          message: `Duplicate operationId "${id}"`,
        });
      }
      seen.add(id);
    }

    const requiredFieldsSet = new Set(catalog.governance.reviewRequiredOnFields);
    if (requiredFieldsSet.size !== catalog.governance.reviewRequiredOnFields.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['governance', 'reviewRequiredOnFields'],
        message: 'reviewRequiredOnFields must not contain duplicates',
      });
    }
    for (const field of GOVERNANCE_REVIEW_FIELDS) {
      if (!requiredFieldsSet.has(field)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['governance', 'reviewRequiredOnFields'],
          message: `Missing mandatory governed field "${field}"`,
        });
      }
    }
  });

export type CapabilityCatalog = z.infer<typeof CapabilityCatalogSchema>;

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function canonicalizeCatalogJson(value: unknown): string {
  if (value === null) return 'null';
  const valueType = typeof value;
  if (valueType === 'boolean' || valueType === 'string') return JSON.stringify(value);
  if (valueType === 'number') return Number.isFinite(value as number) ? JSON.stringify(value) : 'null';
  if (valueType === 'undefined' || valueType === 'function' || valueType === 'symbol') return 'null';
  if (valueType === 'bigint') return JSON.stringify((value as bigint).toString());
  if (
    typeof value === 'object' &&
    value !== null &&
    'toJSON' in value &&
    typeof (value as { toJSON?: unknown }).toJSON === 'function'
  ) {
    return canonicalizeCatalogJson((value as { toJSON: () => unknown }).toJSON());
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeCatalogJson(item)).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort(compareCodeUnits);
  const parts: string[] = [];
  for (const key of keys) {
    const entry = record[key];
    if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') continue;
    parts.push(`${JSON.stringify(key)}:${canonicalizeCatalogJson(entry)}`);
  }
  return `{${parts.join(',')}}`;
}

function sha256Hex(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function computeCatalogGovernanceProjection(
  operations: readonly CapabilityOperationManifest[],
) {
  return [...operations]
    .sort((a, b) => compareCodeUnits(a.operationId, b.operationId))
    .map((op) => ({
      operationId: op.operationId,
      permissions: op.permissions,
      officialSource: op.officialSource,
      destinations: op.destinations,
      availabilityStatus: op.availabilityStatus,
      accessMode: op.accessMode,
      effects: op.effects,
    }));
}

export function computeGovernanceReviewDigest(
  operations: readonly CapabilityOperationManifest[],
): string {
  return sha256Hex(canonicalizeCatalogJson(computeCatalogGovernanceProjection(operations)));
}

export function computeCatalogDigest(input: {
  schemaVersion: string;
  catalogVersion: string;
  publishedOn: string;
  discoveryGuarantees: CapabilityDiscoveryGuarantees;
  operations: readonly CapabilityOperationManifest[];
}): string {
  const sortedOps = [...input.operations].sort((a, b) =>
    compareCodeUnits(a.operationId, b.operationId),
  );
  return sha256Hex(
    canonicalizeCatalogJson({
      schemaVersion: input.schemaVersion,
      catalogVersion: input.catalogVersion,
      publishedOn: input.publishedOn,
      discoveryGuarantees: input.discoveryGuarantees,
      operations: sortedOps,
    }),
  );
}

export interface CatalogContentFinding {
  code:
    | 'PRIVATE_KEY_MATERIAL'
    | 'JWT_TOKEN'
    | 'AUTH_HEADER_SECRET'
    | 'RAW_PROVIDER_SESSION_COOKIE'
    | 'LOCAL_USER_PATH';
  detail: string;
}

const FORBIDDEN_CATALOG_PATTERNS: ReadonlyArray<{
  code: CatalogContentFinding['code'];
  re: RegExp;
  detail: string;
}> = Object.freeze([
  {
    code: 'PRIVATE_KEY_MATERIAL',
    re: new RegExp('-----BEGIN [A-Z0-9 ]*PRIVATE' + ' KEY-----'),
    detail: 'Catalog must never embed private key material',
  },
  {
    code: 'JWT_TOKEN',
    re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
    detail: 'Catalog must never embed JWT or JWS tokens',
  },
  {
    code: 'AUTH_HEADER_SECRET',
    re: /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/i,
    detail: 'Catalog must never embed Bearer or Basic credentials',
  },
  {
    code: 'RAW_PROVIDER_SESSION_COOKIE',
    re: new RegExp('\\b(?:JSESSION' + 'ID|NET_SESSION' + '_ID)=[A-Za-z0-9._-]{8,}'),
    detail: 'Catalog must never embed provider session cookies',
  },
  {
    code: 'LOCAL_USER_PATH',
    re: new RegExp('(?:/ho' + 'me/[a-zA-Z0-9._-]+/|/Use' + 'rs/[a-zA-Z0-9._-]+/|C:\\\\Use' + 'rs\\\\[a-zA-Z0-9._-]+\\\\)'),
    detail: 'Catalog must never embed local developer filesystem paths',
  },
]);

export function scanCatalogForForbiddenContent(value: unknown): CatalogContentFinding[] {
  const serialized = canonicalizeCatalogJson(value);
  const findings: CatalogContentFinding[] = [];
  for (const rule of FORBIDDEN_CATALOG_PATTERNS) {
    if (rule.re.test(serialized)) {
      findings.push({ code: rule.code, detail: rule.detail });
    }
  }
  return findings;
}

export interface GovernanceOperationChange {
  operationId: string;
  changedFields: GovernanceReviewField[];
}

export interface CapabilityGovernanceDiff {
  hasGovernanceChanges: boolean;
  addedOperations: string[];
  removedOperations: string[];
  changedOperations: GovernanceOperationChange[];
}

export function diffCapabilityCatalogGovernance(
  baselineOps: readonly CapabilityOperationManifest[],
  candidateOps: readonly CapabilityOperationManifest[],
): CapabilityGovernanceDiff {
  const baseById = new Map(baselineOps.map((op) => [op.operationId, op]));
  const candById = new Map(candidateOps.map((op) => [op.operationId, op]));

  const addedOperations: string[] = [];
  const removedOperations: string[] = [];
  const changedOperations: GovernanceOperationChange[] = [];

  for (const id of [...candById.keys()].sort(compareCodeUnits)) {
    if (!baseById.has(id)) {
      addedOperations.push(id);
    }
  }
  for (const id of [...baseById.keys()].sort(compareCodeUnits)) {
    if (!candById.has(id)) {
      removedOperations.push(id);
      continue;
    }
    const baseOp = baseById.get(id)!;
    const candOp = candById.get(id)!;
    const changedFields: GovernanceReviewField[] = [];
    for (const field of GOVERNANCE_REVIEW_FIELDS) {
      if (canonicalizeCatalogJson(baseOp[field]) !== canonicalizeCatalogJson(candOp[field])) {
        changedFields.push(field);
      }
    }
    if (changedFields.length > 0) {
      changedOperations.push({ operationId: id, changedFields });
    }
  }

  return {
    hasGovernanceChanges:
      addedOperations.length > 0 || removedOperations.length > 0 || changedOperations.length > 0,
    addedOperations,
    removedOperations,
    changedOperations,
  };
}

export type CapabilityCatalogActivationErrorCode =
  | 'UNKNOWN_CATALOG_VERSION'
  | 'INVALID_CATALOG_MANIFEST'
  | 'CATALOG_DIGEST_MISMATCH'
  | 'GOVERNANCE_REVIEW_REQUIRED'
  | 'FORBIDDEN_CATALOG_CONTENT';

export type CapabilityCatalogActivationResult =
  | {
      ok: true;
      activated: true;
      catalog: CapabilityCatalog;
      governanceDigest: string;
      catalogDigest: string;
    }
  | {
      ok: false;
      activated: false;
      code: CapabilityCatalogActivationErrorCode;
      message: string;
      issues?: readonly z.ZodIssue[] | undefined;
      findings?: readonly CatalogContentFinding[] | undefined;
      diff?: CapabilityGovernanceDiff | undefined;
      expectedDigest?: string | undefined;
      actualDigest?: string | undefined;
    };

export interface ActivateCapabilityCatalogOptions {
  expectedGovernanceDigest?: string | undefined;
  baselineCatalog?: CapabilityCatalog | undefined;
}

/**
 * Fail-closed catalog loader & activation gate.
 * Unknown schema versions, invalid manifests, digest mismatches, forbidden content,
 * or unreviewed governance changes are NEVER activated.
 */
export function activateCapabilityCatalog(
  rawCatalog: unknown,
  options: ActivateCapabilityCatalogOptions = {},
): CapabilityCatalogActivationResult {
  if (!rawCatalog || typeof rawCatalog !== 'object' || Array.isArray(rawCatalog)) {
    return {
      ok: false,
      activated: false,
      code: 'INVALID_CATALOG_MANIFEST',
      message: 'Catalog payload must be a JSON object.',
    };
  }

  const rawVersion = (rawCatalog as Record<string, unknown>)['schemaVersion'];
  if (rawVersion !== CAPABILITY_CATALOG_SCHEMA_VERSION) {
    return {
      ok: false,
      activated: false,
      code: 'UNKNOWN_CATALOG_VERSION',
      message: `Unsupported or missing catalog schemaVersion "${String(rawVersion)}". Expected "${CAPABILITY_CATALOG_SCHEMA_VERSION}".`,
    };
  }

  const parsed = CapabilityCatalogSchema.safeParse(rawCatalog);
  if (!parsed.success) {
    return {
      ok: false,
      activated: false,
      code: 'INVALID_CATALOG_MANIFEST',
      message: 'Capability catalog failed strict manifest validation and cannot be activated.',
      issues: parsed.error.issues,
    };
  }

  const catalog = parsed.data;
  const findings = scanCatalogForForbiddenContent(catalog);
  if (findings.length > 0) {
    return {
      ok: false,
      activated: false,
      code: 'FORBIDDEN_CATALOG_CONTENT',
      message: 'Capability catalog contains forbidden private or credential-like content.',
      findings,
    };
  }

  const computedGovernanceDigest = computeGovernanceReviewDigest(catalog.operations);
  if (computedGovernanceDigest !== catalog.governance.reviewRequiredDigest) {
    return {
      ok: false,
      activated: false,
      code: 'CATALOG_DIGEST_MISMATCH',
      message: 'governance.reviewRequiredDigest does not match operations governance projection.',
      expectedDigest: computedGovernanceDigest,
      actualDigest: catalog.governance.reviewRequiredDigest,
    };
  }

  const computedCatalogDigest = computeCatalogDigest(catalog);
  if (computedCatalogDigest !== catalog.governance.catalogDigest) {
    return {
      ok: false,
      activated: false,
      code: 'CATALOG_DIGEST_MISMATCH',
      message: 'governance.catalogDigest does not match canonical catalog payload.',
      expectedDigest: computedCatalogDigest,
      actualDigest: catalog.governance.catalogDigest,
    };
  }

  if (options.baselineCatalog) {
    const diff = diffCapabilityCatalogGovernance(
      options.baselineCatalog.operations,
      catalog.operations,
    );
    if (diff.hasGovernanceChanges) {
      return {
        ok: false,
        activated: false,
        code: 'GOVERNANCE_REVIEW_REQUIRED',
        message:
          'Changes to permissions, official source/provenance, destinations, availability, access mode, or effects require explicit human review before activation.',
        diff,
        expectedDigest: options.baselineCatalog.governance.reviewRequiredDigest,
        actualDigest: computedGovernanceDigest,
      };
    }
  }

  if (
    options.expectedGovernanceDigest !== undefined &&
    options.expectedGovernanceDigest !== computedGovernanceDigest
  ) {
    return {
      ok: false,
      activated: false,
      code: 'GOVERNANCE_REVIEW_REQUIRED',
      message:
        'Catalog governance digest changed; explicit human review is required before activation.',
      expectedDigest: options.expectedGovernanceDigest,
      actualDigest: computedGovernanceDigest,
    };
  }

  return {
    ok: true,
    activated: true,
    catalog,
    governanceDigest: computedGovernanceDigest,
    catalogDigest: computedCatalogDigest,
  };
}
