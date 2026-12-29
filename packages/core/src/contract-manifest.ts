import { z } from 'zod';
import { sha256HexPure } from './approval-binding.js';
import {
  EntityAccessCapabilitySchema,
  EntityInvitationRoleSchema,
  EXTERNAL_NOTICE_SCHEMA_VERSION,
  MULTICOMPANY_SCHEMA_VERSION,
  ROUTINE_TEMPLATE_SCHEMA_VERSION,
} from './multicompany-isolation.js';
import {
  PI_ROAM_EVALUATION_SCHEMA_VERSION,
  PI_ROAM_INTEGRATION_ENABLED,
  PI_ROAM_REMOTE_APPROVAL_ENABLED,
} from './pi-roam-evaluation.js';
import {
  canonicalizePortableJson,
  PORTABLE_EXPORT_EXCLUDED_CATEGORIES,
  PORTABLE_EXPORT_FORMAT_MAJOR,
  PORTABLE_EXPORT_FORMAT_MINOR,
  PORTABLE_EXPORT_MAX_BYTES,
  PORTABLE_EXPORT_SCHEMA_ID,
  PORTABLE_EXPORT_SECTION_KEYS,
} from './portable-export.js';
import {
  ALLOWED_AGENT_MCP_TOOLS,
  INVESTIGATION_MEMORY_SCHEMA_VERSION,
} from './resumable-investigation.js';
import {
  ISSUER_TRUST_STORE_SCHEMA_VERSION,
  REVIEW_RECEIPT_JWS_ALG,
  REVIEW_RECEIPT_JWS_TYP,
  REVIEW_RECEIPT_PURPOSE,
  REVIEW_RECEIPT_SCHEMA_VERSION,
  REVIEW_RECEIPT_STATUS_SCHEMA_VERSION,
} from './review-receipt.js';
import { SyncStatusSchema } from './sync-status.js';

/**
 * Deterministic OSS Versioned Contract Manifest.
 *
 * Pure TypeScript + Zod only: zero Node built-ins, zero DB, zero HTTP, zero wall-clock calls.
 * Captures canonical JSON representations and SHA-256 digests of the public versioned OSS
 * contracts so downstream consumers (including hosted services) can detect contract drift
 * automatically without importing private or runtime-only modules.
 */

export const OSS_CONTRACT_MANIFEST_SCHEMA_VERSION = 'cotejo.oss_contract_manifest.v1' as const;
export const OSS_CONTRACT_MANIFEST_VERSION = '1.0.0' as const;

const HexSha256Schema = z.string().regex(/^[0-9a-f]{64}$/, 'Expected 64-char lowercase hex SHA-256');
const NonEmptyStringArraySchema = z.array(z.string().min(1)).min(1);

export const OSS_CONTRACT_KEYS = Object.freeze([
  'capabilityCatalog',
  'multicompanyIsolation',
  'openErpSdk',
  'openSync',
  'piRoamEvaluation',
  'portableExport',
  'resumableInvestigation',
  'reviewReceipt',
  'rpetcDebtorContract',
  'syncStatus',
  'typedTemplate',
] as const);

export type OssContractKey = (typeof OSS_CONTRACT_KEYS)[number];

export const CapabilityCatalogContractInputSchema = z
  .object({
    schemaVersion: z.string().min(1),
    catalogVersion: z.string().min(1),
    publishedOn: z.string().min(1),
    governanceReviewFields: NonEmptyStringArraySchema,
    operationIds: NonEmptyStringArraySchema,
    totalOperations: z.number().int().nonnegative(),
    reviewRequiredDigest: HexSha256Schema,
    catalogDigest: HexSha256Schema,
  })
  .strict();

export const OpenSyncContractInputSchema = z
  .object({
    protocolVersion: z.string().min(1),
    disclosureVersion: z.string().min(1),
    maxMessageBytes: z.number().int().positive(),
    maxMessageTtlMs: z.number().int().positive(),
    maxClockSkewMs: z.number().int().positive(),
    maxConfirmationAgeMs: z.number().int().positive(),
    maxSupportTtlMs: z.number().int().positive(),
  })
  .strict();

