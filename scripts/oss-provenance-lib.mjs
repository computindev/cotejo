import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PROVENANCE_SCHEMA_VERSION = 'cotejo.provenance.v1';
export const REVOCATIONS_SCHEMA_VERSION = 'cotejo.revocations.v1';
export const DEFAULT_REPOSITORY = 'computindev/cotejo';

/**
 * Positive content allowlist for the self-hosted OSS server distribution (`dist-server/`).
 * Any file outside these patterns — including `.map`, `.env*`, `.pem`, `.key`, `.p12`,
 * test files, local user paths, or raw provider dumps — fails closed.
 */
export const DISTRIBUTION_ALLOWLIST_PATTERNS = Object.freeze([
  /^package\.json$/,
  /^(?:packages|apps)\/[a-z0-9-]+\/package\.json$/,
  /^(?:packages|apps)\/[a-z0-9-]+\/src\/(?:[a-zA-Z0-9._-]+\/)*[a-zA-Z0-9._-]+\.js$/,
  /^packages\/db\/sql\/(?:\d{3}|\d{14})_[a-z0-9_]+\.sql$/,
  /^apps\/web\/dist\/index\.html$/,
  /^apps\/web\/dist\/assets\/[a-zA-Z0-9._-]+\.(?:js|css|svg|png|woff2?)$/,
]);

const FORBIDDEN_PATH_PATTERNS = Object.freeze([
  /\.map$/i,
  /\.test\.[a-z0-9]+$/i,
  /\.spec\.[a-z0-9]+$/i,
  /(?:^|\/)\.env(?:\.|$)/i,
  /\.(?:pem|key|p12|pfx|jks|sqlite|db)$/i,
  /(?:^|\/)\.git(?:\/|$)/,
  /(?:^|\/)\.DS_Store$/,
]);

