// Formal TLA+ model (checked exhaustively by tla-ts) for Cotejo's Control #3:
// Documentary vs. Economic Duplicate Detection (`cl.duplicate_obligation`)
// with Idempotent Re-ingestion, Documentary Amount Conflict, and Credit Note Offset Guard.
//
// Mirrors:
//   - packages/core/src/evaluate-duplicate.ts
//   - docs/BDD-SPEC.md (Feature 3: Scenario 3.1 & Scenario 3.2)
//
// Hard Safety Invariants:
// 1. NoFalseClean: `cl.duplicate_obligation` NEVER returns 'clean' without a complete,
//    fresh `sii_rcv` ledger coverage snapshot (cleanValidUntil > 0 && cleanValidUntil >= assessmentRecordedAt).
// 2. IdempotentReingestionIsClean: Re-ingesting the EXACT same documentary key
//    (issuerRut, documentType, folio) with the same amount records an occurrence without
//    triggering a false duplicate exception ('clean' when `sii_rcv` coverage is complete & fresh).
// 3. DocumentaryAmountConflictIsException: Same documentary key (issuerRut, documentType, folio)
//    ingested with a DIFFERENT amount MUST raise 'exception' (DOCUMENTARY_AMOUNT_MISMATCH).
// 4. EconomicDuplicateNeverClean: A distinct folio from the same normalized issuerRut with
//    identical amount within the configured window (<= 7 days) MUST raise 'exception'
//    (ECONOMIC_DUPLICATE_CANDIDATE) — NEVER 'clean' (unless offset by prior full Credit Note).
// 5. CreditNoteOffsetGuard: If the earlier matching invoice was fully reversed by a linked
//    Credit Note (dte_61) BEFORE the new folio was issued (re-invoicing after full annulment),
//    the new invoice is NOT flagged as an economic duplicate ('clean' with
//    REINVOICED_AFTER_CREDIT_NOTE_ANNULMENT when `sii_rcv` snapshot is complete & fresh).

let clock = 0; // bounded discrete ticks: 0..3
let eventSeq = 0; // monotonic event sequence (bounded <= 3)

let snapshotStatus = 'none'; // 'none' | 'partial' | 'complete'
let snapshotValidUntil = 0;

// Append-only ingestion ledger for target obligation (issuerRut=E1, type=dte_33, folio=1008, amount=100)
let sameDocSameAmountCount = 1; // 1 = initial ingestion, 2 = idempotent re-ingestion
let docAmountMismatch = false; // true = same documentary key ingested with conflicting amount

// Peer obligation state for distinct folio (issuerRut=E1, type=dte_33, folio=1001, amount=100):
// - 'none': no matching peer
// - 'active_in_window': distinct folio, same issuer & amount, within <= 7 days, NOT annulled
// - 'annulled_before_issue': earlier peer fully reversed by dte_61 BEFORE new folio issued
// - 'annulled_after_issue': peer reversed AFTER new folio was issued (does NOT exempt duplicate)
// - 'outside_window': peer outside > 7 day window (not an economic duplicate)
let peerStatus = 'none';

let assessmentResult = 'none'; // 'none' | 'clean' | 'exception' | 'missing_evidence'
let assessmentReason = 'none';
let assessmentRecordedAt = 0;
let evaluatedEventSeq = 0;
let cleanValidUntil = 0;
let lastAssessmentBackedByComplete = false;

// Snapshot of evaluated inputs for proving invariants on every produced assessment
let evaluatedSameDocCount = 1;
let evaluatedDocAmountMismatch = false;
let evaluatedPeerStatus = 'none';
let evaluatedSnapshotCompleteAndFresh = false;

export const tick = () => {
  if (clock < 3) {
    clock = clock + 1;
  }
};

export const ingestPartialRcvSnapshot = () => {
  if (clock >= 1 && eventSeq < 3) {
    eventSeq = eventSeq + 1;
    snapshotStatus = 'partial';
    snapshotValidUntil = clock;
  }
};

export const ingestCompleteRcvSnapshot = () => {
  if (clock >= 1 && clock < 3 && eventSeq < 3) {
    eventSeq = eventSeq + 1;
    snapshotStatus = 'complete';
    snapshotValidUntil = clock + 1;
  }
};

export const reingestSameDocSameAmount = () => {
  if (clock >= 1 && sameDocSameAmountCount < 2 && eventSeq < 3) {
    eventSeq = eventSeq + 1;
    sameDocSameAmountCount = sameDocSameAmountCount + 1;
  }
};

export const reingestSameDocDifferentAmount = () => {
  if (clock >= 1 && !docAmountMismatch && eventSeq < 3) {
    eventSeq = eventSeq + 1;
    docAmountMismatch = true;
  }
};

export const recordEconomicDuplicatePeer = () => {
  if (clock >= 1 && peerStatus === 'none' && eventSeq < 3) {
    eventSeq = eventSeq + 1;
    peerStatus = 'active_in_window';
  }
};

export const recordAnnulledPeerBeforeIssue = () => {
  if (clock >= 1 && peerStatus === 'none' && eventSeq < 3) {
    eventSeq = eventSeq + 1;
    peerStatus = 'annulled_before_issue';
  }
};

export const recordCreditNoteAfterReissue = () => {
  if (clock >= 1 && peerStatus === 'active_in_window' && eventSeq < 3) {
    eventSeq = eventSeq + 1;
    peerStatus = 'annulled_after_issue';
  }
};