export const OpenErpSdkContractInputSchema = z
  .object({
    schemaVersion: z.string().min(1),
    draftProposalVersion: z.string().min(1),
    operatorAuthVersion: z.string().min(1),
    capabilityBoundaries: z
      .object({
        schemaVersion: z.string().min(1),
        allowsReadControls: z.boolean(),
        allowsDraftProposals: z.boolean(),
        allowsReceiptVerification: z.boolean(),
        allowsDeclarativeTemplates: z.boolean(),
        allowsBindingDecisions: z.boolean(),
        allowsTransfers: z.boolean(),
        allowsBankAccountChanges: z.boolean(),
        requiresThirdPartyCredentials: z.boolean(),
      })
      .strict(),
  })
  .strict();

export const TypedTemplateContractInputSchema = z
  .object({
    schemaVersion: z.string().min(1),
    allowedPermissions: NonEmptyStringArraySchema,
    forbiddenPermissions: NonEmptyStringArraySchema,
  })
  .strict();

export const RpetcDebtorContractInputSchema = z
  .object({
    schemaId: z.string().min(1),
    contractVersion: z.string().min(1),
    updatedOn: z.string().min(1),
    maxReportWindowDays: z.number().int().positive(),
    recoverySchemaVersion: z.string().min(1),
    evidenceParitySchemaId: z.string().min(1),
    homologationSchemaId: z.string().min(1),
  })
  .strict();

export const AdapterContractsInputSchema = z
  .object({
    capabilityCatalog: CapabilityCatalogContractInputSchema,
    openSync: OpenSyncContractInputSchema,
    openErpSdk: OpenErpSdkContractInputSchema,
    typedTemplate: TypedTemplateContractInputSchema,
    rpetcDebtorContract: RpetcDebtorContractInputSchema,
  })
  .strict();

export type AdapterContractsInput = z.infer<typeof AdapterContractsInputSchema>;

export const OssContractEntrySchema = z
  .object({
    sourcePackage: z.enum(['@cotejo/core', '@cotejo/adapters']),
    descriptor: z.record(z.string(), z.unknown()),
    digestSha256: HexSha256Schema,
  })
  .strict();

export type OssContractEntry = z.infer<typeof OssContractEntrySchema>;

export const OssContractManifestSchema = z
  .object({
    schemaVersion: z.literal(OSS_CONTRACT_MANIFEST_SCHEMA_VERSION),
    manifestVersion: z.literal(OSS_CONTRACT_MANIFEST_VERSION),
    syntheticOnly: z.literal(true),
    contracts: z.record(z.string(), OssContractEntrySchema),
    contractDigests: z.record(z.string(), HexSha256Schema),
    manifestSha256: HexSha256Schema,
  })
  .strict();

export type OssContractManifest = z.infer<typeof OssContractManifestSchema>;

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortedStrings(values: readonly string[]): string[] {
  return [...values].sort(compareCodeUnits);
}

/**
 * Recursively serializes a value into compact canonical JSON with sorted object keys.
 */
export function canonicalizeContractManifestJson(value: unknown): string {
  return canonicalizePortableJson(value);
}

/**
 * Computes a deterministic lowercase hex SHA-256 digest over a contract descriptor.
 */
export function computeContractDigestSha256(descriptor: unknown): string {
  return sha256HexPure(canonicalizeContractManifestJson(descriptor));
}

function buildContractEntry(
  sourcePackage: '@cotejo/core' | '@cotejo/adapters',
  rawDescriptor: Record<string, unknown>,
): OssContractEntry {
  const canonicalDescriptor = JSON.parse(
    canonicalizeContractManifestJson(rawDescriptor),
  ) as Record<string, unknown>;
  return {
    sourcePackage,
    descriptor: canonicalDescriptor,
    digestSha256: computeContractDigestSha256(canonicalDescriptor),
  };
}

/**
 * Collects the versioned public contract descriptors exported directly by `@cotejo/core`.
 */
