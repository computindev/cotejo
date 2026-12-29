#!/usr/bin/env node
/**
 * Autonomous, Zero-Model Omitted Revenue & 13-Week Cash-Flow Verifier (Issue #29).
 *
 * Runs completely offline against the compiled `@cotejo/adapters` bundle under `dist-server/`
 * with ZERO LLM, ZERO network access, ZERO third-party credentials, and 100% synthetic data:
 *
 * 1. Reproduces Sector 1 (Event Production) and Sector 2 (Field Services) end-to-end.
 * 2. Verifies company + project isolation and Ed25519 authorization enforcement.
 * 3. Verifies all 4 controlled contrasts:
 *    - With vs without a required evidence item (accepted reception removed)
 *    - Late correction (bitemporal T1 vs T2 late invoice)
 *    - Duplicate order injection (discarded alert, zero double-counting)
 *    - Expired evidence suspension (conclusionsSuspended: true, actionable: false)
 * 4. Verifies hard non-autonomous boundaries (no invoicing, no collection, no payment
 *    authorization, no third-party contact) and fail-closed regulated-access gate.
 * 5. Emits a deterministic closing-evidence summary of expected omissions, discarded alerts,
 *    and 13-week weekly cash-flow differences.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const REVENUE_CASHFLOW_ENTRY = path.join(
  REPO_ROOT,
  'dist-server/packages/adapters/src/revenue-cashflow/index.js',
);

assert.ok(
  fs.existsSync(REVENUE_CASHFLOW_ENTRY),
  'dist-server/packages/adapters/src/revenue-cashflow/index.js not found. Run `pnpm build:self-hosted` first.',
);

const {
  REVENUE_REVIEW_BOUNDARIES,
  assertRevenueReviewActionAllowed,
  buildEventProductionFixture,
  buildFieldServicesFixture,
  evaluateOmittedRevenue,
  evaluateRegulatedAccessGate,
  runControlledContrasts,
  runSyntheticSectorScenario,
} = await import(REVENUE_CASHFLOW_ENTRY);

// 1. Hard non-autonomous boundaries
assert.equal(REVENUE_REVIEW_BOUNDARIES.allowsAutonomousInvoicing, false);
assert.equal(REVENUE_REVIEW_BOUNDARIES.allowsAutonomousCollection, false);
assert.equal(REVENUE_REVIEW_BOUNDARIES.allowsAutonomousPayment, false);
assert.equal(REVENUE_REVIEW_BOUNDARIES.allowsThirdPartyContact, false);
assert.equal(REVENUE_REVIEW_BOUNDARIES.scenarioCanAuthorizeCollection, false);
assert.equal(REVENUE_REVIEW_BOUNDARIES.scenarioCanAuthorizePayment, false);
assert.equal(REVENUE_REVIEW_BOUNDARIES.regulatedAccessRequiresIndependentEvaluation, true);

assert.equal(assertRevenueReviewActionAllowed('issue_invoice').allowed, false);
assert.equal(assertRevenueReviewActionAllowed('authorize_collection').allowed, false);
assert.equal(assertRevenueReviewActionAllowed('authorize_payment').allowed, false);
assert.equal(assertRevenueReviewActionAllowed('contact_third_party').allowed, false);

// 2. Reproduce both synthetic sectors
const eventFixture = buildEventProductionFixture();
const fieldFixture = buildFieldServicesFixture();
const eventRun = runSyntheticSectorScenario(eventFixture);
const fieldRun = runSyntheticSectorScenario(fieldFixture);

assert.equal(eventRun.omissionEvaluation.ok, true);
assert.equal(eventRun.omissionEvaluation.totalConfirmedOmittedClp, 8_300_000);
assert.equal(eventRun.omissionEvaluation.confirmedOmissions.length, 2);
assert.equal(eventRun.omissionEvaluation.discardedAlerts.length, 3);
assert.equal(eventRun.cashflowProjection.ok, true);
assert.equal(eventRun.cashflowProjection.conclusionsSuspended, false);

assert.equal(fieldRun.omissionEvaluation.ok, true);
assert.equal(fieldRun.omissionEvaluation.totalConfirmedOmittedClp, 8_400_000);
assert.equal(fieldRun.omissionEvaluation.confirmedOmissions.length, 1);
assert.equal(fieldRun.omissionEvaluation.discardedAlerts.length, 2);
assert.equal(fieldRun.cashflowProjection.ok, true);
assert.equal(fieldRun.cashflowProjection.conclusionsSuspended, false);

for (const run of [eventRun, fieldRun]) {
  for (const prop of run.omissionEvaluation.confirmedOmissions) {
    assert.equal(prop.issuesInvoice, false);
    assert.equal(prop.chargesCustomer, false);
    assert.equal(prop.contactsThirdParty, false);
    assert.equal(prop.authorizesCollection, false);
    assert.equal(prop.authorizesPayment, false);
    assert.equal(prop.requiresHumanSignOff, true);
  }
  assert.equal(run.cashflowProjection.commitments.length, 13);
  for (const sc of run.cashflowProjection.scenarios) {
    assert.equal(sc.weeks.length, 13);
    assert.equal(sc.authorizesCollection, false);
    assert.equal(sc.authorizesPayment, false);
    assert.equal(sc.canIssueInvoice, false);
    assert.equal(sc.canContactThirdParty, false);
  }
}

// 3. Verify company & project isolation fail-closed
const crossCompany = evaluateOmittedRevenue({
  dataset: eventFixture.dataset,
  authorization: fieldFixture.authorization,
  authorityRegistry: eventFixture.authorityRegistry,
});
assert.equal(crossCompany.ok, false);
assert.equal(crossCompany.errorCode, 'CROSS_ENTITY_ISOLATION_VIOLATION');

const crossProject = evaluateOmittedRevenue({
  dataset: {
    ...eventFixture.dataset,
    requestedProjectIds: [eventFixture.isolatedSecondaryProjectId],
  },
  authorization: eventFixture.authorization,
  authorityRegistry: eventFixture.authorityRegistry,
});
assert.equal(crossProject.ok, false);
assert.equal(crossProject.errorCode, 'CROSS_PROJECT_ISOLATION_VIOLATION');

// 4. Verify fail-closed regulated access gate (no independent evaluation -> blocked)
const regulatedCheck = evaluateRegulatedAccessGate({
  channel: 'sii_live_sync',
  tenantId: eventFixture.dataset.tenantId,
  legalEntityId: eventFixture.dataset.legalEntityId,
  requestorActorId: 'usr-ev-controller-01',
  evaluatedAt: eventFixture.dataset.evaluatedAt,
});
assert.equal(regulatedCheck.allowed, false);
assert.equal(regulatedCheck.code, 'INDEPENDENT_EVALUATION_REQUIRED');

// 5. Run and assert all 4 controlled contrasts
const contrasts = runControlledContrasts();
assert.equal(contrasts.missingRequiredEvidence.omittedDeltaVsBaselineClp, -4_800_000);
assert.equal(contrasts.missingRequiredEvidence.newMissingEvidenceAlertFound, true);
assert.equal(contrasts.lateCorrection.t1ConfirmedOmittedClp, 8_300_000);
assert.equal(contrasts.lateCorrection.t2ConfirmedOmittedClp, 3_500_000);
assert.equal(contrasts.lateCorrection.t1BaseWeek13EndingClp, -1_500_000);
assert.equal(contrasts.lateCorrection.t2BaseWeek13EndingClp, 3_300_000);
assert.equal(contrasts.duplicateOrder.omittedDeltaVsBaselineClp, 0);
assert.equal(contrasts.duplicateOrder.week13BaseDeltaVsBaselineClp, 0);
assert.equal(contrasts.duplicateOrder.week13RecoveryDeltaVsBaselineClp, 0);
assert.equal(contrasts.expiredEvidenceSuspension.omissionConclusionsSuspended, true);
assert.equal(contrasts.expiredEvidenceSuspension.cashflowConclusionsSuspended, true);
assert.equal(contrasts.expiredEvidenceSuspension.cashflowActionable, false);
assert.equal(contrasts.expiredEvidenceSuspension.recoveryScenarioAddsZeroWhileSuspended, true);

function summarizeSector(run) {
  const base = run.cashflowProjection.scenarios.find((s) => s.scenarioId === 'base_committed');
  const rec = run.cashflowProjection.scenarios.find(
    (s) => s.scenarioId === 'with_confirmed_omissions_recovered',
  );
  const stress = run.cashflowProjection.scenarios.find(
    (s) => s.scenarioId === 'delayed_collection_stress',
  );
  return {
    sector: run.sector,
    sectorLabel: run.sectorLabel,
    companyLabel: run.companyLabel,
    projectIds: run.omissionEvaluation.projectIds,
    openingConfirmedBalanceClp:
      run.cashflowProjection.confirmedObservedBalance.observedBalanceClp,
    expectedOmissions: run.omissionEvaluation.confirmedOmissions.map((p) => ({
      orderId: p.orderId,
      responsibleActorId: p.responsibleActorId,
      omittedAmountClp: p.omittedAmountClp,
      evidenceRecordIds: p.evidenceRefs.map((e) => e.recordId),
    })),
    discardedAlerts: run.omissionEvaluation.discardedAlerts.map((a) => ({
      orderId: a.orderId,
      relatedRecordId: a.relatedRecordId,
      category: a.category,
      reasonCode: a.reasonCode,
      affectedAmountClp: a.affectedAmountClp,
      duplicateOfOrderId: a.duplicateOfOrderId,
    })),
    weeklyComparison: base.weeks.map((bw, idx) => ({
      weekIndex: bw.weekIndex,
      weekStartDate: bw.weekStartDate,
      baseEndingClp: bw.endingScenarioBalanceClp,
      recoveryEndingClp: rec.weeks[idx].endingScenarioBalanceClp,
      recoveryCumulativeDeltaClp: rec.weeks[idx].cumulativeDeltaVsBaseCommittedClp,
      stressEndingClp: stress.weeks[idx].endingScenarioBalanceClp,
      stressCumulativeDeltaClp: stress.weeks[idx].cumulativeDeltaVsBaseCommittedClp,
    })),
  };
}

const summary = {
  ok: true,
  mode: 'autonomous_no_model_offline',
  sectors: [summarizeSector(eventRun), summarizeSector(fieldRun)],
  contrasts,
};

console.log(JSON.stringify(summary, null, 2));
