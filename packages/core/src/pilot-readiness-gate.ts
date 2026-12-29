import { z } from 'zod';
import { sha256HexPure } from './approval-binding.js';

/**
 * Pure, fail-closed Pilot Readiness & Incident-Drill Gate (Issue #16).
 *
 * Layer boundary: pure TypeScript + Zod ONLY (zero DB, zero HTTP, zero Date.now()).
 *
 * Hard Guarantees:
 * 1. Maintains the pilot exit gate CLOSED (`HOLD_CLOSED`) whenever ANY required
 *    security/operational boundary lacks an independent approved review.
 * 2. Requires every critical finding to be tracked and resolved through the private
 *    security channel (`SECURITY.md`), NEVER leaked into public outputs.
 * 3. Rejects any run with `batchesEnabledWithMissingEvidence > 0` or
 *    `obsoleteAuthorizationsRevived > 0`.
 * 4. Emits a strictly positive-listed public readiness act containing ONLY version,
 *    scope, aggregate result, and enablement decision (zero private findings, zero
 *    RUTs, zero folios, zero amounts, zero emails, zero credentials).
 */

export const REQUIRED_REVIEW_BOUNDARIES = [
  'autonomous_offline_distribution',
  'bitemporal_rls_and_immutability',
  'csrf_auth_and_scoped_permissions',
  'mcp_readonly_and_draft_boundary',
  'fail_closed_export_and_revalidation',
  'incident_recovery_and_manual_fallback',
] as const;

export const ReviewBoundarySchema = z.enum(REQUIRED_REVIEW_BOUNDARIES);
export type ReviewBoundary = z.infer<typeof ReviewBoundarySchema>;

export const REQUIRED_VERIFICATION_SUITES = [
  'tla_models',
  'property_and_unit_tests',
  'db_rls_app_runtime',
  'csrf_api_mcp_e2e',
  'browser_playwright_e2e',
  'clean_offline_autonomous_cycle',
  'mid_review_crash_recovery',
  'incident_and_recovery_drill',
] as const;

export const VerificationSuiteSchema = z.enum(REQUIRED_VERIFICATION_SUITES);
export type VerificationSuite = z.infer<typeof VerificationSuiteSchema>;

export const REQUIRED_INCIDENT_DRILL_PHASES = [
  'device_loss_backup_restore',
  'version_withdrawal_rollback',
  'credential_session_permission_revocation',
  'safe_pause_manual_handoff',
] as const;

export const IncidentDrillPhaseSchema = z.enum(REQUIRED_INCIDENT_DRILL_PHASES);
export type IncidentDrillPhase = z.infer<typeof IncidentDrillPhaseSchema>;

export const SuiteExecutionResultSchema = z
  .object({
    suite: VerificationSuiteSchema,
    passed: z.boolean(),
    elapsedMs: z.number().int().nonnegative(),
  })
  .strict();
export type SuiteExecutionResult = z.infer<typeof SuiteExecutionResultSchema>;

export const IncidentDrillPhaseRecordSchema = z
  .object({
    phase: IncidentDrillPhaseSchema,
    ownerRole: z.string().trim().min(2).max(80),
    elapsedMs: z.number().int().nonnegative(),
    passed: z.boolean(),
    historyPreserved: z.boolean(),
    obsoleteAuthorizationsRevived: z.number().int().nonnegative(),
  })
  .strict();
export type IncidentDrillPhaseRecord = z.infer<typeof IncidentDrillPhaseRecordSchema>;

export const ReviewerKindSchema = z.enum(['independent_human', 'agent', 'automated_ci']);
export type ReviewerKind = z.infer<typeof ReviewerKindSchema>;

const NON_HUMAN_ROLE_REF_RE =
  /^(?:(?:ai|llm|agent|bot|auto|automated|automation|ci|codex|claude|gemini|copilot)(?:[-_]|$)|.*(?:[-_](?:agent|bot|llm|ai|automation|ci))$)/i;

export const BoundaryIndependentReviewSchema = z
  .object({
    boundary: ReviewBoundarySchema,
    reviewerRoleRef: z.string().regex(/^[a-z0-9][a-z0-9_-]{1,63}$/),
    reviewerKind: ReviewerKindSchema.optional(),
    independentOfAuthor: z.boolean(),
    status: z.enum(['approved', 'pending', 'changes_requested']),
    openCriticalFindings: z.number().int().nonnegative(),
    resolvedCriticalFindings: z.number().int().nonnegative(),
    criticalFindingsChannel: z.enum(['private_security_channel', 'public_issue', 'none']),
    reviewedAt: z.string().datetime().nullable(),
    validUntil: z.string().datetime().nullable().optional(),
    reviewedReleaseVersion: z.string().trim().min(1).max(64).nullable().optional(),
    reviewedCommitSha: z.string().regex(/^[0-9a-f]{7,40}$/).nullable().optional(),
    reviewedBundleSha256: z.string().regex(/^[0-9a-f]{64}$/).nullable().optional(),
  })
  .strict();
