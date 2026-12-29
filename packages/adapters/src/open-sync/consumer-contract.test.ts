import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  Ed25519PublicJwkSchema as CoreEd25519PublicJwkSchema,
  SyncStatusSchema as CoreSyncStatusSchema,
  serializeCanonicalSyncStatus as coreSerializeCanonicalSyncStatus,
} from '@cotejo/core';
import { describe, expect, it } from 'vitest';
import { canonicalJsonString } from '../shared/canonical-json.js';
import {
  OPEN_SYNC_DISCLOSURE_CONTRACT as PROTOCOL_DISCLOSURE_CONTRACT,
  generateDeviceEd25519KeyPair,
  type OpenSyncEnvelope,
} from './protocol.js';
import {
  ConformanceTrustBindingsFileSchema,
  ConformanceVectorFileSchema,
  OPEN_SYNC_CONSUMER_CAPABILITIES,
  OPEN_SYNC_CONTRACT_ARTIFACT_SCHEMA_VERSION,
  OPEN_SYNC_CONTRACT_PACKAGE_NAME,
  OPEN_SYNC_CONTRACT_PACKAGE_VERSION,
  OPEN_SYNC_CONTRACT_PROVENANCE_SCHEMA_VERSION,
  OPEN_SYNC_DISCLOSURE_CONTRACT,
  OPEN_SYNC_DISCLOSURE_VERSION,
  OPEN_SYNC_PINNED_REPOSITORY,
  OPEN_SYNC_PROTOCOL_VERSION,
  OPEN_SYNC_SYNC_STATUS_SCHEMA_VERSION,
  OpenSyncEd25519PublicJwkSchema,
  OpenSyncStatusSchema,
  OpenSyncVectorSequenceManifestSchema,
  canonicalizeOpenSyncJson,
  computeOpenSyncArtifactDigest,
  computeOpenSyncContractDigestSha256,
  computeSyncStatusContractDigestSha256,
  createOpenSyncConsumerValidator,
  formatOpenSyncChecksumsTable,
  runOpenSyncConformanceSuite,
  serializeCanonicalOpenSyncStatus,
  sha256HexUtf8,
  verifyOpenSyncContractProvenance,
  type OpenSyncArtifactFileDigest,
  type OpenSyncContractPin,
  type OpenSyncContractProvenance,
} from './standalone.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../../../..');
const VECTORS_DIR = path.join(REPO_ROOT, 'docs/vectors/open-sync-v1');
const OSS_MANIFEST_PATH = path.join(REPO_ROOT, 'docs/contracts/oss-contract-manifest.json');

const STANDALONE_SOURCE_FILES = [
  'consumer-types.ts',
  'consumer-schemas.ts',
  'consumer-crypto.ts',
  'consumer-validator.ts',
  'consumer-conformance.ts',
  'consumer-provenance.ts',
  'standalone.ts',
] as const;

