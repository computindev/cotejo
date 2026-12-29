import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Ed25519PublicJwk } from '@cotejo/core';
import { describe, expect, it } from 'vitest';
import { computeEd25519JwkThumbprint } from '../review-receipt-crypto.js';
import {
  OMITTED_REVENUE_13W_SCHEMA_VERSION,
  REVENUE_REVIEW_BOUNDARIES,
  assertRevenueReviewActionAllowed,
  buildEventProductionFixture,
  buildFieldServicesFixture,
  createSignedIndependentEvaluation,
  createSignedProjectReviewAuthorization,
  evaluateOmittedRevenue,
  evaluateRegulatedAccessGate,
  project13WeekCashflow,
  runControlledContrasts,
  runSyntheticSectorScenario,
  sha256HexOfCanonical,
  type IndependentEvaluatorRegistry,
  type OmittedRevenueDataset,
} from './index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

describe('Omitted Revenue Review & 13-Week Cash-Flow Engine (Issue #29)', () => {
  describe('Module hygiene and non-autonomous boundaries', () => {
    it('contains zero network, filesystem, or wall-clock calls in runtime library modules', () => {
      const runtimeFiles = ['types.ts', 'omissions.ts', 'cashflow.ts', 'engine.ts', 'scenarios.ts', 'index.ts'];
      for (const fileName of runtimeFiles) {
        const src = fs.readFileSync(path.join(__dirname, fileName), 'utf8');
        expect(src).not.toMatch(/from\s+['"](?:node:)?(?:fs|http|https|net|tls)['"]/);
        expect(src).not.toMatch(/\bfetch\s*\(/);
        expect(src).not.toMatch(/\bDate\.now\s*\(/);
        expect(src).not.toMatch(/\bnew\s+Date\s*\(\s*\)/);
      }
    });

    it('enforces hard non-autonomous boundaries fail-closed via assertRevenueReviewActionAllowed', () => {
      expect(REVENUE_REVIEW_BOUNDARIES.allowsAutonomousInvoicing).toBe(false);
      expect(REVENUE_REVIEW_BOUNDARIES.allowsAutonomousCollection).toBe(false);
      expect(REVENUE_REVIEW_BOUNDARIES.allowsAutonomousPayment).toBe(false);
      expect(REVENUE_REVIEW_BOUNDARIES.allowsThirdPartyContact).toBe(false);
      expect(REVENUE_REVIEW_BOUNDARIES.scenarioCanAuthorizeCollection).toBe(false);
      expect(REVENUE_REVIEW_BOUNDARIES.scenarioCanAuthorizePayment).toBe(false);
      expect(REVENUE_REVIEW_BOUNDARIES.regulatedAccessRequiresIndependentEvaluation).toBe(true);

      expect(assertRevenueReviewActionAllowed('evaluate_omissions').allowed).toBe(true);
      expect(assertRevenueReviewActionAllowed('propose_human_review').allowed).toBe(true);
      expect(assertRevenueReviewActionAllowed('project_13w_cashflow').allowed).toBe(true);

      for (const forbidden of [
        'issue_invoice',
        'emit_dte',
        'charge_customer',
        'collect_payment',
        'authorize_collection',
        'authorize_payment',
        'execute_transfer',
        'contact_third_party',
        'send_collection_email',
        'erp_regulated_write',
      ]) {
        const res = assertRevenueReviewActionAllowed(forbidden);
        expect(res.allowed).toBe(false);
        expect(res.code).toBe('FORBIDDEN_AUTONOMOUS_ACTION');
      }

      const unknown = assertRevenueReviewActionAllowed('mystery_action');
      expect(unknown.allowed).toBe(false);
      expect(unknown.code).toBe('UNKNOWN_ACTION_DENIED');
    });
  });

  describe('Company and project isolation + Ed25519 authorization', () => {
    it('blocks cross-company dataset injection and cross-company authorization reuse', () => {
      const evFixture = buildEventProductionFixture();
      const fsFixture = buildFieldServicesFixture();

      // Reusing Field Services authorization on Event Production dataset MUST fail closed
      const wrongAuth = evaluateOmittedRevenue({
        dataset: evFixture.dataset,
        authorization: fsFixture.authorization,
        authorityRegistry: evFixture.authorityRegistry,
      });
      expect(wrongAuth.ok).toBe(false);
      expect(wrongAuth.errorCode).toBe('CROSS_ENTITY_ISOLATION_VIOLATION');

      // Injecting a foreign-company order into Event Production dataset MUST fail closed
      const foreignOrderDataset: OmittedRevenueDataset = {
        ...evFixture.dataset,
        orders: [...evFixture.dataset.orders, fsFixture.dataset.orders[0]!],
      };
      const foreignOrderRes = evaluateOmittedRevenue({
        dataset: foreignOrderDataset,
        authorization: evFixture.authorization,
        authorityRegistry: evFixture.authorityRegistry,
      });
      expect(foreignOrderRes.ok).toBe(false);
      expect(foreignOrderRes.errorCode).toBe('CROSS_ENTITY_ISOLATION_VIOLATION');

      // Foreign-company bank balance in 13-week projection MUST fail closed
      const validOm = evaluateOmittedRevenue({
        dataset: evFixture.dataset,
        authorization: evFixture.authorization,
        authorityRegistry: evFixture.authorityRegistry,
      });
      expect(validOm.ok).toBe(true);

      const foreignBankCf = project13WeekCashflow({
        request: {
          ...evFixture.cashflowRequest,
          confirmedBankBalance: fsFixture.cashflowRequest.confirmedBankBalance,
        },
        omissionEvaluation: validOm,
        authorization: evFixture.authorization,
        authorityRegistry: evFixture.authorityRegistry,
      });
      expect(foreignBankCf.ok).toBe(false);
      expect(foreignBankCf.errorCode).toBe('CROSS_ENTITY_ISOLATION_VIOLATION');
    });

    it('blocks cross-project access and cross-project record mixing within the same company', () => {
      const evFixture = buildEventProductionFixture();

      // Requesting unauthorized secondary project within same company MUST fail closed
      const crossProjectReq = evaluateOmittedRevenue({
        dataset: {
          ...evFixture.dataset,
          requestedProjectIds: [evFixture.isolatedSecondaryProjectId],
        },
        authorization: evFixture.authorization,
        authorityRegistry: evFixture.authorityRegistry,
      });
      expect(crossProjectReq.ok).toBe(false);
      expect(crossProjectReq.errorCode).toBe('CROSS_PROJECT_ISOLATION_VIOLATION');

      // Injecting a record tagged with secondary project into authorized project evaluation MUST fail closed
      const leakedProjectOrder = {
        ...evFixture.dataset.orders[0]!,
        orderId: 'ord-ev-leaked-secondary',
        projectId: evFixture.isolatedSecondaryProjectId,
      };
      const mixedProject = evaluateOmittedRevenue({
        dataset: {
          ...evFixture.dataset,
          orders: [...evFixture.dataset.orders, leakedProjectOrder],
        },
        authorization: evFixture.authorization,
        authorityRegistry: evFixture.authorityRegistry,
      });
      expect(mixedProject.ok).toBe(false);
      expect(mixedProject.errorCode).toBe('CROSS_PROJECT_ISOLATION_VIOLATION');

      // Injecting secondary-project commitment into 13-week cash-flow MUST fail closed
      const validOm = evaluateOmittedRevenue({
        dataset: evFixture.dataset,
        authorization: evFixture.authorization,
        authorityRegistry: evFixture.authorityRegistry,
      });
      const mixedCommitmentCf = project13WeekCashflow({
        request: {
          ...evFixture.cashflowRequest,
          scheduledCommitments: [
            ...evFixture.cashflowRequest.scheduledCommitments,
            {
              ...evFixture.cashflowRequest.scheduledCommitments[0]!,
              commitmentId: 'cmt-ev-secondary-leak',
              projectId: evFixture.isolatedSecondaryProjectId,
            },
          ],
        },
        omissionEvaluation: validOm,
        authorization: evFixture.authorization,
        authorityRegistry: evFixture.authorityRegistry,
      });
      expect(mixedCommitmentCf.ok).toBe(false);
      expect(mixedCommitmentCf.errorCode).toBe('CROSS_PROJECT_ISOLATION_VIOLATION');
    });

    it('rejects tampered signatures, revoked authorities, expired authorizations, and missing scopes', () => {
      const evFixture = buildEventProductionFixture();

      // Tampered signature
      const tamperedAuth = {
        ...evFixture.authorization,
        actorId: 'usr-ev-tampered-actor',
      };
      const tamperedRes = evaluateOmittedRevenue({
        dataset: evFixture.dataset,
        authorization: tamperedAuth,
        authorityRegistry: evFixture.authorityRegistry,
      });
      expect(tamperedRes.ok).toBe(false);
      expect(tamperedRes.errorCode).toBe('AUTHORIZATION_DENIED');

      // Revoked authority
      const revokedRegistry = {
        ...evFixture.authorityRegistry,
        authorities: evFixture.authorityRegistry.authorities.map((a) => ({
          ...a,
          status: 'revoked' as const,
        })),
      };
      const revokedRes = evaluateOmittedRevenue({
        dataset: evFixture.dataset,
        authorization: evFixture.authorization,
        authorityRegistry: revokedRegistry,
      });
      expect(revokedRes.ok).toBe(false);
      expect(revokedRes.errorCode).toBe('AUTHORIZATION_DENIED');

      // Missing cashflow scope: omission review succeeds, 13-week projection fails closed
      const readOnlyAuth = createSignedProjectReviewAuthorization({
        authorizationId: 'auth-ev-read-only',
        authorityId: evFixture.authorityRegistry.authorities[0]!.authorityId,
        tenantId: evFixture.dataset.tenantId,
        legalEntityId: evFixture.dataset.legalEntityId,
        actorId: 'usr-ev-readonly',
        allowedProjectIds: evFixture.dataset.requestedProjectIds,
        scopes: ['revenue:read_evidence', 'revenue:propose_human_review'],
        issuedAt: '2026-11-01T00:00:00.000Z',
        expiresAt: '2026-12-31T23:59:59.000Z',
        privateKeyPem: evFixture.authorityPrivateKeyPem,
        publicKeyJwk: evFixture.authorityPublicKeyJwk,
      });
      const omOk = evaluateOmittedRevenue({
        dataset: evFixture.dataset,
        authorization: readOnlyAuth,
        authorityRegistry: evFixture.authorityRegistry,
      });
      expect(omOk.ok).toBe(true);

      const cfDenied = project13WeekCashflow({
        request: evFixture.cashflowRequest,
        omissionEvaluation: omOk,
        authorization: readOnlyAuth,
        authorityRegistry: evFixture.authorityRegistry,
      });
      expect(cfDenied.ok).toBe(false);
      expect(cfDenied.errorCode).toBe('AUTHORIZATION_DENIED');
    });
  });

  describe('Two reproducible synthetic sector scenarios', () => {
    it('Sector 1 (Event Production): detects confirmed omissions, discards missing/duplicate alerts, and builds traceable 13-week cash-flow', () => {
      const fixture = buildEventProductionFixture();
      const result = runSyntheticSectorScenario(fixture);
      const { omissionEvaluation: om, cashflowProjection: cf } = result;

      expect(om.ok).toBe(true);
      expect(om.schemaVersion).toBe(OMITTED_REVENUE_13W_SCHEMA_VERSION);
      expect(om.conclusionsSuspended).toBe(false);
      expect(om.actionable).toBe(true);

      // Expected confirmed omissions: ord-ev-001 (3.5M approved change) + ord-ev-002 (4.8M unbilled) = 8.3M
      expect(om.totalConfirmedOmittedClp).toBe(8_300_000);
      expect(om.confirmedOmissions).toHaveLength(2);
      expect(om.confirmedOmissions.map((p) => [p.orderId, p.omittedAmountClp])).toEqual([
        ['ord-ev-001', 3_500_000],
        ['ord-ev-002', 4_800_000],
      ]);

      // Every proposal enforces human review with responsible owner & zero autonomous billing/contact
      for (const prop of om.confirmedOmissions) {
        expect(prop.recommendedAction).toBe('human_review_for_billing');
        expect(prop.reviewerRole).toBe('finance_human_reviewer');
        expect(prop.responsibleActorId.length).toBeGreaterThan(3);
        expect(prop.evidenceRefs.length).toBeGreaterThanOrEqual(4);
        expect(prop.issuesInvoice).toBe(false);
        expect(prop.chargesCustomer).toBe(false);
        expect(prop.contactsThirdParty).toBe(false);
        expect(prop.authorizesCollection).toBe(false);
        expect(prop.authorizesPayment).toBe(false);
        expect(prop.requiresHumanSignOff).toBe(true);
      }

      // Discarded alerts: duplicate order + unapproved change order + missing reception
      expect(om.discardedAlerts).toHaveLength(3);
      expect(om.discardedAlerts.map((a) => [a.orderId, a.reasonCode])).toEqual([
        ['ord-ev-002-dup', 'DUPLICATE_ORDER_DETECTED'],
        ['ord-ev-003', 'UNAPPROVED_CHANGE_ORDER'],
        ['ord-ev-003', 'MISSING_REQUIRED_RECEPTION'],
      ]);

      // Reconciled order: ord-ev-004 fully billed and collected
      expect(om.reconciledOrders).toEqual([
        {
          orderId: 'ord-ev-004',
          projectId: 'proj-ev-festival-sur',
          clientRef: 'cli-ev-municipio-sintetico',
          status: 'fully_billed_and_collected',
          verifiedBillableAmountClp: 3_000_000,
          netBilledAmountClp: 3_000_000,
          netCollectedAmountClp: 3_000_000,
          billedUncollectedAmountClp: 0,
        },
      ]);

      // 13-week cash-flow projection
      expect(cf.ok).toBe(true);
      expect(cf.conclusionsSuspended).toBe(false);
      expect(cf.actionable).toBe(true);
      expect(cf.confirmedObservedBalance?.observedBalanceClp).toBe(18_500_000);
      expect(cf.confirmedObservedBalance?.includesCommitments).toBe(false);
      expect(cf.confirmedObservedBalance?.includesScenarios).toBe(false);
      expect(cf.commitments).toHaveLength(13);
      expect(cf.scenarios).toHaveLength(3);

      const base = cf.scenarios.find((s) => s.scenarioId === 'base_committed')!;
      const recovery = cf.scenarios.find(
        (s) => s.scenarioId === 'with_confirmed_omissions_recovered',
      )!;
      const stress = cf.scenarios.find((s) => s.scenarioId === 'delayed_collection_stress')!;

      expect(base.includesProjectedUnconfirmedFlows).toBe(false);
      expect(recovery.includesProjectedUnconfirmedFlows).toBe(true);
      expect(stress.includesProjectedUnconfirmedFlows).toBe(true);

      // No scenario can ever authorize collections, payments, invoicing, or third-party contact
      for (const sc of cf.scenarios) {
        expect(sc.weeks).toHaveLength(13);
        expect(sc.authorizesCollection).toBe(false);
        expect(sc.authorizesPayment).toBe(false);
        expect(sc.canIssueInvoice).toBe(false);
        expect(sc.canContactThirdParty).toBe(false);
      }

      // Base committed enters deficit in Week 9 (-1.5M), whereas recovery ends at +6.8M (+8.3M delta)
      expect(base.week13EndingBalanceClp).toBe(-1_500_000);
      expect(base.minimumEndingBalanceClp).toBe(-1_500_000);
      expect(base.minimumBalanceWeekIndex).toBe(9);

      expect(recovery.week13EndingBalanceClp).toBe(6_800_000);
      expect(recovery.weeks[2]!.weeklyDeltaVsBaseCommittedClp).toBe(3_500_000); // Week 3
      expect(recovery.weeks[3]!.weeklyDeltaVsBaseCommittedClp).toBe(4_800_000); // Week 4
      expect(recovery.weeks[12]!.cumulativeDeltaVsBaseCommittedClp).toBe(8_300_000);

      // Delayed collection stress moves 6M invoice from Week 3 to Week 5 -> Week 3 has 0 gross inflow & 0 gross outflow!
      expect(stress.weeks[2]!.scenarioInflowsClp).toBe(0);
      expect(stress.weeks[2]!.scenarioOutflowsClp).toBe(0);
      expect(stress.weeks[2]!.endingScenarioBalanceClp).toBe(5_800_000);
      expect(stress.weeks[2]!.deferredOutAdjustments).toHaveLength(1);
      expect(stress.weeks[2]!.deferredOutAdjustments[0]!.sourceRecordId).toBe('inv-ev-001');
      expect(stress.weeks[3]!.endingScenarioBalanceClp).toBe(3_000_000);
      expect(stress.weeks[4]!.scenarioInflowsClp).toBe(6_000_000);
      expect(stress.weeks[4]!.scenarioOutflowsClp).toBe(0);
      expect(stress.weeks[4]!.endingScenarioBalanceClp).toBe(9_000_000);
      expect(stress.week13EndingBalanceClp).toBe(-1_500_000);

      // Every weekly adjustment across commitments and scenarios carries traceable lineage
      for (const sc of cf.scenarios) {
        for (const week of sc.weeks) {
          for (const adj of week.adjustments) {
            expect(adj.sourceRecordId.length).toBeGreaterThan(2);
            expect(adj.evidenceSha256).toMatch(/^[0-9a-f]{64}$/);
            expect(adj.explanation.length).toBeGreaterThan(10);
          }
        }
      }
    });

    it('Sector 2 (Field Services): confirms unbilled work + approved spare parts, catches semantic duplicate & missing reception', () => {
      const fixture = buildFieldServicesFixture();
      const result = runSyntheticSectorScenario(fixture);
      const { omissionEvaluation: om, cashflowProjection: cf } = result;

      expect(om.ok).toBe(true);
      expect(om.totalConfirmedOmittedClp).toBe(8_400_000);
      expect(om.confirmedOmissions).toHaveLength(1);
      expect(om.confirmedOmissions[0]!.orderId).toBe('ord-fs-001');
      expect(om.confirmedOmissions[0]!.omittedAmountClp).toBe(8_400_000);
      expect(om.confirmedOmissions[0]!.responsibleActorId).toBe('resp-fs-jefe-terreno');

      // Semantic duplicate (different external order number, same client + scopeKey + baseAmount)
      expect(om.discardedAlerts).toHaveLength(2);
      expect(om.discardedAlerts.map((a) => [a.orderId, a.reasonCode])).toEqual([
        ['ord-fs-001-dup', 'DUPLICATE_ORDER_DETECTED'],
        ['ord-fs-002', 'MISSING_REQUIRED_RECEPTION'],
      ]);

      expect(om.totalCommittedReceivablesClp).toBe(3_000_000);
      expect(cf.ok).toBe(true);

      const base = cf.scenarios.find((s) => s.scenarioId === 'base_committed')!;
      const recovery = cf.scenarios.find(
        (s) => s.scenarioId === 'with_confirmed_omissions_recovered',
      )!;
      const stress = cf.scenarios.find((s) => s.scenarioId === 'delayed_collection_stress')!;

      expect(base.week13EndingBalanceClp).toBe(-3_300_000);
      expect(recovery.week13EndingBalanceClp).toBe(5_100_000);
      expect(recovery.weeks[2]!.weeklyDeltaVsBaseCommittedClp).toBe(8_400_000); // Week 3
      expect(stress.weeks[1]!.endingScenarioBalanceClp).toBe(7_400_000); // Week 2 without 3M
      expect(stress.weeks[2]!.endingScenarioBalanceClp).toBe(2_800_000); // Week 3 dip
      expect(stress.weeks[3]!.endingScenarioBalanceClp).toBe(5_800_000); // Week 4 recovers 3M
    });

    it('is invariant to record arrival order and never leaks internal mutable state', () => {
      const fixture = buildEventProductionFixture();
      const baseline = runSyntheticSectorScenario(fixture);

      const reversedFixture = {
        ...fixture,
        dataset: {
          ...fixture.dataset,
          orders: [...fixture.dataset.orders].reverse(),
          receptions: [...fixture.dataset.receptions].reverse(),
          deliveries: [...fixture.dataset.deliveries].reverse(),
          changeOrders: [...fixture.dataset.changeOrders].reverse(),
          invoices: [...fixture.dataset.invoices].reverse(),
          payments: [...fixture.dataset.payments].reverse(),
          ledgerSnapshots: [...fixture.dataset.ledgerSnapshots].reverse(),
        },
        cashflowRequest: {
          ...fixture.cashflowRequest,
          scheduledCommitments: [...fixture.cashflowRequest.scheduledCommitments].reverse(),
        },
      };
      const reversedRun = runSyntheticSectorScenario(reversedFixture);

      expect(reversedRun.omissionEvaluation).toEqual(baseline.omissionEvaluation);
      expect(reversedRun.cashflowProjection).toEqual(baseline.cashflowProjection);

      // Mutating returned object must not affect subsequent runs
      (baseline.omissionEvaluation.confirmedOmissions as unknown[]).pop();
      const freshRun = runSyntheticSectorScenario(fixture);
      expect(freshRun.omissionEvaluation.confirmedOmissions).toHaveLength(2);
    });

    it('downgrades unbilled delivered work to missing_evidence and suspends conclusions when invoice_ledger snapshot is missing or incomplete', () => {
      const fixture = buildEventProductionFixture();
      const incompleteDataset: OmittedRevenueDataset = {
        ...fixture.dataset,
        ledgerSnapshots: fixture.dataset.ledgerSnapshots.map((s) =>
          s.sourceKind === 'invoice_ledger' ? { ...s, completeness: 'partial' as const } : s,
        ),
      };
      const res = evaluateOmittedRevenue({
        dataset: incompleteDataset,
        authorization: fixture.authorization,
        authorityRegistry: fixture.authorityRegistry,
      });
      expect(res.ok).toBe(true);
      expect(res.conclusionsSuspended).toBe(true);
      expect(res.actionable).toBe(false);
      expect(res.suspendedReasons).toContain('INVOICE_LEDGER_MISSING_OR_INCOMPLETE:snap-ev-inv-001');
      expect(res.confirmedOmissions).toHaveLength(0);
      expect(res.totalConfirmedOmittedClp).toBe(0);
      expect(
        res.discardedAlerts.filter((a) => a.reasonCode === 'INVOICE_LEDGER_MISSING_OR_INCOMPLETE'),
      ).toHaveLength(2);

      // Downstream 13-week projection MUST also suspend conclusions when invoice_ledger is incomplete
      const cfPartial = project13WeekCashflow({
        request: {
          ...fixture.cashflowRequest,
          ledgerSnapshots: incompleteDataset.ledgerSnapshots,
        },
        omissionEvaluation: res,
        authorization: fixture.authorization,
        authorityRegistry: fixture.authorityRegistry,
      });
      expect(cfPartial.ok).toBe(true);
      expect(cfPartial.conclusionsSuspended).toBe(true);
      expect(cfPartial.actionable).toBe(false);
      expect(cfPartial.suspendedReasons).toContain(
        'INVOICE_LEDGER_MISSING_OR_INCOMPLETE:snap-ev-inv-001',
      );

      // Even when NO order has unbilled work, a completely missing invoice_ledger MUST suspend conclusions
      const fullyBilledOnlyDataset: OmittedRevenueDataset = {
        ...fixture.dataset,
        orders: fixture.dataset.orders.filter((o) => o.orderId === 'ord-ev-004'),
        deliveries: fixture.dataset.deliveries.filter((d) => d.orderId === 'ord-ev-004'),
        receptions: fixture.dataset.receptions.filter((r) => r.orderId === 'ord-ev-004'),
        changeOrders: [],
        invoices: fixture.dataset.invoices.filter((i) => i.orderId === 'ord-ev-004'),
        payments: fixture.dataset.payments.filter((p) => p.orderId === 'ord-ev-004'),
        ledgerSnapshots: fixture.dataset.ledgerSnapshots.filter(
          (s) => s.sourceKind !== 'invoice_ledger',
        ),
      };
      const missingLedgerRes = evaluateOmittedRevenue({
        dataset: fullyBilledOnlyDataset,
        authorization: fixture.authorization,
        authorityRegistry: fixture.authorityRegistry,
      });
      expect(missingLedgerRes.ok).toBe(true);
      expect(missingLedgerRes.conclusionsSuspended).toBe(true);
      expect(missingLedgerRes.actionable).toBe(false);
      expect(missingLedgerRes.suspendedReasons).toContain(
        'INVOICE_LEDGER_MISSING_OR_INCOMPLETE:proj-ev-festival-sur',
      );

      const missingLedgerCf = project13WeekCashflow({
        request: {
          ...fixture.cashflowRequest,
          ledgerSnapshots: fullyBilledOnlyDataset.ledgerSnapshots,
        },
        omissionEvaluation: missingLedgerRes,
        authorization: fixture.authorization,
        authorityRegistry: fixture.authorityRegistry,
      });
      expect(missingLedgerCf.ok).toBe(true);
      expect(missingLedgerCf.conclusionsSuspended).toBe(true);
      expect(missingLedgerCf.actionable).toBe(false);
    });

    it('rejects timestamp mismatch between omission evaluation and 13-week projection', () => {
      const fixture = buildEventProductionFixture();
      const om = evaluateOmittedRevenue({
        dataset: fixture.dataset,
        authorization: fixture.authorization,
        authorityRegistry: fixture.authorityRegistry,
      });
      const mismatched = project13WeekCashflow({
        request: {
          ...fixture.cashflowRequest,
          evaluatedAt: '2026-11-04T14:00:00.000Z',
        },
        omissionEvaluation: om,
        authorization: fixture.authorization,
        authorityRegistry: fixture.authorityRegistry,
      });
      expect(mismatched.ok).toBe(false);
      expect(mismatched.errorCode).toBe('INVALID_INPUT');
    });
  });

  describe('Controlled contrasts: missing evidence, late correction, duplicate order, expired data', () => {
    it('verifies all four controlled contrasts deterministically', () => {
      const report = runControlledContrasts();

      // Baseline
      expect(report.baseline.totalConfirmedOmittedClp).toBe(8_300_000);
      expect(report.baseline.baseWeek13EndingClp).toBe(-1_500_000);
      expect(report.baseline.recoveryWeek13EndingClp).toBe(6_800_000);
      expect(report.baseline.conclusionsSuspended).toBe(false);

      // 1. Missing required evidence (removing rec-ev-002 drops confirmed omissions by 4.8M)
      expect(report.missingRequiredEvidence.totalConfirmedOmittedClp).toBe(3_500_000);
      expect(report.missingRequiredEvidence.omittedDeltaVsBaselineClp).toBe(-4_800_000);
      expect(report.missingRequiredEvidence.confirmedOmissionOrderIds).toEqual(['ord-ev-001']);
      expect(report.missingRequiredEvidence.newMissingEvidenceAlertFound).toBe(true);
      expect(report.missingRequiredEvidence.recoveryWeek13DeltaVsBaselineClp).toBe(-4_800_000);

      // 2. Late correction (invisible at T1, moves from omission to committed receivable at T2 with zero double count)
      expect(report.lateCorrection.t1ConfirmedOmittedClp).toBe(8_300_000);
      expect(report.lateCorrection.t2ConfirmedOmittedClp).toBe(3_500_000);
      expect(report.lateCorrection.t1BaseCommittedReceivablesClp).toBe(6_000_000);
      expect(report.lateCorrection.t2BaseCommittedReceivablesClp).toBe(10_800_000);
      expect(report.lateCorrection.t1BaseWeek13EndingClp).toBe(-1_500_000);
      expect(report.lateCorrection.t2BaseWeek13EndingClp).toBe(3_300_000);
      expect(report.lateCorrection.t1RecoveryWeek13EndingClp).toBe(6_800_000);
      expect(report.lateCorrection.t2RecoveryWeek13EndingClp).toBe(6_800_000);

      // 3. Duplicate order injection (discardedAlerts +1, zero delta on omissions & 13-week balances)
      expect(report.duplicateOrder.withDuplicateDiscardedAlertCount).toBe(
        report.duplicateOrder.baselineDiscardedAlertCount + 1,
      );
      expect(report.duplicateOrder.omittedDeltaVsBaselineClp).toBe(0);
      expect(report.duplicateOrder.week13BaseDeltaVsBaselineClp).toBe(0);
      expect(report.duplicateOrder.week13RecoveryDeltaVsBaselineClp).toBe(0);

      // 4. Expired evidence suspension
      expect(report.expiredEvidenceSuspension.omissionConclusionsSuspended).toBe(true);
      expect(report.expiredEvidenceSuspension.cashflowConclusionsSuspended).toBe(true);
      expect(report.expiredEvidenceSuspension.cashflowActionable).toBe(false);
      expect(
        report.expiredEvidenceSuspension.suspendedReasons.some((r) =>
          r.startsWith('BANK_BALANCE_SNAPSHOT_EXPIRED:'),
        ),
      ).toBe(true);
      expect(
        report.expiredEvidenceSuspension.suspendedReasons.some((r) =>
          r.startsWith('INVOICE_LEDGER_SNAPSHOT_EXPIRED:'),
        ),
      ).toBe(true);
      expect(report.expiredEvidenceSuspension.recoveryScenarioAddsZeroWhileSuspended).toBe(true);
    });
  });

  describe('Regulated access independent evaluation gate (fail-closed)', () => {
    it('blocks regulated access without an independent verified evaluation and always forbids writes/contact', () => {
      const tenantId = '11111111-1111-4111-8111-111111111111';
      const legalEntityId = '22222222-2222-4222-8222-222222222222';
      const evaluatedAt = '2026-11-03T14:00:00.000Z';

      // No evaluation -> fail closed
      const missingEval = evaluateRegulatedAccessGate({
        channel: 'sii_live_sync',
        tenantId,
        legalEntityId,
        requestorActorId: 'usr-ev-controller-01',
        evaluatedAt,
      });
      expect(missingEval.allowed).toBe(false);
      expect(missingEval.code).toBe('INDEPENDENT_EVALUATION_REQUIRED');
      expect(missingEval.allowsBillingOrCollection).toBe(false);
      expect(missingEval.allowsPaymentExecution).toBe(false);

      // Generate independent evaluator keypair
      const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
      const publicKeyJwk = publicKey.export({ format: 'jwk' }) as Ed25519PublicJwk;
      const privateKeyPem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
      const keyThumbprint = computeEd25519JwkThumbprint(publicKeyJwk);

      const registry: IndependentEvaluatorRegistry = {
        schemaVersion: 'cotejo.independent_evaluator_registry.v1',
        evaluators: [
          {
            evaluatorId: 'eval-independent-audit-01',
            publicKeyJwk,
            keyThumbprint,
            status: 'active',
          },
        ],
      };

      const validEval = createSignedIndependentEvaluation({
        evaluationId: 'reval-sii-read-001',
        evaluatorId: 'eval-independent-audit-01',
        tenantId,
        legalEntityId,
        channel: 'sii_live_sync',
        verdict: 'approved',
        evaluatorIndependenceConfirmed: true,
        scopeSummary: 'Read-only SII RCV/RPETC verification under formal homologation',
        issuedAt: '2026-11-01T00:00:00.000Z',
        validUntil: '2026-11-30T23:59:59.000Z',
        privateKeyPem,
        publicKeyJwk,
      });

      // Regulated writes and third-party collection notices are ALWAYS forbidden
      const forbiddenWrite = evaluateRegulatedAccessGate({
        channel: 'erp_regulated_write',
        tenantId,
        legalEntityId,
        requestorActorId: 'usr-ev-controller-01',
        evaluatedAt,
        evaluation: validEval,
        evaluatorRegistry: registry,
      });
      expect(forbiddenWrite.allowed).toBe(false);
      expect(forbiddenWrite.code).toBe('FORBIDDEN_AUTONOMOUS_ACTION');

      const forbiddenNotice = evaluateRegulatedAccessGate({
        channel: 'third_party_collection_notice',
        tenantId,
        legalEntityId,
        requestorActorId: 'usr-ev-controller-01',
        evaluatedAt,
      });
      expect(forbiddenNotice.allowed).toBe(false);
      expect(forbiddenNotice.code).toBe('FORBIDDEN_AUTONOMOUS_ACTION');

      // Self-evaluation MUST fail closed
      const selfEval = evaluateRegulatedAccessGate({
        channel: 'sii_live_sync',
        tenantId,
        legalEntityId,
        requestorActorId: 'eval-independent-audit-01',
        evaluatedAt,
        evaluation: validEval,
        evaluatorRegistry: registry,
      });
      expect(selfEval.allowed).toBe(false);
      expect(selfEval.code).toBe('EVALUATOR_NOT_INDEPENDENT');

      // Expired evaluation MUST fail closed
      const expiredEval = evaluateRegulatedAccessGate({
        channel: 'sii_live_sync',
        tenantId,
        legalEntityId,
        requestorActorId: 'usr-ev-controller-01',
        evaluatedAt: '2026-12-05T00:00:00.000Z',
        evaluation: validEval,
        evaluatorRegistry: registry,
      });
      expect(expiredEval.allowed).toBe(false);
      expect(expiredEval.code).toBe('EVALUATION_EXPIRED_OR_NOT_YET_VALID');

      // Valid independent evaluation passes read-only channel while keeping billing/payment false
      const verified = evaluateRegulatedAccessGate({
        channel: 'sii_live_sync',
        tenantId,
        legalEntityId,
        requestorActorId: 'usr-ev-controller-01',
        evaluatedAt,
        evaluation: validEval,
        evaluatorRegistry: registry,
      });
      expect(verified.allowed).toBe(true);
      expect(verified.code).toBe('REGULATED_READ_EVALUATION_VERIFIED');
      expect(verified.allowsBillingOrCollection).toBe(false);
      expect(verified.allowsPaymentExecution).toBe(false);
    });
  });

  describe('Credit notes and orphan stage handling', () => {
    it('reduces billed and receivable balances when a visible credit note is recorded', () => {
      const fixture = buildEventProductionFixture();
      const datasetWithCreditNote: OmittedRevenueDataset = {
        ...fixture.dataset,
        invoices: [
          ...fixture.dataset.invoices,
          {
            invoiceId: 'inv-ev-001-cn',
            tenantId: fixture.dataset.tenantId,
            legalEntityId: fixture.dataset.legalEntityId,
            projectId: fixture.dataset.requestedProjectIds[0]!,
            orderId: 'ord-ev-001',
            coveredChangeOrderIds: [],
            invoiceNumber: 'NC-EV-1001',
            status: 'credit_note',
            amountClp: 1_000_000,
            dueDate: '2026-11-18',
            recordedAt: '2026-11-02T18:00:00.000Z',
            effectiveAt: '2026-11-02T18:00:00.000Z',
            evidenceSha256: sha256HexOfCanonical('inv-ev-001-cn'),
          },
        ],
      };

      const res = evaluateOmittedRevenue({
        dataset: datasetWithCreditNote,
        authorization: fixture.authorization,
        authorityRegistry: fixture.authorityRegistry,
      });
      expect(res.ok).toBe(true);
      // Net billed for ord-ev-001 drops from 12M to 11M -> omitted increases from 3.5M to 4.5M
      const prop1 = res.confirmedOmissions.find((p) => p.orderId === 'ord-ev-001')!;
      expect(prop1.netBilledAmountClp).toBe(11_000_000);
      expect(prop1.omittedAmountClp).toBe(4_500_000);
      // Remaining committed receivable on inv-ev-001 drops from 6M to 5M
      expect(res.totalCommittedReceivablesClp).toBe(5_000_000);
    });

    it('preserves invoices and payments attached to a duplicate order ID by resolving them to the canonical order', () => {
      const fixture = buildEventProductionFixture();
      const datasetWithInvoiceOnDup: OmittedRevenueDataset = {
        ...fixture.dataset,
        invoices: [
          ...fixture.dataset.invoices,
          {
            invoiceId: 'inv-ev-002-on-dup',
            tenantId: fixture.dataset.tenantId,
            legalEntityId: fixture.dataset.legalEntityId,
            projectId: fixture.dataset.requestedProjectIds[0]!,
            orderId: 'ord-ev-002-dup',
            coveredChangeOrderIds: [],
            invoiceNumber: 'F-EV-1002-DUPREF',
            status: 'issued',
            amountClp: 4_800_000,
            dueDate: '2026-11-24', // Week 4
            recordedAt: '2026-11-02T14:00:00.000Z',
            effectiveAt: '2026-11-02T14:00:00.000Z',
            evidenceSha256: sha256HexOfCanonical('inv-ev-002-on-dup'),
          },
        ],
        payments: [
          ...fixture.dataset.payments,
          {
            paymentId: 'pay-ev-002-on-dup',
            tenantId: fixture.dataset.tenantId,
            legalEntityId: fixture.dataset.legalEntityId,
            projectId: fixture.dataset.requestedProjectIds[0]!,
            orderId: 'ord-ev-002-dup',
            invoiceId: 'inv-ev-002-on-dup',
            amountClp: 1_800_000,
            settlementStatus: 'confirmed',
            settledDate: '2026-11-02',
            recordedAt: '2026-11-02T18:00:00.000Z',
            effectiveAt: '2026-11-02T18:00:00.000Z',
            evidenceSha256: sha256HexOfCanonical('pay-ev-002-on-dup'),
          },
        ],
      };

      const om = evaluateOmittedRevenue({
        dataset: datasetWithInvoiceOnDup,
        authorization: fixture.authorization,
        authorityRegistry: fixture.authorityRegistry,
      });
      expect(om.ok).toBe(true);
      // ord-ev-002 is now fully billed through the canonicalized invoice -> only ord-ev-001 (3.5M) remains omitted
      expect(om.confirmedOmissions.map((p) => p.orderId)).toEqual(['ord-ev-001']);
      expect(om.totalConfirmedOmittedClp).toBe(3_500_000);
      // Neither the invoice nor its payment is discarded as an orphan
      expect(
        om.discardedAlerts.some((a) => a.reasonCode === 'ORPHAN_STAGE_REFERENCE'),
      ).toBe(false);
      // Remaining 3.0M receivable (4.8M - 1.8M) flows into derivedInvoiceReceivables under canonical ord-ev-002
      const dupInvRec = om.derivedInvoiceReceivables.find(
        (r) => r.invoiceId === 'inv-ev-002-on-dup',
      );
      expect(dupInvRec).toBeDefined();
      expect(dupInvRec!.orderId).toBe('ord-ev-002');
      expect(dupInvRec!.remainingReceivableClp).toBe(3_000_000);

      const cf = project13WeekCashflow({
        request: fixture.cashflowRequest,
        omissionEvaluation: om,
        authorization: fixture.authorization,
        authorityRegistry: fixture.authorityRegistry,
      });
      expect(cf.ok).toBe(true);
      const base = cf.scenarios.find((s) => s.scenarioId === 'base_committed')!;
      // Base Week 13 improves by +3.0M from -1.5M to +1.5M
      expect(base.week13EndingBalanceClp).toBe(1_500_000);
    });

    it('suppresses scheduled receivables for invoices already fully settled in the 6-stage evidence chain', () => {
      const fixture = buildEventProductionFixture();
      const om = evaluateOmittedRevenue({
        dataset: fixture.dataset,
        authorization: fixture.authorization,
        authorityRegistry: fixture.authorityRegistry,
      });
      expect(om.ok).toBe(true);
      expect(om.reconciledInvoiceIds).toContain('inv-ev-004');

      // Inject a stale scheduled receivable for fully-paid inv-ev-004 (CLP 3.0M)
      const cfWithStaleScheduled = project13WeekCashflow({
        request: {
          ...fixture.cashflowRequest,
          scheduledCommitments: [
            ...fixture.cashflowRequest.scheduledCommitments,
            {
              commitmentId: 'cmt-ev-stale-paid-inv-004',
              tenantId: fixture.dataset.tenantId,
              legalEntityId: fixture.dataset.legalEntityId,
              projectId: fixture.dataset.requestedProjectIds[0]!,
              direction: 'inflow',
              category: 'issued_invoice_receivable',
              counterpartyRef: 'cli-ev-municipio-sintetico',
              description: 'Copia programada obsoleta de factura ya pagada F-EV-1004',
              amountClp: 3_000_000,
              dueDate: '2026-11-18', // Week 3
              sourceRecordId: 'inv-ev-004',
              snapshotId: 'snap-ev-pay-001',
              recordedAt: '2026-11-01T10:30:00.000Z',
              effectiveAt: '2026-11-01T10:30:00.000Z',
              evidenceSha256: sha256HexOfCanonical('cmt-ev-stale-paid-inv-004'),
            },
          ],
        },
        omissionEvaluation: om,
        authorization: fixture.authorization,
        authorityRegistry: fixture.authorityRegistry,
      });

      expect(cfWithStaleScheduled.ok).toBe(true);
      const base = cfWithStaleScheduled.scenarios.find((s) => s.scenarioId === 'base_committed')!;
      // Must NOT restore CLP 3,000,000 of phantom cash inflow in Week 3 or Week 13
      expect(base.weeks[2]!.endingScenarioBalanceClp).toBe(11_800_000);
      expect(base.week13EndingBalanceClp).toBe(-1_500_000);
      const allAdjSourceIds = cfWithStaleScheduled.commitments.flatMap((w) =>
        w.adjustments.map((a) => a.sourceRecordId),
      );
      expect(allAdjSourceIds).not.toContain('cmt-ev-stale-paid-inv-004');
      expect(allAdjSourceIds).not.toContain('inv-ev-004');
    });

    it('suspends 13-week conclusions when payable_commitments snapshot is missing, incomplete, or expired even with empty scheduledCommitments', () => {
      const fixture = buildEventProductionFixture();
      const om = evaluateOmittedRevenue({
        dataset: fixture.dataset,
        authorization: fixture.authorization,
        authorityRegistry: fixture.authorityRegistry,
      });
      expect(om.ok).toBe(true);

      // 1. Empty scheduledCommitments + missing payable_commitments snapshot
      const cfMissingPayable = project13WeekCashflow({
        request: {
          ...fixture.cashflowRequest,
          scheduledCommitments: [],
          ledgerSnapshots: fixture.cashflowRequest.ledgerSnapshots.filter(
            (s) => s.sourceKind !== 'payable_commitments',
          ),
        },
        omissionEvaluation: om,
        authorization: fixture.authorization,
        authorityRegistry: fixture.authorityRegistry,
      });
      expect(cfMissingPayable.ok).toBe(true);
      expect(cfMissingPayable.conclusionsSuspended).toBe(true);
      expect(cfMissingPayable.actionable).toBe(false);
      expect(cfMissingPayable.suspendedReasons).toContain(
        'PAYABLE_COMMITMENTS_SNAPSHOT_MISSING:proj-ev-festival-sur',
      );
      const baseMissing = cfMissingPayable.scenarios.find((s) => s.scenarioId === 'base_committed')!;
      const recMissing = cfMissingPayable.scenarios.find(
        (s) => s.scenarioId === 'with_confirmed_omissions_recovered',
      )!;
      expect(recMissing.week13EndingBalanceClp).toBe(baseMissing.week13EndingBalanceClp);

      // 2. Empty scheduledCommitments + partial payable_commitments snapshot
      const cfPartialPayable = project13WeekCashflow({
        request: {
          ...fixture.cashflowRequest,
          scheduledCommitments: [],
          ledgerSnapshots: fixture.cashflowRequest.ledgerSnapshots.map((s) =>
            s.sourceKind === 'payable_commitments' ? { ...s, completeness: 'partial' as const } : s,
          ),
        },
        omissionEvaluation: om,
        authorization: fixture.authorization,
        authorityRegistry: fixture.authorityRegistry,
      });
      expect(cfPartialPayable.ok).toBe(true);
      expect(cfPartialPayable.conclusionsSuspended).toBe(true);
      expect(cfPartialPayable.actionable).toBe(false);
      expect(cfPartialPayable.suspendedReasons).toContain(
        'PAYABLE_COMMITMENTS_SNAPSHOT_INCOMPLETE:snap-ev-pay-001',
      );

      // 3. Empty scheduledCommitments + expired payable_commitments snapshot
      const cfExpiredPayable = project13WeekCashflow({
        request: {
          ...fixture.cashflowRequest,
          scheduledCommitments: [],
          ledgerSnapshots: fixture.cashflowRequest.ledgerSnapshots.map((s) =>
            s.sourceKind === 'payable_commitments'
              ? { ...s, validUntil: '2026-11-03T13:59:59.000Z' }
              : s,
          ),
        },
        omissionEvaluation: om,
        authorization: fixture.authorization,
        authorityRegistry: fixture.authorityRegistry,
      });
      expect(cfExpiredPayable.ok).toBe(true);
      expect(cfExpiredPayable.conclusionsSuspended).toBe(true);
      expect(cfExpiredPayable.actionable).toBe(false);
      expect(cfExpiredPayable.suspendedReasons).toContain(
        'PAYABLE_COMMITMENTS_SNAPSHOT_EXPIRED:snap-ev-pay-001',
      );

      // 4. Commitment pointing to a non-payable_commitments snapshot (e.g. bank_balance) MUST suspend conclusions
      const cfWrongSourceKind = project13WeekCashflow({
        request: {
          ...fixture.cashflowRequest,
          scheduledCommitments: fixture.cashflowRequest.scheduledCommitments.map((c, idx) =>
            idx === 0 ? { ...c, snapshotId: 'snap-ev-bank-001' } : c,
          ),
        },
        omissionEvaluation: om,
        authorization: fixture.authorization,
        authorityRegistry: fixture.authorityRegistry,
      });
      expect(cfWrongSourceKind.ok).toBe(true);
      expect(cfWrongSourceKind.conclusionsSuspended).toBe(true);
      expect(cfWrongSourceKind.actionable).toBe(false);
      expect(cfWrongSourceKind.suspendedReasons).toContain(
        'COMMITMENT_SNAPSHOT_MISSING_OR_INCOMPLETE:snap-ev-bank-001',
      );
    });

    it('merges transitive duplicate-order aliases across external and semantic keys regardless of bridge arrival order', () => {
      const fixture = buildEventProductionFixture();
      const baseOrder = fixture.dataset.orders.find((o) => o.orderId === 'ord-ev-002')!;

      // Chain A (ext=OC-FEST-2026-002, sem=S1), B (ext=OC-ALIAS-Y, sem=S1), C (ext=OC-ALIAS-Y, sem=S2)
      const orderB = {
        ...baseOrder,
        orderId: 'ord-ev-002-bridge-b',
        externalOrderNumber: 'OC-ALIAS-Y',
        recordedAt: '2026-10-23T10:00:00.000Z',
        evidenceSha256: sha256HexOfCanonical('ord-ev-002-bridge-b'),
      };
      const orderC = {
        ...baseOrder,
        orderId: 'ord-ev-002-chained-c',
        externalOrderNumber: 'OC-ALIAS-Y',
        scopeKey: 'streaming-multicamara-hd-reclasificado',
        recordedAt: '2026-10-24T10:00:00.000Z',
        evidenceSha256: sha256HexOfCanonical('ord-ev-002-chained-c'),
      };

      // Case 1: A -> B -> C (discarded B introduces ext=OC-ALIAS-Y used by C)
      const resABC = evaluateOmittedRevenue({
        dataset: {
          ...fixture.dataset,
          orders: [...fixture.dataset.orders, orderB, orderC],
          invoices: [
            ...fixture.dataset.invoices,
            {
              invoiceId: 'inv-ev-002-via-c',
              tenantId: fixture.dataset.tenantId,
              legalEntityId: fixture.dataset.legalEntityId,
              projectId: fixture.dataset.requestedProjectIds[0]!,
              orderId: 'ord-ev-002-chained-c',
              coveredChangeOrderIds: [],
              invoiceNumber: 'F-EV-1002-C',
              status: 'issued',
              amountClp: 4_800_000,
              dueDate: '2026-11-24',
              recordedAt: '2026-11-02T14:00:00.000Z',
              effectiveAt: '2026-11-02T14:00:00.000Z',
              evidenceSha256: sha256HexOfCanonical('inv-ev-002-via-c'),
            },
          ],
        },
        authorization: fixture.authorization,
        authorityRegistry: fixture.authorityRegistry,
      });
      expect(resABC.ok).toBe(true);
      expect(resABC.confirmedOmissions.map((p) => p.orderId)).toEqual(['ord-ev-001']);
      expect(resABC.totalConfirmedOmittedClp).toBe(3_500_000);
      expect(
        resABC.discardedAlerts.find((a) => a.orderId === 'ord-ev-002-bridge-b')?.duplicateOfOrderId,
      ).toBe('ord-ev-002');
      expect(
        resABC.discardedAlerts.find((a) => a.orderId === 'ord-ev-002-chained-c')?.duplicateOfOrderId,
      ).toBe('ord-ev-002');
      expect(
        resABC.derivedInvoiceReceivables.find((r) => r.invoiceId === 'inv-ev-002-via-c')?.orderId,
      ).toBe('ord-ev-002');

      // Case 2: A -> C -> B (B arrives AFTER C and bridges A and C transitively)
      const orderCEarlier = {
        ...orderC,
        recordedAt: '2026-10-23T08:00:00.000Z',
      };
      const orderBLater = {
        ...orderB,
        recordedAt: '2026-10-25T10:00:00.000Z',
      };
      const resACB = evaluateOmittedRevenue({
        dataset: {
          ...fixture.dataset,
          orders: [...fixture.dataset.orders, orderCEarlier, orderBLater],
        },
        authorization: fixture.authorization,
        authorityRegistry: fixture.authorityRegistry,
      });
      expect(resACB.ok).toBe(true);
      expect(
        resACB.discardedAlerts.find((a) => a.orderId === 'ord-ev-002-chained-c')?.duplicateOfOrderId,
      ).toBe('ord-ev-002');
      expect(
        resACB.discardedAlerts.find((a) => a.orderId === 'ord-ev-002-bridge-b')?.duplicateOfOrderId,
      ).toBe('ord-ev-002');
      expect(resACB.totalConfirmedOmittedClp).toBe(8_300_000);
    });

    it('enforces the effective-time cutoff so future-effective payments, deliveries, and receptions do not apply prematurely', () => {
      const fixture = buildEventProductionFixture();

      // Payment recorded on Nov 3 (<= asOfRecordedAt) but effective & settled on Nov 6 (> evaluatedAt)
      // MUST NOT reduce the CLP 6,000,000 outstanding receivable on Nov 3!
      const datasetWithFuturePayment: OmittedRevenueDataset = {
        ...fixture.dataset,
        payments: [
          ...fixture.dataset.payments,
          {
            paymentId: 'pay-ev-001-future-effective',
            tenantId: fixture.dataset.tenantId,
            legalEntityId: fixture.dataset.legalEntityId,
            projectId: fixture.dataset.requestedProjectIds[0]!,
            orderId: 'ord-ev-001',
            invoiceId: 'inv-ev-001',
            amountClp: 6_000_000,
            settlementStatus: 'confirmed',
            settledDate: '2026-11-06',
            recordedAt: '2026-11-03T12:00:00.000Z',
            effectiveAt: '2026-11-06T12:00:00.000Z',
            evidenceSha256: sha256HexOfCanonical('pay-ev-001-future-effective'),
          },
        ],
        // Also move ord-ev-002's reception effectiveAt into the future -> cannot confirm omission on Nov 3!
        receptions: fixture.dataset.receptions.map((r) =>
          r.receptionId === 'rec-ev-002'
            ? { ...r, effectiveAt: '2026-11-06T10:00:00.000Z' }
            : r,
        ),
      };

      const omNov3 = evaluateOmittedRevenue({
        dataset: datasetWithFuturePayment,
        authorization: fixture.authorization,
        authorityRegistry: fixture.authorityRegistry,
      });
      expect(omNov3.ok).toBe(true);
      // Future-effective payment MUST NOT reduce the 6M receivable at Nov 3
      expect(omNov3.totalCommittedReceivablesClp).toBe(6_000_000);
      // Future-effective rec-ev-002 MUST NOT confirm ord-ev-002 omission at Nov 3
      expect(omNov3.confirmedOmissions.map((p) => p.orderId)).toEqual(['ord-ev-001']);
      expect(omNov3.totalConfirmedOmittedClp).toBe(3_500_000);

      // Once evaluatedAt advances to Nov 6T14:00Z, both the payment and rec-ev-002 take effect
      const omNov6 = evaluateOmittedRevenue({
        dataset: {
          ...datasetWithFuturePayment,
          asOfRecordedAt: '2026-11-06T14:00:00.000Z',
          evaluatedAt: '2026-11-06T14:00:00.000Z',
        },
        authorization: fixture.authorization,
        authorityRegistry: fixture.authorityRegistry,
      });
      expect(omNov6.ok).toBe(true);
      expect(omNov6.totalCommittedReceivablesClp).toBe(0);
      expect(omNov6.confirmedOmissions.map((p) => p.orderId)).toEqual(['ord-ev-001', 'ord-ev-002']);
      expect(omNov6.totalConfirmedOmittedClp).toBe(8_300_000);
    });

    it('rejects duplicate snapshot IDs in project13WeekCashflow fail-closed regardless of array order', () => {
      const fixture = buildEventProductionFixture();
      const om = evaluateOmittedRevenue({
        dataset: fixture.dataset,
        authorization: fixture.authorization,
        authorityRegistry: fixture.authorityRegistry,
      });
      expect(om.ok).toBe(true);

      const bankSnap = fixture.cashflowRequest.ledgerSnapshots.find(
        (s) => s.snapshotId === 'snap-ev-bank-001',
      )!;
      const partialDuplicateBankSnap = {
        ...bankSnap,
        completeness: 'partial' as const,
      };

      const cfPartialFirst = project13WeekCashflow({
        request: {
          ...fixture.cashflowRequest,
          ledgerSnapshots: [partialDuplicateBankSnap, ...fixture.cashflowRequest.ledgerSnapshots],
        },
        omissionEvaluation: om,
        authorization: fixture.authorization,
        authorityRegistry: fixture.authorityRegistry,
      });
      expect(cfPartialFirst.ok).toBe(false);
      expect(cfPartialFirst.errorCode).toBe('INVALID_INPUT');

      const cfCompleteFirst = project13WeekCashflow({
        request: {
          ...fixture.cashflowRequest,
          ledgerSnapshots: [...fixture.cashflowRequest.ledgerSnapshots, partialDuplicateBankSnap],
        },
        omissionEvaluation: om,
        authorization: fixture.authorization,
        authorityRegistry: fixture.authorityRegistry,
      });
      expect(cfCompleteFirst.ok).toBe(false);
      expect(cfCompleteFirst.errorCode).toBe('INVALID_INPUT');
    });

    it('rejects confirmed bank balances whose asOfDate is after evaluatedAt or recordedAt is after asOfRecordedAt', () => {
      const fixture = buildEventProductionFixture();
      const om = evaluateOmittedRevenue({
        dataset: fixture.dataset,
        authorization: fixture.authorization,
        authorityRegistry: fixture.authorityRegistry,
      });
      expect(om.ok).toBe(true);

      // Future observation date (Nov 6 while evaluatedAt is Nov 3) MUST fail closed
      const cfFutureAsOfDate = project13WeekCashflow({
        request: {
          ...fixture.cashflowRequest,
          confirmedBankBalance: {
            ...fixture.cashflowRequest.confirmedBankBalance,
            asOfDate: '2026-11-06',
          },
        },
        omissionEvaluation: om,
        authorization: fixture.authorization,
        authorityRegistry: fixture.authorityRegistry,
      });
      expect(cfFutureAsOfDate.ok).toBe(false);
      expect(cfFutureAsOfDate.errorCode).toBe('INVALID_INPUT');
      expect(cfFutureAsOfDate.actionable).toBe(false);
      expect(cfFutureAsOfDate.confirmedObservedBalance).toBeNull();
      expect(cfFutureAsOfDate.scenarios).toEqual([]);

      // Future recordedAt (> asOfRecordedAt) MUST also fail closed
      const cfFutureRecordedAt = project13WeekCashflow({
        request: {
          ...fixture.cashflowRequest,
          confirmedBankBalance: {
            ...fixture.cashflowRequest.confirmedBankBalance,
            recordedAt: '2026-11-04T12:00:00.000Z',
          },
        },
        omissionEvaluation: om,
        authorization: fixture.authorization,
        authorityRegistry: fixture.authorityRegistry,
      });
      expect(cfFutureRecordedAt.ok).toBe(false);
      expect(cfFutureRecordedAt.errorCode).toBe('INVALID_INPUT');
      expect(cfFutureRecordedAt.confirmedObservedBalance).toBeNull();
    });

    it('suspends conclusions when confirmed bank balance predates reconciled payments in omission evaluation', () => {
      const fixture = buildEventProductionFixture();
      const om = evaluateOmittedRevenue({
        dataset: fixture.dataset,
        authorization: fixture.authorization,
        authorityRegistry: fixture.authorityRegistry,
      });
      expect(om.ok).toBe(true);
      expect(om.latestReconciledPaymentSettledDate).toBe('2026-11-02');

      // October 31 bank balance predates the reconciled November 2 payments -> MUST suspend conclusions!
      const cfMisalignedCutoff = project13WeekCashflow({
        request: {
          ...fixture.cashflowRequest,
          confirmedBankBalance: {
            ...fixture.cashflowRequest.confirmedBankBalance,
            asOfDate: '2026-10-31',
          },
        },
        omissionEvaluation: om,
        authorization: fixture.authorization,
        authorityRegistry: fixture.authorityRegistry,
      });
      expect(cfMisalignedCutoff.ok).toBe(true);
      expect(cfMisalignedCutoff.conclusionsSuspended).toBe(true);
      expect(cfMisalignedCutoff.actionable).toBe(false);
      expect(cfMisalignedCutoff.suspendedReasons).toContain(
        'BANK_BALANCE_PREDATES_RECONCILED_PAYMENTS:2026-10-31<2026-11-02',
      );
      const base = cfMisalignedCutoff.scenarios.find((s) => s.scenarioId === 'base_committed')!;
      const rec = cfMisalignedCutoff.scenarios.find(
        (s) => s.scenarioId === 'with_confirmed_omissions_recovered',
      )!;
      expect(rec.week13EndingBalanceClp).toBe(base.week13EndingBalanceClp);
    });
  });
});