const FORBIDDEN_CONTENT_PATTERNS = Object.freeze([
  { code: 'PRIVATE_KEY_MATERIAL', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { code: 'LOCAL_USER_PATH', re: /(?:\/home\/[a-zA-Z0-9._-]+\/|\/Users\/[a-zA-Z0-9._-]+\/|C:\\Users\\[a-zA-Z0-9._-]+\\)/ },
  { code: 'RAW_PROVIDER_SESSION_COOKIE', re: /\b(?:JSESSIONID|NET_SESSION_ID)=[A-Za-z0-9._-]{8,}/ },
]);

export function sha256Bytes(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function sha256Text(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function hashPackageTree(rootDir, memo) {
  if (memo.has(rootDir)) return memo.get(rootDir);
  const entries = [];
  let totalBytes = 0;

  const visit = (dir) => {
    const items = fs.readdirSync(dir, { withFileTypes: true });
    items.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const item of items) {
      if (item.name === 'node_modules') continue;
      const full = path.join(dir, item.name);
      const rel = path.relative(rootDir, full).split(path.sep).join('/');
      if (item.isDirectory()) {
        visit(full);
      } else if (item.isFile()) {
        const buf = fs.readFileSync(full);
        totalBytes += buf.length;
        entries.push(`${sha256Bytes(buf)}  ${rel}\n`);
      }
    }
  };
  visit(rootDir);
  const result = { sha256: sha256Text(entries.join('')), bytes: totalBytes };
  memo.set(rootDir, result);
  return result;
}

function inspectNodeModulesDir(nmDir, distDir, allowedRoot, violations, runtimeDeps, depHashMemo) {
  const topEntries = fs.readdirSync(nmDir, { withFileTypes: true });
  topEntries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const inspectDepEntry = (entryPath) => {
    const relLink = path.relative(distDir, entryPath).split(path.sep).join('/');
    let realTarget;
    try {
      realTarget = fs.realpathSync(entryPath);
    } catch {
      violations.push({
        code: 'BROKEN_DEPENDENCY_LINK',
        path: relLink,
        detail: 'Runtime dependency link target does not exist',
      });
      return;
    }
    const relFromAllowed = path.relative(allowedRoot, realTarget);
    if (relFromAllowed.startsWith('..') || path.isAbsolute(relFromAllowed)) {
      violations.push({
        code: 'ESCAPING_DEPENDENCY_LINK',
        path: relLink,
        detail: 'Runtime dependency target escapes allowed workspace root',
      });
      return;
    }
    const stat = fs.statSync(realTarget);
    if (!stat.isDirectory()) {
      violations.push({
        code: 'INVALID_DEPENDENCY_ENTRY',
        path: relLink,
        detail: 'Runtime dependency target is not a directory',
      });
      return;
    }
    const hashed = hashPackageTree(realTarget, depHashMemo);
    runtimeDeps.push({
      path: relLink,
      sha256: hashed.sha256,
      bytes: hashed.bytes,
    });
  };

  for (const entry of topEntries) {
    const full = path.join(nmDir, entry.name);
    if (entry.name.startsWith('@') && entry.isDirectory() && !entry.isSymbolicLink()) {
      const scoped = fs.readdirSync(full, { withFileTypes: true });
      scoped.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const child of scoped) {
        inspectDepEntry(path.join(full, child.name));
      }
    } else {
      inspectDepEntry(full);
    }
  }
}

/**
 * Inspects a built distribution directory against the positive path allowlist and
 * forbidden-content scanners, verifying runtime dependency links/payloads and
 * computing deterministic SHA-256 digests for all files and runtime dependencies.
 */
export function inspectDistributionDir(distDir, options = {}) {
  const violations = [];
  const files = [];
  const runtimeDeps = [];
  const depHashMemo = new Map();
  const allowedRoot = fs.existsSync(options.allowedRoot ?? path.resolve(distDir, '..'))
    ? fs.realpathSync(options.allowedRoot ?? path.resolve(distDir, '..'))
    : path.resolve(distDir, '..');

  if (!fs.existsSync(distDir)) {
    return {
      ok: false,
      violations: [{ code: 'MISSING_DIST_DIR', path: distDir, detail: 'Distribution directory does not exist' }],
      files: [],
      runtimeDeps: [],
      checksumsText: '',
      runtimeDepsText: '',
      bundleSha256: null,
    };
  }

  const walk = (currentDir) => {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const relPath = path.relative(distDir, fullPath).split(path.sep).join('/');

      // Inspect production dependency links & hashed payloads under `(packages|apps)/<pkg>/node_modules`.
      if (entry.isDirectory() && /^(?:packages|apps)\/[a-z0-9-]+\/node_modules$/.test(relPath)) {
        inspectNodeModulesDir(fullPath, distDir, allowedRoot, violations, runtimeDeps, depHashMemo);
        continue;
      }
      if (entry.isSymbolicLink()) {
        violations.push({
          code: 'FORBIDDEN_SYMLINK',
          path: relPath,
          detail: 'Unexpected symbolic link inside release distribution',
        });
        continue;
      }
      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }
      if (!entry.isFile()) {
        violations.push({
          code: 'UNSUPPORTED_ENTRY',
          path: relPath,
          detail: 'Non-regular file entry inside release distribution',
        });
        continue;
      }

      if (FORBIDDEN_PATH_PATTERNS.some((re) => re.test(relPath))) {
        violations.push({
          code: 'FORBIDDEN_ARTIFACT_CONTENT',
          path: relPath,
          detail: 'Path matches forbidden release pattern (source map, secret, env, or test file)',
        });
        continue;
      }

      if (!DISTRIBUTION_ALLOWLIST_PATTERNS.some((re) => re.test(relPath))) {
        violations.push({
          code: 'UNLISTED_ARTIFACT_PATH',
          path: relPath,
          detail: 'File path is not in DISTRIBUTION_ALLOWLIST_PATTERNS',
        });
        continue;
      }

      const raw = fs.readFileSync(fullPath);
      const text = raw.toString('utf8');
      for (const rule of FORBIDDEN_CONTENT_PATTERNS) {
        if (rule.re.test(text)) {
          violations.push({
            code: 'FORBIDDEN_ARTIFACT_CONTENT',
            path: relPath,
            detail: `Content matched forbidden pattern: ${rule.code}`,
          });
        }
      }

      files.push({
        path: relPath,
        sha256: sha256Bytes(raw),
        bytes: raw.length,
      });
    }
  };

  walk(distDir);
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  runtimeDeps.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  // `checksums.sha256` contains ONLY real disk files under `distDir` so standard
  // `(cd dist-server && sha256sum -c ../dist-release/checksums.sha256)` succeeds cleanly.
  // Runtime dependency tree digests travel in `runtime-deps.sha256` and are bound into `bundleSha256`.
  const checksumsText = files.map((f) => `${f.sha256}  ${f.path}\n`).join('');
  const runtimeDepsText = runtimeDeps.map((d) => `${d.sha256}  ${d.path}\n`).join('');
  const bundleSha256 = sha256Text(`${checksumsText}${runtimeDepsText}`);

  return {
    ok: violations.length === 0 && files.length > 0,
    violations,
    files,
    runtimeDeps,
    checksumsText,
    runtimeDepsText,
    bundleSha256,
  };
}