export type BoundaryIndependentReview = z.infer<typeof BoundaryIndependentReviewSchema>;

export const PilotReadinessInputSchema = z
  .object({
    releaseVersion: z.string().trim().min(1).max(64),
    commitSha: z.string().regex(/^[0-9a-f]{7,40}$/),
    bundleSha256: z.string().regex(/^[0-9a-f]{64}$/),
    scopeDescription: z.string().trim().min(10).max(240),
    outboundEgressBlockedVerified: z.boolean(),
    zeroHostedDependenciesVerified: z.boolean(),
    safeInterruptionPrioritized: z.boolean(),
    batchesEnabledWithMissingEvidence: z.number().int().nonnegative(),
    suites: z.array(SuiteExecutionResultSchema),
    incidentDrillPhases: z.array(IncidentDrillPhaseRecordSchema),
    independentReviews: z.array(BoundaryIndependentReviewSchema),
    evaluatedAt: z.string().datetime(),
  })
  .strict()
  .superRefine((data, ctx) => {
    const checkUnique = (items: ReadonlyArray<string>, field: string, label: string) => {
      const seen = new Set<string>();
      items.forEach((key, idx) => {
        if (seen.has(key)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [field, idx],
            message: `Duplicate ${label} entry "${key}" is forbidden`,
          });
        }
        seen.add(key);
      });
    };
    checkUnique(
      data.suites.map((s) => s.suite),
      'suites',
      'suite',
    );
    checkUnique(
      data.incidentDrillPhases.map((p) => p.phase),
      'incidentDrillPhases',
      'incident drill phase',
    );
    checkUnique(
      data.independentReviews.map((r) => r.boundary),
      'independentReviews',
      'boundary review',
    );
  });
export type PilotReadinessInput = z.infer<typeof PilotReadinessInputSchema>;

export const PilotReadinessBlockerCodeSchema = z.enum([
  'MISSING_REQUIRED_SUITE',
  'SUITE_FAILED',
  'OUTBOUND_EGRESS_NOT_BLOCKED',
  'HOSTED_DEPENDENCY_DETECTED',
  'MISSING_EVIDENCE_BATCH_ENABLED',
  'MISSING_INCIDENT_DRILL_PHASE',
  'INCIDENT_DRILL_PHASE_FAILED',
  'HISTORY_NOT_PRESERVED',
  'OBSOLETE_AUTHORIZATION_REVIVED',
  'SAFE_INTERRUPTION_NOT_VERIFIED',
  'MISSING_INDEPENDENT_BOUNDARY_REVIEW',
  'REVIEW_NOT_INDEPENDENT',
  'AGENT_OR_AUTOMATED_REVIEW_FORBIDDEN',
  'INDEPENDENT_REVIEW_EXPIRED',
  'INDEPENDENT_REVIEW_VERSION_MISMATCH',
  'INDEPENDENT_REVIEW_SHA_MISMATCH',
  'INDEPENDENT_REVIEW_ARTIFACT_MISMATCH',
  'OPEN_CRITICAL_FINDING',
  'CRITICAL_FINDING_NON_PRIVATE_CHANNEL',
]);
export type PilotReadinessBlockerCode = z.infer<typeof PilotReadinessBlockerCodeSchema>;

export const EnablementDecisionSchema = z.enum(['GO_PILOT', 'HOLD_CLOSED']);
export type EnablementDecision = z.infer<typeof EnablementDecisionSchema>;

/**
 * Strictly positive-listed Public Readiness Act ("Acta pública de salida a piloto").
 * Contains ONLY version, scope, aggregate result, and enablement decision.
 * Never includes private security findings, reviewer PII, RUTs, folios, amounts, or credentials.
 */
