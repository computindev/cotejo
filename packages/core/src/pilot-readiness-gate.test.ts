import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  evaluatePilotReadinessGate,
  REQUIRED_INCIDENT_DRILL_PHASES,
  REQUIRED_REVIEW_BOUNDARIES,
  REQUIRED_VERIFICATION_SUITES,
  type PilotReadinessInput,
} from './pilot-readiness-gate.js';

function buildAllGreenInput(): PilotReadinessInput {
  return {
    releaseVersion: '0.1.0-pilot-rc1',
    commitSha: 'c51677b1234567890abcdef1234567890abcdef1',
    bundleSha256: 'a'.repeat(64),
    scopeDescription:
      'Operacion autonoma por archivos sin servicios externos, verificacion de suites y ensayo de incidentes.',
    outboundEgressBlockedVerified: true,
    zeroHostedDependenciesVerified: true,
    safeInterruptionPrioritized: true,
    batchesEnabledWithMissingEvidence: 0,
    suites: REQUIRED_VERIFICATION_SUITES.map((suite) => ({
      suite,
      passed: true,
      elapsedMs: 1200,
    })),
    incidentDrillPhases: REQUIRED_INCIDENT_DRILL_PHASES.map((phase) => ({
      phase,
      ownerRole: 'ops-recovery-lead',
      elapsedMs: 850,
      passed: true,
      historyPreserved: true,
      obsoleteAuthorizationsRevived: 0,
    })),
    independentReviews: REQUIRED_REVIEW_BOUNDARIES.map((boundary) => ({
      boundary,
      reviewerRoleRef: 'independent-security-reviewer',
      reviewerKind: 'independent_human',
      independentOfAuthor: true,
      status: 'approved',
      openCriticalFindings: 0,
      resolvedCriticalFindings: 1,
      criticalFindingsChannel: 'private_security_channel',
      reviewedAt: '2026-12-28T23:00:00.000Z',
      validUntil: '2027-01-28T23:00:00.000Z',
      reviewedReleaseVersion: '0.1.0-pilot-rc1',
      reviewedCommitSha: 'c51677b1234567890abcdef1234567890abcdef1',
      reviewedBundleSha256: 'a'.repeat(64),
    })),
    evaluatedAt: '2026-12-28T23:30:00.000Z',
  };
}