/**
 * Generates a deterministic CycloneDX 1.5 SBOM from `pnpm-lock.yaml` (pinned versions)
 * and root `package.json`, linked to the exact `commitSha`. Zero external dependencies.
 */
export function generateCycloneDxSbom({ repoRoot, version, commitSha }) {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const lockfilePath = path.join(repoRoot, 'pnpm-lock.yaml');
  const lockfileText = fs.readFileSync(lockfilePath, 'utf8');
  const lockfileSha256 = sha256Text(lockfileText);

  const componentMap = new Map();
  let inPackagesSection = false;
  for (const line of lockfileText.split(/\r?\n/)) {
    if (/^packages:\s*$/.test(line)) {
      inPackagesSection = true;
      continue;
    }
    if (inPackagesSection && /^[a-zA-Z0-9_-]+:/.test(line)) {
      inPackagesSection = false;
      continue;
    }
    if (!inPackagesSection) continue;
    // Matches top-level keys under `packages:`, e.g. `  zod@3.25.76:` or `  '@hono/node-server@1.14.1':`
    const match = /^\s{2}['"]?((?:@[^/@'"\s]+\/)?[^@'"\s]+)@([0-9][^'"\s:(]*)['"]?:/.exec(line);
    if (match) {
      const [, name, compVersion] = match;
      const key = `${name}@${compVersion}`;
      if (!componentMap.has(key)) {
        const purlName = name.startsWith('@')
          ? `%40${name.slice(1)}`
          : name;
        componentMap.set(key, {
          type: 'library',
          name,
          version: compVersion,
          purl: `pkg:npm/${purlName}@${compVersion}`,
        });
      }
    }
  }

  const components = [...componentMap.values()].sort((a, b) =>
    `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`),
  );

  const sbom = {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    version: 1,
    metadata: {
      component: {
        type: 'application',
        name: pkg.name ?? 'cotejo-monorepo',
        version,
        properties: [
          { name: 'cotejo:commitSha', value: commitSha },
          { name: 'cotejo:lockfileSha256', value: lockfileSha256 },
        ],
      },
    },
    components,
  };

  return {
    sbom,
    sbomJson: `${JSON.stringify(sbom, null, 2)}\n`,
    lockfileSha256,
  };
}

export function signCanonicalText(text, privateKeyPem) {
  return crypto.sign(null, Buffer.from(text, 'utf8'), privateKeyPem).toString('base64');
}

export function verifyCanonicalSignature(text, signatureBase64, publicKeyPem) {
  try {
    return crypto.verify(
      null,
      Buffer.from(text, 'utf8'),
      publicKeyPem,
      Buffer.from(signatureBase64.trim(), 'base64'),
    );
  } catch {
    return false;
  }
}