export function buildCoreContractDescriptors(): Record<string, Record<string, unknown>> {
  const syncStatusFields = sortedStrings(Object.keys(SyncStatusSchema.shape));
  const syncStatusStates = sortedStrings(SyncStatusSchema.shape.state.options);

  return {
    multicompanyIsolation: {
      externalNoticeSchemaVersion: EXTERNAL_NOTICE_SCHEMA_VERSION,
      multicompanySchemaVersion: MULTICOMPANY_SCHEMA_VERSION,
      routineTemplateSchemaVersion: ROUTINE_TEMPLATE_SCHEMA_VERSION,
      accessCapabilities: sortedStrings(EntityAccessCapabilitySchema.options),
      invitationRoles: sortedStrings(EntityInvitationRoleSchema.options),
    },
    piRoamEvaluation: {
      schemaVersion: PI_ROAM_EVALUATION_SCHEMA_VERSION,
      integrationEnabled: PI_ROAM_INTEGRATION_ENABLED,
      remoteApprovalEnabled: PI_ROAM_REMOTE_APPROVAL_ENABLED,
    },
    portableExport: {
      schemaId: PORTABLE_EXPORT_SCHEMA_ID,
      formatMajor: PORTABLE_EXPORT_FORMAT_MAJOR,
      formatMinor: PORTABLE_EXPORT_FORMAT_MINOR,
      maxBytes: PORTABLE_EXPORT_MAX_BYTES,
      excludedCategories: sortedStrings(PORTABLE_EXPORT_EXCLUDED_CATEGORIES),
      sectionKeys: sortedStrings(PORTABLE_EXPORT_SECTION_KEYS),
    },
    resumableInvestigation: {
      schemaVersion: INVESTIGATION_MEMORY_SCHEMA_VERSION,
      allowedAgentMcpTools: sortedStrings(ALLOWED_AGENT_MCP_TOOLS),
    },
    reviewReceipt: {
      schemaVersion: REVIEW_RECEIPT_SCHEMA_VERSION,
      jwsTyp: REVIEW_RECEIPT_JWS_TYP,
      jwsAlg: REVIEW_RECEIPT_JWS_ALG,
      issuerTrustStoreSchemaVersion: ISSUER_TRUST_STORE_SCHEMA_VERSION,
      statusSchemaVersion: REVIEW_RECEIPT_STATUS_SCHEMA_VERSION,
      purpose: REVIEW_RECEIPT_PURPOSE,
    },
    syncStatus: {
      schemaVersion: SyncStatusSchema.shape.version.value,
      fields: syncStatusFields,
      allowedStates: syncStatusStates,
    },
  };
}

/**
 * Builds the complete deterministic OSS Versioned Contract Manifest by combining live
 * `@cotejo/core` descriptors with validated `@cotejo/adapters` contract descriptors.
 */
