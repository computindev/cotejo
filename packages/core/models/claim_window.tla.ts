// Formal TLA+ model (checked exhaustively by tla-ts) for Cotejo's Control #4:
// Chilean Ley 19.983 Art. 3 & 9 — 8-Day SII Claim Window, Irrevocable Acceptance,
// Urgent Expiry Alert, and Post-Cession Credit Note Inoponibilidad Guard
// (`cl.sii_8day_claim_window`).
//
// Mirrors:
//   - packages/core/src/evaluate-claim-window.ts
//   - docs/BDD-SPEC.md (Scenario 1.3, Scenario 2.2, and Feature 7)
//
// Hard Safety Invariants:
// 1. NoFalseClean: NEVER returns 'clean' without a complete, fresh `sii_rcv` receipt
//    snapshot and known receipt timestamp (cleanValidUntil >= assessmentRecordedAt).
// 2. NonApplicableDocumentGuard (BDD Scenario 1.3): `dte_61` (Credit Note) and
//    `dte_34` (Factura Exenta) ALWAYS return 'not_applicable' (never polluting
//    'missing_evidence' or 'exception').
// 3. IrrevocableAcceptanceAfter8Days: Once > 8 calendar days elapse from `siiReceivedAt`
//    without a timely SII claim, the invoice is irrevocably accepted (Ley 19.983 Art. 3).
// 4. CreditNoteInoponibleLey19983 (BDD Scenario 2.2): If an invoice is irrevocably
//    accepted AND ceded in RPETC AND a linked `dte_61` credit note exists, Control #4
//    MUST return 'exception' (CREDIT_NOTE_INOPONIBLE_LEY_19983) — NEVER 'clean'.
// 5. UrgentWindowAlert: When 0 <= daysRemaining <= 2 and no claim/acceptance is recorded
//    yet, MUST return 'exception' (CLAIM_WINDOW_EXPIRING_URGENT) so finance teams act
//    before losing statutory objection rights.
// 6. TimelyClaimOrReviewedClean: When a complete fresh `sii_rcv` snapshot exists and
//    either a timely SII claim was filed within 8 days (CLAIMED_WITHIN_8_DAYS), or the
//    invoice is within the safe review window (> 2 days remaining, WITHIN_8_DAY_CLAIM_WINDOW),
//    or irrevocably accepted with NO post-cession credit note conflict
//    (IRREVOCABLY_ACCEPTED_NO_CONFLICT), return 'clean' with explicit cleanValidUntil.

let docType = 'dte_33'; // 'dte_33' | 'dte_61' | 'dte_34'
let elapsed = 0; // bounded calendar days since SII receipt: 0..10
let eventSeq = 0; // monotonic event sequence (bounded <= 3)

let snapshotStatus = 'none'; // 'none' | 'partial' | 'complete'
let snapshotValidUntil = -1; // -1 = none/no validUntil; >= 0 = valid until elapsed day
let hasReceiptTimestamp = false;

let claimedInWindow = false;
let explicitlyAccepted = false;
let isCeded = false;
let hasPostAcceptanceCreditNote = false;

let hasEvaluated = false;
let assessmentResult = 'none'; // 'none' | 'clean' | 'exception' | 'missing_evidence' | 'not_applicable'
let assessmentReason = 'none';
let assessmentRecordedAt = 0;
let evaluatedEventSeq = 0;
let cleanValidUntil = -1; // -1 represents null
let lastAssessmentBackedByComplete = false;
let evaluatedIrrevocablyAccepted = false;

// Snapshot of evaluated inputs for proving invariants on every produced assessment
let evaluatedDocType = 'dte_33';
let evaluatedElapsed = 0;
let evaluatedHasReceipt = false;
let evaluatedClaimedInWindow = false;
let evaluatedIsCeded = false;
let evaluatedHasCreditNote = false;
let evaluatedSnapshotCompleteAndFresh = false;

export const selectCreditNoteDte61 = () => {
  if (!hasEvaluated && eventSeq === 0 && docType === 'dte_33' && elapsed === 0) {
    eventSeq = eventSeq + 1;
    docType = 'dte_61';
  }
};

export const selectExemptInvoiceDte34 = () => {
  if (!hasEvaluated && eventSeq === 0 && docType === 'dte_33' && elapsed === 0) {
    eventSeq = eventSeq + 1;
    docType = 'dte_34';
  }
};

// Advance elapsed calendar days across all statutory regimes (0..10):
//   0 -> 3 -> 5 (safe window: > 2 days remaining)
//   6 -> 7 -> 8 (urgent window: 0 <= daysRemaining <= 2)
//   9 -> 10     (post-deadline: elapsed > 8 -> irrevocable acceptance)
export const advanceCalendarDays = () => {
  if (elapsed === 0) {
    elapsed = 3;
  } else if (elapsed === 3) {
    elapsed = 5;
  } else if (elapsed === 5) {
    elapsed = 6;
  } else if (elapsed === 6) {
    elapsed = 7;
  } else if (elapsed === 7) {
    elapsed = 8;
  } else if (elapsed === 8) {
    elapsed = 9;
  } else if (elapsed === 9) {
    elapsed = 10;
  }
};

