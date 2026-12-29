#!/usr/bin/env node
/**
 * Independent OSS package content, SBOM, provenance, and test-registry verifier (Issue #6).
 * Runs in PR CI with zero publishing secrets and never publishes a real release.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  generateCycloneDxSbom,
  inspectDistributionDir,
  runTestRegistryRehearsal,
} from './oss-provenance-lib.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const distServerDir = path.join(repoRoot, 'dist-server');

function resolveCommitSha() {
  if (process.env.GITHUB_SHA && /^[0-9a-f]{40}$/i.test(process.env.GITHUB_SHA)) {
    return process.env.GITHUB_SHA.toLowerCase();
  }
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).trim();
}

const commitSha = resolveCommitSha();
const inspection = inspectDistributionDir(distServerDir);
assert.equal(
  inspection.ok,
  true,
  `Distribution content allowlist failed: ${JSON.stringify(inspection.violations)}`,
);
// Ensure checksums.sha256 contains only real disk paths compatible with `sha256sum -c`.
assert.ok(
  inspection.files.every((f) => !f.path.startsWith('runtime-dep:')),
  'checksums.sha256 must not include synthetic runtime-dep: prefixes',
);
assert.ok(
  inspection.runtimeDeps.length > 0,
  'Expected hashed runtime dependencies in runtime-deps.sha256',
);

const { sbom, lockfileSha256 } = generateCycloneDxSbom({
  repoRoot,
  version: '0.1.0-verify',
  commitSha,
});
assert.equal(sbom.bomFormat, 'CycloneDX');
assert.ok(sbom.components.length > 0, 'Expected pinned components in CycloneDX SBOM');

const rehearsal = runTestRegistryRehearsal({
  sourceDistDir: distServerDir,
  repoRoot,
  commitSha,
});

// 1 valid build + upgrade must pass.
assert.equal(rehearsal.validInstallV1.ok, true, 'Valid v1 install failed verification');
assert.equal(rehearsal.validUpgradeV2.ok, true, 'Valid v2 upgrade failed verification');

// 3 negative cases must fail closed with exact codes.
assert.equal(rehearsal.negativeTampered.ok, false, 'Tampered artifact unexpectedly passed');
assert.ok(
  rehearsal.negativeTampered.failures.some((f) => f.code === 'CHECKSUM_MISMATCH'),
  'Expected CHECKSUM_MISMATCH for tampered artifact',
);

assert.equal(rehearsal.negativeTamperedRuntimeDep.ok, false, 'Tampered runtime dependency unexpectedly passed');
assert.ok(
  rehearsal.negativeTamperedRuntimeDep.failures.some((f) => f.code === 'CHECKSUM_MISMATCH'),
  'Expected CHECKSUM_MISMATCH for tampered runtime dependency',
);

assert.equal(rehearsal.negativeUntrustedSigner.ok, false, 'Untrusted signer unexpectedly passed');
assert.ok(
  rehearsal.negativeUntrustedSigner.failures.some((f) => f.code === 'UNTRUSTED_PUBLISHER'),
  'Expected UNTRUSTED_PUBLISHER for rogue key',
);

assert.equal(rehearsal.negativeMissingSignature.ok, false, 'Missing signature unexpectedly passed');
assert.ok(
  rehearsal.negativeMissingSignature.failures.some((f) => f.code === 'MISSING_SIGNATURE'),
  'Expected MISSING_SIGNATURE when provenance.sig is absent',
);

assert.equal(rehearsal.negativeForbiddenFiles.ok, false, 'Forbidden .map/.env files unexpectedly passed');
assert.ok(
  rehearsal.negativeForbiddenFiles.failures.some((f) => f.code === 'FORBIDDEN_ARTIFACT_CONTENT'),
  'Expected FORBIDDEN_ARTIFACT_CONTENT for leaked .map/.env files',
);

assert.equal(
  rehearsal.negativeMalformedRevocation.ok,
  false,
  'Malformed revocations.json unexpectedly passed',
);
assert.ok(
  rehearsal.negativeMalformedRevocation.failures.some((f) => f.code === 'INVALID_REVOCATION_JSON'),
  'Expected INVALID_REVOCATION_JSON for malformed revocations.json',
);

// Revocation of v2 must reject v2 while rollback to approved v1 passes.
assert.equal(rehearsal.revokedV2.ok, false, 'Revoked v2 unexpectedly passed');
assert.ok(
  rehearsal.revokedV2.failures.some((f) => f.code === 'VERSION_REVOKED'),
  'Expected VERSION_REVOKED for revoked version',
);
assert.equal(rehearsal.rollbackToApprovedV1.ok, true, 'Rollback to approved v1 failed');

console.log(
  JSON.stringify(
    {
      verifier: 'cotejo-oss-provenance-verifier',
      commitSha,
      lockfileSha256,
      distFileCount: inspection.files.length,
      bundleSha256: inspection.bundleSha256,
      sbomComponentCount: sbom.components.length,
      validBuildAndUpgrade: {
        installV1: rehearsal.validInstallV1.ok,
        upgradeV2: rehearsal.validUpgradeV2.ok,
      },
      negativeCases: {
        tamperedArtifact: rehearsal.negativeTampered.failures.map((f) => f.code),
        tamperedRuntimeDependency: rehearsal.negativeTamperedRuntimeDep.failures.map((f) => f.code),
        untrustedPublisher: rehearsal.negativeUntrustedSigner.failures.map((f) => f.code),
        missingSignature: rehearsal.negativeMissingSignature.failures.map((f) => f.code),
        forbiddenFiles: rehearsal.negativeForbiddenFiles.failures.map((f) => f.code),
        malformedRevocation: rehearsal.negativeMalformedRevocation.failures.map((f) => f.code),
      },
      revocationAndRollback: {
        revokedV2: rehearsal.revokedV2.failures.map((f) => f.code),
        rollbackToApprovedV1: rehearsal.rollbackToApprovedV1.ok,
      },
    },
    null,
    2,
  ),
);
