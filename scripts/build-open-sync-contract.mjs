#!/usr/bin/env node
/**
 * Deterministic Local Packager for the Standalone Open Sync v1 Consumer Contract
 * (`@cotejo/open-sync-v1-contract`).
 *
 * Packages ONLY the minimal verification-only consumer surface (strict TypeScript types,
 * bundled ESM runtime validation, protocol/schema versions, verifiable provenance aligned
 * with `docs/contracts/oss-contract-manifest.json`, and unmodified synthetic vectors).
 *
 * NEVER publishes to npm or any external registry (`registryPublished: false`).
 * Produces bit-for-bit reproducible directory contents and POSIX ustar `.tgz` archives.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import zlib from 'node:zlib';
import { build } from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');

export const EXPECTED_LOCAL_SOURCE_INPUTS = Object.freeze([
  'packages/adapters/src/open-sync/consumer-conformance.ts',
  'packages/adapters/src/open-sync/consumer-crypto.ts',
  'packages/adapters/src/open-sync/consumer-provenance.ts',
  'packages/adapters/src/open-sync/consumer-schemas.ts',
  'packages/adapters/src/open-sync/consumer-types.ts',
  'packages/adapters/src/open-sync/consumer-validator.ts',
  'packages/adapters/src/open-sync/standalone.ts',
  'packages/adapters/src/shared/canonical-json.ts',
]);

export const EXPECTED_EXTERNAL_BUILTINS = Object.freeze(['node:crypto']);
export const EXPECTED_BUNDLED_DEPENDENCIES = Object.freeze(['zod']);

export const PROVENANCE_METADATA_FILES = new Set([
  'checksums.sha256',
  'provenance.json',
  'provenance.sig',
]);

const FORBIDDEN_ARTIFACT_MARKERS = Object.freeze([
  { code: 'SIGNER_ACCESS', re: /\b(?:signOpenSyncEnvelope|generateDeviceEd25519KeyPair|generateKeyPairSync|createPrivateKey|privateKeyPem)\b/ },
  { code: 'CRYPTO_SIGN_CALL', re: /\bcrypto\.sign\s*\(/ },
  { code: 'PRIVATE_KEY_PEM', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { code: 'FINANCIAL_ENGINE', re: /\b(?:evaluateCessionControl|buildPaymentBatchCsv|reconcilePayments|evaluateDuplicate|evaluateClaimWindow|calculatePaymentReadiness|sii_rpetc)\b/ },
  { code: 'CREDENTIAL_VAULT', re: /\b(?:VaultServicePort|vault-repo|credential_secrets|VAULT_PRIVATE_KEY|better-auth|SII_CLAVE_TRIBUTARIA)\b/ },
  { code: 'APPROVAL_OR_PAYMENT_PATH', re: /\b(?:exportPaymentBatch|executeTransfer|propose_decision_draft|pg_advisory_xact_lock|withTenantTx)\b|\/api\/vault|\/api\/payments/ },
  { code: 'LOCAL_USER_PATH', re: /(?:\/home\/[a-zA-Z0-9._-]+\/|\/Users\/[a-zA-Z0-9._-]+\/|C:\\Users\\[a-zA-Z0-9._-]+\\)/ },
]);

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function sha256Bytes(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function sha256Text(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

export function signTextEd25519(text, privateKeyPem) {
  return crypto.sign(null, Buffer.from(text, 'utf8'), privateKeyPem).toString('base64');
}

function resolveCommitSha(repoRoot) {
  if (process.env.GITHUB_SHA && /^[0-9a-f]{40}$/i.test(process.env.GITHUB_SHA)) {
    return process.env.GITHUB_SHA.toLowerCase();
  }
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
}

export function collectArtifactFiles(artifactDir, { includeMetadata = false } = {}) {
  const files = [];
  const walk = (dir) => {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => compareCodeUnits(a.name, b.name));
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const relPath = path.relative(artifactDir, fullPath).split(path.sep).join('/');
      if (entry.isSymbolicLink()) {
        throw new Error(`FORBIDDEN_SYMLINK_IN_ARTIFACT: ${relPath}`);
      }
      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }
      if (!entry.isFile()) {
        throw new Error(`UNSUPPORTED_ENTRY_IN_ARTIFACT: ${relPath}`);
      }
      if (!includeMetadata && PROVENANCE_METADATA_FILES.has(relPath)) {
        continue;
      }
      const raw = fs.readFileSync(fullPath);
      files.push({
        path: relPath,
        sha256: sha256Bytes(raw),
        bytes: raw.length,
      });
    }
  };
  walk(artifactDir);
  files.sort((a, b) => compareCodeUnits(a.path, b.path));
  return files;
}

function writeOctal(buf, offset, length, value) {
  const str = value.toString(8).padStart(length - 1, '0');
  if (str.length > length - 1) {
    throw new Error(`Tar octal field overflow: ${value} for width ${length}`);
  }
  buf.write(str, offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

function buildUstarHeader(entryName, sizeBytes) {
  const header = Buffer.alloc(512, 0);
  const nameBuf = Buffer.from(entryName, 'utf8');
  if (nameBuf.length <= 100) {
    nameBuf.copy(header, 0);
  } else {
    const splitIdx = entryName.lastIndexOf('/');
    if (splitIdx <= 0) {
      throw new Error(`Tar entry name too long without directory separator: ${entryName}`);
    }
    const prefix = Buffer.from(entryName.slice(0, splitIdx), 'utf8');
    const name = Buffer.from(entryName.slice(splitIdx + 1), 'utf8');
    if (prefix.length > 155 || name.length > 100) {
      throw new Error(`Tar entry path exceeds ustar limits: ${entryName}`);
    }
    name.copy(header, 0);
    prefix.copy(header, 345);
  }

  writeOctal(header, 100, 8, 0o644); // mode
  writeOctal(header, 108, 8, 0); // uid
  writeOctal(header, 116, 8, 0); // gid
  writeOctal(header, 124, 12, sizeBytes); // size
  writeOctal(header, 136, 12, 0); // mtime = 0 (reproducible)
  header.fill(0x20, 148, 156); // checksum placeholder spaces
  header[156] = 0x30; // '0' regular file
  header.write('ustar\0', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');

  let sum = 0;
  for (let i = 0; i < 512; i += 1) {
    sum += header[i];
  }
  const chkStr = sum.toString(8).padStart(6, '0');
  header.write(chkStr, 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

/**
 * Builds a bit-for-bit reproducible POSIX ustar `.tar.gz` archive from `sourceDir`.
 * Every entry is placed under `package/<relPath>` with mtime=0, uid=0, gid=0, mode=0644,
 * sorted paths, and canonical gzip header (mtime=0, OS=Unix).
 */
