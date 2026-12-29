// Formal TLA+ model (checked exhaustively by tla-ts) for Cotejo's Day-1 bitemporal
// coverage, CAS decision approval & late-cession invalidation state machine.
//
// Mirrors:
//   - packages/core/src/evaluate-cession.ts and rpetc-coverage.ts
//   - packages/db/src/bitemporal-repo.ts (CAS + advisory lock + append-only events)
//   - packages/db/test/bitemporal-rls.integration.test.ts (Anchor Test)

let clock = 0; // bounded discrete ticks: 0..3
let snapshotSeq = 0; // monotonic ingestion sequence (bounded <= 3)
let snapshotStatus = 'none'; // 'none' | 'partial' | 'complete'
let snapshotValidUntil = 0;
let snapshotCoversIssueDate = false; // do the files reach back to the invoice's issue date?
let cessionEffectiveAt = 0; // 0 = none
let cessionRecordedAt = 0; // 0 = none

let assessmentResult = 'none'; // 'none' | 'clean' | 'exception' | 'missing_evidence'
let assessmentRecordedAt = 0;
let evaluatedSnapshotSeq = 0;
let cleanValidUntil = 0;
let lastAssessmentBackedByComplete = false;

// Append-only ledger projection at t1 (recorded_at <= 1) vs. frozen original t1 capture
let t1RecordedResult = 'none';
let t1DecisionStatus = 'none';
let originalT1Captured = false;
let originalT1Result = 'none';
let originalT1DecisionStatus = 'none';

// Earliest deadline of the statements covering every day and account and of the purchases of every
// month: both expire, can be voided, and gate an approval alike. 0 = one of them is not in place.
let bankValidUntil = 0;

let decisionStatus = 'none'; // 'none' | 'active' | 'superseded_by_recheck'
let decisionAssessmentAt = 0;
let decisionApprovedOnComplete = false;
let decisionApprovedOnStatement = false;

export const tick = () => {
  if (clock < 3) {
    // Capture the exact historical state at the end of t1 before time advances past t1
    if (clock === 1 && !originalT1Captured) {
      originalT1Captured = true;
      originalT1Result = t1RecordedResult;
      originalT1DecisionStatus = t1DecisionStatus;
    }
    clock = clock + 1;
  }
};

export const ingestPartialSnapshot = () => {
  if (clock >= 1 && snapshotSeq < 3) {
    snapshotSeq = snapshotSeq + 1;
    snapshotStatus = 'partial';
    snapshotValidUntil = clock;
  }
};

export const ingestCompleteSnapshot = () => {
  if (clock >= 1 && clock < 3 && snapshotSeq < 3) {
    snapshotSeq = snapshotSeq + 1;
    snapshotStatus = 'complete';
    snapshotValidUntil = clock + 1;
    snapshotCoversIssueDate = true;
  }
};

/** A complete file for some months only (the SII exports one month per query). */
export const ingestCompleteSnapshotWithGap = () => {
  if (clock >= 1 && clock < 3 && snapshotSeq < 3) {
    snapshotSeq = snapshotSeq + 1;
    snapshotStatus = 'complete';
    snapshotValidUntil = clock + 1;
    snapshotCoversIssueDate = false;
  }
};

export const ingestCoveringBankStatement = () => {
  if (clock >= 1 && clock < 3) {
    bankValidUntil = clock + 1;
  }
};

/** Unconfirmed, incomplete, or one account behind: it voids the evidence for those days. */
export const ingestPartialBankStatement = () => {
  if (clock >= 1) {
    bankValidUntil = 0;
  }
};

export const ingestLateCession = () => {
  if (cessionRecordedAt === 0 && clock >= 2 && snapshotSeq < 3) {
    snapshotSeq = snapshotSeq + 1;
    cessionEffectiveAt = 1; // effective in the real world at t1
    cessionRecordedAt = clock; // learned by the system at t2/t3
  }
};

export const evaluateControl = () => {
  if (clock < 1) {
    return;
  }

  let nextResult = 'missing_evidence';
  let nextValidUntil = 0;
  let backedByComplete = false;

  if (cessionRecordedAt > 0 && cessionRecordedAt <= clock) {
    nextResult = 'exception';
    nextValidUntil = 0;
    backedByComplete = false;
    if (decisionStatus === 'active' && decisionAssessmentAt <= cessionRecordedAt) {
      decisionStatus = 'superseded_by_recheck';
    }
  } else if (
    snapshotStatus === 'complete' &&
    snapshotValidUntil >= clock &&
    snapshotCoversIssueDate
  ) {
    nextResult = 'clean';
    nextValidUntil = snapshotValidUntil;
    backedByComplete = true;
  } else {
    nextResult = 'missing_evidence';
    nextValidUntil = 0;
    backedByComplete = false;
  }

  assessmentResult = nextResult;
  cleanValidUntil = nextValidUntil;
  assessmentRecordedAt = clock;
  evaluatedSnapshotSeq = snapshotSeq;
  lastAssessmentBackedByComplete = backedByComplete;

  if (clock === 1) {
    t1RecordedResult = nextResult;
  }
};

export const approvePayment = () => {
  // Mirrors DB CAS: cannot approve if new snapshot/cession arrived since last evaluation
  if (
    assessmentResult === 'clean' &&
    evaluatedSnapshotSeq === snapshotSeq &&
    decisionStatus === 'none' &&
    cleanValidUntil >= clock &&
    bankValidUntil >= clock &&
    cessionRecordedAt === 0
  ) {
    decisionStatus = 'active';
    decisionAssessmentAt = assessmentRecordedAt;
    decisionApprovedOnComplete = lastAssessmentBackedByComplete;
    decisionApprovedOnStatement = bankValidUntil > 0;
    if (clock === 1) {
      t1DecisionStatus = 'active';
    }
  }
};

// --- Formal Safety Invariants (must hold in EVERY reachable state) ---

export const noFalseCleanAtEvaluation = () =>
  assessmentResult !== 'clean' ||
  (cleanValidUntil >= assessmentRecordedAt &&
    cleanValidUntil > 0 &&
    lastAssessmentBackedByComplete);

export const upToDateCleanMatchesCurrentTruth = () =>
  !(
    assessmentResult === 'clean' &&
    evaluatedSnapshotSeq === snapshotSeq &&
    assessmentRecordedAt === clock
  ) ||
  (snapshotStatus === 'complete' &&
    snapshotCoversIssueDate &&
    cleanValidUntil >= clock &&
    cessionRecordedAt === 0);

export const lateCessionInvalidatesActiveDecision = () =>
  !(
    assessmentResult === 'exception' &&
    cessionRecordedAt > 0 &&
    assessmentRecordedAt >= cessionRecordedAt
  ) || decisionStatus !== 'active';

export const asOfT1MatchesOriginal = () =>
  !originalT1Captured ||
  (t1RecordedResult === originalT1Result &&
    t1DecisionStatus === originalT1DecisionStatus);

export const activeDecisionRequiresCompleteFreshAssessment = () =>
  decisionStatus !== 'active' ||
  (decisionAssessmentAt > 0 && decisionApprovedOnComplete && decisionApprovedOnStatement);
