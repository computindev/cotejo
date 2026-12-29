import { z } from 'zod';
import {
  OPEN_SYNC_CONTRACT_ARTIFACT_SCHEMA_VERSION,
  OPEN_SYNC_CONTRACT_PROVENANCE_SCHEMA_VERSION,
  OPEN_SYNC_CONTRACT_REVOCATIONS_SCHEMA_VERSION,
  OPEN_SYNC_DISCLOSURE_VERSION,
  OPEN_SYNC_PROTOCOL_VERSION,
  OPEN_SYNC_VECTOR_SEQUENCE_SCHEMA_VERSION,
  type ConformanceTrustBindingsFile,
  type ConformanceVectorFile,
  type DeviceBinding,
  type DeviceVisibleScope,
  type DisclosureAcknowledgement,
  type OpenSyncContractProvenance,
  type OpenSyncContractRevocations,
  type OpenSyncEd25519PublicJwk,
  type OpenSyncEnvelope,
  type OpenSyncEnvelopeUnsigned,
  type OpenSyncRuntimeSchema,
  type OpenSyncSafeParseResult,
  type OpenSyncStatus,
  type OpenSyncVectorSequenceManifest,
  type StrongConfirmationProof,
} from './consumer-types.js';

// ---------------------------------------------------------------------------
// Strict Runtime Validation Schemas (Zod-backed, zero third-party types in .d.ts)
// ---------------------------------------------------------------------------

function wrapZodSchema<T>(name: string, schema: z.ZodType<T>): OpenSyncRuntimeSchema<T> {
  return Object.freeze({
    name,
    parse(input: unknown): T {
      return schema.parse(input);
    },
    safeParse(input: unknown): OpenSyncSafeParseResult<T> {
      const result = schema.safeParse(input);
      if (result.success) {
        return { success: true, data: result.data };
      }
      return {
        success: false,
        issues: result.error.issues.map((issue) => ({
          path: issue.path,
          message: issue.message,
        })),
      };
    },
  });
}

const UuidV4LowerZod = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const UuidZod = z.string().uuid();
const IsoUtcMsZod = z.string().length(24).datetime({ precision: 3 });
const OpaqueDeviceIdZod = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._:-]{2,63}$/, 'Expected lowercase opaque device identifier');
const OpaqueActorIdZod = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._:@-]{2,95}$/, 'Expected opaque actor identifier');
const Sha256HexZod = z.string().regex(/^[0-9a-f]{64}$/, 'Expected 64-char lowercase SHA-256 hex');
const CommitShaZod = z.string().regex(/^[0-9a-f]{40}$/, 'Expected 40-char lowercase git commit SHA');
const Base64Url43Zod = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/, 'Expected 43-char base64url thumbprint or key');
const Ed25519SigZod = z
  .string()
  .regex(/^[A-Za-z0-9_-]{86}$/, 'Expected 86-char base64url Ed25519 signature');
const SemverZod = z.string().regex(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/, 'Expected SemVer string');

const OpenSyncStatusZod: z.ZodType<OpenSyncStatus> = z
  .object({
    version: z.literal(1),
    caseId: UuidV4LowerZod,
    state: z.enum(['held', 'ready']),
    revision: z.number().int().safe().positive(),
    validUntil: IsoUtcMsZod,
  })
  .strict();

const OpenSyncEd25519PublicJwkZod: z.ZodType<OpenSyncEd25519PublicJwk> = z
  .object({
    kty: z.literal('OKP'),
    crv: z.literal('Ed25519'),
    x: Base64Url43Zod,
  })
  .strict();

const StrongConfirmationProofZod: z.ZodType<StrongConfirmationProof> = z
  .object({
    method: z.enum(['passkey_webauthn', 'hardware_key', 'local_step_up_challenge']),
    challengeHash: Sha256HexZod,
    confirmedByActorId: OpaqueActorIdZod,
    confirmedAt: IsoUtcMsZod,
    confirmationDigest: Sha256HexZod,
  })
  .strict();