export const ingestPartialRcvSnapshot = () => {
  if (eventSeq < 3) {
    eventSeq = eventSeq + 1;
    snapshotStatus = 'partial';
    snapshotValidUntil = elapsed;
  }
};

export const ingestCompleteRcvSnapshotWithoutReceipt = () => {
  if (eventSeq < 3 && !hasReceiptTimestamp) {
    eventSeq = eventSeq + 1;
    snapshotStatus = 'complete';
    snapshotValidUntil = elapsed < 10 ? elapsed + 1 : 10;
  }
};

export const ingestCompleteRcvSnapshot = () => {
  if (eventSeq < 3) {
    eventSeq = eventSeq + 1;
    snapshotStatus = 'complete';
    snapshotValidUntil = elapsed < 10 ? elapsed + 1 : 10;
    hasReceiptTimestamp = true;
  }
};

export const fileTimelySiiClaim = () => {
  if (
    docType === 'dte_33' &&
    hasReceiptTimestamp &&
    !claimedInWindow &&
    !explicitlyAccepted &&
    elapsed <= 8 &&
    eventSeq < 3
  ) {
    eventSeq = eventSeq + 1;
    claimedInWindow = true;
  }
};

export const recordExplicitAcceptance = () => {
  if (
    docType === 'dte_33' &&
    hasReceiptTimestamp &&
    !claimedInWindow &&
    !explicitlyAccepted &&
    eventSeq < 3
  ) {
    eventSeq = eventSeq + 1;
    explicitlyAccepted = true;
  }
};

export const recordRpetcCession = () => {
  if (!isCeded && eventSeq < 3) {
    eventSeq = eventSeq + 1;
    isCeded = true;
  }
};

export const recordLinkedCreditNote = () => {
  if (!hasPostAcceptanceCreditNote && eventSeq < 3) {
    eventSeq = eventSeq + 1;
    hasPostAcceptanceCreditNote = true;
  }
};

export const evaluateClaimWindow = () => {
  let snapshotFresh =
    snapshotStatus === 'complete' && snapshotValidUntil >= elapsed;
  let irrevocable = false;
  let nextResult = 'missing_evidence';
  let nextReason = 'RCV_SNAPSHOT_MISSING';
  let nextValidUntil = -1;
  let backedByComplete = false;

  if (docType !== 'dte_33') {
    nextResult = 'not_applicable';
    nextReason = 'NON_APPLICABLE_DOCUMENT_TYPE';
  } else {
    irrevocable =
      !claimedInWindow &&
      (explicitlyAccepted || (hasReceiptTimestamp && elapsed > 8));
    let daysRemaining = elapsed <= 8 ? 8 - elapsed : 0;

    if (irrevocable && isCeded && hasPostAcceptanceCreditNote) {
      nextResult = 'exception';
      nextReason = 'CREDIT_NOTE_INOPONIBLE_LEY_19983';
    } else if (
      hasReceiptTimestamp &&
      !claimedInWindow &&
      !irrevocable &&
      daysRemaining >= 0 &&
      daysRemaining <= 2
    ) {
      nextResult = 'exception';
      nextReason = 'CLAIM_WINDOW_EXPIRING_URGENT';
    } else if (snapshotStatus === 'none') {
      nextResult = 'missing_evidence';
      nextReason = 'RCV_SNAPSHOT_MISSING';
    } else if (snapshotStatus !== 'complete') {
      nextResult = 'missing_evidence';
      nextReason = 'RCV_SNAPSHOT_INCOMPLETE';
    } else if (snapshotValidUntil < elapsed) {
      nextResult = 'missing_evidence';
      nextReason = 'RCV_SNAPSHOT_EXPIRED';
    } else if (!hasReceiptTimestamp) {
      nextResult = 'missing_evidence';
      nextReason = 'SII_RECEIPT_TIMESTAMP_MISSING';
    } else if (claimedInWindow) {
      nextResult = 'clean';
      nextReason = 'CLAIMED_WITHIN_8_DAYS';
      nextValidUntil = snapshotValidUntil;
      backedByComplete = true;
    } else if (irrevocable) {
      nextResult = 'clean';
      nextReason = 'IRREVOCABLY_ACCEPTED_NO_CONFLICT';
      nextValidUntil = snapshotValidUntil;
      backedByComplete = true;
    } else {
      nextResult = 'clean';
      nextReason = 'WITHIN_8_DAY_CLAIM_WINDOW';
      nextValidUntil = snapshotValidUntil <= 8 ? snapshotValidUntil : 8;
      backedByComplete = true;
    }
  }

  hasEvaluated = true;
  assessmentResult = nextResult;
  assessmentReason = nextReason;
  assessmentRecordedAt = elapsed;
  evaluatedEventSeq = eventSeq;
  cleanValidUntil = nextValidUntil;
  lastAssessmentBackedByComplete = backedByComplete;
  evaluatedIrrevocablyAccepted = irrevocable;

  evaluatedDocType = docType;
  evaluatedElapsed = elapsed;
  evaluatedHasReceipt = hasReceiptTimestamp;
  evaluatedClaimedInWindow = claimedInWindow;
  evaluatedIsCeded = isCeded;
  evaluatedHasCreditNote = hasPostAcceptanceCreditNote;
  evaluatedSnapshotCompleteAndFresh = snapshotFresh;
};

