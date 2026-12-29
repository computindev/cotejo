import crypto from 'node:crypto';
import {
  OpenSyncContractProvenanceSchema,
  OpenSyncContractRevocationsSchema,
} from './consumer-schemas.js';
import {
  OPEN_SYNC_ALLOWED_PAYLOAD_FIELDS,
  OPEN_SYNC_CONTRACT_ARTIFACT_SCHEMA_VERSION,
  OPEN_SYNC_CONTRACT_PROVENANCE_SCHEMA_VERSION,
  OPEN_SYNC_DISCLOSURE_CONTRACT,
  OPEN_SYNC_DISCLOSURE_VERSION,
  OPEN_SYNC_MAX_CLOCK_SKEW_MS,
  OPEN_SYNC_MAX_CONFIRMATION_AGE_MS,
  OPEN_SYNC_MAX_MESSAGE_BYTES,
  OPEN_SYNC_MAX_MESSAGE_TTL_MS,
  OPEN_SYNC_MAX_SUPPORT_TTL_MS,
  OPEN_SYNC_PROTOCOL_VERSION,
  OPEN_SYNC_SYNC_STATUS_SCHEMA_VERSION,
  type OpenSyncArtifactFileDigest,
  type OpenSyncContractPin,
  type OpenSyncContractProvenance,
} from './consumer-types.js';

// ---------------------------------------------------------------------------
// Standalone Open Sync v1 Contract Provenance & Manifest Alignment Verifier
//
// Verification-only: zero signing, zero private keys, zero network, zero fs,
// zero wall-clock calls.
// ---------------------------------------------------------------------------

export type OpenSyncProvenanceFailureCode =
  | 'INVALID_PROVENANCE_JSON'
  | 'UNSUPPORTED_PROVENANCE_SCHEMA'
  | 'UNSUPPORTED_ARTIFACT_SCHEMA'
  | 'INVALID_PROVENANCE_SCHEMA'
  | 'INCOMPATIBLE_PROTOCOL_VERSION'
  | 'INCOMPATIBLE_DISCLOSURE_VERSION'
  | 'INCOMPATIBLE_SYNC_STATUS_VERSION'
  | 'INCOMPATIBLE_CONTRACT_VERSION'
  | 'ORIGIN_MISMATCH'
  | 'MINIMAL_INVENTORY_VIOLATION'
  | 'INVALID_OSS_MANIFEST'
  | 'MANIFEST_DIGEST_MISMATCH'
  | 'CONTRACT_DESCRIPTOR_MISMATCH'
  | 'MANIFEST_PROVENANCE_MISMATCH'
  | 'MANIFEST_FILE_MISMATCH'
  | 'CHECKSUMS_DIGEST_MISMATCH'
  | 'ARTIFACT_DIGEST_MISMATCH'
  | 'MISSING_ARTIFACT_FILE'
  | 'UNLISTED_ARTIFACT_FILE'
  | 'FILE_CHECKSUM_MISMATCH'
  | 'MISSING_PROVENANCE_SIGNATURE'
  | 'UNTRUSTED_PUBLISHER_KEY'
  | 'INVALID_PROVENANCE_SIGNATURE'
  | 'INVALID_REVOCATIONS_JSON'
  | 'INVALID_REVOCATIONS_SIGNATURE'
  | 'ARTIFACT_VERSION_REVOKED';

export interface OpenSyncProvenanceFailure {
  readonly code: OpenSyncProvenanceFailureCode;
  readonly detail: string;
}

export interface OpenSyncProvenanceVerificationResult {
  readonly ok: boolean;
  readonly failures: readonly OpenSyncProvenanceFailure[];
  readonly provenance: OpenSyncContractProvenance | null;
  readonly verifiedManifestSha256: string | null;
  readonly verifiedOpenSyncDigestSha256: string | null;
  readonly verifiedSyncStatusDigestSha256: string | null;
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  const obj = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort(compareCodeUnits)) {
    const entry = obj[key];
    if (entry === undefined) continue;
    sorted[key] = canonicalizeValue(entry);
  }
  return sorted;
}

export function canonicalizeOpenSyncJson(value: unknown): string {
  return JSON.stringify(canonicalizeValue(value));
}