export function writeSignedRevocations({
  outDir,
  revokedVersions = [],
  revokedBundleDigests = [],
  keyId,
  privateKeyPem,
  updatedAt,
}) {
  fs.mkdirSync(outDir, { recursive: true });
  const payload = {
    schemaVersion: REVOCATIONS_SCHEMA_VERSION,
    keyId,
    updatedAt,
    revokedVersions: [...revokedVersions].sort(),
    revokedBundleDigests: [...revokedBundleDigests].sort(),
  };
  const json = `${JSON.stringify(payload, null, 2)}\n`;
  const sig = `${signCanonicalText(json, privateKeyPem)}\n`;
  fs.writeFileSync(path.join(outDir, 'revocations.json'), json, 'utf8');
  fs.writeFileSync(path.join(outDir, 'revocations.sig'), sig, 'utf8');
  return payload;
}

/**
 * Produces checksums, CycloneDX SBOM, provenance statement, and Ed25519 signature
 * for an inspected distribution directory.
 */
export function createReleaseManifests({
  distDir,
  outDir,
  repoRoot,
  version,
  commitSha,
  repository = DEFAULT_REPOSITORY,
  builderIdentity,
  keyId,
  privateKeyPem,
  builtAt,
}) {
  const inspection = inspectDistributionDir(distDir);
  if (!inspection.ok) {
    throw new Error(
      `REFUSED_TO_SIGN_INVALID_DISTRIBUTION: ${inspection.violations.map((v) => `${v.code}:${v.path}`).join(', ')}`,
    );
  }

  const { sbom, sbomJson, lockfileSha256 } = generateCycloneDxSbom({
    repoRoot,
    version,
    commitSha,
  });

  const provenance = {
    schemaVersion: PROVENANCE_SCHEMA_VERSION,
    distribution: 'self-hosted-oss',
    repository,
    builderIdentity,
    keyId,
    version,
    commitSha,
    builtAt,
    fileCount: inspection.files.length,
    runtimeDepCount: inspection.runtimeDeps.length,
    bundleSha256: inspection.bundleSha256,
    checksumsSha256: sha256Text(inspection.checksumsText),
    runtimeDepsSha256: sha256Text(inspection.runtimeDepsText),
    sbomSha256: sha256Text(sbomJson),
    lockfileSha256,
    sbomComponentCount: sbom.components.length,
  };
  const provenanceJson = `${JSON.stringify(provenance, null, 2)}\n`;

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'checksums.sha256'), inspection.checksumsText, 'utf8');
  fs.writeFileSync(path.join(outDir, 'runtime-deps.sha256'), inspection.runtimeDepsText, 'utf8');
  fs.writeFileSync(path.join(outDir, 'sbom.cdx.json'), sbomJson, 'utf8');
  fs.writeFileSync(path.join(outDir, 'provenance.json'), provenanceJson, 'utf8');

  let signed = false;
  if (privateKeyPem) {
    const provenanceSig = `${signCanonicalText(provenanceJson, privateKeyPem)}\n`;
    fs.writeFileSync(path.join(outDir, 'provenance.sig'), provenanceSig, 'utf8');
    signed = true;
  }

  return { inspection, provenance, sbom, signed };
}

export function createSignedReleaseManifests(options) {
  if (!options.privateKeyPem) {
    throw new Error('MISSING_PRIVATE_KEY_PEM: createSignedReleaseManifests requires privateKeyPem');
  }
  return createReleaseManifests(options);
}

/**
 * Independent offline verifier for an OSS release bundle.
 * Does NOT trust any Web UI; verifies content allowlist, checksums, SBOM, Ed25519 signature,
 * authorized publisher identity, and signed revocation list.
 */