describe('Pilot Readiness & Incident-Drill Gate (Issue #16)', () => {
  it('approves GO_PILOT only when every suite, drill phase, invariant, and independent boundary review passes', () => {
    const res = evaluatePilotReadinessGate(buildAllGreenInput());
    expect(res.decision).toBe('GO_PILOT');
    expect(res.blockingReasons).toEqual([]);
    expect(res.publicAct.enablementDecision).toBe('GO_PILOT');
    expect(res.publicAct.aggregateResult).toEqual({
      status: 'PASS',
      suitesPassed: REQUIRED_VERIFICATION_SUITES.length,
      suitesRequired: REQUIRED_VERIFICATION_SUITES.length,
      incidentDrillPhasesPassed: REQUIRED_INCIDENT_DRILL_PHASES.length,
      incidentDrillPhasesRequired: REQUIRED_INCIDENT_DRILL_PHASES.length,
      boundariesApprovedIndependently: REQUIRED_REVIEW_BOUNDARIES.length,
      boundariesRequired: REQUIRED_REVIEW_BOUNDARIES.length,
      batchesEnabledWithMissingEvidence: 0,
      obsoleteAuthorizationsRevived: 0,
      openCriticalFindings: 0,
      outboundEgressBlocked: true,
      zeroHostedDependencies: true,
    });
    expect(res.publicAct.actSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('keeps exit gate HOLD_CLOSED if ANY required independent boundary review is missing or pending', () => {
    for (const missingBoundary of REQUIRED_REVIEW_BOUNDARIES) {
      const input = buildAllGreenInput();
      input.independentReviews = input.independentReviews.filter(
        (r) => r.boundary !== missingBoundary,
      );
      const res = evaluatePilotReadinessGate(input);
      expect(res.decision).toBe('HOLD_CLOSED');
      expect(res.blockingReasons).toContain('MISSING_INDEPENDENT_BOUNDARY_REVIEW');
      expect(res.publicAct.aggregateResult.status).toBe('HOLD');
    }

    const pending = buildAllGreenInput();
    pending.independentReviews[0] = {
      ...pending.independentReviews[0]!,
      status: 'pending',
      reviewedAt: null,
    };
    const pendingRes = evaluatePilotReadinessGate(pending);
    expect(pendingRes.decision).toBe('HOLD_CLOSED');
    expect(pendingRes.blockingReasons).toContain('MISSING_INDEPENDENT_BOUNDARY_REVIEW');
  });

  it('keeps exit gate HOLD_CLOSED when a review is not independent, has open critical findings, or used a public channel', () => {
    const selfReview = buildAllGreenInput();
    selfReview.independentReviews[1] = {
      ...selfReview.independentReviews[1]!,
      independentOfAuthor: false,
    };
    expect(evaluatePilotReadinessGate(selfReview).blockingReasons).toContain(
      'REVIEW_NOT_INDEPENDENT',
    );

    const openCritical = buildAllGreenInput();
    openCritical.independentReviews[2] = {
      ...openCritical.independentReviews[2]!,
      openCriticalFindings: 1,
    };
    expect(evaluatePilotReadinessGate(openCritical).blockingReasons).toContain(
      'OPEN_CRITICAL_FINDING',
    );

    const publicChannel = buildAllGreenInput();
    publicChannel.independentReviews[3] = {
      ...publicChannel.independentReviews[3]!,
      resolvedCriticalFindings: 1,
      criticalFindingsChannel: 'public_issue',
    };
    expect(evaluatePilotReadinessGate(publicChannel).blockingReasons).toContain(
      'CRITICAL_FINDING_NON_PRIVATE_CHANNEL',
    );
  });

  it('keeps exit gate HOLD_CLOSED when a review is expired, belongs to a different version/SHA/artifact, or is signed by an agent/automation (Issue #80)', () => {
    // 1. Expired review (validUntil <= evaluatedAt)
    const expired = buildAllGreenInput();
    expired.independentReviews[0] = {
      ...expired.independentReviews[0]!,
      validUntil: expired.evaluatedAt,
    };
    const expiredRes = evaluatePilotReadinessGate(expired);
    expect(expiredRes.decision).toBe('HOLD_CLOSED');
    expect(expiredRes.blockingReasons).toContain('INDEPENDENT_REVIEW_EXPIRED');
    expect(expiredRes.publicAct.aggregateResult.boundariesApprovedIndependently).toBe(5);

    // 2. Missing validUntil on an approved review
    const missingExpiry = buildAllGreenInput();
    missingExpiry.independentReviews[0] = {
      ...missingExpiry.independentReviews[0]!,
      validUntil: null,
    };
    expect(evaluatePilotReadinessGate(missingExpiry).blockingReasons).toContain(
      'INDEPENDENT_REVIEW_EXPIRED',
    );

    // 3. Review bound to a different release version
    const wrongVersion = buildAllGreenInput();
    wrongVersion.independentReviews[1] = {
      ...wrongVersion.independentReviews[1]!,
      reviewedReleaseVersion: '0.1.0-pilot-rc0',
    };
    const wrongVersionRes = evaluatePilotReadinessGate(wrongVersion);
    expect(wrongVersionRes.decision).toBe('HOLD_CLOSED');
    expect(wrongVersionRes.blockingReasons).toContain('INDEPENDENT_REVIEW_VERSION_MISMATCH');

    // 4. Review bound to a different commit SHA
    const wrongSha = buildAllGreenInput();
    wrongSha.independentReviews[2] = {
      ...wrongSha.independentReviews[2]!,
      reviewedCommitSha: 'deadbeef1234567890abcdef1234567890abcdef',
    };
    const wrongShaRes = evaluatePilotReadinessGate(wrongSha);
    expect(wrongShaRes.decision).toBe('HOLD_CLOSED');
    expect(wrongShaRes.blockingReasons).toContain('INDEPENDENT_REVIEW_SHA_MISMATCH');

    // 5. Review bound to a different artifact bundle SHA-256
    const wrongBundle = buildAllGreenInput();
    wrongBundle.independentReviews[3] = {
      ...wrongBundle.independentReviews[3]!,
      reviewedBundleSha256: 'f'.repeat(64),
    };
    const wrongBundleRes = evaluatePilotReadinessGate(wrongBundle);
    expect(wrongBundleRes.decision).toBe('HOLD_CLOSED');
    expect(wrongBundleRes.blockingReasons).toContain('INDEPENDENT_REVIEW_ARTIFACT_MISMATCH');

    // 6. Agent or automated CI attempting to substitute independent human review
    for (const badKind of ['agent', 'automated_ci'] as const) {
      const agentSigned = buildAllGreenInput();
      agentSigned.independentReviews[4] = {
        ...agentSigned.independentReviews[4]!,
        reviewerKind: badKind,
      };
      const agentRes = evaluatePilotReadinessGate(agentSigned);
      expect(agentRes.decision).toBe('HOLD_CLOSED');
      expect(agentRes.blockingReasons).toContain('AGENT_OR_AUTOMATED_REVIEW_FORBIDDEN');
    }

    // 7. Missing reviewerKind on an approved review fails closed
    const omittedKind = buildAllGreenInput();
    const { reviewerKind: _omit, ...withoutKind } = omittedKind.independentReviews[4]!;
    omittedKind.independentReviews[4] = withoutKind;
    expect(evaluatePilotReadinessGate(omittedKind).blockingReasons).toContain(
      'AGENT_OR_AUTOMATED_REVIEW_FORBIDDEN',
    );

    // 8. Agent-named roleRef spoofing reviewerKind='independent_human' is still blocked
    const spoofedAgent = buildAllGreenInput();
    spoofedAgent.independentReviews[5] = {
      ...spoofedAgent.independentReviews[5]!,
      reviewerKind: 'independent_human',
      reviewerRoleRef: 'codex-agent',
    };
    const spoofedRes = evaluatePilotReadinessGate(spoofedAgent);
    expect(spoofedRes.decision).toBe('HOLD_CLOSED');
    expect(spoofedRes.blockingReasons).toContain('AGENT_OR_AUTOMATED_REVIEW_FORBIDDEN');
  });

  it('keeps exit gate HOLD_CLOSED whenever missing-evidence batches > 0 or obsolete authorizations revive', () => {
    const missingEvidence = buildAllGreenInput();
    missingEvidence.batchesEnabledWithMissingEvidence = 1;
    const missingRes = evaluatePilotReadinessGate(missingEvidence);
    expect(missingRes.decision).toBe('HOLD_CLOSED');
    expect(missingRes.blockingReasons).toContain('MISSING_EVIDENCE_BATCH_ENABLED');

    const revived = buildAllGreenInput();
    revived.incidentDrillPhases[0] = {
      ...revived.incidentDrillPhases[0]!,
      obsoleteAuthorizationsRevived: 1,
    };
    const revivedRes = evaluatePilotReadinessGate(revived);
    expect(revivedRes.decision).toBe('HOLD_CLOSED');
    expect(revivedRes.blockingReasons).toContain('OBSOLETE_AUTHORIZATION_REVIVED');
  });

  it('rejects duplicate suite, incident drill phase, or boundary review keys fail-closed', () => {
    const dupReview = buildAllGreenInput();
    dupReview.independentReviews.unshift({
      ...dupReview.independentReviews[0]!,
      status: 'changes_requested',
      openCriticalFindings: 2,
      independentOfAuthor: false,
    });
    expect(() => evaluatePilotReadinessGate(dupReview)).toThrow(/Duplicate boundary review/i);

    const dupSuite = buildAllGreenInput();
    dupSuite.suites.unshift({ ...dupSuite.suites[0]!, passed: false });
    expect(() => evaluatePilotReadinessGate(dupSuite)).toThrow(/Duplicate suite/i);

    const dupPhase = buildAllGreenInput();
    dupPhase.incidentDrillPhases.unshift({
      ...dupPhase.incidentDrillPhases[0]!,
      passed: false,
      obsoleteAuthorizationsRevived: 1,
    });
    expect(() => evaluatePilotReadinessGate(dupPhase)).toThrow(/Duplicate incident drill phase/i);
  });

  it('public act contains ONLY version, scope, aggregate result, and enablement decision (zero reviewer refs or drill owners)', () => {
    const res = evaluatePilotReadinessGate(buildAllGreenInput());
    const serialized = JSON.stringify(res.publicAct);
    expect(serialized).not.toContain('independent-security-reviewer');
    expect(serialized).not.toContain('ops-recovery-lead');
    expect(serialized).not.toContain('@');
  });

  it('property: any single failure across egress, hosted deps, suites, drills, or reviews always forces HOLD_CLOSED', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: REQUIRED_VERIFICATION_SUITES.length - 1 }),
        fc.integer({ min: 0, max: REQUIRED_INCIDENT_DRILL_PHASES.length - 1 }),
        fc.integer({ min: 0, max: REQUIRED_REVIEW_BOUNDARIES.length - 1 }),
        fc.constantFrom(
          'egress',
          'hosted',
          'safe_pause',
          'missing_evidence',
          'suite_fail',
          'drill_fail',
          'history_lost',
          'review_missing',
          'review_expired',
          'review_wrong_sha',
          'review_wrong_version',
          'review_agent_signed',
        ),
        (suiteIdx, phaseIdx, boundaryIdx, fault) => {
          const input = buildAllGreenInput();
          switch (fault) {
            case 'egress':
              input.outboundEgressBlockedVerified = false;
              break;
            case 'hosted':
              input.zeroHostedDependenciesVerified = false;
              break;
            case 'safe_pause':
              input.safeInterruptionPrioritized = false;
              break;
            case 'missing_evidence':
              input.batchesEnabledWithMissingEvidence = 1;
              break;
            case 'suite_fail':
              input.suites[suiteIdx] = { ...input.suites[suiteIdx]!, passed: false };
              break;
            case 'drill_fail':
              input.incidentDrillPhases[phaseIdx] = {
                ...input.incidentDrillPhases[phaseIdx]!,
                passed: false,
              };
              break;
            case 'history_lost':
              input.incidentDrillPhases[phaseIdx] = {
                ...input.incidentDrillPhases[phaseIdx]!,
                historyPreserved: false,
              };
              break;
            case 'review_missing':
              input.independentReviews.splice(boundaryIdx, 1);
              break;
            case 'review_expired':
              input.independentReviews[boundaryIdx] = {
                ...input.independentReviews[boundaryIdx]!,
                validUntil: input.evaluatedAt,
              };
              break;
            case 'review_wrong_sha':
              input.independentReviews[boundaryIdx] = {
                ...input.independentReviews[boundaryIdx]!,
                reviewedCommitSha: '0123456789abcdef0123456789abcdef01234567',
              };
              break;
            case 'review_wrong_version':
              input.independentReviews[boundaryIdx] = {
                ...input.independentReviews[boundaryIdx]!,
                reviewedReleaseVersion: '0.0.1-stale',
              };
              break;
            case 'review_agent_signed':
              input.independentReviews[boundaryIdx] = {
                ...input.independentReviews[boundaryIdx]!,
                reviewerKind: 'agent',
              };
              break;
          }
          const out = evaluatePilotReadinessGate(input);
          expect(out.decision).toBe('HOLD_CLOSED');
          expect(out.publicAct.enablementDecision).toBe('HOLD_CLOSED');
          expect(out.blockingReasons.length).toBeGreaterThan(0);
        },
      ),
      { numRuns: 100 },
    );
  });
});