export function sha256HexUtf8(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function buildOpenSyncContractDescriptor(): Record<string, unknown> {
  return {
    disclosureVersion: OPEN_SYNC_DISCLOSURE_VERSION,
    maxClockSkewMs: OPEN_SYNC_MAX_CLOCK_SKEW_MS,
    maxConfirmationAgeMs: OPEN_SYNC_MAX_CONFIRMATION_AGE_MS,
    maxMessageBytes: OPEN_SYNC_MAX_MESSAGE_BYTES,
    maxMessageTtlMs: OPEN_SYNC_MAX_MESSAGE_TTL_MS,
    maxSupportTtlMs: OPEN_SYNC_MAX_SUPPORT_TTL_MS,
    protocolVersion: OPEN_SYNC_PROTOCOL_VERSION,
  };
}

export function buildSyncStatusContractDescriptor(): Record<string, unknown> {
  return {
    allowedStates: ['held', 'ready'],
    fields: [...OPEN_SYNC_ALLOWED_PAYLOAD_FIELDS].sort(compareCodeUnits),
    schemaVersion: OPEN_SYNC_SYNC_STATUS_SCHEMA_VERSION,
  };
}

export function computeOpenSyncContractDigestSha256(): string {
  return sha256HexUtf8(canonicalizeOpenSyncJson(buildOpenSyncContractDescriptor()));
}

export function computeSyncStatusContractDigestSha256(): string {
  return sha256HexUtf8(canonicalizeOpenSyncJson(buildSyncStatusContractDescriptor()));
}

export function formatOpenSyncChecksumsTable(files: readonly OpenSyncArtifactFileDigest[]): string {
  const sorted = [...files].sort((a, b) => compareCodeUnits(a.path, b.path));
  return sorted.map((entry) => `${entry.sha256}  ${entry.path}\n`).join('');
}

export function computeOpenSyncArtifactDigest(files: readonly OpenSyncArtifactFileDigest[]): string {
  return sha256HexUtf8(formatOpenSyncChecksumsTable(files));
}

function parseSemverMajor(version: string): number | null {
  const match = /^(\d+)\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.exec(version);
  if (!match) return null;
  const major = Number.parseInt(match[1]!, 10);
  return Number.isSafeInteger(major) ? major : null;
}

function verifyDetachedEd25519Signature(
  canonicalText: string,
  signatureBase64: string,
  publicKeyPem: string,
): boolean {
  try {
    const trimmed = signatureBase64.trim();
    if (trimmed.length === 0) return false;
    return crypto.verify(
      null,
      Buffer.from(canonicalText, 'utf8'),
      publicKeyPem,
      Buffer.from(trimmed, 'base64'),
    );
  } catch {
    return false;
  }
}

export function checkOpenSyncVersionCompatibility(
  provenance: Pick<
    OpenSyncContractProvenance,
    | 'artifactSchemaVersion'
    | 'protocolVersion'
    | 'disclosureVersion'
    | 'syncStatusSchemaVersion'
    | 'packageVersion'
  >,
  pin: Pick<
    OpenSyncContractPin,
    'expectedProtocolVersion' | 'expectedDisclosureVersion' | 'supportedContractMajorVersion'
  >,
): readonly OpenSyncProvenanceFailure[] {
  const failures: OpenSyncProvenanceFailure[] = [];

  if (provenance.artifactSchemaVersion !== OPEN_SYNC_CONTRACT_ARTIFACT_SCHEMA_VERSION) {
    failures.push({
      code: 'UNSUPPORTED_ARTIFACT_SCHEMA',
      detail: `Unsupported artifactSchemaVersion: ${provenance.artifactSchemaVersion}`,
    });
  }
  if (provenance.protocolVersion !== pin.expectedProtocolVersion) {
    failures.push({
      code: 'INCOMPATIBLE_PROTOCOL_VERSION',
      detail: `Expected protocolVersion ${pin.expectedProtocolVersion}, got ${provenance.protocolVersion}`,
    });
  }
  if (provenance.disclosureVersion !== pin.expectedDisclosureVersion) {
    failures.push({
      code: 'INCOMPATIBLE_DISCLOSURE_VERSION',
      detail: `Expected disclosureVersion ${pin.expectedDisclosureVersion}, got ${provenance.disclosureVersion}`,
    });
  }
  if (provenance.syncStatusSchemaVersion !== OPEN_SYNC_SYNC_STATUS_SCHEMA_VERSION) {
    failures.push({
      code: 'INCOMPATIBLE_SYNC_STATUS_VERSION',
      detail: `Expected syncStatusSchemaVersion ${OPEN_SYNC_SYNC_STATUS_SCHEMA_VERSION}, got ${provenance.syncStatusSchemaVersion}`,
    });
  }

  const major = parseSemverMajor(provenance.packageVersion);
  if (major === null || major !== pin.supportedContractMajorVersion) {
    failures.push({
      code: 'INCOMPATIBLE_CONTRACT_VERSION',
      detail: `Contract version ${provenance.packageVersion} is incompatible with supported major ${pin.supportedContractMajorVersion}`,
    });
  }

  return failures;
}

export interface VerifyOpenSyncContractProvenanceInput {
  readonly provenanceJson: string;
  readonly provenanceSig?: string | null | undefined;
  readonly checksumsText: string;
  readonly ossContractManifestJson: string;
  readonly actualFiles: readonly OpenSyncArtifactFileDigest[];
  readonly pin: OpenSyncContractPin;
  readonly revocations?:
    | {
        readonly revocationsJson: string;
        readonly revocationsSig: string;
      }
    | null
    | undefined;
}

/**
 * Pure, offline, fail-closed verifier for a standalone Open Sync v1 contract artifact.
 * Verifies schema, version compatibility, pinned repository origin, minimal consumer
 * inventory, alignment with `oss-contract-manifest.json`, per-file checksums, detached
 * Ed25519 provenance signature, and optional signed revocation list.
 */
export function verifyOpenSyncContractProvenance(
  input: VerifyOpenSyncContractProvenanceInput,
): OpenSyncProvenanceVerificationResult {
  const failures: OpenSyncProvenanceFailure[] = [];

  let rawProv: unknown;
  try {
    rawProv = JSON.parse(input.provenanceJson);
  } catch {
    return {
      ok: false,
      failures: [{ code: 'INVALID_PROVENANCE_JSON', detail: 'provenance.json is not valid JSON' }],
      provenance: null,
      verifiedManifestSha256: null,
      verifiedOpenSyncDigestSha256: null,
      verifiedSyncStatusDigestSha256: null,
    };
  }

  if (rawProv && typeof rawProv === 'object' && !Array.isArray(rawProv)) {
    const schemaVer = (rawProv as Record<string, unknown>)['schemaVersion'];
    if (schemaVer !== OPEN_SYNC_CONTRACT_PROVENANCE_SCHEMA_VERSION) {
      failures.push({
        code: 'UNSUPPORTED_PROVENANCE_SCHEMA',
        detail: `Unsupported provenance schemaVersion: ${String(schemaVer)}`,
      });
    }
    const artVer = (rawProv as Record<string, unknown>)['artifactSchemaVersion'];
    if (artVer !== OPEN_SYNC_CONTRACT_ARTIFACT_SCHEMA_VERSION) {
      failures.push({
        code: 'UNSUPPORTED_ARTIFACT_SCHEMA',
        detail: `Unsupported artifactSchemaVersion: ${String(artVer)}`,
      });
    }
  }

  const parsedProv = OpenSyncContractProvenanceSchema.safeParse(rawProv);
  if (!parsedProv.success) {
    if (failures.length === 0) {
      failures.push({
        code: 'INVALID_PROVENANCE_SCHEMA',
        detail: parsedProv.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
      });
    }
    return {
      ok: false,
      failures,
      provenance: null,
      verifiedManifestSha256: null,
      verifiedOpenSyncDigestSha256: null,
      verifiedSyncStatusDigestSha256: null,
    };
  }

  const provenance = parsedProv.data;

  // 1. Version compatibility
  failures.push(...checkOpenSyncVersionCompatibility(provenance, input.pin));

  // 2. Pinned origin verification
  if (provenance.origin.repository !== input.pin.expectedRepository) {
    failures.push({
      code: 'ORIGIN_MISMATCH',
      detail: `Expected repository ${input.pin.expectedRepository}, got ${provenance.origin.repository}`,
    });
  }
  if (provenance.packageName !== input.pin.expectedPackageName) {
    failures.push({
      code: 'ORIGIN_MISMATCH',
      detail: `Expected packageName ${input.pin.expectedPackageName}, got ${provenance.packageName}`,
    });
  }
  if (input.pin.expectedCommitSha && provenance.origin.commitSha !== input.pin.expectedCommitSha) {
    failures.push({
      code: 'ORIGIN_MISMATCH',
      detail: `Expected commitSha ${input.pin.expectedCommitSha}, got ${provenance.origin.commitSha}`,
    });
  }
  if (input.pin.expectedBuilder && provenance.origin.builder !== input.pin.expectedBuilder) {
    failures.push({
      code: 'ORIGIN_MISMATCH',
      detail: `Expected builder ${input.pin.expectedBuilder}, got ${provenance.origin.builder}`,
    });
  }

  // 3. Minimal consumer inventory invariants
  const allowedBuiltins = new Set(['node:crypto']);
  if (
    provenance.minimalInventory.externalBuiltins.some((mod) => !allowedBuiltins.has(mod)) ||
    provenance.minimalInventory.localSourceInputs.some(
      (src) => !src.startsWith('packages/adapters/src/open-sync/'),
    )
  ) {
    failures.push({
      code: 'MINIMAL_INVENTORY_VIOLATION',
      detail: 'Artifact minimalInventory declares disallowed builtins or source modules outside open-sync/',
    });
  }

  // 4. Verify oss-contract-manifest.json integrity & alignment with live contract descriptors
  let verifiedManifestSha256: string | null = null;
  let verifiedOpenSyncDigestSha256: string | null = null;
  let verifiedSyncStatusDigestSha256: string | null = null;

  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(input.ossContractManifestJson);
  } catch {
    failures.push({
      code: 'INVALID_OSS_MANIFEST',
      detail: 'oss-contract-manifest.json is not valid JSON',
    });
  }

  if (rawManifest && typeof rawManifest === 'object' && !Array.isArray(rawManifest)) {
    const manifestObj = rawManifest as Record<string, unknown>;
    if (manifestObj['schemaVersion'] !== 'cotejo.oss_contract_manifest.v1') {
      failures.push({
        code: 'INVALID_OSS_MANIFEST',
        detail: `Unexpected OSS contract manifest schemaVersion: ${String(manifestObj['schemaVersion'])}`,
      });
    } else {
      const { manifestSha256, ...unsignedManifest } = manifestObj;
      const recomputedManifestSha = sha256HexUtf8(canonicalizeOpenSyncJson(unsignedManifest));
      if (typeof manifestSha256 !== 'string' || manifestSha256 !== recomputedManifestSha) {
        failures.push({
          code: 'MANIFEST_DIGEST_MISMATCH',
          detail: 'oss-contract-manifest.json manifestSha256 does not match canonical contents',
        });
      } else {
        verifiedManifestSha256 = manifestSha256;
      }

      const contracts = manifestObj['contracts'] as Record<string, unknown> | undefined;
      const contractDigests = manifestObj['contractDigests'] as Record<string, unknown> | undefined;
      const openSyncEntry = contracts?.['openSync'] as Record<string, unknown> | undefined;
      const syncStatusEntry = contracts?.['syncStatus'] as Record<string, unknown> | undefined;

      const expectedOpenSyncDigest = computeOpenSyncContractDigestSha256();
      const expectedSyncStatusDigest = computeSyncStatusContractDigestSha256();

      const manifestOpenSyncRecomputed = openSyncEntry?.['descriptor']
        ? sha256HexUtf8(canonicalizeOpenSyncJson(openSyncEntry['descriptor']))
        : null;
      const manifestSyncStatusRecomputed = syncStatusEntry?.['descriptor']
        ? sha256HexUtf8(canonicalizeOpenSyncJson(syncStatusEntry['descriptor']))
        : null;

      if (
        openSyncEntry?.['digestSha256'] !== expectedOpenSyncDigest ||
        contractDigests?.['openSync'] !== expectedOpenSyncDigest ||
        manifestOpenSyncRecomputed !== expectedOpenSyncDigest
      ) {
        failures.push({
          code: 'CONTRACT_DESCRIPTOR_MISMATCH',
          detail: 'oss-contract-manifest.json openSync descriptor/digest diverges from cotejo.open_sync.v1',
        });
      } else {
        verifiedOpenSyncDigestSha256 = expectedOpenSyncDigest;
      }

      if (
        syncStatusEntry?.['digestSha256'] !== expectedSyncStatusDigest ||
        contractDigests?.['syncStatus'] !== expectedSyncStatusDigest ||
        manifestSyncStatusRecomputed !== expectedSyncStatusDigest
      ) {
        failures.push({
          code: 'CONTRACT_DESCRIPTOR_MISMATCH',
          detail: 'oss-contract-manifest.json syncStatus descriptor/digest diverges from SyncStatus v1',
        });
      } else {
        verifiedSyncStatusDigestSha256 = expectedSyncStatusDigest;
      }

      const manifestFileSha = sha256HexUtf8(input.ossContractManifestJson);
      if (
        provenance.ossContractManifest.manifestSha256 !== verifiedManifestSha256 ||
        provenance.ossContractManifest.fileSha256 !== manifestFileSha ||
        provenance.ossContractManifest.openSyncDigestSha256 !== expectedOpenSyncDigest ||
        provenance.ossContractManifest.syncStatusDigestSha256 !== expectedSyncStatusDigest ||
        provenance.ossContractManifest.disclosureContractDigestSha256 !==
          OPEN_SYNC_DISCLOSURE_CONTRACT.contractDigestSha256
      ) {
        failures.push({
          code: 'MANIFEST_PROVENANCE_MISMATCH',
          detail: 'provenance.ossContractManifest digests do not match verified manifest or disclosure contract',
        });
      }
    }
  } else if (rawManifest !== undefined) {
    failures.push({
      code: 'INVALID_OSS_MANIFEST',
      detail: 'oss-contract-manifest.json must be a JSON object',
    });
  }

  // 5. Verify checksums.sha256, provenance.files, and actual disk files
  const checksumsSha = sha256HexUtf8(input.checksumsText);
  if (checksumsSha !== provenance.checksumsSha256) {
    failures.push({
      code: 'CHECKSUMS_DIGEST_MISMATCH',
      detail: 'checksums.sha256 digest does not match provenance.checksumsSha256',
    });
  }

  const actualArtifactSha = computeOpenSyncArtifactDigest(input.actualFiles);
  if (actualArtifactSha !== provenance.artifactSha256) {
    failures.push({
      code: 'ARTIFACT_DIGEST_MISMATCH',
      detail: 'Observed artifact file tree digest does not match provenance.artifactSha256',
    });
  }

  const expectedByPath = new Map<string, string>();
  for (const line of input.checksumsText.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const match = /^([0-9a-f]{64})  (.+)$/.exec(line);
    if (!match) {
      failures.push({
        code: 'FILE_CHECKSUM_MISMATCH',
        detail: `Malformed checksums.sha256 line: ${line}`,
      });
      continue;
    }
    expectedByPath.set(match[2]!, match[1]!);
  }

  const provenanceFileByPath = new Map(provenance.files.map((f) => [f.path, f]));
  const actualFileByPath = new Map(input.actualFiles.map((f) => [f.path, f]));

  if (provenance.fileCount !== provenance.files.length) {
    failures.push({
      code: 'FILE_CHECKSUM_MISMATCH',
      detail: `provenance.fileCount (${provenance.fileCount}) != provenance.files.length (${provenance.files.length})`,
    });
  }

  for (const [relPath, expectedHash] of expectedByPath) {
    const provEntry = provenanceFileByPath.get(relPath);
    const actualEntry = actualFileByPath.get(relPath);
    if (!provEntry || provEntry.sha256 !== expectedHash) {
      failures.push({
        code: 'FILE_CHECKSUM_MISMATCH',
        detail: `checksums.sha256 and provenance.files disagree on ${relPath}`,
      });
    }
    if (!actualEntry) {
      failures.push({
        code: 'MISSING_ARTIFACT_FILE',
        detail: `Expected artifact file missing: ${relPath}`,
      });
    } else if (actualEntry.sha256 !== expectedHash) {
      failures.push({
        code: 'FILE_CHECKSUM_MISMATCH',
        detail: `File SHA-256 mismatch for ${relPath}`,
      });
    }
  }

  for (const relPath of actualFileByPath.keys()) {
    if (!expectedByPath.has(relPath)) {
      failures.push({
        code: 'UNLISTED_ARTIFACT_FILE',
        detail: `Unexpected unlisted file in artifact: ${relPath}`,
      });
    }
  }

  const packagedManifestFile = actualFileByPath.get('manifest/oss-contract-manifest.json');
  if (
    !packagedManifestFile ||
    packagedManifestFile.sha256 !== sha256HexUtf8(input.ossContractManifestJson)
  ) {
    failures.push({
      code: 'MANIFEST_FILE_MISMATCH',
      detail: 'Packaged manifest/oss-contract-manifest.json does not match verified manifest content',
    });
  }

  // 6. Verify detached Ed25519 provenance signature (fail-closed when required)
  const requireSigned = input.pin.requireSignedProvenance !== false;
  if (requireSigned) {
    if (!input.provenanceSig || input.provenanceSig.trim().length === 0) {
      failures.push({
        code: 'MISSING_PROVENANCE_SIGNATURE',
        detail: 'Missing detached provenance.sig signature',
      });
    } else {
      const pubKeyPem =
        provenance.signingKeyId !== null
          ? input.pin.trustedPublisherPublicKeys?.[provenance.signingKeyId]
          : undefined;
      if (!pubKeyPem) {
        failures.push({
          code: 'UNTRUSTED_PUBLISHER_KEY',
          detail: `Untrusted or unknown signingKeyId: ${String(provenance.signingKeyId)}`,
        });
      } else if (
        !verifyDetachedEd25519Signature(input.provenanceJson, input.provenanceSig, pubKeyPem)
      ) {
        failures.push({
          code: 'INVALID_PROVENANCE_SIGNATURE',
          detail: 'Ed25519 signature verification failed for provenance.json',
        });
      }
    }
  }

  // 7. Verify optional signed revocations list
  if (input.revocations) {
    let parsedRevRaw: unknown;
    try {
      parsedRevRaw = JSON.parse(input.revocations.revocationsJson);
    } catch {
      failures.push({
        code: 'INVALID_REVOCATIONS_JSON',
        detail: 'revocations.json is not valid JSON',
      });
      parsedRevRaw = null;
    }
    if (parsedRevRaw !== null) {
      const parsedRev = OpenSyncContractRevocationsSchema.safeParse(parsedRevRaw);
      if (!parsedRev.success) {
        failures.push({
          code: 'INVALID_REVOCATIONS_JSON',
          detail: 'revocations.json failed schema validation',
        });
      } else {
        const revPubKey = input.pin.trustedPublisherPublicKeys?.[parsedRev.data.keyId];
        if (
          !revPubKey ||
          !verifyDetachedEd25519Signature(
            input.revocations.revocationsJson,
            input.revocations.revocationsSig,
            revPubKey,
          )
        ) {
          failures.push({
            code: 'INVALID_REVOCATIONS_SIGNATURE',
            detail: 'Signed revocations list failed Ed25519 signature verification',
          });
        } else if (
          parsedRev.data.revokedVersions.includes(provenance.packageVersion) ||
          parsedRev.data.revokedArtifactDigests.includes(provenance.artifactSha256)
        ) {
          failures.push({
            code: 'ARTIFACT_VERSION_REVOKED',
            detail: `Contract artifact version ${provenance.packageVersion} is revoked`,
          });
        }
      }
    }
  }

  return {
    ok: failures.length === 0,
    failures,
    provenance,
    verifiedManifestSha256,
    verifiedOpenSyncDigestSha256,
    verifiedSyncStatusDigestSha256,
  };
}