export const recordPeerOutsideWindow = () => {
  if (clock >= 1 && peerStatus === 'none' && eventSeq < 3) {
    eventSeq = eventSeq + 1;
    peerStatus = 'outside_window';
  }
};

export const evaluateDuplicateControl = () => {
  if (clock < 1) {
    return;
  }

  let snapshotFresh = snapshotStatus === 'complete' && snapshotValidUntil >= clock;
  let hasEconomicDuplicate =
    peerStatus === 'active_in_window' || peerStatus === 'annulled_after_issue';

  let nextResult = 'missing_evidence';
  let nextReason = 'RCV_SNAPSHOT_MISSING';
  let nextValidUntil = 0;
  let backedByComplete = false;

  if (docAmountMismatch) {
    nextResult = 'exception';
    nextReason = 'DOCUMENTARY_AMOUNT_MISMATCH';
  } else if (hasEconomicDuplicate) {
    nextResult = 'exception';
    nextReason = 'ECONOMIC_DUPLICATE_CANDIDATE';
  } else if (snapshotStatus === 'none') {
    nextResult = 'missing_evidence';
    nextReason = 'RCV_SNAPSHOT_MISSING';
  } else if (snapshotStatus !== 'complete') {
    nextResult = 'missing_evidence';
    nextReason = 'RCV_SNAPSHOT_INCOMPLETE';
  } else if (snapshotValidUntil < clock) {
    nextResult = 'missing_evidence';
    nextReason = 'RCV_SNAPSHOT_EXPIRED';
  } else if (peerStatus === 'annulled_before_issue') {
    nextResult = 'clean';
    nextReason = 'REINVOICED_AFTER_CREDIT_NOTE_ANNULMENT';
    nextValidUntil = snapshotValidUntil;
    backedByComplete = true;
  } else if (sameDocSameAmountCount >= 2) {
    nextResult = 'clean';
    nextReason = 'IDEMPOTENT_REINGESTION_CLEAN';
    nextValidUntil = snapshotValidUntil;
    backedByComplete = true;
  } else {
    nextResult = 'clean';
    nextReason = 'NO_DUPLICATE_DETECTED';
    nextValidUntil = snapshotValidUntil;
    backedByComplete = true;
  }

  assessmentResult = nextResult;
  assessmentReason = nextReason;
  assessmentRecordedAt = clock;
  evaluatedEventSeq = eventSeq;
  cleanValidUntil = nextValidUntil;
  lastAssessmentBackedByComplete = backedByComplete;

  evaluatedSameDocCount = sameDocSameAmountCount;
  evaluatedDocAmountMismatch = docAmountMismatch;
  evaluatedPeerStatus = peerStatus;
  evaluatedSnapshotCompleteAndFresh = snapshotFresh;
};

// --- Formal Safety Invariants (must hold in EVERY reachable state) ---

export const noFalseClean = () =>
  assessmentResult !== 'clean' ||
  (cleanValidUntil > 0 &&
    cleanValidUntil >= assessmentRecordedAt &&
    lastAssessmentBackedByComplete);

export const idempotentReingestionIsClean = () =>
  !(
    assessmentRecordedAt > 0 &&
    evaluatedSameDocCount >= 2 &&
    !evaluatedDocAmountMismatch &&
    evaluatedPeerStatus !== 'active_in_window' &&
    evaluatedPeerStatus !== 'annulled_after_issue'
  ) ||
  (assessmentResult !== 'exception' &&
    (!evaluatedSnapshotCompleteAndFresh ||
      (assessmentResult === 'clean' &&
        cleanValidUntil > 0 &&
        (evaluatedPeerStatus === 'annulled_before_issue'
          ? assessmentReason === 'REINVOICED_AFTER_CREDIT_NOTE_ANNULMENT'
          : assessmentReason === 'IDEMPOTENT_REINGESTION_CLEAN'))));

export const documentaryAmountConflictIsException = () =>
  !(assessmentRecordedAt > 0 && evaluatedDocAmountMismatch) ||
  (assessmentResult === 'exception' &&
    assessmentReason === 'DOCUMENTARY_AMOUNT_MISMATCH' &&
    cleanValidUntil === 0);

export const economicDuplicateNeverClean = () =>
  !(
    assessmentRecordedAt > 0 &&
    (evaluatedPeerStatus === 'active_in_window' ||
      evaluatedPeerStatus === 'annulled_after_issue')
  ) ||
  (assessmentResult === 'exception' &&
    cleanValidUntil === 0 &&
    (evaluatedDocAmountMismatch ||
      assessmentReason === 'ECONOMIC_DUPLICATE_CANDIDATE'));

export const creditNoteOffsetGuard = () =>
  !(
    assessmentRecordedAt > 0 &&
    !evaluatedDocAmountMismatch &&
    evaluatedPeerStatus === 'annulled_before_issue'
  ) ||
  (assessmentResult !== 'exception' &&
    (!evaluatedSnapshotCompleteAndFresh ||
      (assessmentResult === 'clean' &&
        assessmentReason === 'REINVOICED_AFTER_CREDIT_NOTE_ANNULMENT' &&
        cleanValidUntil > 0)));

export const upToDateCleanMatchesCurrentTruth = () =>
  !(
    assessmentResult === 'clean' &&
    evaluatedEventSeq === eventSeq &&
    assessmentRecordedAt === clock
  ) ||
  (snapshotStatus === 'complete' &&
    cleanValidUntil >= clock &&
    !docAmountMismatch &&
    peerStatus !== 'active_in_window' &&
    peerStatus !== 'annulled_after_issue');