export function buildOssContractManifest(
  adapterContracts: AdapterContractsInput,
): OssContractManifest {
  const validatedAdapters = AdapterContractsInputSchema.parse(adapterContracts);
  const coreDescriptors = buildCoreContractDescriptors();

  const rawEntries: Record<OssContractKey, OssContractEntry> = {
    capabilityCatalog: buildContractEntry('@cotejo/adapters', {
      schemaVersion: validatedAdapters.capabilityCatalog.schemaVersion,
      catalogVersion: validatedAdapters.capabilityCatalog.catalogVersion,
      publishedOn: validatedAdapters.capabilityCatalog.publishedOn,
      governanceReviewFields: sortedStrings(
        validatedAdapters.capabilityCatalog.governanceReviewFields,
      ),
      operationIds: sortedStrings(validatedAdapters.capabilityCatalog.operationIds),
      totalOperations: validatedAdapters.capabilityCatalog.totalOperations,
      reviewRequiredDigest: validatedAdapters.capabilityCatalog.reviewRequiredDigest,
      catalogDigest: validatedAdapters.capabilityCatalog.catalogDigest,
    }),
    multicompanyIsolation: buildContractEntry(
      '@cotejo/core',
      coreDescriptors['multicompanyIsolation']!,
    ),
    openErpSdk: buildContractEntry('@cotejo/adapters', {
      schemaVersion: validatedAdapters.openErpSdk.schemaVersion,
      draftProposalVersion: validatedAdapters.openErpSdk.draftProposalVersion,
      operatorAuthVersion: validatedAdapters.openErpSdk.operatorAuthVersion,
      capabilityBoundaries: validatedAdapters.openErpSdk.capabilityBoundaries,
    }),
    openSync: buildContractEntry('@cotejo/adapters', {
      protocolVersion: validatedAdapters.openSync.protocolVersion,
      disclosureVersion: validatedAdapters.openSync.disclosureVersion,
      maxMessageBytes: validatedAdapters.openSync.maxMessageBytes,
      maxMessageTtlMs: validatedAdapters.openSync.maxMessageTtlMs,
      maxClockSkewMs: validatedAdapters.openSync.maxClockSkewMs,
      maxConfirmationAgeMs: validatedAdapters.openSync.maxConfirmationAgeMs,
      maxSupportTtlMs: validatedAdapters.openSync.maxSupportTtlMs,
    }),
    piRoamEvaluation: buildContractEntry(
      '@cotejo/core',
      coreDescriptors['piRoamEvaluation']!,
    ),
    portableExport: buildContractEntry(
      '@cotejo/core',
      coreDescriptors['portableExport']!,
    ),
    resumableInvestigation: buildContractEntry(
      '@cotejo/core',
      coreDescriptors['resumableInvestigation']!,
    ),
    reviewReceipt: buildContractEntry(
      '@cotejo/core',
      coreDescriptors['reviewReceipt']!,
    ),
    rpetcDebtorContract: buildContractEntry('@cotejo/adapters', {
      schemaId: validatedAdapters.rpetcDebtorContract.schemaId,
      contractVersion: validatedAdapters.rpetcDebtorContract.contractVersion,
      updatedOn: validatedAdapters.rpetcDebtorContract.updatedOn,
      maxReportWindowDays: validatedAdapters.rpetcDebtorContract.maxReportWindowDays,
      recoverySchemaVersion: validatedAdapters.rpetcDebtorContract.recoverySchemaVersion,
      evidenceParitySchemaId: validatedAdapters.rpetcDebtorContract.evidenceParitySchemaId,
      homologationSchemaId: validatedAdapters.rpetcDebtorContract.homologationSchemaId,
    }),
    syncStatus: buildContractEntry('@cotejo/core', coreDescriptors['syncStatus']!),
    typedTemplate: buildContractEntry('@cotejo/adapters', {
      schemaVersion: validatedAdapters.typedTemplate.schemaVersion,
      allowedPermissions: sortedStrings(validatedAdapters.typedTemplate.allowedPermissions),
      forbiddenPermissions: sortedStrings(validatedAdapters.typedTemplate.forbiddenPermissions),
    }),
  };

  const contracts: Record<string, OssContractEntry> = {};
  const contractDigests: Record<string, string> = {};
  for (const key of sortedStrings(OSS_CONTRACT_KEYS)) {
    const entry = rawEntries[key as OssContractKey];
    contracts[key] = entry;
    contractDigests[key] = entry.digestSha256;
  }

  const unsignedManifest = {
    schemaVersion: OSS_CONTRACT_MANIFEST_SCHEMA_VERSION,
    manifestVersion: OSS_CONTRACT_MANIFEST_VERSION,
    syntheticOnly: true as const,
    contracts,
    contractDigests,
  };

  return {
    ...unsignedManifest,
    manifestSha256: sha256HexPure(canonicalizeContractManifestJson(unsignedManifest)),
  };
}

/**
 * Serializes a manifest deterministically for golden-file persistence (sorted keys, 2-space indent, trailing LF).
 */
export function serializeOssContractManifest(manifest: OssContractManifest): string {
  const canonical = JSON.parse(canonicalizeContractManifestJson(manifest)) as OssContractManifest;
  return `${JSON.stringify(canonical, null, 2)}\n`;
}