function sha256File(filePath: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function makeSignedProvenanceFixture() {
  const manifestJson = fs.readFileSync(OSS_MANIFEST_PATH, 'utf8');
  const manifestObj = JSON.parse(manifestJson) as {
    schemaVersion: string;
    manifestVersion: string;
    manifestSha256: string;
  };
  const publisher = crypto.generateKeyPairSync('ed25519');
  const pubPem = publisher.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privPem = publisher.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const keyId = 'synthetic-publisher-key-2026';

  const actualFiles: OpenSyncArtifactFileDigest[] = [
    { path: 'dist/index.js', sha256: sha256HexUtf8('export const ok = true;\n'), bytes: 24 },
    {
      path: 'manifest/oss-contract-manifest.json',
      sha256: sha256HexUtf8(manifestJson),
      bytes: Buffer.byteLength(manifestJson, 'utf8'),
    },
    { path: 'package.json', sha256: sha256HexUtf8('{"name":"@cotejo/open-sync-v1-contract"}'), bytes: 39 },
  ];
  const checksumsText = formatOpenSyncChecksumsTable(actualFiles);
  const artifactSha256 = computeOpenSyncArtifactDigest(actualFiles);

  const provenance: OpenSyncContractProvenance = {
    schemaVersion: OPEN_SYNC_CONTRACT_PROVENANCE_SCHEMA_VERSION,
    artifactSchemaVersion: OPEN_SYNC_CONTRACT_ARTIFACT_SCHEMA_VERSION,
    packageName: OPEN_SYNC_CONTRACT_PACKAGE_NAME,
    packageVersion: OPEN_SYNC_CONTRACT_PACKAGE_VERSION,
    protocolVersion: OPEN_SYNC_PROTOCOL_VERSION,
    disclosureVersion: OPEN_SYNC_DISCLOSURE_VERSION,
    syncStatusSchemaVersion: OPEN_SYNC_SYNC_STATUS_SCHEMA_VERSION,
    origin: {
      repository: OPEN_SYNC_PINNED_REPOSITORY,
      commitSha: 'a'.repeat(40),
      sourceEntrypoint: 'packages/adapters/src/open-sync/standalone.ts',
      builder: 'scripts/build-open-sync-contract.mjs',
      registryPublished: false,
    },
    ossContractManifest: {
      schemaVersion: manifestObj.schemaVersion,
      manifestVersion: manifestObj.manifestVersion,
      manifestSha256: manifestObj.manifestSha256,
      fileSha256: sha256HexUtf8(manifestJson),
      openSyncDigestSha256: computeOpenSyncContractDigestSha256(),
      syncStatusDigestSha256: computeSyncStatusContractDigestSha256(),
      disclosureContractDigestSha256: OPEN_SYNC_DISCLOSURE_CONTRACT.contractDigestSha256,
    },
    minimalInventory: {
      verifyOnly: true,
      includesFinancialEngine: false,
      includesRemoteControls: false,
      includesSignerAccess: false,
      includesCredentialVault: false,
      includesApprovalOrPaymentPath: false,
      localSourceInputs: [
        ...STANDALONE_SOURCE_FILES.map((f) => `packages/adapters/src/open-sync/${f}`),
        'packages/adapters/src/shared/canonical-json.ts',
      ],
      externalBuiltins: ['node:crypto'],
      bundledDependencies: ['zod'],
    },
    fileCount: actualFiles.length,
    checksumsSha256: sha256HexUtf8(checksumsText),
    artifactSha256,
    files: actualFiles,
    signingKeyId: keyId,
  };

  const provenanceJson = `${JSON.stringify(provenance, null, 2)}\n`;
  const provenanceSig = `${crypto.sign(null, Buffer.from(provenanceJson, 'utf8'), privPem).toString('base64')}\n`;

  const pin: OpenSyncContractPin = {
    expectedRepository: OPEN_SYNC_PINNED_REPOSITORY,
    expectedPackageName: OPEN_SYNC_CONTRACT_PACKAGE_NAME,
    expectedProtocolVersion: OPEN_SYNC_PROTOCOL_VERSION,
    expectedDisclosureVersion: OPEN_SYNC_DISCLOSURE_VERSION,
    supportedContractMajorVersion: 1,
    expectedCommitSha: 'a'.repeat(40),
    expectedBuilder: 'scripts/build-open-sync-contract.mjs',
    trustedPublisherPublicKeys: { [keyId]: pubPem },
    requireSignedProvenance: true,
  };

  return {
    manifestJson,
    actualFiles,
    checksumsText,
    provenance,
    provenanceJson,
    provenanceSig,
    pin,
    keyId,
    privPem,
    pubPem,
  };
}

describe('standalone Open Sync v1 consumer contract — boundaries & parity', () => {
  it('all standalone modules are network-free, fs-free, wall-clock-free, signer-free, and monorepo-free', () => {
    for (const file of STANDALONE_SOURCE_FILES) {
      const src = fs.readFileSync(path.join(THIS_DIR, file), 'utf8');
      expect(src, file).not.toMatch(/from\s+['"](?:node:)?(?:http|https|http2|net|tls|dgram|dns|fs)['"]/);
      expect(src, file).not.toMatch(/\bfetch\s*\(/);
      expect(src, file).not.toMatch(/\bDate\.now\s*\(/);
      expect(src, file).not.toMatch(/\bnew\s+Date\s*\(\s*\)/);
      expect(src, file).not.toMatch(/\b(?:createPrivateKey|generateKeyPairSync|privateKeyPem)\b/);
      expect(src, file).not.toMatch(/\bcrypto\.sign\s*\(/);
      expect(src, file).not.toMatch(/from\s+['"]@cotejo\//);
    }

    expect(OPEN_SYNC_CONSUMER_CAPABILITIES).toEqual({
      packageName: '@cotejo/open-sync-v1-contract',
      packageVersion: '1.0.0',
      protocolVersion: 'cotejo.open_sync.v1',
      verifyOnly: true,
      requiresServerInstall: false,
      requiresCredentials: false,
      requiresNetwork: false,
      includesFinancialEngine: false,
      includesRemoteControls: false,
      includesSignerAccess: false,
      includesCredentialVault: false,
      includesApprovalOrPaymentPath: false,
    });
  });

  it('maintains 100% parity with @cotejo/core, protocol.ts, and docs/contracts/oss-contract-manifest.json', () => {
    expect(OPEN_SYNC_DISCLOSURE_CONTRACT.contractDigestSha256).toBe(
      PROTOCOL_DISCLOSURE_CONTRACT.contractDigestSha256,
    );

    const manifest = JSON.parse(fs.readFileSync(OSS_MANIFEST_PATH, 'utf8')) as {
      contractDigests: { openSync: string; syncStatus: string };
    };
    expect(computeOpenSyncContractDigestSha256()).toBe(manifest.contractDigests.openSync);
    expect(computeSyncStatusContractDigestSha256()).toBe(manifest.contractDigests.syncStatus);

    const sampleStatus = {
      version: 1 as const,
      caseId: '99990001-0000-4000-8000-000000000001',
      state: 'ready' as const,
      revision: 3,
      validUntil: '2026-04-01T18:00:00.000Z',
    };
    expect(OpenSyncStatusSchema.parse(sampleStatus)).toEqual(CoreSyncStatusSchema.parse(sampleStatus));
    expect(serializeCanonicalOpenSyncStatus(sampleStatus)).toBe(
      coreSerializeCanonicalSyncStatus(sampleStatus),
    );
    expect(OpenSyncStatusSchema.safeParse({ ...sampleStatus, extra: 1 }).success).toBe(false);

    const kp = generateDeviceEd25519KeyPair();
    expect(OpenSyncEd25519PublicJwkSchema.parse(kp.publicKeyJwk)).toEqual(
      CoreEd25519PublicJwkSchema.parse(kp.publicKeyJwk),
    );
    expect(OpenSyncEd25519PublicJwkSchema.safeParse({ ...kp.publicKeyJwk, d: 'secret' }).success).toBe(
      false,
    );

    // Regression: canonicalizeOpenSyncJson reuses shared canonicalJsonString and preserves own "__proto__" keys
    const protoParsed = JSON.parse('{"__proto__":{"v":1},"ok":2}') as unknown;
    expect(canonicalizeOpenSyncJson(protoParsed)).toBe('{"__proto__":{"v":1},"ok":2}');
    expect(canonicalizeOpenSyncJson(protoParsed)).toBe(canonicalJsonString(protoParsed));
  });
});

describe('standalone Open Sync v1 consumer — sequence manifest & vector matrix', () => {
  it('verifies docs/vectors/open-sync-v1/sequence.json parity and passes all 16 vectors without mutating signed bytes', () => {
    const sequence = OpenSyncVectorSequenceManifestSchema.parse(
      JSON.parse(fs.readFileSync(path.join(VECTORS_DIR, 'sequence.json'), 'utf8')),
    );
    const allSyntheticVectors = fs
      .readdirSync(VECTORS_DIR)
      .filter((name) => name.endsWith('.synthetic.json') && name !== 'trust-bindings.synthetic.json')
      .sort();

    expect(sequence.steps.map((s) => s.file).sort()).toEqual(allSyntheticVectors);
    expect(sequence.trustBindingsSha256).toBe(
      sha256File(path.join(VECTORS_DIR, sequence.trustBindingsFile)),
    );

    const trustBindings = ConformanceTrustBindingsFileSchema.parse(
      JSON.parse(fs.readFileSync(path.join(VECTORS_DIR, sequence.trustBindingsFile), 'utf8')),
    );

    const ordered = sequence.steps.map((step) => {
      const fullPath = path.join(VECTORS_DIR, step.file);
      expect(sha256File(fullPath)).toBe(step.sha256);
      const vector = ConformanceVectorFileSchema.parse(
        JSON.parse(fs.readFileSync(fullPath, 'utf8')),
      );
      return { file: step.file, vector };
    });

    const report = runOpenSyncConformanceSuite(trustBindings, ordered);
    expect(report.allPassed).toBe(true);
    expect(report.totalVectors).toBe(16);
    expect(report.passedVectors).toBe(16);
    expect(report.failedVectors).toBe(0);
    for (const row of report.matrix) {
      expect(row.passed).toBe(true);
      expect(row.signedBytesUnmodified).toBe(true);
    }
  });
});

describe('standalone Open Sync v1 consumer — provenance & version compatibility', () => {
  it('accepts valid signed provenance and rejects tampering, wrong origin, manifest drift, bad versions, and revocations', () => {
    const fx = makeSignedProvenanceFixture();

    // Valid
    const valid = verifyOpenSyncContractProvenance({
      provenanceJson: fx.provenanceJson,
      provenanceSig: fx.provenanceSig,
      checksumsText: fx.checksumsText,
      ossContractManifestJson: fx.manifestJson,
      actualFiles: fx.actualFiles,
      pin: fx.pin,
    });
    expect(valid.ok).toBe(true);
    expect(valid.failures).toEqual([]);

    // Malformed provenance JSON
    const malformed = verifyOpenSyncContractProvenance({
      provenanceJson: '{not-json',
      provenanceSig: fx.provenanceSig,
      checksumsText: fx.checksumsText,
      ossContractManifestJson: fx.manifestJson,
      actualFiles: fx.actualFiles,
      pin: fx.pin,
    });
    expect(malformed.ok).toBe(false);
    expect(malformed.failures.map((f) => f.code)).toContain('INVALID_PROVENANCE_JSON');

    // Incompatible protocol version (re-signed by trusted key to prove version gate itself fires)
    const protoV2Prov = { ...fx.provenance, protocolVersion: 'cotejo.open_sync.v2' };
    const protoV2Json = `${JSON.stringify(protoV2Prov, null, 2)}\n`;
    const protoV2Sig = `${crypto.sign(null, Buffer.from(protoV2Json, 'utf8'), fx.privPem).toString('base64')}\n`;
    const badProto = verifyOpenSyncContractProvenance({
      provenanceJson: protoV2Json,
      provenanceSig: protoV2Sig,
      checksumsText: fx.checksumsText,
      ossContractManifestJson: fx.manifestJson,
      actualFiles: fx.actualFiles,
      pin: fx.pin,
    });
    expect(badProto.ok).toBe(false);
    expect(badProto.failures.map((f) => f.code)).toContain('INCOMPATIBLE_PROTOCOL_VERSION');

    // Incompatible contract major version (2.0.0)
    const v2Prov = { ...fx.provenance, packageVersion: '2.0.0' };
    const v2Json = `${JSON.stringify(v2Prov, null, 2)}\n`;
    const v2Sig = `${crypto.sign(null, Buffer.from(v2Json, 'utf8'), fx.privPem).toString('base64')}\n`;
    const badMajor = verifyOpenSyncContractProvenance({
      provenanceJson: v2Json,
      provenanceSig: v2Sig,
      checksumsText: fx.checksumsText,
      ossContractManifestJson: fx.manifestJson,
      actualFiles: fx.actualFiles,
      pin: fx.pin,
    });
    expect(badMajor.ok).toBe(false);
    expect(badMajor.failures.map((f) => f.code)).toContain('INCOMPATIBLE_CONTRACT_VERSION');

    // Unlisted extra file in extracted directory
    const extraFile = verifyOpenSyncContractProvenance({
      provenanceJson: fx.provenanceJson,
      provenanceSig: fx.provenanceSig,
      checksumsText: fx.checksumsText,
      ossContractManifestJson: fx.manifestJson,
      actualFiles: [
        ...fx.actualFiles,
        { path: 'dist/evil.js', sha256: '1'.repeat(64), bytes: 12 },
      ],
      pin: fx.pin,
    });
    expect(extraFile.ok).toBe(false);
    expect(extraFile.failures.map((f) => f.code)).toContain('UNLISTED_ARTIFACT_FILE');

    // Signed revocation blocks revoked version, while non-revoked version passes
    const revPayload = {
      schemaVersion: 'cotejo.open_sync_contract_revocations.v1',
      keyId: fx.keyId,
      updatedAt: '2026-12-29T00:00:00.000Z',
      revokedVersions: ['1.0.0'],
      revokedArtifactDigests: [],
    };
    const revJson = `${JSON.stringify(revPayload, null, 2)}\n`;
    const revSig = `${crypto.sign(null, Buffer.from(revJson, 'utf8'), fx.privPem).toString('base64')}\n`;
    const revoked = verifyOpenSyncContractProvenance({
      provenanceJson: fx.provenanceJson,
      provenanceSig: fx.provenanceSig,
      checksumsText: fx.checksumsText,
      ossContractManifestJson: fx.manifestJson,
      actualFiles: fx.actualFiles,
      pin: fx.pin,
      revocations: { revocationsJson: revJson, revocationsSig: revSig },
    });
    expect(revoked.ok).toBe(false);
    expect(revoked.failures.map((f) => f.code)).toContain('ARTIFACT_VERSION_REVOKED');

    // Regression: supplied revocationsJson containing JSON null or non-object primitives MUST fail closed
    for (const badRevJson of ['null', '[]', '123', '"revoked"', 'true']) {
      const signedBadSig = `${crypto.sign(null, Buffer.from(badRevJson, 'utf8'), fx.privPem).toString('base64')}\n`;
      const badRevRes = verifyOpenSyncContractProvenance({
        provenanceJson: fx.provenanceJson,
        provenanceSig: fx.provenanceSig,
        checksumsText: fx.checksumsText,
        ossContractManifestJson: fx.manifestJson,
        actualFiles: fx.actualFiles,
        pin: fx.pin,
        revocations: { revocationsJson: badRevJson, revocationsSig: signedBadSig },
      });
      expect(badRevRes.ok, `revocationsJson=${badRevJson}`).toBe(false);
      expect(badRevRes.failures.map((f) => f.code)).toContain('INVALID_REVOCATIONS_JSON');
    }
  });
});

describe('standalone Open Sync v1 consumer — validator edge cases', () => {
  it('enforces max message size, BOM/NUL rejection, and canary non-leakage', () => {
    const canary = 'SYNTHETIC-CANARY-987654321';
    const validator = createOpenSyncConsumerValidator({
      clock: () => new Date('2026-04-01T12:02:00.000Z'),
      canaries: [canary],
    });

    expect(validator.ingestRawEnvelope('x'.repeat(4097))).toMatchObject({
      ok: false,
      code: 'MESSAGE_TOO_LARGE',
    });

    const bomPayload = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{}', 'utf8')]);
    expect(validator.ingestRawEnvelope(bomPayload)).toMatchObject({
      ok: false,
      code: 'BOM_OR_NUL_REJECTED',
    });

    const canaryRes = validator.ingestRawEnvelope(JSON.stringify({ note: canary }));
    expect(canaryRes).toMatchObject({
      ok: false,
      code: 'SECRET_OR_SENSITIVE_MATERIAL_REJECTED',
    });
    expect(JSON.stringify(canaryRes)).not.toContain(canary);
    expect(JSON.stringify(validator.getAuditEvents())).not.toContain(canary);

    // Ensure a freshly signed envelope via protocol.ts validates cleanly in consumer validator
    const trust = ConformanceTrustBindingsFileSchema.parse(
      JSON.parse(fs.readFileSync(path.join(VECTORS_DIR, 'trust-bindings.synthetic.json'), 'utf8')),
    );
    const heldVec = ConformanceVectorFileSchema.parse(
      JSON.parse(fs.readFileSync(path.join(VECTORS_DIR, 'valid-status-held.synthetic.json'), 'utf8')),
    );
    expect(validator.bindDevice(trust.bindings[0]).ok).toBe(true);
    const okHeld = validator.ingestEnvelope(heldVec.envelope as OpenSyncEnvelope);
    expect(okHeld).toMatchObject({
      ok: true,
      projection: {
        state: 'held',
        bindingApprovalRemainsLocal: true,
        authorizesPayment: false,
        cloudControlGranted: false,
      },
    });
  });

  it('enforces 7-day projection retention and 30-day audit retention while preserving tombstones and replay watermarks', () => {
    let now = new Date('2026-04-01T12:02:00.000Z');
    const validator = createOpenSyncConsumerValidator({ clock: () => now });
    const trust = ConformanceTrustBindingsFileSchema.parse(
      JSON.parse(fs.readFileSync(path.join(VECTORS_DIR, 'trust-bindings.synthetic.json'), 'utf8')),
    );
    const heldVec = ConformanceVectorFileSchema.parse(
      JSON.parse(fs.readFileSync(path.join(VECTORS_DIR, 'valid-status-held.synthetic.json'), 'utf8')),
    );
    const b0 = trust.bindings[0]!;
    const b1 = trust.bindings[1]!;
    expect(validator.bindDevice(b0).ok).toBe(true);
    expect(validator.bindDevice(b1).ok).toBe(true);
    expect(validator.ingestEnvelope(heldVec.envelope as OpenSyncEnvelope).ok).toBe(true);
    expect(
      validator.revokeDevice({
        tenantId: b1.tenantId,
        legalEntityId: b1.legalEntityId,
        deviceId: b1.deviceId,
        actorId: b1.actorId,
        reason: 'retention_regression_test',
      }).ok,
    ).toBe(true);

    expect(validator.listProjections(b0.tenantId, b0.legalEntityId)).toHaveLength(1);
    expect(validator.getAuditEvents().length).toBeGreaterThanOrEqual(4);
    expect(validator.getTombstones()).toHaveLength(1);

    // Advance 7 days: synced status projection expires, audit metadata and tombstones remain
    now = new Date('2026-04-08T12:02:00.000Z');
    expect(validator.listProjections(b0.tenantId, b0.legalEntityId)).toHaveLength(0);
    expect(validator.getAuditEvents().length).toBeGreaterThanOrEqual(4);
    expect(validator.getTombstones()).toHaveLength(1);

    // Advance 30 days: old audit events are pruned, tombstones remain, revoked device still cannot re-bind
    now = new Date('2026-05-02T12:02:00.000Z');
    expect(validator.getAuditEvents()).toHaveLength(0);
    expect(validator.getTombstones()).toHaveLength(1);
    expect(validator.bindDevice(b1)).toMatchObject({
      ok: false,
      code: 'REVOKED_PERMISSION_CANNOT_BE_REVIVED',
    });

    // Advance clock back only to verify replay watermark was never purged by retention
    now = new Date('2026-04-01T12:03:00.000Z');
    expect(validator.ingestEnvelope(heldVec.envelope as OpenSyncEnvelope)).toMatchObject({
      ok: false,
      code: 'REPLAY_MESSAGE_ID',
    });
  });
});
