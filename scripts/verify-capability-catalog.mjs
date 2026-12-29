#!/usr/bin/env node
/**
 * Independent offline capability catalog verifier (Issue #27).
 *
 * Proves:
 * 1. Compiled public distribution (`dist-server/`) passes the OSS content allowlist and
 *    includes the compiled capability catalog modules without leaks.
 * 2. In a clean Node subprocess with ZERO account, ZERO credentials/env vars, and ALL
 *    network APIs blocked (fetch, http, https, net, tls, dns), importing the compiled
 *    artifact reproduces the exact versioned inventory with ZERO network or business calls.
 * 3. Unknown schema versions, deceptive simulation manifests, and unreviewed changes to
 *    permissions, official source/provenance, or destinations fail closed and are never activated.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inspectDistributionDir } from './oss-provenance-lib.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const distServerDir = path.join(repoRoot, 'dist-server');
const compiledCatalogEntry = path.join(distServerDir, 'packages/adapters/src/catalog/index.js');

assert.ok(
  fs.existsSync(compiledCatalogEntry),
  `Missing compiled catalog artifact at ${path.relative(repoRoot, compiledCatalogEntry)}. Run \`pnpm build:server\` first.`,
);

// 1. Public distribution allowlist verification (Issue #6 + #27 criterion 4).
const inspection = inspectDistributionDir(distServerDir);
assert.equal(
  inspection.ok,
  true,
  `Distribution allowlist check failed: ${JSON.stringify(inspection.violations)}`,
);
const distPaths = new Set(inspection.files.map((f) => f.path));
for (const requiredModule of [
  'packages/adapters/src/catalog/index.js',
  'packages/adapters/src/catalog/schema.js',
  'packages/adapters/src/catalog/catalog.js',
]) {
  assert.ok(distPaths.has(requiredModule), `Missing compiled module in dist-server: ${requiredModule}`);
}

// 2. Isolated offline subprocess with ZERO credentials/env and poisoned network primitives.
const catalogEntryUrl = pathToFileURL(compiledCatalogEntry).href;
const probeScript = `
import assert from 'node:assert/strict';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

let networkAttempts = 0;
const blockNetwork = (name) => (..._args) => {
  networkAttempts += 1;
  throw new Error('FORBIDDEN_NETWORK_CALL_DURING_DISCOVERY:' + name);
};

globalThis.fetch = blockNetwork('fetch');
http.request = blockNetwork('http.request');
http.get = blockNetwork('http.get');
https.request = blockNetwork('https.request');
https.get = blockNetwork('https.get');
net.connect = blockNetwork('net.connect');
net.createConnection = blockNetwork('net.createConnection');
tls.connect = blockNetwork('tls.connect');
dns.lookup = blockNetwork('dns.lookup');
dns.resolve = blockNetwork('dns.resolve');
dns.promises.lookup = blockNetwork('dns.promises.lookup');
dns.promises.resolve = blockNetwork('dns.promises.resolve');

const catalogMod = await import(${JSON.stringify(catalogEntryUrl)});
const {
  activateCapabilityCatalog,
  BUILT_IN_CAPABILITY_CATALOG,
  CAPABILITY_CATALOG_SCHEMA_VERSION,
  computeCatalogDigest,
  computeGovernanceReviewDigest,
  queryCapabilityCatalog,
} = catalogMod;

const inventory = queryCapabilityCatalog();
assert.equal(inventory.schemaVersion, CAPABILITY_CATALOG_SCHEMA_VERSION);
assert.deepEqual(inventory.discoveryGuarantees, {
  requiresAccount: false,
  requiresCredentials: false,
  requiresNetwork: false,
  executesBusinessActions: false,
});
assert.equal(inventory.summary.totalOperations, 7);
assert.equal(inventory.summary.availableInProductionCount, 3);
assert.equal(inventory.summary.liveConnectionsVerifiedCount, 0);

const domains = new Set(inventory.operations.map((o) => o.domain));
assert.deepEqual([...domains].sort(), ['bank_statement', 'sii_rcv', 'sii_rpetc_debtor']);

for (const op of inventory.operations) {
  assert.equal(op.effects.duringDiscovery, 'none');
  assert.equal(op.permissions.requiredForDiscovery, 'none');
  assert.equal(op.syntheticExample.syntheticOnly, true);
  if (op.accessMode === 'simulation' || op.accessMode === 'authorized_evaluation') {
    assert.equal(op.availableInProduction, false);
    assert.equal(op.liveConnectionVerified, false);
    assert.equal(op.coverage.canYieldClean, false);
    assert.equal(op.destinations.externalTrafficEnabled, false);
  }
}

// Fail-closed: unknown schemaVersion never activates.
const unknownRes = activateCapabilityCatalog({
  ...structuredClone(BUILT_IN_CAPABILITY_CATALOG),
  schemaVersion: 'cotejo.capability_catalog.v99',
});
assert.equal(unknownRes.ok, false);
assert.equal(unknownRes.activated, false);
assert.equal(unknownRes.code, 'UNKNOWN_CATALOG_VERSION');

// Fail-closed: simulation claiming production availability never activates.
const badSim = structuredClone(BUILT_IN_CAPABILITY_CATALOG);
badSim.operations.find((o) => o.operationId === 'sii.rcv.pull_adapter').availableInProduction = true;
badSim.governance.reviewRequiredDigest = computeGovernanceReviewDigest(badSim.operations);
badSim.governance.catalogDigest = computeCatalogDigest(badSim);
const badSimRes = activateCapabilityCatalog(badSim);
assert.equal(badSimRes.ok, false);
assert.equal(badSimRes.activated, false);
assert.equal(badSimRes.code, 'INVALID_CATALOG_MANIFEST');

// Governance change detection: changing destination requires review.
const destChanged = structuredClone(BUILT_IN_CAPABILITY_CATALOG);
destChanged.operations
  .find((o) => o.operationId === 'sii.rpetc.debtor.api_evaluation')
  .destinations.allowedHosts.push('extra.sii.cl');
destChanged.governance.reviewRequiredDigest = computeGovernanceReviewDigest(destChanged.operations);
destChanged.governance.catalogDigest = computeCatalogDigest(destChanged);
const govRes = activateCapabilityCatalog(destChanged, {
  baselineCatalog: BUILT_IN_CAPABILITY_CATALOG,
});
assert.equal(govRes.ok, false);
assert.equal(govRes.activated, false);
assert.equal(govRes.code, 'GOVERNANCE_REVIEW_REQUIRED');
assert.equal(govRes.diff.hasGovernanceChanges, true);

assert.equal(networkAttempts, 0, 'Expected zero network attempts during offline discovery');

console.log(
  JSON.stringify(
    {
      verifier: 'cotejo-capability-catalog-verifier',
      schemaVersion: inventory.schemaVersion,
      catalogVersion: inventory.catalogVersion,
      publishedOn: inventory.publishedOn,
      totalOperations: inventory.summary.totalOperations,
      availableByFileCount: inventory.summary.availableInProductionCount,
      verifiedLiveCount: inventory.summary.liveConnectionsVerifiedCount,
      governanceDigest: inventory.governance.reviewRequiredDigest,
      catalogDigest: inventory.governance.catalogDigest,
      networkAttempts,
      failClosedChecks: {
        unknownVersion: unknownRes.code,
        deceptiveSimulation: badSimRes.code,
        governanceChangeDetected: govRes.code,
      },
    },
    null,
    2,
  ),
);
`;

const cleanEnv = {
  PATH: process.env.PATH ?? '',
  TZ: 'UTC',
  LANG: 'C.UTF-8',
};

const output = execFileSync(process.execPath, ['--input-type=module', '-e', probeScript], {
  cwd: distServerDir,
  env: cleanEnv,
  encoding: 'utf8',
});

const parsed = JSON.parse(output);
assert.equal(parsed.networkAttempts, 0);
console.log(
  JSON.stringify(
    {
      ...parsed,
      distAllowlistOk: inspection.ok,
      distBundleSha256: inspection.bundleSha256,
    },
    null,
    2,
  ),
);
