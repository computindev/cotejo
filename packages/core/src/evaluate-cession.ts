import {
  DEFAULT_MAX_SNAPSHOT_AGE_MS,
  resolveRpetcCoverage,
  type RpetcCoverageGap,
} from './rpetc-coverage.js';
export { DEFAULT_MAX_SNAPSHOT_AGE_MS } from './rpetc-coverage.js';
import {
  type CessionAssessment,
  type CessionEvidence,
  type DocumentType,
  type Obligation,
  type PriorDecision,
  type SourceSnapshot,
} from './types.js';

export const CEDIBLE_DOCUMENT_TYPES: ReadonlySet<DocumentType> = new Set(['dte_33', 'dte_34']);

const GAP_SUMMARY: Record<RpetcCoverageGap, string> = {
  RPETC_SNAPSHOT_MISSING: 'No SII RPETC snapshot has been recorded',
  RPETC_SNAPSHOT_INCOMPLETE: 'The newest SII RPETC snapshot for this day is not complete',
  RPETC_SNAPSHOT_STALE: 'The newest SII RPETC snapshot for this day is stale or expired',
  RPETC_PERIOD_NOT_COVERED: 'No SII RPETC snapshot covers this day',
};

export interface EvaluateCessionInput {
  obligation: Obligation;
  /** Bitemporal cut-off: only facts with recordedAt <= asOfRecordedAt are visible. */
  asOfRecordedAt: Date;
  /** Reference time for checking snapshot freshness (defaults to asOfRecordedAt). */
  evaluatedAt?: Date;
  snapshots: readonly SourceSnapshot[];
  cessions: readonly CessionEvidence[];
  priorDecisions?: readonly PriorDecision[];
  maxSnapshotAgeMs?: number;
}

/**
 * Pure deterministic bitemporal evaluator for Control #1: RPETC Cession Check (Ley 19.983).
 *
 * Formal invariants (mirrored in models/bitemporal_coverage.tla.ts):
 * 1. NoFalseCleanWithoutFreshSnapshot: result === 'clean' implies zero visible cessions and
 *    visible, 'complete', unexpired sii_rpetc snapshots that together cover every day from the
 *    issue date to the last download (see resolveRpetcCoverage). cleanValidUntil is non-null
 *    and never later than the first of those snapshots to expire.
 * 2. HistoricalT1Immutable: facts with recordedAt > asOfRecordedAt are strictly invisible.
 * 3. LateCessionInvalidatesCurrentDecision: any active 'approve_for_payment' decision made
 *    prior to a visible cession is surfaced in invalidatesPriorDecisionIds.
 */
export function evaluateCessionControl(input: EvaluateCessionInput): CessionAssessment {
  const {
    obligation,
    asOfRecordedAt,
    evaluatedAt = asOfRecordedAt,
    snapshots,
    cessions,
    priorDecisions = [],
    maxSnapshotAgeMs = DEFAULT_MAX_SNAPSHOT_AGE_MS,
  } = input;

  if (!CEDIBLE_DOCUMENT_TYPES.has(obligation.documentType)) {
    return {
      controlKey: 'cl.sii.rpetc_cession',
      result: 'not_applicable',
      reasonCode: 'DOCUMENT_TYPE_NOT_CEDIBLE',
      summary: `Document type ${obligation.documentType} is not transferable under Ley 19.983.`,
      cleanValidUntil: null,
      snapshotIds: [],
      evidenceIds: [],
      invalidatesPriorDecisionIds: [],
      evaluatedAt,
    };
  }

  const visibleCessions = cessions
    .filter(
      (c) =>
        c.obligationId === obligation.id &&
        c.recordedAt.getTime() <= asOfRecordedAt.getTime(),
    )
    // Files can list successive cessions of one invoice: the last cessionaire is the one to pay.
    .sort(
      (a, b) =>
        a.recordedAt.getTime() - b.recordedAt.getTime() ||
        a.effectiveAt.getTime() - b.effectiveAt.getTime(),
    );

  const visibleRpetcSnapshots = snapshots
    .filter(
      (s) =>
        s.source === 'sii_rpetc' &&
        s.recordedAt.getTime() <= asOfRecordedAt.getTime(),
    );

  const visibleActivePriorApprovals = priorDecisions.filter(
    (d) =>
      d.status === 'active' &&
      d.action === 'approve_for_payment' &&
      d.recordedAt.getTime() <= asOfRecordedAt.getTime(),
  );

  // Known visible cession ALWAYS produces an exception — never masked by a stale snapshot.
  if (visibleCessions.length > 0) {
    const latestCession = visibleCessions[visibleCessions.length - 1]!;
    // Caught by tla-ts: use <= (and clean-assessment check) so same-millisecond ties
    // between approval and cession ingestion NEVER leave an active payment approval behind.
    const invalidated = visibleActivePriorApprovals
      .filter(
        (d) =>
          d.assessmentResult === 'clean' ||
          d.recordedAt.getTime() <= latestCession.recordedAt.getTime(),
      )
      .map((d) => d.id);

    const isLateCession =
      invalidated.length > 0 ||
      visibleCessions.some(
        (c) =>
          c.effectiveAt.getTime() < c.recordedAt.getTime() &&
          visibleRpetcSnapshots.some(
            (s) =>
              s.status === 'complete' &&
              s.recordedAt.getTime() < c.recordedAt.getTime() &&
              s.recordedAt.getTime() > c.effectiveAt.getTime(),
          ),
      );

    return {
      controlKey: 'cl.sii.rpetc_cession',
      result: 'exception',
      reasonCode: isLateCession ? 'LATE_CESSION_DETECTED' : 'CESSION_DETECTED',
      summary: `Obligation ceded to ${latestCession.cessionaireName} (${latestCession.cessionaireRut}). Do not pay original issuer.`,
      cleanValidUntil: null,
      snapshotIds: Array.from(new Set(visibleCessions.map((c) => c.sourceSnapshotId))),
      evidenceIds: visibleCessions.map((c) => c.id),
      invalidatesPriorDecisionIds: invalidated,
      evaluatedAt,
    };
  }

  const coverage = resolveRpetcCoverage({
    from: obligation.issuedAt,
    snapshots,
    asOfRecordedAt,
    evaluatedAt,
    maxSnapshotAgeMs,
  });
  if (!coverage.covered) {
    return {
      controlKey: 'cl.sii.rpetc_cession',
      result: 'missing_evidence',
      reasonCode: coverage.gap,
      summary: `${GAP_SUMMARY[coverage.gap]} (first day without evidence: ${coverage.missingFrom}).`,
      cleanValidUntil: null,
      snapshotIds: coverage.snapshotIds,
      evidenceIds: [],
      invalidatesPriorDecisionIds: [],
      evaluatedAt,
    };
  }

  return {
    controlKey: 'cl.sii.rpetc_cession',
    result: 'clean',
    reasonCode: 'NO_CESSION_WITH_COMPLETE_SNAPSHOT',
    summary: `No cession found since the issue date in complete RPETC snapshots ${coverage.snapshotIds.join(', ')}.`,
    cleanValidUntil: coverage.validUntil,
    snapshotIds: coverage.snapshotIds,
    evidenceIds: [],
    invalidatesPriorDecisionIds: [],
    evaluatedAt,
  };
}