const DisclosureAcknowledgementZod: z.ZodType<DisclosureAcknowledgement> = z
  .object({
    schemaVersion: z.literal(OPEN_SYNC_DISCLOSURE_VERSION),
    contractDigestSha256: Sha256HexZod,
    acknowledgedByActorId: OpaqueActorIdZod,
    acknowledgedAt: IsoUtcMsZod,
  })
  .strict();

const DeviceVisibleScopeZod: z.ZodType<DeviceVisibleScope> = z
  .object({
    allowedFields: z.tuple([
      z.literal('version'),
      z.literal('caseId'),
      z.literal('state'),
      z.literal('revision'),
      z.literal('validUntil'),
    ]),
    operations: z.tuple([z.literal('sync_status_publish')]),
    bindingApprovalRemainsLocal: z.literal(true),
    cloudCanChooseDestination: z.literal(false),
    cloudCanSignForUser: z.literal(false),
    cloudCanOrderExecution: z.literal(false),
    validFrom: IsoUtcMsZod,
    validUntil: IsoUtcMsZod,
  })
  .strict()
  .refine((s) => Date.parse(s.validUntil) > Date.parse(s.validFrom), {
    message: 'visibleScope.validUntil must be strictly after validFrom',
    path: ['validUntil'],
  });

const DeviceBindingZod: z.ZodType<DeviceBinding> = z
  .object({
    protocolVersion: z.literal(OPEN_SYNC_PROTOCOL_VERSION),
    bindingId: UuidZod,
    tenantId: UuidZod,
    legalEntityId: UuidZod,
    deviceId: OpaqueDeviceIdZod,
    deviceLabel: z.string().trim().min(1).max(80),
    actorId: OpaqueActorIdZod,
    environment: z.enum(['local_simulator', 'certification', 'production']),
    publicKeyJwk: OpenSyncEd25519PublicJwkZod,
    keyThumbprint: Base64Url43Zod,
    visibleScope: DeviceVisibleScopeZod,
    strongConfirmation: StrongConfirmationProofZod,
    disclosureAcknowledgement: DisclosureAcknowledgementZod,
    boundAt: IsoUtcMsZod,
    status: z.enum(['active', 'disconnected', 'revoked', 'retired', 'wiped']),
    statusChangedAt: IsoUtcMsZod,
    statusReason: z.string().trim().min(1).max(160).nullable(),
  })
  .strict();

const OpenSyncEnvelopeUnsignedZodObj = z
  .object({
    protocolVersion: z.literal(OPEN_SYNC_PROTOCOL_VERSION),
    messageId: UuidV4LowerZod,
    tenantId: UuidZod,
    legalEntityId: UuidZod,
    deviceId: OpaqueDeviceIdZod,
    keyThumbprint: Base64Url43Zod,
    sequence: z.number().int().safe().positive(),
    sentAt: IsoUtcMsZod,
    expiresAt: IsoUtcMsZod,
    payload: OpenSyncStatusZod,
  })
  .strict();

const OpenSyncEnvelopeZod: z.ZodType<OpenSyncEnvelope> = OpenSyncEnvelopeUnsignedZodObj.extend({
  signature: Ed25519SigZod,
}).strict();

const ConformanceVectorFileZod: z.ZodType<ConformanceVectorFile> = z
  .object({
    vectorId: z.string().min(1),
    description: z.string().min(1),
    evaluatedAt: IsoUtcMsZod,
    preconditions: z
      .object({
        seedEvaluatedAt: IsoUtcMsZod.optional(),
        seedEnvelopes: z.array(z.unknown()).optional(),
        revokeDeviceIds: z
          .array(
            z
              .object({
                tenantId: UuidZod,
                legalEntityId: UuidZod,
                deviceId: OpaqueDeviceIdZod,
              })
              .strict(),
          )
          .optional(),
        pauseGlobal: z.boolean().optional(),
      })
      .strict()
      .optional(),
    envelope: z.unknown().optional(),
    rawEnvelope: z.string().optional(),
    expected: z
      .object({
        accepted: z.boolean(),
        code: z.string().optional(),
      })
      .strict(),
  })
  .strict()
  .refine((v) => v.envelope !== undefined || v.rawEnvelope !== undefined, {
    message: 'Vector must provide either envelope or rawEnvelope',
  });