export function createDeterministicTarGz(sourceDir, tarballPath, prefix = 'package') {
  const files = collectArtifactFiles(sourceDir, { includeMetadata: true });
  const chunks = [];
  for (const file of files) {
    const raw = fs.readFileSync(path.join(sourceDir, file.path));
    const entryName = `${prefix}/${file.path}`;
    chunks.push(buildUstarHeader(entryName, raw.length));
    chunks.push(raw);
    const rem = raw.length % 512;
    if (rem !== 0) {
      chunks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  chunks.push(Buffer.alloc(1024, 0)); // POSIX tar EOF trailer
  const tarBuf = Buffer.concat(chunks);
  const gzBuf = zlib.gzipSync(tarBuf, { level: 9 });
  // Normalize gzip mtime (bytes 4..7) to 0 and OS byte (byte 9) to 0x03 (Unix).
  gzBuf[4] = 0;
  gzBuf[5] = 0;
  gzBuf[6] = 0;
  gzBuf[7] = 0;
  gzBuf[9] = 3;

  fs.mkdirSync(path.dirname(tarballPath), { recursive: true });
  fs.writeFileSync(tarballPath, gzBuf);
  return {
    tarballPath,
    bytes: gzBuf.length,
    sha256: sha256Bytes(gzBuf),
  };
}

function readTarString(buf, start, length) {
  const slice = buf.subarray(start, start + length);
  const nul = slice.indexOf(0);
  return (nul >= 0 ? slice.subarray(0, nul) : slice).toString('utf8');
}

/**
 * Pure-Node extractor for our deterministic POSIX ustar `.tar.gz` archives with strict
 * path-traversal rejection. Strips leading `package/` prefix when `stripComponents === 1`.
 */
export function extractDeterministicTarGz(tarballPath, targetDir, { stripComponents = 1 } = {}) {
  const gzBuf = fs.readFileSync(tarballPath);
  const tarBuf = zlib.gunzipSync(gzBuf);
  fs.mkdirSync(targetDir, { recursive: true });
  const resolvedRoot = fs.realpathSync(targetDir);

  let offset = 0;
  const extracted = [];
  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const name = readTarString(header, 0, 100);
    const prefix = readTarString(header, 345, 155);
    const fullName = prefix ? `${prefix}/${name}` : name;
    const sizeOctal = readTarString(header, 124, 12).trim();
    const size = Number.parseInt(sizeOctal, 8);
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new Error(`INVALID_TAR_ENTRY_SIZE: ${fullName}`);
    }
    const typeFlag = String.fromCharCode(header[156]);
    offset += 512;
    const data = tarBuf.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;

    if (typeFlag !== '0' && typeFlag !== '\0') {
      throw new Error(`UNSUPPORTED_TAR_ENTRY_TYPE: ${typeFlag} (${fullName})`);
    }
    const parts = fullName.split('/').filter(Boolean);
    if (parts.some((p) => p === '..' || p === '.')) {
      throw new Error(`TAR_PATH_TRAVERSAL_REJECTED: ${fullName}`);
    }
    const relParts = parts.slice(stripComponents);
    if (relParts.length === 0) {
      throw new Error(`EMPTY_TAR_REL_PATH: ${fullName}`);
    }
    const relPath = relParts.join('/');
    const outPath = path.resolve(resolvedRoot, relPath);
    if (!outPath.startsWith(`${resolvedRoot}${path.sep}`)) {
      throw new Error(`TAR_ESCAPE_REJECTED: ${relPath}`);
    }
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, data);
    extracted.push(relPath);
  }
  return extracted.sort(compareCodeUnits);
}

