#!/usr/bin/env node
/**
 * Independent Offline Open Sync v1 Contract Verifier (Issue #81).
 *
 * Auto-discovered by `pnpm verify:drills --offline` (`scripts/verify-all-drills.mjs`).
 *
 * Proves end-to-end with zero server, zero DB, zero credentials, and zero network:
 * 1. Reproducible local packaging: two clean builds produce identical file trees,
 *    `artifactSha256`, `provenance.json`, `provenance.sig`, and `.tgz` SHA-256.
 * 2. Minimal consumer inventory: ONLY the 4 consumer modules + `zod` + `node:crypto`
 *    (zero financial engine, zero remote controls, zero signer/private-key access,
 *    zero credential vault, zero approval/payment path).
 * 3. Standalone strict TypeScript typecheck in a clean temp directory with zero `node_modules`.
 * 4. Clean network-isolated consumer outside the monorepo (guarded by `egress-guard-preload.mjs`
 *    plus poisoned Node network primitives):
 *    - Verifies provenance against `oss-contract-manifest.json`, pinned origin, and publisher key.
 *    - Rejects tampered files, tampered provenance, missing signature, untrusted signer,
 *      wrong origin, manifest drift, incompatible protocol/contract versions, and revoked
 *      versions while verifying clean rollback to approved `1.0.0`.
 *    - Processes published `held` and `ready` vectors without altering a single signed byte.
 *    - Executes all 16 published vectors in deterministic sequence with declared initial state
 *      and injected clock, emitting an explicit expected-vs-observed matrix per vector.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  EXPECTED_BUNDLED_DEPENDENCIES,
  EXPECTED_EXTERNAL_BUILTINS,
  EXPECTED_LOCAL_SOURCE_INPUTS,
  buildOpenSyncContractArtifact,
  collectArtifactFiles,
  extractDeterministicTarGz,
  sha256Bytes,
  signTextEd25519,
} from './build-open-sync-contract.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');

function resolveCommitSha() {
  if (process.env.GITHUB_SHA && /^[0-9a-f]{40}$/i.test(process.env.GITHUB_SHA)) {
    return process.env.GITHUB_SHA.toLowerCase();
  }
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
}

function buildSignedRevocations({ keyId, privateKeyPem, revokedVersions = [], revokedArtifactDigests = [] }) {
  const payload = {
    schemaVersion: 'cotejo.open_sync_contract_revocations.v1',
    keyId,
    updatedAt: '2026-12-29T00:00:00.000Z',
    revokedVersions: [...revokedVersions].sort(),
    revokedArtifactDigests: [...revokedArtifactDigests].sort(),
  };
  const revocationsJson = `${JSON.stringify(payload, null, 2)}\n`;
  const revocationsSig = `${signTextEd25519(revocationsJson, privateKeyPem)}\n`;
  return { revocationsJson, revocationsSig };
}

async function main() {
  const commitSha = resolveCommitSha();
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cotejo-open-sync-verify-'));

  try {
    // Ephemeral synthetic Ed25519 publisher & rogue keypairs (never persisted to repo).
    const publisherKeys = crypto.generateKeyPairSync('ed25519');
    const rogueKeys = crypto.generateKeyPairSync('ed25519');
    const publisherKeyId = 'cotejo-open-sync-rehearsal-key-2026';
    const publisherPrivatePem = publisherKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const publisherPublicPem = publisherKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const roguePrivatePem = rogueKeys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    // 1. Reproducibility proof: build identical v1.0.0 standalone artifact twice in separate temp dirs.
    const buildA = await buildOpenSyncContractArtifact({
      repoRoot,
      outDir: path.join(workRoot, 'build-a/pkg'),
      tarballPath: path.join(workRoot, 'build-a/cotejo-open-sync-v1-contract-1.0.0.tgz'),
      version: '1.0.0',
      commitSha,
      signingKeyId: publisherKeyId,
      privateKeyPem: publisherPrivatePem,
    });
    const buildB = await buildOpenSyncContractArtifact({
      repoRoot,
      outDir: path.join(workRoot, 'build-b/pkg'),
      tarballPath: path.join(workRoot, 'build-b/cotejo-open-sync-v1-contract-1.0.0.tgz'),
      version: '1.0.0',
      commitSha,
      signingKeyId: publisherKeyId,
      privateKeyPem: publisherPrivatePem,
    });

    assert.equal(
      buildA.artifactSha256,
      buildB.artifactSha256,
      'Non-reproducible artifactSha256 across two clean builds',
    );
    assert.equal(
      buildA.checksumsSha256,
      buildB.checksumsSha256,
      'Non-reproducible checksumsSha256 across two clean builds',
    );
    assert.equal(
      buildA.tarball.sha256,
      buildB.tarball.sha256,
      'Non-reproducible .tgz tarball SHA-256 across two clean builds',
    );
    const filesA = collectArtifactFiles(buildA.outDir, { includeMetadata: true });
    const filesB = collectArtifactFiles(buildB.outDir, { includeMetadata: true });
    assert.deepEqual(filesA, filesB, 'File-by-file content/hash mismatch between Build A and Build B');

    // Confirm standard POSIX `tar -tzf` reads our deterministic ustar archive cleanly.
    const tarList = spawnSync('tar', ['-tzf', buildA.tarball.tarballPath], { encoding: 'utf8' });
    assert.equal(tarList.status, 0, `POSIX tar failed to list deterministic archive: ${tarList.stderr}`);

    // Build additional local versions for upgrade, revocation/rollback, and incompatibility checks.
    const buildV101 = await buildOpenSyncContractArtifact({
      repoRoot,
      outDir: path.join(workRoot, 'build-v101/pkg'),
      tarballPath: path.join(workRoot, 'build-v101/cotejo-open-sync-v1-contract-1.0.1.tgz'),
      version: '1.0.1',
      commitSha,
      signingKeyId: publisherKeyId,
      privateKeyPem: publisherPrivatePem,
    });
    const buildV200 = await buildOpenSyncContractArtifact({
      repoRoot,
      outDir: path.join(workRoot, 'build-v200/pkg'),
      tarballPath: path.join(workRoot, 'build-v200/cotejo-open-sync-v1-contract-2.0.0.tgz'),
      version: '2.0.0',
      commitSha,
      signingKeyId: publisherKeyId,
      privateKeyPem: publisherPrivatePem,
    });
    const buildProtoV2 = await buildOpenSyncContractArtifact({
      repoRoot,
      outDir: path.join(workRoot, 'build-protov2/pkg'),
      tarballPath: path.join(workRoot, 'build-protov2/cotejo-open-sync-v1-contract-proto-v2.tgz'),
      version: '1.0.0',
      commitSha,
      signingKeyId: publisherKeyId,
      privateKeyPem: publisherPrivatePem,
      protocolVersionOverride: 'cotejo.open_sync.v2',
    });
    const buildRogue = await buildOpenSyncContractArtifact({
      repoRoot,
      outDir: path.join(workRoot, 'build-rogue/pkg'),
      tarballPath: path.join(workRoot, 'build-rogue/cotejo-open-sync-v1-contract-rogue.tgz'),
      version: '1.0.0',
      commitSha,
      signingKeyId: 'rogue-untrusted-key',
      privateKeyPem: roguePrivatePem,
    });

    // 2. Extract into a completely clean standalone consumer directory OUTSIDE the monorepo.
    const consumerRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cotejo-open-sync-consumer-'));
    try {
      const pkgV1Dir = path.join(consumerRoot, 'pkg-v1.0.0');
      const pkgV101Dir = path.join(consumerRoot, 'pkg-v1.0.1');
      const pkgV200Dir = path.join(consumerRoot, 'pkg-v2.0.0');
      const pkgProtoV2Dir = path.join(consumerRoot, 'pkg-proto-v2');
      const pkgRogueDir = path.join(consumerRoot, 'pkg-rogue');

      extractDeterministicTarGz(buildA.tarball.tarballPath, pkgV1Dir);
      extractDeterministicTarGz(buildV101.tarball.tarballPath, pkgV101Dir);
      extractDeterministicTarGz(buildV200.tarball.tarballPath, pkgV200Dir);
      extractDeterministicTarGz(buildProtoV2.tarball.tarballPath, pkgProtoV2Dir);
      extractDeterministicTarGz(buildRogue.tarball.tarballPath, pkgRogueDir);

      // Verify POSIX `sha256sum -c checksums.sha256` inside the extracted standalone artifact.
      const shaCheck = spawnSync('sha256sum', ['-c', 'checksums.sha256'], {
        cwd: pkgV1Dir,
        encoding: 'utf8',
      });
      assert.equal(shaCheck.status, 0, `sha256sum -c failed: ${shaCheck.stderr || shaCheck.stdout}`);

      // Verify zero byte drift between source repo vectors and extracted standalone vectors.
      const repoVectorsDir = path.join(repoRoot, 'docs/vectors/open-sync-v1');
      for (const name of fs.readdirSync(repoVectorsDir)) {
        if (!name.endsWith('.synthetic.json') && name !== 'sequence.json') continue;
        const repoSha = sha256Bytes(fs.readFileSync(path.join(repoVectorsDir, name)));
        const pkgSha = sha256Bytes(fs.readFileSync(path.join(pkgV1Dir, 'vectors', name)));
        assert.equal(pkgSha, repoSha, `Signed vector bytes differed after packaging: ${name}`);
      }

      // 3. Verify strict standalone TypeScript types compile with ZERO node_modules outside monorepo.
      const tsProbePath = path.join(consumerRoot, 'consumer-typecheck.ts');
      fs.writeFileSync(
        tsProbePath,
        [
          `import type {`,
          `  ConformanceTrustBindingsFile,`,
          `  ConformanceVectorFile,`,
          `  OpenSyncContractPin,`,
          `  OpenSyncEnvelope,`,
          `  OpenSyncStatus,`,
          `} from './pkg-v1.0.0/types/open-sync/standalone.js';`,
          `import {`,
          `  OPEN_SYNC_CONSUMER_CAPABILITIES,`,
          `  OPEN_SYNC_PROTOCOL_VERSION,`,
          `  OpenSyncEnvelopeSchema,`,
          `  createOpenSyncConsumerValidator,`,
          `  runOpenSyncConformanceSuite,`,
          `  verifyOpenSyncContractProvenance,`,
          `} from './pkg-v1.0.0/types/open-sync/standalone.js';`,
          ``,
          `export function checkTypes(`,
          `  trust: ConformanceTrustBindingsFile,`,
          `  vec: ConformanceVectorFile,`,
          `  pin: OpenSyncContractPin,`,
          `): { version: typeof OPEN_SYNC_PROTOCOL_VERSION; verifyOnly: true } {`,
          `  const validator = createOpenSyncConsumerValidator({ clock: () => new Date('2026-04-01T12:02:00.000Z') });`,
          `  const parsed = OpenSyncEnvelopeSchema.safeParse({});`,
          `  if (parsed.success) {`,
          `    const env: OpenSyncEnvelope = parsed.data;`,
          `    const st: OpenSyncStatus = env.payload;`,
          `    void st.state;`,
          `    validator.ingestEnvelope(env);`,
          `  }`,
          `  void runOpenSyncConformanceSuite(trust, [{ file: 'v.json', vector: vec }]);`,
          `  void verifyOpenSyncContractProvenance({`,
          `    provenanceJson: '{}',`,
          `    checksumsText: '',`,
          `    ossContractManifestJson: '{}',`,
          `    actualFiles: [],`,
          `    pin,`,
          `  });`,
          `  return {`,
          `    version: OPEN_SYNC_PROTOCOL_VERSION,`,
          `    verifyOnly: OPEN_SYNC_CONSUMER_CAPABILITIES.verifyOnly,`,
          `  };`,
          `}`,
          ``,
        ].join('\n'),
        'utf8',
      );
      const tsConfigPath = path.join(consumerRoot, 'tsconfig.json');
      fs.writeFileSync(
        tsConfigPath,
        JSON.stringify(
          {
            compilerOptions: {
              noEmit: true,
              strict: true,
              noUncheckedIndexedAccess: true,
              exactOptionalPropertyTypes: true,
              target: 'ES2023',
              module: 'NodeNext',
              moduleResolution: 'NodeNext',
              lib: ['ES2023'],
              types: [],
            },
            files: ['consumer-typecheck.ts'],
          },
          null,
          2,
        ),
        'utf8',
      );
      const tscBin = path.join(repoRoot, 'node_modules/typescript/bin/tsc');
      const tsCheck = spawnSync(
        process.execPath,
        [tscBin, '-p', tsConfigPath],
        { cwd: consumerRoot, encoding: 'utf8' },
      );
      assert.equal(
        tsCheck.status,
        0,
        `Standalone TypeScript typecheck failed outside monorepo:\n${tsCheck.stdout}\n${tsCheck.stderr}`,
      );

      // 4. Write clean standalone consumer script (ZERO monorepo imports!) & run network-isolated.
      const revocationsEmpty = buildSignedRevocations({
        keyId: publisherKeyId,
        privateKeyPem: publisherPrivatePem,
        revokedVersions: [],
      });
      const revocationsV101Revoked = buildSignedRevocations({
        keyId: publisherKeyId,
        privateKeyPem: publisherPrivatePem,
        revokedVersions: ['1.0.1'],
      });
      const consumerConfig = {
        commitSha,
        publisherKeyId,
        publisherPublicPem,
        revocationsEmpty,
        revocationsV101Revoked,
        dirs: {
          v1: pkgV1Dir,
          v101: pkgV101Dir,
          v200: pkgV200Dir,
          protoV2: pkgProtoV2Dir,
          rogue: pkgRogueDir,
        },
      };
      const configPath = path.join(consumerRoot, 'consumer-config.json');
      fs.writeFileSync(configPath, JSON.stringify(consumerConfig, null, 2), 'utf8');

      const consumerScriptPath = path.join(consumerRoot, 'run-standalone-consumer.mjs');
      fs.writeFileSync(
        consumerScriptPath,
        `import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';

// Poison all network primitives to guarantee 0 network calls.
let networkAttempts = 0;
const blockNet = (api) => () => {
  networkAttempts += 1;
  throw new Error('FORBIDDEN_NETWORK_CALL:' + api);
};
globalThis.fetch = blockNet('fetch');
http.request = blockNet('http.request');
http.get = blockNet('http.get');
https.request = blockNet('https.request');
https.get = blockNet('https.get');
net.connect = blockNet('net.connect');
net.createConnection = blockNet('net.createConnection');
tls.connect = blockNet('tls.connect');
dns.lookup = blockNet('dns.lookup');
dns.resolve = blockNet('dns.resolve');
dns.promises.lookup = blockNet('dns.promises.lookup');
dns.promises.resolve = blockNet('dns.promises.resolve');

const cfg = JSON.parse(fs.readFileSync('./consumer-config.json', 'utf8'));
const contract = await import('./pkg-v1.0.0/dist/index.js');

const META = new Set(['checksums.sha256', 'provenance.json', 'provenance.sig']);
function collectDirFiles(rootDir) {
  const out = [];
  const walk = (d) => {
    const entries = fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      const full = path.join(d, e.name);
      const rel = path.relative(rootDir, full).split(path.sep).join('/');
      if (e.isDirectory()) {
        walk(full);
      } else if (e.isFile() && !META.has(rel)) {
        const raw = fs.readFileSync(full);
        out.push({
          path: rel,
          sha256: crypto.createHash('sha256').update(raw).digest('hex'),
          bytes: raw.length,
        });
      }
    }
  };
  walk(rootDir);
  return out;
}

function readBundleInputs(dir) {
  const sigPath = path.join(dir, 'provenance.sig');
  return {
    provenanceJson: fs.readFileSync(path.join(dir, 'provenance.json'), 'utf8'),
    provenanceSig: fs.existsSync(sigPath) ? fs.readFileSync(sigPath, 'utf8') : null,
    checksumsText: fs.readFileSync(path.join(dir, 'checksums.sha256'), 'utf8'),
    ossContractManifestJson: fs.readFileSync(path.join(dir, 'manifest/oss-contract-manifest.json'), 'utf8'),
    actualFiles: collectDirFiles(dir),
  };
}

const pin = {
  expectedRepository: 'computindev/cotejo',
  expectedPackageName: '@cotejo/open-sync-v1-contract',
  expectedProtocolVersion: 'cotejo.open_sync.v1',
  expectedDisclosureVersion: 'cotejo.open_sync_disclosure.v1',
  supportedContractMajorVersion: 1,
  expectedCommitSha: cfg.commitSha,
  expectedBuilder: 'scripts/build-open-sync-contract.mjs',
  trustedPublisherPublicKeys: {
    [cfg.publisherKeyId]: cfg.publisherPublicPem,
  },
  requireSignedProvenance: true,
};

// A. Consumer capability boundaries
assert.deepEqual(contract.OPEN_SYNC_CONSUMER_CAPABILITIES, {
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

// B. Valid v1.0.0 & valid v1.0.1 upgrade provenance verification
const validV1 = contract.verifyOpenSyncContractProvenance({
  ...readBundleInputs(cfg.dirs.v1),
  pin,
  revocations: cfg.revocationsEmpty,
});
assert.equal(validV1.ok, true, 'Valid v1.0.0 failed provenance verification: ' + JSON.stringify(validV1.failures));

const validV101 = contract.verifyOpenSyncContractProvenance({
  ...readBundleInputs(cfg.dirs.v101),
  pin,
  revocations: cfg.revocationsEmpty,
});
assert.equal(validV101.ok, true, 'Valid v1.0.1 upgrade failed provenance verification: ' + JSON.stringify(validV101.failures));

// Verify non-default build version (1.0.1) runtime & .d.ts metadata match requested version
const contractV101 = await import('./pkg-v1.0.1/dist/index.js');
assert.equal(contractV101.OPEN_SYNC_CONTRACT_PACKAGE_VERSION, '1.0.1');
assert.equal(contractV101.OPEN_SYNC_CONSUMER_CAPABILITIES.packageVersion, '1.0.1');
const v101Dts = fs.readFileSync(path.join(cfg.dirs.v101, 'types/open-sync/consumer-types.d.ts'), 'utf8');
assert.ok(v101Dts.includes('OPEN_SYNC_CONTRACT_PACKAGE_VERSION = "1.0.1";'));
assert.ok(v101Dts.includes('readonly packageVersion: "1.0.1";'));

// C. Negative provenance & version incompatibility checks (fail closed)
// C1. Tampered artifact file
const tamperedFileInputs = readBundleInputs(cfg.dirs.v1);
tamperedFileInputs.actualFiles = tamperedFileInputs.actualFiles.map((f) =>
  f.path === 'dist/index.js' ? { ...f, sha256: '0'.repeat(64) } : f,
);
const negTamperedFile = contract.verifyOpenSyncContractProvenance({ ...tamperedFileInputs, pin });
assert.equal(negTamperedFile.ok, false);
assert.ok(negTamperedFile.failures.some((f) => f.code === 'FILE_CHECKSUM_MISMATCH'));
assert.ok(negTamperedFile.failures.some((f) => f.code === 'ARTIFACT_DIGEST_MISMATCH'));

// C2. Tampered provenance.json (breaks Ed25519 signature)
const tamperedProvInputs = readBundleInputs(cfg.dirs.v1);
tamperedProvInputs.provenanceJson = tamperedProvInputs.provenanceJson.replace('"1.0.0"', '"1.0.9"');
const negTamperedProv = contract.verifyOpenSyncContractProvenance({ ...tamperedProvInputs, pin });
assert.equal(negTamperedProv.ok, false);
assert.ok(negTamperedProv.failures.some((f) => f.code === 'INVALID_PROVENANCE_SIGNATURE'));

// C3. Missing signature
const missingSigInputs = readBundleInputs(cfg.dirs.v1);
missingSigInputs.provenanceSig = null;
const negMissingSig = contract.verifyOpenSyncContractProvenance({ ...missingSigInputs, pin });
assert.equal(negMissingSig.ok, false);
assert.ok(negMissingSig.failures.some((f) => f.code === 'MISSING_PROVENANCE_SIGNATURE'));

// C4. Untrusted publisher key
const negUntrustedKey = contract.verifyOpenSyncContractProvenance({
  ...readBundleInputs(cfg.dirs.rogue),
  pin,
});
assert.equal(negUntrustedKey.ok, false);
assert.ok(negUntrustedKey.failures.some((f) => f.code === 'UNTRUSTED_PUBLISHER_KEY'));

// C5. Unpinned / wrong repository origin
const negWrongOrigin = contract.verifyOpenSyncContractProvenance({
  ...readBundleInputs(cfg.dirs.v1),
  pin: { ...pin, expectedRepository: 'untrusted-fork/cotejo' },
});
assert.equal(negWrongOrigin.ok, false);
assert.ok(negWrongOrigin.failures.some((f) => f.code === 'ORIGIN_MISMATCH'));

// C6. Tampered oss-contract-manifest.json
const tamperedManifestInputs = readBundleInputs(cfg.dirs.v1);
tamperedManifestInputs.ossContractManifestJson = tamperedManifestInputs.ossContractManifestJson.replace(
  '"maxMessageBytes": 4096',
  '"maxMessageBytes": 8192',
);
const negTamperedManifest = contract.verifyOpenSyncContractProvenance({ ...tamperedManifestInputs, pin });
assert.equal(negTamperedManifest.ok, false);
assert.ok(negTamperedManifest.failures.some((f) => f.code === 'MANIFEST_DIGEST_MISMATCH'));
assert.ok(negTamperedManifest.failures.some((f) => f.code === 'CONTRACT_DESCRIPTOR_MISMATCH'));

// C7. Incompatible protocol version (cotejo.open_sync.v2)
const negProtoV2 = contract.verifyOpenSyncContractProvenance({
  ...readBundleInputs(cfg.dirs.protoV2),
  pin,
});
assert.equal(negProtoV2.ok, false);
assert.ok(negProtoV2.failures.some((f) => f.code === 'INCOMPATIBLE_PROTOCOL_VERSION'));

// C8. Incompatible contract major version (2.0.0)
const negContractV2 = contract.verifyOpenSyncContractProvenance({
  ...readBundleInputs(cfg.dirs.v200),
  pin,
});
assert.equal(negContractV2.ok, false);
assert.ok(negContractV2.failures.some((f) => f.code === 'INCOMPATIBLE_CONTRACT_VERSION'));

// C9. Revoked v1.0.1 rejected while rollback to approved v1.0.0 passes
const revokedV101 = contract.verifyOpenSyncContractProvenance({
  ...readBundleInputs(cfg.dirs.v101),
  pin,
  revocations: cfg.revocationsV101Revoked,
});
assert.equal(revokedV101.ok, false);
assert.ok(revokedV101.failures.some((f) => f.code === 'ARTIFACT_VERSION_REVOKED'));

const rollbackV100 = contract.verifyOpenSyncContractProvenance({
  ...readBundleInputs(cfg.dirs.v1),
  pin,
  revocations: cfg.revocationsV101Revoked,
});
assert.equal(rollbackV100.ok, true, 'Rollback to approved v1.0.0 unexpectedly failed');

// C10. Null / non-object revocations JSON fails closed
const negNullRevocations = contract.verifyOpenSyncContractProvenance({
  ...readBundleInputs(cfg.dirs.v1),
  pin,
  revocations: { revocationsJson: 'null', revocationsSig: 'invalid' },
});
assert.equal(negNullRevocations.ok, false);
assert.ok(negNullRevocations.failures.some((f) => f.code === 'INVALID_REVOCATIONS_JSON'));

// D. Execute ALL published vectors in deterministic sequence with declared initial state & injected clock
const vectorsDir = path.join(cfg.dirs.v1, 'vectors');
const sequence = contract.OpenSyncVectorSequenceManifestSchema.parse(
  JSON.parse(fs.readFileSync(path.join(vectorsDir, 'sequence.json'), 'utf8')),
);
const trustRawBytes = fs.readFileSync(path.join(vectorsDir, sequence.trustBindingsFile));
assert.equal(
  crypto.createHash('sha256').update(trustRawBytes).digest('hex'),
  sequence.trustBindingsSha256,
  'trust-bindings.synthetic.json SHA-256 mismatch against sequence.json',
);
const trustBindings = contract.ConformanceTrustBindingsFileSchema.parse(
  JSON.parse(trustRawBytes.toString('utf8')),
);

const orderedVectors = sequence.steps.map((step) => {
  const fileBytes = fs.readFileSync(path.join(vectorsDir, step.file));
  const actualSha = crypto.createHash('sha256').update(fileBytes).digest('hex');
  assert.equal(actualSha, step.sha256, 'Vector SHA-256 mismatch for ' + step.file);
  const parsed = contract.ConformanceVectorFileSchema.parse(JSON.parse(fileBytes.toString('utf8')));
  assert.equal(parsed.vectorId, step.vectorId);
  assert.equal(parsed.evaluatedAt, step.evaluatedAt);
  return { file: step.file, vector: parsed };
});

const suite = contract.runOpenSyncConformanceSuite(trustBindings, orderedVectors);
assert.equal(suite.allPassed, true, 'Conformance suite failed: ' + JSON.stringify(suite.matrix.filter((m) => !m.passed)));
assert.equal(suite.totalVectors, 16);

// Verify held & ready valid vectors explicitly preserved exact signed bytes and trust boundaries
const heldRow = suite.matrix.find((r) => r.vectorId === 'open-sync-v1-valid-held');
const readyRow = suite.matrix.find((r) => r.vectorId === 'open-sync-v1-valid-ready');
assert.ok(heldRow && heldRow.passed && heldRow.signedBytesUnmodified);
assert.equal(heldRow.projection.state, 'held');
assert.equal(heldRow.projection.bindingApprovalRemainsLocal, true);
assert.equal(heldRow.projection.authorizesPayment, false);
assert.equal(heldRow.projection.cloudControlGranted, false);

assert.ok(readyRow && readyRow.passed && readyRow.signedBytesUnmodified);
assert.equal(readyRow.projection.state, 'ready');
assert.equal(readyRow.projection.bindingApprovalRemainsLocal, true);
assert.equal(readyRow.projection.authorizesPayment, false);
assert.equal(readyRow.projection.cloudControlGranted, false);

// Ensure mandatory rejection categories are all covered and observed
const observedRejectCodes = new Set(
  suite.matrix.filter((r) => !r.observedAccepted).map((r) => r.observedCode),
);
for (const requiredCode of [
  'MESSAGE_EXPIRED',
  'STATUS_ALREADY_EXPIRED',
  'REPLAY_MESSAGE_ID',
  'NON_MONOTONIC_SEQUENCE',
  'STALE_REVISION_REJECTED',
  'DEVICE_REVOKED',
  'CROSS_ENTITY_DEVICE_MISMATCH',
  'DEVICE_KEY_MISMATCH',
  'UNDECLARED_FIELD_REJECTED',
  'DUPLICATE_JSON_KEY',
  'CLOUD_COMMAND_FORBIDDEN',
  'SECRET_OR_SENSITIVE_MATERIAL_REJECTED',
  'INVALID_SIGNATURE',
  'PROTOCOL_PAUSED',
]) {
  assert.ok(observedRejectCodes.has(requiredCode), 'Missing required rejection code: ' + requiredCode);
}

assert.equal(networkAttempts, 0, 'Unexpected network calls during offline consumer verification');

console.log(
  JSON.stringify(
    {
      consumerIsolated: true,
      networkAttempts,
      validProvenance: {
        v100: validV1.ok,
        v101Upgrade: validV101.ok,
        verifiedManifestSha256: validV1.verifiedManifestSha256,
        verifiedOpenSyncDigestSha256: validV1.verifiedOpenSyncDigestSha256,
        verifiedSyncStatusDigestSha256: validV1.verifiedSyncStatusDigestSha256,
      },
      negativeProvenance: {
        tamperedFile: negTamperedFile.failures.map((f) => f.code),
        tamperedProvenance: negTamperedProv.failures.map((f) => f.code),
        missingSignature: negMissingSig.failures.map((f) => f.code),
        untrustedPublisher: negUntrustedKey.failures.map((f) => f.code),
        wrongOrigin: negWrongOrigin.failures.map((f) => f.code),
        tamperedManifest: negTamperedManifest.failures.map((f) => f.code),
        incompatibleProtocolVersion: negProtoV2.failures.map((f) => f.code),
        incompatibleContractVersion: negContractV2.failures.map((f) => f.code),
      },
      revocationAndRollback: {
        revokedV101: revokedV101.failures.map((f) => f.code),
        rollbackToV100: rollbackV100.ok,
      },
      vectorSuite: {
        totalVectors: suite.totalVectors,
        passedVectors: suite.passedVectors,
        failedVectors: suite.failedVectors,
        matrix: suite.matrix.map((row, idx) => ({
          step: idx + 1,
          file: row.file,
          vectorId: row.vectorId,
          evaluatedAt: row.evaluatedAt,
          initialState: row.initialState,
          expected: { accepted: row.expectedAccepted, code: row.expectedCode },
          observed: { accepted: row.observedAccepted, code: row.observedCode },
          passed: row.passed,
          signedBytesUnmodified: row.signedBytesUnmodified,
        })),
      },
    },
    null,
    2,
  ),
);
`,
        'utf8',
      );

      const egressLogPath = path.join(consumerRoot, 'egress.log');
      const egressGuardUrl = pathToFileURL(path.join(repoRoot, 'scripts/egress-guard-preload.mjs')).href;
      const consumerRun = spawnSync(
        process.execPath,
        ['--import', egressGuardUrl, consumerScriptPath],
        {
          cwd: consumerRoot,
          env: {
            PATH: process.env.PATH ?? '/usr/bin:/bin',
            TZ: 'UTC',
            LANG: 'C.UTF-8',
            COTEJO_EGRESS_LOG_FILE: egressLogPath,
          },
          encoding: 'utf8',
          timeout: 30000,
        },
      );
      assert.equal(
        consumerRun.status,
        0,
        `Standalone offline consumer failed (status=${consumerRun.status}):\nSTDOUT:\n${consumerRun.stdout}\nSTDERR:\n${consumerRun.stderr}`,
      );
      const egressLog = fs.existsSync(egressLogPath) ? fs.readFileSync(egressLogPath, 'utf8').trim() : '';
      assert.equal(egressLog, '', `Outbound network egress attempted by standalone consumer:\n${egressLog}`);

      const consumerReport = JSON.parse(consumerRun.stdout);
      assert.equal(consumerReport.consumerIsolated, true);
      assert.equal(consumerReport.networkAttempts, 0);
      assert.equal(consumerReport.vectorSuite.passedVectors, 16);
      assert.equal(consumerReport.vectorSuite.failedVectors, 0);

      // Final structured evidence summary
      console.log(
        JSON.stringify(
          {
            verifier: 'cotejo-open-sync-v1-contract-verifier',
            ok: true,
            packageName: buildA.provenance.packageName,
            version: buildA.version,
            protocolVersion: buildA.provenance.protocolVersion,
            disclosureVersion: buildA.provenance.disclosureVersion,
            commitSha,
            reproducibility: {
              twoBuildsIdentical: true,
              buildAArtifactSha256: buildA.artifactSha256,
              buildBArtifactSha256: buildB.artifactSha256,
              buildATarballSha256: buildA.tarball.sha256,
              buildBTarballSha256: buildB.tarball.sha256,
              fileCount: buildA.provenance.fileCount,
              tarballBytes: buildA.tarball.bytes,
            },
            minimalInventory: {
              localSourceInputs: EXPECTED_LOCAL_SOURCE_INPUTS,
              externalBuiltins: EXPECTED_EXTERNAL_BUILTINS,
              bundledDependencies: EXPECTED_BUNDLED_DEPENDENCIES,
              standaloneTypecheckPassed: true,
              posixSha256sumPassed: true,
              posixTarListPassed: true,
              verifyOnly: true,
              includesFinancialEngine: false,
              includesRemoteControls: false,
              includesSignerAccess: false,
              includesCredentialVault: false,
              includesApprovalOrPaymentPath: false,
            },
            standaloneConsumer: consumerReport,
          },
          null,
          2,
        ),
      );
    } finally {
      fs.rmSync(consumerRoot, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(workRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(
    `[verify-open-sync-contract] ERROR: ${err instanceof Error ? err.stack ?? err.message : String(err)}`,
  );
  process.exit(1);
});