export function verifyReleaseBundle({
  distDir,
  manifestDir,
  trustedPublicKeys,
  expectedRepository = DEFAULT_REPOSITORY,
  expectedBuilderIdentity,
  revocationsDir,
}) {
  const failures = [];

  // 1. Inspect actual distribution files against positive content allowlist.
  const inspection = inspectDistributionDir(distDir);
  if (!inspection.ok) {
    for (const v of inspection.violations) {
      failures.push({ code: v.code, detail: `${v.path}: ${v.detail}` });
    }
  }

  // 2. Verify required manifest files exist.
  const requiredFiles = [
    'checksums.sha256',
    'runtime-deps.sha256',
    'sbom.cdx.json',
    'provenance.json',
    'provenance.sig',
  ];
  for (const name of requiredFiles) {
    if (!fs.existsSync(path.join(manifestDir, name))) {
      failures.push({
        code: name === 'provenance.sig' ? 'MISSING_SIGNATURE' : 'MISSING_MANIFEST_FILE',
        detail: `Missing ${name}`,
      });
    }
  }
  if (failures.some((f) => f.code === 'MISSING_SIGNATURE' || f.code === 'MISSING_MANIFEST_FILE')) {
    return { ok: false, failures, provenance: null };
  }

  const checksumsText = fs.readFileSync(path.join(manifestDir, 'checksums.sha256'), 'utf8');
  const runtimeDepsText = fs.readFileSync(path.join(manifestDir, 'runtime-deps.sha256'), 'utf8');
  const sbomJson = fs.readFileSync(path.join(manifestDir, 'sbom.cdx.json'), 'utf8');
  const provenanceJson = fs.readFileSync(path.join(manifestDir, 'provenance.json'), 'utf8');
  const provenanceSig = fs.readFileSync(path.join(manifestDir, 'provenance.sig'), 'utf8');

  let provenance;
  try {
    provenance = JSON.parse(provenanceJson);
  } catch {
    failures.push({ code: 'INVALID_PROVENANCE_JSON', detail: 'Malformed provenance.json' });
    return { ok: false, failures, provenance: null };
  }

  if (provenance.schemaVersion !== PROVENANCE_SCHEMA_VERSION) {
    failures.push({ code: 'UNSUPPORTED_PROVENANCE_SCHEMA', detail: String(provenance.schemaVersion) });
  }
  if (provenance.repository !== expectedRepository) {
    failures.push({ code: 'UNTRUSTED_PUBLISHER', detail: `Unexpected repository: ${provenance.repository}` });
  }
  if (expectedBuilderIdentity && provenance.builderIdentity !== expectedBuilderIdentity) {
    failures.push({ code: 'UNTRUSTED_PUBLISHER', detail: `Unexpected builderIdentity: ${provenance.builderIdentity}` });
  }

  // 3. Verify Ed25519 signature against trusted public keys.
  const pubKey = trustedPublicKeys[provenance.keyId];
  if (!pubKey) {
    failures.push({ code: 'UNTRUSTED_PUBLISHER', detail: `Unknown signing keyId: ${provenance.keyId}` });
  } else if (!verifyCanonicalSignature(provenanceJson, provenanceSig, pubKey)) {
    failures.push({ code: 'INVALID_SIGNATURE', detail: 'Ed25519 signature verification failed for provenance.json' });
  }

  // 4. Verify checksums, runtime dependency tree digests, SBOM digest, and file-by-file disk integrity.
  if (sha256Text(checksumsText) !== provenance.checksumsSha256) {
    failures.push({ code: 'CHECKSUM_MISMATCH', detail: 'checksums.sha256 digest does not match provenance' });
  }
  if (sha256Text(runtimeDepsText) !== provenance.runtimeDepsSha256) {
    failures.push({ code: 'CHECKSUM_MISMATCH', detail: 'runtime-deps.sha256 digest does not match provenance' });
  }
  if (sha256Text(sbomJson) !== provenance.sbomSha256) {
    failures.push({ code: 'SBOM_DIGEST_MISMATCH', detail: 'sbom.cdx.json digest does not match provenance' });
  }
  if (inspection.bundleSha256 !== provenance.bundleSha256) {
    failures.push({ code: 'BUNDLE_DIGEST_MISMATCH', detail: 'Distribution files do not match signed bundleSha256' });
  }

  const verifyChecksumTable = (text, actualEntries, label) => {
    const expected = new Map();
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const match = /^([0-9a-f]{64})  (.+)$/.exec(line);
      if (!match) {
        failures.push({ code: 'CHECKSUM_MISMATCH', detail: `Malformed ${label} line: ${line}` });
        continue;
      }
      expected.set(match[2], match[1]);
    }
    const actualMap = new Map(actualEntries.map((f) => [f.path, f.sha256]));
    for (const [relPath, expectedHash] of expected) {
      const actualHash = actualMap.get(relPath);
      if (!actualHash || actualHash !== expectedHash) {
        failures.push({ code: 'CHECKSUM_MISMATCH', detail: `${label} modified or missing: ${relPath}` });
      }
    }
    for (const relPath of actualMap.keys()) {
      if (!expected.has(relPath)) {
        failures.push({ code: 'CHECKSUM_MISMATCH', detail: `Unlisted extra ${label} on disk: ${relPath}` });
      }
    }
  };

  verifyChecksumTable(checksumsText, inspection.files, 'File');
  verifyChecksumTable(runtimeDepsText, inspection.runtimeDeps, 'Runtime dependency');

  // 5. Verify signed revocation list (if provided).
  if (revocationsDir) {
    const revJsonPath = path.join(revocationsDir, 'revocations.json');
    const revSigPath = path.join(revocationsDir, 'revocations.sig');
    if (!fs.existsSync(revJsonPath) || !fs.existsSync(revSigPath)) {
      failures.push({ code: 'MISSING_REVOCATION_LIST', detail: 'Revocation list or signature missing' });
    } else {
      const revJson = fs.readFileSync(revJsonPath, 'utf8');
      const revSig = fs.readFileSync(revSigPath, 'utf8');
      let rev = null;
      try {
        rev = JSON.parse(revJson);
      } catch {
        failures.push({
          code: 'INVALID_REVOCATION_JSON',
          detail: 'revocations.json is not valid JSON',
        });
      }
      if (rev !== null) {
        if (typeof rev !== 'object' || Array.isArray(rev)) {
          failures.push({
            code: 'INVALID_REVOCATION_JSON',
            detail: 'revocations.json must be a JSON object',
          });
        } else {
          const revPubKey = trustedPublicKeys[rev.keyId];
          if (!revPubKey || !verifyCanonicalSignature(revJson, revSig, revPubKey)) {
            failures.push({
              code: 'INVALID_REVOCATION_SIGNATURE',
              detail: 'Revocation list signature invalid',
            });
          } else if (
            (rev.revokedVersions ?? []).includes(provenance.version) ||
            (rev.revokedBundleDigests ?? []).includes(provenance.bundleSha256)
          ) {
            failures.push({
              code: 'VERSION_REVOKED',
              detail: `Version ${provenance.version} is revoked`,
            });
          }
        }
      }
    }
  }

  return {
    ok: failures.length === 0,
    failures,
    provenance,
  };
}