function buildReadmeText({ packageName, version, protocolVersion, disclosureVersion }) {
  return [
    `# ${packageName} (${version})`,
    '',
    `Standalone, offline-verifiable consumer contract for Cotejo Open Sync Protocol (\`${protocolVersion}\`).`,
    '',
    '## Scope & Trust Boundaries',
    '',
    '- **Verification-only consumer surface**: strict TypeScript types (`types/`), bundled ESM runtime validation (`dist/index.js`), protocol & schema versions, verifiable provenance (`provenance.json`, `checksums.sha256`, `manifest/oss-contract-manifest.json`), and unmodified synthetic conformance vectors (`vectors/`).',
    '- **Zero server, zero DB, zero credentials, zero network**: runs completely offline on Node.js >= 22.12.',
    '- **Explicitly excluded**: financial engine, remote controls, signer/private-key access, credential vault, and any approval or payment path.',
    `- **Protocol / Disclosure versions**: \`${protocolVersion}\` / \`${disclosureVersion}\`.`,
    '',
    '## Offline Verification',
    '',
    '1. Verify file integrity with standard POSIX tools:',
    '   ```bash',
    '   sha256sum -c checksums.sha256',
    '   ```',
    '2. Import `dist/index.js` directly in Node.js >= 22.12 and verify provenance against your pinned repository (`computindev/cotejo`), publisher public key, and `manifest/oss-contract-manifest.json` using `verifyOpenSyncContractProvenance(...)`.',
    '3. Execute `vectors/sequence.json` and `vectors/*.synthetic.json` via `runOpenSyncConformanceSuite(...)` with zero network access.',
    '',
    '## Update & Rollback',
    '',
    '- **Pin by SHA-256 + version**: record `packageVersion`, `artifactSha256`, and tarball SHA-256 before promoting a new local artifact.',
    '- **Upgrade**: build/obtain the new local artifact, verify provenance, manifest alignment, version compatibility, and all conformance vectors offline before switching.',
    '- **Rollback**: keep the previous verified `.tgz` and its `artifactSha256`; re-extract the prior version, confirm it is not listed in signed `revocations.json`, and re-run `sha256sum -c checksums.sha256` + `verifyOpenSyncContractProvenance(...)`.',
    '',
  ].join('\n');
}

