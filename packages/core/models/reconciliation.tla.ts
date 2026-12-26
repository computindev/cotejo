// Formal TLA+ model (checked exhaustively by tla-ts) for Cotejo's Control #2:
// Bank Statement Reconciliation, Duplicate Payment Detection, Partial Credit Notes,
// and Post-Cession Credit Note Inoponibilidad Guard (Ley 19.983).
//
// Mirrors:
//   - packages/core/src/reconcile-payments.ts
//   - docs/BDD-SPEC.md (Feature 6)
//
// Hard Safety Invariants:
// 1. NoFalseClean: Reconciliation NEVER returns 'clean' without a complete, fresh
//    bank_feed snapshot (cleanValidUntil > 0 && cleanValidUntil >= assessmentRecordedAt).
// 2. NoUnflaggedDuplicatePayment: When >= 2 non-reversed bank outflows settle the same
//    obligation (or cumulative payments exceed netPayable), verdict MUST be 'exception'.
// 3. PartialCreditNoteNetPayable: Valid linked credit notes deterministically reduce
//    netPayable = max(0, grossAmount - creditNoteTotal). Matching netPayable yields
//    'clean' (with fresh complete snapshot); paying gross instead of net raises
//    'exception' (OVERPAYMENT_IGNORING_CREDIT_NOTE).
// 4. CreditNoteInoponibleGuard: If the obligation is ceded (Ley 19.983) and a credit
//    note arrives post-cession, flag 'exception' (CREDIT_NOTE_INOPONIBLE_POST_CESSION)
//    rather than silently netting.

let clock = 0; // bounded discrete ticks: 0..2
let eventSeq = 0; // monotonic event sequence (bounded <= 4)

let snapshotStatus = 'none'; // 'none' | 'partial' | 'complete'
let snapshotValidUntil = 0;

// Gross obligation amount is normalized to 100 CLP units in this bounded model:
// - creditNoteTotal = 0  -> netPayable = 100
// - creditNoteTotal = 30 -> partial NC, netPayable = 70
// - creditNoteTotal = 120 -> excessive NC (> gross), netPayable = 0 (exception)
let creditNoteTotal = 0;
let isCeded = false;
let creditNotePostCession = false;

let paymentCount = 0; // count of non-reversed bank outflows matched (0..2)
let totalPaid = 0; // cumulative non-reversed outflow amount

let assessmentResult = 'none'; // 'none' | 'clean' | 'exception' | 'missing_evidence'
let assessmentReason = 'none';
let assessmentRecordedAt = 0;
let evaluatedEventSeq = 0;
let cleanValidUntil = 0;
let lastAssessmentBackedByComplete = false;

// Snapshot of evaluated inputs for proving invariants on every produced assessment
let evaluatedPaymentCount = 0;
let evaluatedTotalPaid = 0;
let evaluatedCreditNoteTotal = 0;
let evaluatedNetPayable = 100;
let evaluatedCreditNotePostCession = false;

export const tick = () => {
  if (clock < 2) {
    clock = clock + 1;
  }
};

export const ingestPartialBankSnapshot = () => {
  if (clock >= 1 && eventSeq < 4) {
    eventSeq = eventSeq + 1;
    snapshotStatus = 'partial';
    snapshotValidUntil = clock;
  }
};

export const ingestCompleteBankSnapshot = () => {
  if (clock >= 1 && eventSeq < 4) {
    eventSeq = eventSeq + 1;
    snapshotStatus = 'complete';
    snapshotValidUntil = clock < 2 ? clock + 1 : 2;
  }
};

export const markObligationCeded = () => {
  if (!isCeded && eventSeq < 4) {
    eventSeq = eventSeq + 1;
    isCeded = true;
  }
};

export const applyPartialCreditNote = () => {
  if (creditNoteTotal === 0 && eventSeq < 4) {
    eventSeq = eventSeq + 1;
    creditNoteTotal = 30;
    if (isCeded) {
      creditNotePostCession = true;
    }
  }
};

export const applyExcessiveCreditNote = () => {
  if (creditNoteTotal === 0 && eventSeq < 4) {
    eventSeq = eventSeq + 1;
    creditNoteTotal = 120;
    if (isCeded) {
      creditNotePostCession = true;
    }
  }
};

export const recordNetPayment = () => {
  if (clock >= 1 && paymentCount < 2 && eventSeq < 4) {
    eventSeq = eventSeq + 1;
    paymentCount = paymentCount + 1;
    totalPaid = totalPaid + 70;
  }
};

export const recordGrossPayment = () => {
  if (clock >= 1 && paymentCount < 2 && eventSeq < 4) {
    eventSeq = eventSeq + 1;
    paymentCount = paymentCount + 1;
    totalPaid = totalPaid + 100;
  }
};