export const PublicPilotReadinessActSchema = z
  .object({
    schemaVersion: z.literal(1),
    releaseVersion: z.string().min(1).max(64),
    commitSha: z.string().regex(/^[0-9a-f]{7,40}$/),
    bundleSha256: z.string().regex(/^[0-9a-f]{64}$/),
    scope: z
      .object({
        summary: z.string().min(10).max(240),
        boundaries: z.array(ReviewBoundarySchema),
        suites: z.array(VerificationSuiteSchema),
        incidentDrillPhases: z.array(IncidentDrillPhaseSchema),
      })
      .strict(),
    aggregateResult: z
      .object({
        status: z.enum(['PASS', 'HOLD']),
        suitesPassed: z.number().int().nonnegative(),
        suitesRequired: z.number().int().positive(),
        incidentDrillPhasesPassed: z.number().int().nonnegative(),
        incidentDrillPhasesRequired: z.number().int().positive(),
        boundariesApprovedIndependently: z.number().int().nonnegative(),
        boundariesRequired: z.number().int().positive(),
        batchesEnabledWithMissingEvidence: z.number().int().nonnegative(),
        obsoleteAuthorizationsRevived: z.number().int().nonnegative(),
        openCriticalFindings: z.number().int().nonnegative(),
        outboundEgressBlocked: z.boolean(),
        zeroHostedDependencies: z.boolean(),
      })
      .strict(),
    enablementDecision: EnablementDecisionSchema,
    blockingReasons: z.array(PilotReadinessBlockerCodeSchema),
    evaluatedAt: z.string().datetime(),
    actSha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
export type PublicPilotReadinessAct = z.infer<typeof PublicPilotReadinessActSchema>;

export interface PilotReadinessGateEvaluation {
  decision: EnablementDecision;
  blockingReasons: PilotReadinessBlockerCode[];
  publicAct: PublicPilotReadinessAct;
}

/**
 * Evaluates all technical, incident-recovery, and independent-review criteria fail-closed
 * and produces the strictly minimal Public Pilot Readiness Act.
 */
export function evaluatePilotReadinessGate(
  rawInput: PilotReadinessInput,
): PilotReadinessGateEvaluation {
  const input = PilotReadinessInputSchema.parse(rawInput);
  const blockers = new Set<PilotReadinessBlockerCode>();

  if (!input.outboundEgressBlockedVerified) {
    blockers.add('OUTBOUND_EGRESS_NOT_BLOCKED');
  }
  if (!input.zeroHostedDependenciesVerified) {
    blockers.add('HOSTED_DEPENDENCY_DETECTED');
  }
  if (!input.safeInterruptionPrioritized) {
    blockers.add('SAFE_INTERRUPTION_NOT_VERIFIED');
  }
  if (input.batchesEnabledWithMissingEvidence > 0) {
    blockers.add('MISSING_EVIDENCE_BATCH_ENABLED');
  }

  // 1. Automated verification suites
  const suiteByName = new Map<VerificationSuite, SuiteExecutionResult>();
  for (const s of input.suites) {
    suiteByName.set(s.suite, s);
  }
  let suitesPassed = 0;
  for (const reqSuite of REQUIRED_VERIFICATION_SUITES) {
    const rec = suiteByName.get(reqSuite);
    if (!rec) {
      blockers.add('MISSING_REQUIRED_SUITE');
    } else if (!rec.passed) {
      blockers.add('SUITE_FAILED');
    } else {
      suitesPassed += 1;
    }
  }

  // 2. Reproducible incident & recovery drill phases
  const phaseByName = new Map<IncidentDrillPhase, IncidentDrillPhaseRecord>();
  for (const p of input.incidentDrillPhases) {
    phaseByName.set(p.phase, p);
  }
  let incidentDrillPhasesPassed = 0;
  let obsoleteAuthorizationsRevived = 0;
  for (const reqPhase of REQUIRED_INCIDENT_DRILL_PHASES) {
    const rec = phaseByName.get(reqPhase);
    if (!rec) {
      blockers.add('MISSING_INCIDENT_DRILL_PHASE');
    } else {
      obsoleteAuthorizationsRevived += rec.obsoleteAuthorizationsRevived;
      if (!rec.passed) blockers.add('INCIDENT_DRILL_PHASE_FAILED');
      if (!rec.historyPreserved) blockers.add('HISTORY_NOT_PRESERVED');
      if (rec.obsoleteAuthorizationsRevived > 0) {
        blockers.add('OBSOLETE_AUTHORIZATION_REVIVED');
      }
      if (rec.passed && rec.historyPreserved && rec.obsoleteAuthorizationsRevived === 0) {
        incidentDrillPhasesPassed += 1;
      }
    }
  }

  // 3. Independent human security/operational boundary reviews
  //    Fail-closed if ANY review is missing, pending, non-independent, expired,
  //    bound to another version/SHA/artifact, or signed by an agent/automation.
  const evaluatedAtMs = Date.parse(input.evaluatedAt);
  const reviewByBoundary = new Map<ReviewBoundary, BoundaryIndependentReview>();
  for (const r of input.independentReviews) {
    reviewByBoundary.set(r.boundary, r);
  }
  let boundariesApprovedIndependently = 0;
  let openCriticalFindings = 0;
  for (const reqBoundary of REQUIRED_REVIEW_BOUNDARIES) {
    const rev = reviewByBoundary.get(reqBoundary);
    if (!rev) {
      blockers.add('MISSING_INDEPENDENT_BOUNDARY_REVIEW');
      continue;
    }
    openCriticalFindings += rev.openCriticalFindings;

    const isAgentOrAutomated =
      rev.reviewerKind === 'agent' ||
      rev.reviewerKind === 'automated_ci' ||
      NON_HUMAN_ROLE_REF_RE.test(rev.reviewerRoleRef) ||
      (rev.status === 'approved' && rev.reviewerKind !== 'independent_human');
    if (isAgentOrAutomated) {
      blockers.add('AGENT_OR_AUTOMATED_REVIEW_FORBIDDEN');
    }

    if (!rev.independentOfAuthor) {
      blockers.add('REVIEW_NOT_INDEPENDENT');
    }
    if (rev.openCriticalFindings > 0) {
      blockers.add('OPEN_CRITICAL_FINDING');
    }
    if (
      (rev.openCriticalFindings > 0 || rev.resolvedCriticalFindings > 0) &&
      rev.criticalFindingsChannel !== 'private_security_channel'
    ) {
      blockers.add('CRITICAL_FINDING_NON_PRIVATE_CHANNEL');
    }
    if (rev.status !== 'approved' || rev.reviewedAt === null) {
      blockers.add('MISSING_INDEPENDENT_BOUNDARY_REVIEW');
      continue;
    }

    // Approved reviews MUST be unexpired and bound to this exact version, commit SHA, and bundle digest.
    const reviewedAtMs = Date.parse(rev.reviewedAt);
    const validUntilMs = rev.validUntil ? Date.parse(rev.validUntil) : Number.NaN;
    const isExpiredOrInvalidWindow =
      !Number.isFinite(reviewedAtMs) ||
      !Number.isFinite(validUntilMs) ||
      reviewedAtMs > evaluatedAtMs ||
      validUntilMs <= reviewedAtMs ||
      validUntilMs <= evaluatedAtMs;
    if (isExpiredOrInvalidWindow) {
      blockers.add('INDEPENDENT_REVIEW_EXPIRED');
    }

    const versionMatches = rev.reviewedReleaseVersion === input.releaseVersion;
    if (!versionMatches) {
      blockers.add('INDEPENDENT_REVIEW_VERSION_MISMATCH');
    }

    const shaMatches = rev.reviewedCommitSha === input.commitSha;
    if (!shaMatches) {
      blockers.add('INDEPENDENT_REVIEW_SHA_MISMATCH');
    }

    const artifactMatches = rev.reviewedBundleSha256 === input.bundleSha256;
    if (!artifactMatches) {
      blockers.add('INDEPENDENT_REVIEW_ARTIFACT_MISMATCH');
    }

    if (
      !isAgentOrAutomated &&
      rev.independentOfAuthor &&
      rev.openCriticalFindings === 0 &&
      (rev.resolvedCriticalFindings === 0 ||
        rev.criticalFindingsChannel === 'private_security_channel') &&
      !isExpiredOrInvalidWindow &&
      versionMatches &&
      shaMatches &&
      artifactMatches
    ) {
      boundariesApprovedIndependently += 1;
    }
  }

  const blockingReasons = Array.from(blockers).sort();
  const decision: EnablementDecision = blockingReasons.length === 0 ? 'GO_PILOT' : 'HOLD_CLOSED';

  const unsignedAct = {
    schemaVersion: 1 as const,
    releaseVersion: input.releaseVersion,
    commitSha: input.commitSha,
    bundleSha256: input.bundleSha256,
    scope: {
      summary: input.scopeDescription,
      boundaries: [...REQUIRED_REVIEW_BOUNDARIES],
      suites: [...REQUIRED_VERIFICATION_SUITES],
      incidentDrillPhases: [...REQUIRED_INCIDENT_DRILL_PHASES],
    },
    aggregateResult: {
      status: decision === 'GO_PILOT' ? ('PASS' as const) : ('HOLD' as const),
      suitesPassed,
      suitesRequired: REQUIRED_VERIFICATION_SUITES.length,
      incidentDrillPhasesPassed,
      incidentDrillPhasesRequired: REQUIRED_INCIDENT_DRILL_PHASES.length,
      boundariesApprovedIndependently,
      boundariesRequired: REQUIRED_REVIEW_BOUNDARIES.length,
      batchesEnabledWithMissingEvidence: input.batchesEnabledWithMissingEvidence,
      obsoleteAuthorizationsRevived,
      openCriticalFindings,
      outboundEgressBlocked: input.outboundEgressBlockedVerified,
      zeroHostedDependencies: input.zeroHostedDependenciesVerified,
    },
    enablementDecision: decision,
    blockingReasons,
    evaluatedAt: input.evaluatedAt,
  };

  const actSha256 = sha256HexPure(JSON.stringify(unsignedAct));
  const publicAct = PublicPilotReadinessActSchema.parse({
    ...unsignedAct,
    actSha256,
  });

  return {
    decision,
    blockingReasons,
    publicAct,
  };
}