function scanEmittedCodeForForbiddenMarkers(outDir) {
  const violations = [];
  const checkFiles = collectArtifactFiles(outDir, { includeMetadata: false }).filter(
    (f) => f.path.endsWith('.js') || f.path.endsWith('.d.ts') || f.path === 'package.json',
  );
  for (const file of checkFiles) {
    const content = fs.readFileSync(path.join(outDir, file.path), 'utf8');
    for (const rule of FORBIDDEN_ARTIFACT_MARKERS) {
      if (rule.re.test(content)) {
        violations.push({ file: file.path, code: rule.code });
      }
    }
    if (file.path.endsWith('.d.ts')) {
      if (/\bfrom\s+['"](?:zod|@cotejo\/)/.test(content)) {
        violations.push({ file: file.path, code: 'EXTERNAL_TYPE_IMPORT_IN_DTS' });
      }
    }
  }
  return violations;
}

/**
 * Builds the standalone local Open Sync v1 consumer contract artifact into `outDir`
 * and optionally packages it as a bit-for-bit reproducible `.tgz` archive.
 */
export async function buildOpenSyncContractArtifact({
  repoRoot = DEFAULT_REPO_ROOT,
  outDir,
  version = '1.0.0',
  commitSha = resolveCommitSha(repoRoot),
  signingKeyId = null,
  privateKeyPem = null,
  tarballPath = null,
  protocolVersionOverride = null,
} = {}) {
  assert.ok(outDir, 'outDir is required');
  assert.match(commitSha, /^[0-9a-f]{40}$/, `Invalid 40-char commitSha: ${commitSha}`);

  const resolvedOutDir = path.resolve(outDir);
  fs.rmSync(resolvedOutDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(resolvedOutDir, 'dist'), { recursive: true });
  fs.mkdirSync(path.join(resolvedOutDir, 'types'), { recursive: true });
  fs.mkdirSync(path.join(resolvedOutDir, 'manifest'), { recursive: true });
  fs.mkdirSync(path.join(resolvedOutDir, 'vectors'), { recursive: true });

  // 1. Bundle standalone consumer entrypoint with esbuild (minimal graph + metafile audit).
  const bundleOutfile = path.join(resolvedOutDir, 'dist/index.js');
  const { metafile } = await build({
    entryPoints: ['packages/adapters/src/open-sync/standalone.ts'],
    absWorkingDir: repoRoot,
    outfile: bundleOutfile,
    bundle: true,
    treeShaking: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    sourcemap: false,
    legalComments: 'none',
    metafile: true,
    define: {
      __COTEJO_OPEN_SYNC_PACKAGE_VERSION__: JSON.stringify(version),
    },
  });

  const inputPaths = Object.keys(metafile.inputs).map((p) => p.split(path.sep).join('/'));
  const localSourceInputs = inputPaths
    .filter((p) => !p.includes('node_modules/'))
    .sort(compareCodeUnits);
  const bundledDependencies = [
    ...new Set(
      inputPaths
        .filter((p) => p.includes('node_modules/'))
        .map((p) => {
          const tail = p.split('node_modules/').at(-1);
          const parts = tail.split('/');
          return parts[0].startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0];
        }),
    ),
  ].sort(compareCodeUnits);
  const externalBuiltins = [
    ...new Set(
      Object.values(metafile.outputs).flatMap((o) =>
        o.imports.filter((imp) => imp.external).map((imp) => imp.path),
      ),
    ),
  ].sort(compareCodeUnits);

  assert.deepEqual(
    localSourceInputs,
    [...EXPECTED_LOCAL_SOURCE_INPUTS],
    `Unexpected local source inputs in standalone Open Sync contract bundle: ${JSON.stringify(localSourceInputs)}`,
  );
  assert.deepEqual(
    externalBuiltins,
    [...EXPECTED_EXTERNAL_BUILTINS],
    `Unexpected external Node builtins in standalone Open Sync contract bundle: ${JSON.stringify(externalBuiltins)}`,
  );
  assert.deepEqual(
    bundledDependencies,
    [...EXPECTED_BUNDLED_DEPENDENCIES],
    `Unexpected bundled third-party dependencies in standalone Open Sync contract bundle: ${JSON.stringify(bundledDependencies)}`,
  );

  // 2. Emit strict standalone TypeScript declarations (types/**/*.d.ts) with zero external type deps.
  const tscBin = path.join(repoRoot, 'node_modules/typescript/bin/tsc');
  assert.ok(fs.existsSync(tscBin), 'Workspace TypeScript compiler not found. Run `pnpm install` first.');
  const adaptersSrcDir = path.join(repoRoot, 'packages/adapters/src');
  const tmpTsConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cotejo-open-sync-dts-'));
  try {
    const tmpTsConfigPath = path.join(tmpTsConfigDir, 'tsconfig.json');
    fs.writeFileSync(
      tmpTsConfigPath,
      JSON.stringify(
        {
          compilerOptions: {
            target: 'ES2023',
            module: 'NodeNext',
            moduleResolution: 'NodeNext',
            lib: ['ES2023'],
            strict: true,
            noUncheckedIndexedAccess: true,
            exactOptionalPropertyTypes: true,
            skipLibCheck: true,
            typeRoots: [
              path.join(repoRoot, 'packages/adapters/node_modules/@types'),
              path.join(repoRoot, 'node_modules/@types'),
              path.join(repoRoot, 'node_modules/.pnpm/node_modules/@types'),
            ],
            types: ['node'],
            rootDir: adaptersSrcDir,
            outDir: path.join(resolvedOutDir, 'types'),
            declaration: true,
            emitDeclarationOnly: true,
            declarationMap: false,
            sourceMap: false,
          },
          files: EXPECTED_LOCAL_SOURCE_INPUTS.map((rel) => path.join(repoRoot, rel)),
        },
        null,
        2,
      ),
      'utf8',
    );
    try {
      execFileSync(process.execPath, [tscBin, '-p', tmpTsConfigPath], {
        cwd: repoRoot,
        encoding: 'utf8',
        stdio: 'pipe',
      });
    } catch (err) {
      throw new Error(
        `TSC_DTS_EMIT_FAILED: ${err.stdout ?? ''}\n${err.stderr ?? ''}`,
      );
    }
  } finally {
    fs.rmSync(tmpTsConfigDir, { recursive: true, force: true });
  }

  // Align emitted declaration version literal with the requested artifact build version.
  const consumerTypesDtsPath = path.join(resolvedOutDir, 'types/open-sync/consumer-types.d.ts');
  const consumerTypesDts = fs.readFileSync(consumerTypesDtsPath, 'utf8');
  const alignedDts = consumerTypesDts
    .replace(
      /export declare const OPEN_SYNC_CONTRACT_PACKAGE_VERSION:\s*string;/,
      `export declare const OPEN_SYNC_CONTRACT_PACKAGE_VERSION = ${JSON.stringify(version)};`,
    )
    .replace(
      /readonly packageVersion:\s*string;/,
      `readonly packageVersion: ${JSON.stringify(version)};`,
    );
  assert.ok(
    alignedDts.includes(`OPEN_SYNC_CONTRACT_PACKAGE_VERSION = ${JSON.stringify(version)};`) &&
      alignedDts.includes(`readonly packageVersion: ${JSON.stringify(version)};`),
    'Failed to align emitted consumer-types.d.ts packageVersion with requested build version',
  );
  fs.writeFileSync(consumerTypesDtsPath, alignedDts, 'utf8');

  // 3. Copy LICENSE, oss-contract-manifest.json, and unmodified synthetic vectors.
  fs.copyFileSync(path.join(repoRoot, 'LICENSE'), path.join(resolvedOutDir, 'LICENSE'));

  const sourceManifestPath = path.join(repoRoot, 'docs/contracts/oss-contract-manifest.json');
  const destManifestPath = path.join(resolvedOutDir, 'manifest/oss-contract-manifest.json');
  fs.copyFileSync(sourceManifestPath, destManifestPath);
  const manifestText = fs.readFileSync(destManifestPath, 'utf8');
  const manifestObj = JSON.parse(manifestText);

  const sourceVectorsDir = path.join(repoRoot, 'docs/vectors/open-sync-v1');
  const vectorFiles = fs
    .readdirSync(sourceVectorsDir, { withFileTypes: true })
    .filter(
      (entry) =>
        entry.isFile() &&
        (entry.name.endsWith('.synthetic.json') || entry.name === 'sequence.json'),
    )
    .map((entry) => entry.name)
    .sort(compareCodeUnits);

  assert.ok(vectorFiles.includes('trust-bindings.synthetic.json'), 'Missing trust-bindings.synthetic.json');
  assert.ok(vectorFiles.includes('valid-status-held.synthetic.json'), 'Missing valid-status-held.synthetic.json');
  assert.ok(vectorFiles.includes('valid-status-ready.synthetic.json'), 'Missing valid-status-ready.synthetic.json');
  assert.ok(vectorFiles.includes('sequence.json'), 'Missing vectors/sequence.json');

  for (const name of vectorFiles) {
    fs.copyFileSync(
      path.join(sourceVectorsDir, name),
      path.join(resolvedOutDir, 'vectors', name),
    );
  }

  // 4. Import the freshly built standalone bundle to read authoritative contract metadata.
  const bundleMod = await import(`${pathToFileURL(bundleOutfile).href}?t=${sha256Text(resolvedOutDir)}`);
  const packageName = bundleMod.OPEN_SYNC_CONTRACT_PACKAGE_NAME;
  const protocolVersion = protocolVersionOverride ?? bundleMod.OPEN_SYNC_PROTOCOL_VERSION;
  const disclosureVersion = bundleMod.OPEN_SYNC_DISCLOSURE_VERSION;

  const pkgJson = {
    name: packageName,
    version,
    description:
      'Standalone offline-verifiable consumer contract for Cotejo Open Sync Protocol v1 (cotejo.open_sync.v1)',
    license: 'Apache-2.0',
    private: true,
    type: 'module',
    sideEffects: false,
    engines: {
      node: '>=22.12.0',
    },
    types: './types/open-sync/standalone.d.ts',
    exports: {
      '.': {
        types: './types/open-sync/standalone.d.ts',
        import: './dist/index.js',
      },
      './manifest': './manifest/oss-contract-manifest.json',
      './vectors/sequence': './vectors/sequence.json',
      './vectors/trust-bindings': './vectors/trust-bindings.synthetic.json',
    },
    repository: {
      type: 'git',
      url: 'https://github.com/computindev/cotejo.git',
    },
  };
  fs.writeFileSync(
    path.join(resolvedOutDir, 'package.json'),
    `${JSON.stringify(pkgJson, null, 2)}\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(resolvedOutDir, 'README.md'),
    buildReadmeText({ packageName, version, protocolVersion, disclosureVersion }),
    'utf8',
  );

  // 5. Minimal-inventory & hygiene scan over emitted code + declarations.
  const scanViolations = scanEmittedCodeForForbiddenMarkers(resolvedOutDir);
  assert.deepEqual(
    scanViolations,
    [],
    `Forbidden code or leaks found in standalone Open Sync contract artifact: ${JSON.stringify(scanViolations)}`,
  );

  // 6. Generate deterministic checksums.sha256 + provenance.json (+ optional Ed25519 provenance.sig).
  const files = collectArtifactFiles(resolvedOutDir, { includeMetadata: false });
  const checksumsText = bundleMod.formatOpenSyncChecksumsTable(files);
  const checksumsSha256 = sha256Text(checksumsText);
  const artifactSha256 = bundleMod.computeOpenSyncArtifactDigest(files);

  const provenance = {
    schemaVersion: bundleMod.OPEN_SYNC_CONTRACT_PROVENANCE_SCHEMA_VERSION,
    artifactSchemaVersion: bundleMod.OPEN_SYNC_CONTRACT_ARTIFACT_SCHEMA_VERSION,
    packageName,
    packageVersion: version,
    protocolVersion,
    disclosureVersion,
    syncStatusSchemaVersion: bundleMod.OPEN_SYNC_SYNC_STATUS_SCHEMA_VERSION,
    origin: {
      repository: bundleMod.OPEN_SYNC_PINNED_REPOSITORY,
      commitSha,
      sourceEntrypoint: 'packages/adapters/src/open-sync/standalone.ts',
      builder: 'scripts/build-open-sync-contract.mjs',
      registryPublished: false,
    },
    ossContractManifest: {
      schemaVersion: manifestObj.schemaVersion,
      manifestVersion: manifestObj.manifestVersion,
      manifestSha256: manifestObj.manifestSha256,
      fileSha256: sha256Text(manifestText),
      openSyncDigestSha256: bundleMod.computeOpenSyncContractDigestSha256(),
      syncStatusDigestSha256: bundleMod.computeSyncStatusContractDigestSha256(),
      disclosureContractDigestSha256: bundleMod.OPEN_SYNC_DISCLOSURE_CONTRACT.contractDigestSha256,
    },
    minimalInventory: {
      verifyOnly: true,
      includesFinancialEngine: false,
      includesRemoteControls: false,
      includesSignerAccess: false,
      includesCredentialVault: false,
      includesApprovalOrPaymentPath: false,
      localSourceInputs,
      externalBuiltins,
      bundledDependencies,
    },
    fileCount: files.length,
    checksumsSha256,
    artifactSha256,
    files,
    signingKeyId: privateKeyPem ? (signingKeyId ?? 'cotejo-open-sync-local-key-v1') : null,
  };

  const provenanceJson = `${JSON.stringify(provenance, null, 2)}\n`;
  fs.writeFileSync(path.join(resolvedOutDir, 'checksums.sha256'), checksumsText, 'utf8');
  fs.writeFileSync(path.join(resolvedOutDir, 'provenance.json'), provenanceJson, 'utf8');

  let signed = false;
  if (privateKeyPem) {
    const provenanceSig = `${signTextEd25519(provenanceJson, privateKeyPem)}\n`;
    fs.writeFileSync(path.join(resolvedOutDir, 'provenance.sig'), provenanceSig, 'utf8');
    signed = true;
  }

  let tarball = null;
  if (tarballPath) {
    tarball = createDeterministicTarGz(resolvedOutDir, path.resolve(tarballPath));
  }

  return {
    outDir: resolvedOutDir,
    version,
    commitSha,
    artifactSha256,
    checksumsSha256,
    provenance,
    signed,
    tarball,
    minimalInventory: provenance.minimalInventory,
  };
}

function parseCliArgs(argv) {
  const opts = {
    outDir: path.join(DEFAULT_REPO_ROOT, 'dist/open-sync-v1-contract'),
    version: '1.0.0',
    commitSha: undefined,
    tarballPath: undefined,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out' && argv[i + 1]) {
      opts.outDir = path.resolve(argv[++i]);
    } else if (arg === '--version' && argv[i + 1]) {
      opts.version = argv[++i];
    } else if (arg === '--commit' && argv[i + 1]) {
      opts.commitSha = argv[++i];
    } else if (arg === '--tarball' && argv[i + 1]) {
      opts.tarballPath = path.resolve(argv[++i]);
    } else if (arg === '--no-tarball') {
      opts.tarballPath = null;
    } else {
      throw new Error(
        `Unknown argument "${arg}". Usage: node scripts/build-open-sync-contract.mjs [--out <dir>] [--version <semver>] [--commit <40-hex>] [--tarball <file.tgz>|--no-tarball]`,
      );
    }
  }
  if (opts.tarballPath === undefined) {
    opts.tarballPath = path.join(
      path.dirname(opts.outDir),
      `cotejo-open-sync-v1-contract-${opts.version}.tgz`,
    );
  }
  return opts;
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const cli = parseCliArgs(process.argv.slice(2));
  const result = await buildOpenSyncContractArtifact({
    repoRoot: DEFAULT_REPO_ROOT,
    outDir: cli.outDir,
    version: cli.version,
    commitSha: cli.commitSha,
    tarballPath: cli.tarballPath,
  });
  console.log(
    JSON.stringify(
      {
        builder: 'cotejo-open-sync-v1-contract-builder',
        packageName: result.provenance.packageName,
        version: result.version,
        protocolVersion: result.provenance.protocolVersion,
        commitSha: result.commitSha,
        fileCount: result.provenance.fileCount,
        artifactSha256: result.artifactSha256,
        tarballSha256: result.tarball?.sha256 ?? null,
        tarballBytes: result.tarball?.bytes ?? null,
        registryPublished: result.provenance.origin.registryPublished,
        minimalInventory: result.minimalInventory,
      },
      null,
      2,
    ),
  );
}
