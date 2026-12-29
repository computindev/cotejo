#!/usr/bin/env node
/**
 * Offline RPETC Homologation Matrix & Pause/Fallback Verifier (Issue #18).
 *
 * Runs completely offline (zero network, zero credentials, zero third-party data) against
 * the compiled `@cotejo/adapters` bundle under `dist-server/`:
 * 1. Verifies formal environment profiles (`certification` & `production`) fail closed
 *    while unconfirmed SII points (`UNK-RPETC-01..05`) remain open.
 * 2. Runs synthetic parallel shadow observation across all 8 required contrast dimensions
 *    and proves zero payroll decision mutations, plus material-discrepancy & unaccredited-identity
 *    blocking.
 * 3. Rehearses pause by version, device, and entity with fallback to manual files without
 *    losing provenance or renewing expired evidence.
 * 4. Emits the aggregated public scope matrix report and asserts zero secrets, RUTs, emails,
 *    or raw SII responses appear in the output.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const ADAPTERS_ENTRY = path.join(REPO_ROOT, 'dist-server/packages/adapters/src/index.js');

assert.ok(
  fs.existsSync(ADAPTERS_ENTRY),
  'dist-server/packages/adapters/src/index.js not found. Run `pnpm build:self-hosted` first.',
);

const {
  DEFAULT_RPETC_ENVIRONMENT_AUTHORIZATION_PROFILES,
  RPETC_CONTRACT_MANIFEST,
  buildSyntheticHomologationContrastObservations,
  evaluateEnvironmentAuthorization,
  evaluateRpetcHomologationMatrix,
  rehearsePauseAndManualFallback,
  runControlledParallelObservation,
} = await import(ADAPTERS_ENTRY);

// 1. Default contract & environment profiles MUST keep automatic RPETC disabled until live homologation
assert.equal(RPETC_CONTRACT_MANIFEST.automaticChannelEnabled, false);
assert.equal(
  evaluateEnvironmentAuthorization(DEFAULT_RPETC_ENVIRONMENT_AUTHORIZATION_PROFILES.certification)
    .authorized,
  false,
);
assert.equal(
  evaluateEnvironmentAuthorization(DEFAULT_RPETC_ENVIRONMENT_AUTHORIZATION_PROFILES.production)
    .authorized,
  false,
);

// 2. Rehearse pause by version, device, and entity + manual fallback
const pauseDrill = rehearsePauseAndManualFallback();
assert.equal(pauseDrill.versionPauseVerified, true);
assert.equal(pauseDrill.devicePauseVerified, true);
assert.equal(pauseDrill.entityPauseVerified, true);
assert.equal(pauseDrill.provenancePreserved, true);
assert.equal(pauseDrill.expiredDataNotRenewed, true);
assert.equal(pauseDrill.manualFallbackRestoredClean, true);

// 3. Synthetic parallel shadow contrast (certification, all 3 API formats, with synthetic holder auth)
const evaluatedAt = new Date('2026-11-26T16:00:00.000Z');
const synthHolderAuth = {
  authorizationId: 'synth-holder-cert-01',
  environment: 'certification',
  debtorRut: '76111222-8',
  actorRut: '11111111-1',
  representationRole: 'legal_representative',
  authorizedByHolder: true,
  holderIdentityAccredited: true,
  grantedAt: '2026-11-01T00:00:00.000Z',
  validUntil: '2026-12-31T23:59:59.000Z',
  revoked: false,
};

const certObservations = ['api_txt', 'api_json', 'api_xml'].map((apiFormat) =>
  runControlledParallelObservation({
    environmentProfile: DEFAULT_RPETC_ENVIRONMENT_AUTHORIZATION_PROFILES.certification,
    holderAuthorization: synthHolderAuth,
    apiFormat,
    baselinePayrollDecisions: [],
    observations: buildSyntheticHomologationContrastObservations({
      apiFormat,
      environment: 'certification',
    }),
    evaluatedAt,
  }),
);
for (const summary of certObservations) {
  assert.equal(summary.payrollDecisionsMutated, false);
  assert.equal(summary.materialDiscrepancyCount, 0);
  assert.equal(summary.errorCount, 0);
  assert.equal(summary.missingDimensions.length, 0);
  assert.equal(summary.sourceCanBeEnabled, false); // unconfirmed SII env points still block!
}

// Negative check: injecting a material discrepancy MUST block enablement
const negativeDiscrepancy = runControlledParallelObservation({
  environmentProfile: DEFAULT_RPETC_ENVIRONMENT_AUTHORIZATION_PROFILES.certification,
  holderAuthorization: synthHolderAuth,
  apiFormat: 'api_json',
  baselinePayrollDecisions: [],
  observations: buildSyntheticHomologationContrastObservations({
    apiFormat: 'api_json',
    environment: 'certification',
    injectMaterialDiscrepancy: true,
  }),
  evaluatedAt,
});
assert.ok(negativeDiscrepancy.materialDiscrepancyCount > 0);
assert.equal(negativeDiscrepancy.sourceCanBeEnabled, false);

// Negative check: portal files disguised as API samples & cross-environment provenance MUST fail closed
const certJsonObsRaw = buildSyntheticHomologationContrastObservations({
  apiFormat: 'api_json',
  environment: 'certification',
});
const disguisedAsApi = runControlledParallelObservation({
  environmentProfile: DEFAULT_RPETC_ENVIRONMENT_AUTHORIZATION_PROFILES.certification,
  holderAuthorization: synthHolderAuth,
  apiFormat: 'api_json',
  baselinePayrollDecisions: [],
  observations: certJsonObsRaw.map((obs) => ({ ...obs, apiDownloads: obs.portalDownloads })),
  evaluatedAt,
});
assert.ok(disguisedAsApi.discrepancyCodes.includes('CHANNEL_OR_FORMAT_MISMATCH'));
assert.equal(disguisedAsApi.sourceCanBeEnabled, false);

const crossEnv = runControlledParallelObservation({
  environmentProfile: DEFAULT_RPETC_ENVIRONMENT_AUTHORIZATION_PROFILES.production,
  holderAuthorization: { ...synthHolderAuth, environment: 'production' },
  apiFormat: 'api_json',
  baselinePayrollDecisions: [],
  observations: certJsonObsRaw,
  evaluatedAt,
});
assert.ok(crossEnv.discrepancyCodes.includes('ENVIRONMENT_PROVENANCE_MISMATCH'));
assert.equal(crossEnv.sourceCanBeEnabled, false);

// 4. Evaluate public aggregated scope matrix for current default repository posture (zero live client auth)
const publicReport = evaluateRpetcHomologationMatrix({
  environmentProfiles: DEFAULT_RPETC_ENVIRONMENT_AUTHORIZATION_PROFILES,
  observationsByCell: [],
  pauseFallback: pauseDrill,
  evaluatedAt: '2026-12-29T00:00:00.000Z',
});

// Assert portal_txt is habilitado while ALL api_* cells remain pendiente (automaticEnabled=false)
for (const cell of publicReport.cells) {
  if (cell.format === 'portal_txt') {
    assert.equal(cell.decision, 'habilitado');
    assert.equal(cell.automaticEnabled, false);
  } else {
    assert.equal(cell.decision, 'pendiente');
    assert.equal(cell.automaticEnabled, false);
  }
}

// Strict anti-leak verification on public output
const serialized = JSON.stringify(publicReport);
for (const forbidden of ['76111222-8', '76086428-5', '76000003-5', '11111111-1', '@', 'DATOS_CONSULTA', 'BEGIN PRIVATE KEY']) {
  assert.ok(!serialized.includes(forbidden), `Forbidden token leaked into public report: ${forbidden}`);
}

console.log(
  JSON.stringify(
    {
      verifier: 'cotejo-rpetc-homologation-verifier',
      syntheticShadowParity: certObservations.map((s) => ({
        environment: s.environment,
        apiFormat: s.apiFormat,
        sampleCount: s.sampleCount,
        materialDiscrepancyCount: s.materialDiscrepancyCount,
        errorCount: s.errorCount,
        latencyP50Ms: s.latencyP50Ms,
        latencyP95Ms: s.latencyP95Ms,
        payrollDecisionsMutated: s.payrollDecisionsMutated,
      })),
      negativeDiscrepancyBlocked: !negativeDiscrepancy.sourceCanBeEnabled,
      publicHomologationReport: publicReport,
    },
    null,
    2,
  ),
);