// --- Formal Safety Invariants (must hold in EVERY reachable state) ---

export const noFalseClean = () =>
  assessmentResult !== 'clean' ||
  (cleanValidUntil >= 0 &&
    cleanValidUntil >= assessmentRecordedAt &&
    lastAssessmentBackedByComplete &&
    evaluatedHasReceipt);

export const nonApplicableDocumentGuard = () =>
  !(
    hasEvaluated &&
    (evaluatedDocType === 'dte_61' || evaluatedDocType === 'dte_34')
  ) ||
  (assessmentResult === 'not_applicable' &&
    assessmentReason === 'NON_APPLICABLE_DOCUMENT_TYPE' &&
    cleanValidUntil === -1);

export const irrevocableAcceptanceAfter8Days = () =>
  !(
    hasEvaluated &&
    evaluatedDocType === 'dte_33' &&
    evaluatedHasReceipt &&
    evaluatedElapsed > 8 &&
    !evaluatedClaimedInWindow
  ) || evaluatedIrrevocablyAccepted;

export const creditNoteInoponibleLey19983 = () =>
  !(
    hasEvaluated &&
    evaluatedDocType === 'dte_33' &&
    evaluatedIrrevocablyAccepted &&
    evaluatedIsCeded &&
    evaluatedHasCreditNote
  ) ||
  (assessmentResult === 'exception' &&
    assessmentReason === 'CREDIT_NOTE_INOPONIBLE_LEY_19983' &&
    cleanValidUntil === -1);

export const urgentWindowAlert = () =>
  !(
    hasEvaluated &&
    evaluatedDocType === 'dte_33' &&
    evaluatedHasReceipt &&
    !evaluatedClaimedInWindow &&
    !evaluatedIrrevocablyAccepted &&
    evaluatedElapsed >= 6 &&
    evaluatedElapsed <= 8
  ) ||
  (assessmentResult === 'exception' &&
    assessmentReason === 'CLAIM_WINDOW_EXPIRING_URGENT' &&
    cleanValidUntil === -1);

export const timelyClaimOrReviewedClean = () =>
  !(
    hasEvaluated &&
    evaluatedDocType === 'dte_33' &&
    evaluatedHasReceipt &&
    evaluatedSnapshotCompleteAndFresh
  ) ||
  (evaluatedClaimedInWindow
    ? assessmentResult === 'clean' &&
      assessmentReason === 'CLAIMED_WITHIN_8_DAYS' &&
      cleanValidUntil >= assessmentRecordedAt
    : evaluatedIrrevocablyAccepted
      ? evaluatedIsCeded && evaluatedHasCreditNote
        ? assessmentResult === 'exception' &&
          assessmentReason === 'CREDIT_NOTE_INOPONIBLE_LEY_19983'
        : assessmentResult === 'clean' &&
          assessmentReason === 'IRREVOCABLY_ACCEPTED_NO_CONFLICT' &&
          cleanValidUntil >= assessmentRecordedAt
      : evaluatedElapsed < 6
        ? assessmentResult === 'clean' &&
          assessmentReason === 'WITHIN_8_DAY_CLAIM_WINDOW' &&
          cleanValidUntil >= assessmentRecordedAt &&
          cleanValidUntil <= 8
        : assessmentResult === 'exception' &&
          assessmentReason === 'CLAIM_WINDOW_EXPIRING_URGENT');

export const upToDateCleanMatchesCurrentTruth = () =>
  !(
    assessmentResult === 'clean' &&
    evaluatedEventSeq === eventSeq &&
    assessmentRecordedAt === elapsed
  ) ||
  (docType === 'dte_33' &&
    snapshotStatus === 'complete' &&
    hasReceiptTimestamp &&
    cleanValidUntil >= elapsed &&
    !(evaluatedIrrevocablyAccepted && isCeded && hasPostAcceptanceCreditNote));