const ConformanceTrustBindingsFileZod: z.ZodType<ConformanceTrustBindingsFile> = z
  .object({
    schemaVersion: z.literal('cotejo.open_sync_conformance_bindings.v1'),
    syntheticOnly: z.literal(true),
    disclosureContractDigestSha256: Sha256HexZod,
    bindings: z.array(DeviceBindingZod).min(1),
  })
  .strict();

const OpenSyncVectorSequenceManifestZod: z.ZodType<OpenSyncVectorSequenceManifest> = z
  .object({
    schemaVersion: z.literal(OPEN_SYNC_VECTOR_SEQUENCE_SCHEMA_VERSION),
    protocolVersion: z.literal(OPEN_SYNC_PROTOCOL_VERSION),
    syntheticOnly: z.literal(true),
    trustBindingsFile: z.literal('trust-bindings.synthetic.json'),
    trustBindingsSha256: Sha256HexZod,
    steps: z
      .array(
        z
          .object({
            step: z.number().int().positive(),
            file: z.string().min(1),
            vectorId: z.string().min(1),
            category: z.enum(['valid', 'rejected']),
            sha256: Sha256HexZod,
            evaluatedAt: IsoUtcMsZod,
            initialState: z
              .object({
                trustBindingsCount: z.number().int().positive(),
                seedEnvelopesCount: z.number().int().nonnegative(),
                revokedDeviceIds: z.array(OpaqueDeviceIdZod),
                pauseGlobal: z.boolean(),
              })
              .strict(),
            expected: z
              .object({
                accepted: z.boolean(),
                code: z.string().min(1),
              })
              .strict(),
          })
          .strict(),
      )
      .min(1),
  })
  .strict();

const OpenSyncContractProvenanceZod: z.ZodType<OpenSyncContractProvenance> = z
  .object({
    schemaVersion: z.literal(OPEN_SYNC_CONTRACT_PROVENANCE_SCHEMA_VERSION),
    artifactSchemaVersion: z.literal(OPEN_SYNC_CONTRACT_ARTIFACT_SCHEMA_VERSION),
    packageName: z.string().min(1),
    packageVersion: SemverZod,
    protocolVersion: z.string().min(1),
    disclosureVersion: z.string().min(1),
    syncStatusSchemaVersion: z.number().int().positive(),
    origin: z
      .object({
        repository: z.string().min(1),
        commitSha: CommitShaZod,
        sourceEntrypoint: z.string().min(1),
        builder: z.string().min(1),
        registryPublished: z.literal(false),
      })
      .strict(),
    ossContractManifest: z
      .object({
        schemaVersion: z.string().min(1),
        manifestVersion: SemverZod,
        manifestSha256: Sha256HexZod,
        fileSha256: Sha256HexZod,
        openSyncDigestSha256: Sha256HexZod,
        syncStatusDigestSha256: Sha256HexZod,
        disclosureContractDigestSha256: Sha256HexZod,
      })
      .strict(),
    minimalInventory: z
      .object({
        verifyOnly: z.literal(true),
        includesFinancialEngine: z.literal(false),
        includesRemoteControls: z.literal(false),
        includesSignerAccess: z.literal(false),
        includesCredentialVault: z.literal(false),
        includesApprovalOrPaymentPath: z.literal(false),
        localSourceInputs: z.array(z.string().min(1)).min(1),
        externalBuiltins: z.array(z.string().min(1)),
        bundledDependencies: z.array(z.string().min(1)),
      })
      .strict(),
    fileCount: z.number().int().positive(),
    checksumsSha256: Sha256HexZod,
    artifactSha256: Sha256HexZod,
    files: z
      .array(
        z
          .object({
            path: z.string().min(1),
            sha256: Sha256HexZod,
            bytes: z.number().int().nonnegative(),
          })
          .strict(),
      )
      .min(1),
    signingKeyId: z.string().min(1).nullable(),
  })
  .strict();