export type OssContractManifestFailureCode =
  | 'INVALID_MANIFEST_SCHEMA'
  | 'CONTRACT_DIGEST_MISMATCH'
  | 'CONTRACT_DIGEST_INDEX_MISMATCH'
  | 'MANIFEST_DIGEST_MISMATCH';

export interface OssContractManifestVerificationResult {
  readonly ok: boolean;
  readonly code?: OssContractManifestFailureCode;
  readonly message?: string;
  readonly manifest?: OssContractManifest;
}

/**
 * Verifies a parsed manifest candidate: strict schema, per-contract SHA-256 digests,
 * flat digest index parity, and overall manifest SHA-256 integrity.
 */
export function verifyOssContractManifest(
  candidate: unknown,
): OssContractManifestVerificationResult {
  const parsed = OssContractManifestSchema.safeParse(candidate);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'INVALID_MANIFEST_SCHEMA',
      message: parsed.error.issues
        .map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`)
        .join('; '),
    };
  }

  const manifest = parsed.data;
  const contractKeys = sortedStrings(Object.keys(manifest.contracts));
  const indexKeys = sortedStrings(Object.keys(manifest.contractDigests));

  if (contractKeys.join(',') !== indexKeys.join(',')) {
    return {
      ok: false,
      code: 'CONTRACT_DIGEST_INDEX_MISMATCH',
      message: `contractDigests keys [${indexKeys.join(', ')}] do not match contracts keys [${contractKeys.join(', ')}]`,
    };
  }

  for (const key of contractKeys) {
    const entry = manifest.contracts[key]!;
    const recomputed = computeContractDigestSha256(entry.descriptor);
    if (entry.digestSha256 !== recomputed) {
      return {
        ok: false,
        code: 'CONTRACT_DIGEST_MISMATCH',
        message: `Contract "${key}" digest mismatch: expected ${recomputed}, got ${entry.digestSha256}`,
      };
    }
    if (manifest.contractDigests[key] !== entry.digestSha256) {
      return {
        ok: false,
        code: 'CONTRACT_DIGEST_INDEX_MISMATCH',
        message: `contractDigests["${key}"] does not match contracts["${key}"].digestSha256`,
      };
    }
  }

  const unsignedManifest = {
    schemaVersion: manifest.schemaVersion,
    manifestVersion: manifest.manifestVersion,
    syntheticOnly: manifest.syntheticOnly,
    contracts: manifest.contracts,
    contractDigests: manifest.contractDigests,
  };
  const recomputedManifestSha = sha256HexPure(canonicalizeContractManifestJson(unsignedManifest));
  if (manifest.manifestSha256 !== recomputedManifestSha) {
    return {
      ok: false,
      code: 'MANIFEST_DIGEST_MISMATCH',
      message: `manifestSha256 mismatch: expected ${recomputedManifestSha}, got ${manifest.manifestSha256}`,
    };
  }

  return { ok: true, manifest };
}

export interface OssContractManifestDiff {
  readonly identical: boolean;
  readonly addedContracts: readonly string[];
  readonly removedContracts: readonly string[];
  readonly changedContracts: readonly string[];
}

/**
 * Compares two verified manifests by contract digest for drift reporting.
 */
export function diffOssContractManifests(
  baseline: OssContractManifest,
  candidate: OssContractManifest,
): OssContractManifestDiff {
  const baselineKeys = new Set(Object.keys(baseline.contractDigests));
  const candidateKeys = new Set(Object.keys(candidate.contractDigests));

  const addedContracts = sortedStrings(
    [...candidateKeys].filter((k) => !baselineKeys.has(k)),
  );
  const removedContracts = sortedStrings(
    [...baselineKeys].filter((k) => !candidateKeys.has(k)),
  );
  const changedContracts = sortedStrings(
    [...baselineKeys].filter(
      (k) => candidateKeys.has(k) && baseline.contractDigests[k] !== candidate.contractDigests[k],
    ),
  );

  return {
    identical:
      addedContracts.length === 0 &&
      removedContracts.length === 0 &&
      changedContracts.length === 0 &&
      baseline.manifestSha256 === candidate.manifestSha256,
    addedContracts,
    removedContracts,
    changedContracts,
  };
}
