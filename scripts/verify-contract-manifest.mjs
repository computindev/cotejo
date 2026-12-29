#!/usr/bin/env node
/**
 * Deterministic OSS Versioned Contract Manifest verifier & generator.
 *
 * Regenerates the public OSS contract manifest in memory directly from the compiled
 * `@cotejo/core` and `@cotejo/adapters` artifacts under `dist-server/`, cross-checks
 * pure-JS SHA-256 against `node:crypto`, verifies zero secret/credential markers,
 * and asserts byte-for-byte + digest parity against `docs/contracts/oss-contract-manifest.json`.
 *
 * Usage:
 *   node scripts/verify-contract-manifest.mjs          # verify parity (exits non-zero on drift)
 *   node scripts/verify-contract-manifest.mjs --write  # intentionally regenerate golden file
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const distServerDir = path.join(repoRoot, 'dist-server');
const manifestPath = path.join(repoRoot, 'docs/contracts/oss-contract-manifest.json');
const shouldWrite = process.argv.includes('--write');

async function loadCompiledModule(relativePath) {
  const fullPath = path.join(distServerDir, relativePath);
  if (!fs.existsSync(fullPath)) {
    throw new Error(
      `Missing compiled artifact ${relativePath}. Run \`pnpm build:server\` first.`,
    );
  }
  return import(pathToFileURL(fullPath).href);
}

function sha256Node(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function assertZeroSensitiveMarkers(serialized) {
  const forbiddenPatterns = [
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i,
    /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/i,
    /\bctk_[A-Za-z0-9_-]{8,}/i,
    /\bsk_[A-Za-z0-9_-]{8,}/i,
    /\b\d{1,2}\.?\d{3}\.?\d{3}-[0-9kK]\b/,
  ];
  for (const pattern of forbiddenPatterns) {
    assert.equal(
      pattern.test(serialized),
      false,
      `Forbidden sensitive marker detected in contract manifest (${pattern})`,
    );
  }
}

async function main() {
  const [core, catalog, openSync, sdk, rpetc] = await Promise.all([
    loadCompiledModule('packages/core/src/index.js'),
    loadCompiledModule('packages/adapters/src/catalog/index.js'),
    loadCompiledModule('packages/adapters/src/open-sync/index.js'),
    loadCompiledModule('packages/adapters/src/sdk/index.js'),
    loadCompiledModule('packages/adapters/src/rpetc/index.js'),
  ]);

  const built = core.buildOssContractManifest({
    capabilityCatalog: {
      schemaVersion: catalog.CAPABILITY_CATALOG_SCHEMA_VERSION,
      catalogVersion: catalog.CAPABILITY_CATALOG_VERSION,
      publishedOn: catalog.CAPABILITY_CATALOG_PUBLISHED_ON,
      governanceReviewFields: [...catalog.GOVERNANCE_REVIEW_FIELDS],
      operationIds: catalog.BUILT_IN_CAPABILITY_CATALOG.operations.map((o) => o.operationId),
      totalOperations: catalog.BUILT_IN_CAPABILITY_CATALOG.operations.length,
      reviewRequiredDigest: catalog.BUILT_IN_CAPABILITY_CATALOG.governance.reviewRequiredDigest,
      catalogDigest: catalog.BUILT_IN_CAPABILITY_CATALOG.governance.catalogDigest,
    },
    openSync: {
      protocolVersion: openSync.OPEN_SYNC_PROTOCOL_VERSION,
      disclosureVersion: openSync.OPEN_SYNC_DISCLOSURE_VERSION,
      maxMessageBytes: openSync.OPEN_SYNC_MAX_MESSAGE_BYTES,
      maxMessageTtlMs: openSync.OPEN_SYNC_MAX_MESSAGE_TTL_MS,
      maxClockSkewMs: openSync.OPEN_SYNC_MAX_CLOCK_SKEW_MS,
      maxConfirmationAgeMs: openSync.OPEN_SYNC_MAX_CONFIRMATION_AGE_MS,
      maxSupportTtlMs: openSync.OPEN_SYNC_MAX_SUPPORT_TTL_MS,
    },
    openErpSdk: {
      schemaVersion: sdk.OPEN_SDK_SCHEMA_VERSION,
      draftProposalVersion: sdk.OPEN_DRAFT_PROPOSAL_VERSION,
      operatorAuthVersion: sdk.OPEN_OPERATOR_AUTH_VERSION,
      capabilityBoundaries: { ...sdk.OPEN_SDK_CAPABILITY_BOUNDARIES },
    },
    typedTemplate: {
      schemaVersion: sdk.TYPED_TEMPLATE_SCHEMA_VERSION,
      allowedPermissions: [...sdk.ALLOWED_TEMPLATE_PERMISSIONS],
      forbiddenPermissions: [...sdk.FORBIDDEN_TEMPLATE_PERMISSIONS],
    },
    rpetcDebtorContract: {
      schemaId: rpetc.RPETC_CONTRACT_SCHEMA_ID,
      contractVersion: rpetc.RPETC_CONTRACT_VERSION,
      updatedOn: rpetc.RPETC_CONTRACT_UPDATED_ON,
      maxReportWindowDays: rpetc.RPETC_MAX_REPORT_WINDOW_DAYS,
      recoverySchemaVersion: rpetc.RPETC_RECOVERY_SCHEMA_VERSION,
      evidenceParitySchemaId: rpetc.RPETC_EVIDENCE_PARITY_SCHEMA_ID,
      homologationSchemaId: rpetc.RPETC_HOMOLOGATION_SCHEMA_ID,
    },
  });

  // Independent self-verification of pure-JS digests against Node's OpenSSL SHA-256.
  const verified = core.verifyOssContractManifest(built);
  assert.equal(verified.ok, true, `Generated manifest failed self-verification: ${verified.code} ${verified.message}`);

  const { manifestSha256, ...unsigned } = built;
  const nodeRecomputedSha = sha256Node(core.canonicalizeContractManifestJson(unsigned));
  assert.equal(
    manifestSha256,
    nodeRecomputedSha,
    'Pure-JS SHA-256 and node:crypto SHA-256 diverged for unsigned manifest',
  );

  const expectedSerialized = core.serializeOssContractManifest(built);
  assertZeroSensitiveMarkers(expectedSerialized);

  if (shouldWrite) {
    fs.mkdirSync(path.dirname(manifestPath), { recursive: true });
    fs.writeFileSync(manifestPath, expectedSerialized, 'utf8');
    console.log(
      JSON.stringify(
        {
          action: 'written',
          path: path.relative(repoRoot, manifestPath),
          schemaVersion: built.schemaVersion,
          manifestVersion: built.manifestVersion,
          contractCount: Object.keys(built.contracts).length,
          manifestSha256: built.manifestSha256,
          fileSha256: sha256Node(expectedSerialized),
        },
        null,
        2,
      ),
    );
    return;
  }

  if (!fs.existsSync(manifestPath)) {
    console.error(
      `[verify-contract-manifest] Missing golden manifest at ${path.relative(repoRoot, manifestPath)}. ` +
        'Run `node scripts/verify-contract-manifest.mjs --write` to generate it intentionally.',
    );
    process.exit(1);
  }

  const actualSerialized = fs.readFileSync(manifestPath, 'utf8');
  let actualParsed;
  try {
    actualParsed = JSON.parse(actualSerialized);
  } catch (err) {
    console.error(
      `[verify-contract-manifest] Golden manifest is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  }

  const actualVerified = core.verifyOssContractManifest(actualParsed);
  if (!actualVerified.ok) {
    console.error(
      `[verify-contract-manifest] Golden manifest integrity check FAILED (${actualVerified.code}): ${actualVerified.message}`,
    );
    process.exit(1);
  }

  const diff = core.diffOssContractManifests(actualVerified.manifest, built);
  if (!diff.identical) {
    console.error(
      '[verify-contract-manifest] Contract drift detected against docs/contracts/oss-contract-manifest.json!',
    );
    console.error(JSON.stringify(diff, null, 2));
    console.error(
      'If this contract change is intentional, regenerate with `node scripts/verify-contract-manifest.mjs --write`.',
    );
    process.exit(1);
  }

  if (actualSerialized !== expectedSerialized) {
    console.error(
      '[verify-contract-manifest] Byte-for-byte formatting drift detected in docs/contracts/oss-contract-manifest.json! ' +
        'Regenerate with `node scripts/verify-contract-manifest.mjs --write`.',
    );
    process.exit(1);
  }

  console.log(
    JSON.stringify(
      {
        verifier: 'cotejo-oss-contract-manifest-verifier',
        ok: true,
        schemaVersion: built.schemaVersion,
        manifestVersion: built.manifestVersion,
        contractCount: Object.keys(built.contracts).length,
        manifestSha256: built.manifestSha256,
        fileSha256: sha256Node(actualSerialized),
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error(
    `[verify-contract-manifest] ERROR: ${err instanceof Error ? err.stack ?? err.message : String(err)}`,
  );
  process.exit(1);
});