function copyDistWithoutNodeModules(srcDir, dstDir) {
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.name === 'node_modules') continue;
    if (entry.isDirectory()) {
      copyDistWithoutNodeModules(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

/**
 * Rehearses the full installer lifecycle in an isolated local test registry:
 * 1 valid build + upgrade, 3 negative cases (tampered file, untrusted/missing provenance,
 * forbidden `.map`/`.env` leaked), revocation of v2, and recovery rollback to approved v1.
 */
export function runTestRegistryRehearsal({ sourceDistDir, repoRoot, commitSha }) {
  const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cotejo-oss-registry-'));
  try {
    const authorizedKeys = crypto.generateKeyPairSync('ed25519');
    const rogueKeys = crypto.generateKeyPairSync('ed25519');
    const trustedPublicKeys = {
      'release-key-2026': authorizedKeys.publicKey.export({ type: 'spki', format: 'pem' }),
    };
    const authorizedPrivatePem = authorizedKeys.privateKey.export({ type: 'pkcs8', format: 'pem' });
    const roguePrivatePem = rogueKeys.privateKey.export({ type: 'pkcs8', format: 'pem' });
    const builderIdentity = 'https://github.com/computindev/cotejo/.github/workflows/release-provenance.yml@refs/tags/v0.1.0-test';

    const registryDir = path.join(workRoot, 'registry');
    const revocationsDir = path.join(registryDir, 'revocations');
    writeSignedRevocations({
      outDir: revocationsDir,
      revokedVersions: [],
      revokedBundleDigests: [],
      keyId: 'release-key-2026',
      privateKeyPem: authorizedPrivatePem,
      updatedAt: '2026-12-28T00:00:00.000Z',
    });

    const publishVersion = (ver) => {
      const verDist = path.join(registryDir, ver, 'dist');
      const verManifest = path.join(registryDir, ver, 'manifest');
      copyDistWithoutNodeModules(sourceDistDir, verDist);
      // Include a real runtime dependency directory so dependency tampering is also tested.
      const synthDepDir = path.join(verDist, 'apps/server/node_modules/synthetic-runtime-dep');
      fs.mkdirSync(synthDepDir, { recursive: true });
      fs.writeFileSync(
        path.join(synthDepDir, 'package.json'),
        JSON.stringify({ name: 'synthetic-runtime-dep', version: '1.0.0' }),
        'utf8',
      );
      fs.writeFileSync(path.join(synthDepDir, 'index.js'), 'export const ok = true;\n', 'utf8');
      createSignedReleaseManifests({
        distDir: verDist,
        outDir: verManifest,
        repoRoot,
        version: ver,
        commitSha,
        builderIdentity,
        keyId: 'release-key-2026',
        privateKeyPem: authorizedPrivatePem,
        builtAt: '2026-12-28T00:00:00.000Z',
      });
      return { verDist, verManifest };
    };

    // Publish v1 and v2 into the local test registry.
    const v1 = publishVersion('0.1.0-test.1');
    const v2 = publishVersion('0.1.0-test.2');

    // Valid build + upgrade check: v1 -> v2 both verify cleanly.
    const installV1 = verifyReleaseBundle({
      distDir: v1.verDist,
      manifestDir: v1.verManifest,
      trustedPublicKeys,
      expectedBuilderIdentity: builderIdentity,
      revocationsDir,
    });
    const upgradeV2 = verifyReleaseBundle({
      distDir: v2.verDist,
      manifestDir: v2.verManifest,
      trustedPublicKeys,
      expectedBuilderIdentity: builderIdentity,
      revocationsDir,
    });

    // Negative #1: Tampered JS artifact (1-byte modification after signing).
    const tamperedDist = path.join(workRoot, 'neg-tampered-dist');
    fs.cpSync(v2.verDist, tamperedDist, { recursive: true });
    const targetJs = path.join(tamperedDist, 'apps/server/src/index.js');
    fs.appendFileSync(targetJs, '\n// tampered\n', 'utf8');
    const negTampered = verifyReleaseBundle({
      distDir: tamperedDist,
      manifestDir: v2.verManifest,
      trustedPublicKeys,
      expectedBuilderIdentity: builderIdentity,
      revocationsDir,
    });

    // Negative #1b: Tampered runtime dependency payload under node_modules.
    const tamperedDepDist = path.join(workRoot, 'neg-tampered-dep-dist');
    fs.cpSync(v2.verDist, tamperedDepDist, { recursive: true });
    fs.appendFileSync(
      path.join(tamperedDepDist, 'apps/server/node_modules/synthetic-runtime-dep/index.js'),
      '// dep-tampered\n',
      'utf8',
    );
    const negTamperedDep = verifyReleaseBundle({
      distDir: tamperedDepDist,
      manifestDir: v2.verManifest,
      trustedPublicKeys,
      expectedBuilderIdentity: builderIdentity,
      revocationsDir,
    });

    // Negative #2: Untrusted / missing provenance signature.
    const untrustedManifest = path.join(workRoot, 'neg-untrusted-manifest');
    createSignedReleaseManifests({
      distDir: v2.verDist,
      outDir: untrustedManifest,
      repoRoot,
      version: '0.1.0-test.2',
      commitSha,
      builderIdentity,
      keyId: 'rogue-key',
      privateKeyPem: roguePrivatePem,
      builtAt: '2026-12-28T00:00:00.000Z',
    });
    const negUntrusted = verifyReleaseBundle({
      distDir: v2.verDist,
      manifestDir: untrustedManifest,
      trustedPublicKeys,
      expectedBuilderIdentity: builderIdentity,
      revocationsDir,
    });
    const missingSigManifest = path.join(workRoot, 'neg-missing-sig');
    fs.cpSync(v2.verManifest, missingSigManifest, { recursive: true });
    fs.rmSync(path.join(missingSigManifest, 'provenance.sig'));
    const negMissingSig = verifyReleaseBundle({
      distDir: v2.verDist,
      manifestDir: missingSigManifest,
      trustedPublicKeys,
      expectedBuilderIdentity: builderIdentity,
      revocationsDir,
    });

    // Negative #3: Forbidden files leaked into distribution (`.map` + `.env`).
    const leakedDist = path.join(workRoot, 'neg-leaked-dist');
    fs.cpSync(v2.verDist, leakedDist, { recursive: true });
    fs.writeFileSync(path.join(leakedDist, 'apps/server/src/index.js.map'), '{"version":3}', 'utf8');
    fs.writeFileSync(path.join(leakedDist, '.env'), 'SYNTHETIC_SECRET=1\n', 'utf8');
    const negForbidden = verifyReleaseBundle({
      distDir: leakedDist,
      manifestDir: v2.verManifest,
      trustedPublicKeys,
      expectedBuilderIdentity: builderIdentity,
      revocationsDir,
    });

    // Revocation of v2 + rollback recovery to approved v1.
    writeSignedRevocations({
      outDir: revocationsDir,
      revokedVersions: ['0.1.0-test.2'],
      revokedBundleDigests: [],
      keyId: 'release-key-2026',
      privateKeyPem: authorizedPrivatePem,
      updatedAt: '2026-12-28T01:00:00.000Z',
    });
    const v2AfterRevoke = verifyReleaseBundle({
      distDir: v2.verDist,
      manifestDir: v2.verManifest,
      trustedPublicKeys,
      expectedBuilderIdentity: builderIdentity,
      revocationsDir,
    });
    const rollbackToV1 = verifyReleaseBundle({
      distDir: v1.verDist,
      manifestDir: v1.verManifest,
      trustedPublicKeys,
      expectedBuilderIdentity: builderIdentity,
      revocationsDir,
    });

    // Negative #4: Malformed revocations.json must fail closed with INVALID_REVOCATION_JSON (never throw).
    const malformedRevDir = path.join(workRoot, 'neg-malformed-revocations');
    fs.mkdirSync(malformedRevDir, { recursive: true });
    fs.writeFileSync(path.join(malformedRevDir, 'revocations.json'), '{not-valid-json', 'utf8');
    fs.writeFileSync(path.join(malformedRevDir, 'revocations.sig'), 'invalid-sig\n', 'utf8');
    const negMalformedRevocation = verifyReleaseBundle({
      distDir: v1.verDist,
      manifestDir: v1.verManifest,
      trustedPublicKeys,
      expectedBuilderIdentity: builderIdentity,
      revocationsDir: malformedRevDir,
    });

    return {
      validInstallV1: installV1,
      validUpgradeV2: upgradeV2,
      negativeTampered: negTampered,
      negativeTamperedRuntimeDep: negTamperedDep,
      negativeUntrustedSigner: negUntrusted,
      negativeMissingSignature: negMissingSig,
      negativeForbiddenFiles: negForbidden,
      negativeMalformedRevocation: negMalformedRevocation,
      revokedV2: v2AfterRevoke,
      rollbackToApprovedV1: rollbackToV1,
    };
  } finally {
    fs.rmSync(workRoot, { recursive: true, force: true });
  }
}