const OpenSyncContractRevocationsZod: z.ZodType<OpenSyncContractRevocations> = z
  .object({
    schemaVersion: z.literal(OPEN_SYNC_CONTRACT_REVOCATIONS_SCHEMA_VERSION),
    keyId: z.string().min(1),
    updatedAt: IsoUtcMsZod,
    revokedVersions: z.array(SemverZod),
    revokedArtifactDigests: z.array(Sha256HexZod),
  })
  .strict();

export const OpenSyncStatusSchema: OpenSyncRuntimeSchema<OpenSyncStatus> = wrapZodSchema(
  'OpenSyncStatusSchema',
  OpenSyncStatusZod,
);
export const OpenSyncEd25519PublicJwkSchema: OpenSyncRuntimeSchema<OpenSyncEd25519PublicJwk> =
  wrapZodSchema('OpenSyncEd25519PublicJwkSchema', OpenSyncEd25519PublicJwkZod);
export const StrongConfirmationProofSchema: OpenSyncRuntimeSchema<StrongConfirmationProof> =
  wrapZodSchema('StrongConfirmationProofSchema', StrongConfirmationProofZod);
export const DisclosureAcknowledgementSchema: OpenSyncRuntimeSchema<DisclosureAcknowledgement> =
  wrapZodSchema('DisclosureAcknowledgementSchema', DisclosureAcknowledgementZod);
export const DeviceVisibleScopeSchema: OpenSyncRuntimeSchema<DeviceVisibleScope> = wrapZodSchema(
  'DeviceVisibleScopeSchema',
  DeviceVisibleScopeZod,
);
export const DeviceBindingSchema: OpenSyncRuntimeSchema<DeviceBinding> = wrapZodSchema(
  'DeviceBindingSchema',
  DeviceBindingZod,
);
export const OpenSyncEnvelopeUnsignedSchema: OpenSyncRuntimeSchema<OpenSyncEnvelopeUnsigned> =
  wrapZodSchema('OpenSyncEnvelopeUnsignedSchema', OpenSyncEnvelopeUnsignedZodObj);
export const OpenSyncEnvelopeSchema: OpenSyncRuntimeSchema<OpenSyncEnvelope> = wrapZodSchema(
  'OpenSyncEnvelopeSchema',
  OpenSyncEnvelopeZod,
);
export const ConformanceVectorFileSchema: OpenSyncRuntimeSchema<ConformanceVectorFile> =
  wrapZodSchema('ConformanceVectorFileSchema', ConformanceVectorFileZod);
export const ConformanceTrustBindingsFileSchema: OpenSyncRuntimeSchema<ConformanceTrustBindingsFile> =
  wrapZodSchema('ConformanceTrustBindingsFileSchema', ConformanceTrustBindingsFileZod);
export const OpenSyncVectorSequenceManifestSchema: OpenSyncRuntimeSchema<OpenSyncVectorSequenceManifest> =
  wrapZodSchema('OpenSyncVectorSequenceManifestSchema', OpenSyncVectorSequenceManifestZod);
export const OpenSyncContractProvenanceSchema: OpenSyncRuntimeSchema<OpenSyncContractProvenance> =
  wrapZodSchema('OpenSyncContractProvenanceSchema', OpenSyncContractProvenanceZod);
export const OpenSyncContractRevocationsSchema: OpenSyncRuntimeSchema<OpenSyncContractRevocations> =
  wrapZodSchema('OpenSyncContractRevocationsSchema', OpenSyncContractRevocationsZod);

export const OPEN_SYNC_INTERNAL_ID_SCHEMAS = Object.freeze({
  uuid: wrapZodSchema('UuidSchema', UuidZod),
  opaqueDeviceId: wrapZodSchema('OpaqueDeviceIdSchema', OpaqueDeviceIdZod),
});