export const evaluateReconciliation = () => {
  if (clock < 1) {
    return;
  }

  let netPayable = creditNoteTotal <= 100 ? 100 - creditNoteTotal : 0;
  let nextResult = 'missing_evidence';
  let nextReason = 'BANK_SNAPSHOT_MISSING';
  let nextValidUntil = 0;
  let backedByComplete = false;

  if (creditNotePostCession) {
    nextResult = 'exception';
    nextReason = 'CREDIT_NOTE_INOPONIBLE_POST_CESSION';
  } else if (creditNoteTotal > 100) {
    nextResult = 'exception';
    nextReason = 'CREDIT_NOTE_EXCEEDS_OBLIGATION';
  } else if (paymentCount >= 2) {
    nextResult = 'exception';
    nextReason = 'DUPLICATE_PAYMENT_DETECTED';
  } else if (totalPaid > netPayable) {
    nextResult = 'exception';
    nextReason =
      creditNoteTotal > 0
        ? 'OVERPAYMENT_IGNORING_CREDIT_NOTE'
        : 'OVERPAYMENT_DETECTED';
  } else if (snapshotStatus === 'none') {
    nextResult = 'missing_evidence';
    nextReason = 'BANK_SNAPSHOT_MISSING';
  } else if (snapshotStatus !== 'complete') {
    nextResult = 'missing_evidence';
    nextReason = 'BANK_SNAPSHOT_INCOMPLETE';
  } else if (snapshotValidUntil < clock) {
    nextResult = 'missing_evidence';
    nextReason = 'BANK_SNAPSHOT_EXPIRED';
  } else if (totalPaid === 0 && netPayable > 0) {
    nextResult = 'exception';
    nextReason = 'PAYMENT_NOT_FOUND_IN_STATEMENT';
  } else if (totalPaid < netPayable) {
    nextResult = 'exception';
    nextReason = 'UNDERPAYMENT_OR_PARTIAL_PAYMENT';
  } else {
    nextResult = 'clean';
    nextReason =
      creditNoteTotal > 0
        ? 'RECONCILED_WITH_PARTIAL_CREDIT_NOTE'
        : 'RECONCILED_EXACT';
    nextValidUntil = snapshotValidUntil;
    backedByComplete = true;
  }

  assessmentResult = nextResult;
  assessmentReason = nextReason;
  assessmentRecordedAt = clock;
  evaluatedEventSeq = eventSeq;
  cleanValidUntil = nextValidUntil;
  lastAssessmentBackedByComplete = backedByComplete;

  evaluatedPaymentCount = paymentCount;
  evaluatedTotalPaid = totalPaid;
  evaluatedCreditNoteTotal = creditNoteTotal;
  evaluatedNetPayable = netPayable;
  evaluatedCreditNotePostCession = creditNotePostCession;
};

// --- Formal Safety Invariants (must hold in EVERY reachable state) ---

export const noFalseClean = () =>
  assessmentResult !== 'clean' ||
  (cleanValidUntil > 0 &&
    cleanValidUntil >= assessmentRecordedAt &&
    lastAssessmentBackedByComplete);

export const upToDateCleanMatchesCurrentTruth = () =>
  !(
    assessmentResult === 'clean' &&
    evaluatedEventSeq === eventSeq &&
    assessmentRecordedAt === clock
  ) ||
  (snapshotStatus === 'complete' &&
    cleanValidUntil >= clock &&
    !creditNotePostCession &&
    creditNoteTotal <= 100 &&
    paymentCount <= 1 &&
    totalPaid === 100 - creditNoteTotal);

export const noUnflaggedDuplicatePayment = () =>
  !(
    assessmentRecordedAt > 0 &&
    (evaluatedPaymentCount >= 2 || evaluatedTotalPaid > evaluatedNetPayable)
  ) ||
  (assessmentResult === 'exception' &&
    cleanValidUntil === 0 &&
    (evaluatedCreditNotePostCession ||
      evaluatedCreditNoteTotal > 100 ||
      (evaluatedPaymentCount >= 2
        ? assessmentReason === 'DUPLICATE_PAYMENT_DETECTED'
        : assessmentReason === 'OVERPAYMENT_IGNORING_CREDIT_NOTE' ||
          assessmentReason === 'OVERPAYMENT_DETECTED')));

export const partialCreditNoteNetPayable = () =>
  (assessmentResult !== 'clean' ||
    (evaluatedCreditNoteTotal <= 100 &&
      evaluatedNetPayable === 100 - evaluatedCreditNoteTotal &&
      evaluatedTotalPaid === evaluatedNetPayable &&
      assessmentReason ===
        (evaluatedCreditNoteTotal > 0
          ? 'RECONCILED_WITH_PARTIAL_CREDIT_NOTE'
          : 'RECONCILED_EXACT'))) &&
  (!(
    assessmentRecordedAt > 0 &&
    !evaluatedCreditNotePostCession &&
    evaluatedCreditNoteTotal > 0 &&
    evaluatedCreditNoteTotal <= 100 &&
    evaluatedPaymentCount === 1 &&
    evaluatedTotalPaid > evaluatedNetPayable
  ) ||
    (assessmentResult === 'exception' &&
      assessmentReason === 'OVERPAYMENT_IGNORING_CREDIT_NOTE'));

export const creditNoteInoponibleGuard = () =>
  !(assessmentRecordedAt > 0 && evaluatedCreditNotePostCession) ||
  (assessmentResult === 'exception' &&
    assessmentReason === 'CREDIT_NOTE_INOPONIBLE_POST_CESSION' &&
    cleanValidUntil === 0);
