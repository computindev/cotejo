import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  ClaimWindowAssessmentSchema,
  ClaimWindowControlInputSchema,
  DEFAULT_CLAIM_URGENT_THRESHOLD_DAYS,
  DEFAULT_CLAIM_WINDOW_DAYS,
  DEFAULT_CLAIM_WINDOW_SNAPSHOT_MAX_AGE_MS,
  evaluateClaimWindowControl,
  type SiiClaimEvent,
} from './evaluate-claim-window.js';
import type { CreditNoteAdjustment } from './reconcile-payments.js';
import type {
  CessionEvidence,
  DocumentType,
  Obligation,
  PriorDecision,
  SourceSnapshot,
} from './types.js';

const MS_PER_HOUR = 60 * 60 * 1000;
const MS_PER_DAY = 24 * MS_PER_HOUR;

const RECEIVED_AT = new Date('2026-11-01T10:00:00Z');
const DEADLINE_AT = new Date(RECEIVED_AT.getTime() + 8 * MS_PER_DAY); // 2026-11-09T10:00:00Z

function addDays(base: Date, days: number): Date {
  return new Date(base.getTime() + days * MS_PER_DAY);
}

function addHours(base: Date, hours: number): Date {
  return new Date(base.getTime() + hours * MS_PER_HOUR);
}

const baseObligation: Obligation = {
  id: 'obl-dte33-100',
  issuerRut: '76.086.428-5',
  folio: '100',
  documentType: 'dte_33',
  amountClp: 2_500_000,
  issuedAt: RECEIVED_AT,
  effectiveAt: RECEIVED_AT,
  recordedAt: RECEIVED_AT,
};

function makeCompleteRcvSnapshot(
  at: Date,
  overrides: Partial<SourceSnapshot> = {},
): SourceSnapshot {
  return {
    id: 'rcv-snap-complete',
    source: 'sii_rcv',
    status: 'complete',
    effectiveAt: at,
    recordedAt: at,
    validUntil: addHours(at, 24),
    ...overrides,
  };
}

function makeCession(overrides: Partial<CessionEvidence> = {}): CessionEvidence {
  return {
    id: 'ces-1',
    obligationId: baseObligation.id,
    sourceSnapshotId: 'rpetc-snap-1',
    cessionaireRut: '96.543.210-K',
    cessionaireName: 'Factoring Andes S.A.',
    effectiveAt: addDays(RECEIVED_AT, 9),
    recordedAt: addDays(RECEIVED_AT, 9),
    ...overrides,
  };
}

function makeCreditNote(
  overrides: Partial<CreditNoteAdjustment> = {},
): CreditNoteAdjustment {
  return {
    id: 'cn-61-1',
    obligationId: baseObligation.id,
    folio: '9001',
    issuerRut: baseObligation.issuerRut,
    amountClp: 500_000,
    issuedAt: addDays(RECEIVED_AT, 10),
    effectiveAt: addDays(RECEIVED_AT, 10),
    recordedAt: addDays(RECEIVED_AT, 10),
    sourceSnapshotId: 'rcv-snap-cn',
    ...overrides,
  };
}

function makeClaimEvent(
  overrides: Partial<SiiClaimEvent> & { id: string },
): SiiClaimEvent {
  return {
    obligationId: baseObligation.id,
    action: 'claim_content',
    effectiveAt: addDays(RECEIVED_AT, 3),
    recordedAt: addDays(RECEIVED_AT, 3),
    sourceSnapshotId: 'rcv-snap-claim',
    ...overrides,
  };
}

describe('BDD Scenario 1.3 & Feature 7.2: Non-applicable document guard', () => {
  it.each<DocumentType>(['dte_61', 'dte_34', 'dte_39', 'dte_56', 'other'])(
    'Scenario 1.3: %s ALWAYS returns not_applicable without polluting missing_evidence or exception',
    (documentType) => {
      const obligation: Obligation = { ...baseObligation, documentType };
      const evaluatedAt = addDays(RECEIVED_AT, 10);

      const input = {
        obligation,
        asOfRecordedAt: evaluatedAt,
        siiReceivedAt: null,
        snapshots: [], // even with zero snapshots
        cessions: [makeCession()], // even with cession & credit note
        creditNotes: [makeCreditNote()],
      };
      expect(() => ClaimWindowControlInputSchema.parse(input)).not.toThrow();

      const res = evaluateClaimWindowControl(input);
      expect(() => ClaimWindowAssessmentSchema.parse(res)).not.toThrow();
      expect(res.controlKey).toBe('cl.sii_8day_claim_window');
      expect(res.result).toBe('not_applicable');
      expect(res.reasonCode).toBe('NON_APPLICABLE_DOCUMENT_TYPE');
      expect(res.cleanValidUntil).toBeNull();
      expect(res.daysElapsed).toBeNull();
      expect(res.daysRemaining).toBeNull();
      expect(res.claimDeadlineAt).toBeNull();
      expect(res.irrevocablyAccepted).toBe(false);
    },
  );
});

describe('BDD Scenario 2.2 & Feature 7.7: Ley 19.983 Art. 3 & 9 Credit Note Inoponibilidad Guard', () => {
  it('Scenario 2.2: Irrevocably accepted (>8d) + RPETC cession + linked DTE 61 raises CREDIT_NOTE_INOPONIBLE_LEY_19983', () => {
    const evalAt = addDays(RECEIVED_AT, 10);
    const snap = makeCompleteRcvSnapshot(evalAt);
    const priorApproval: PriorDecision = {
      id: 'dec-approve-1',
      assessmentId: 'ass-prior',
      assessmentResult: 'clean',
      action: 'approve_for_payment',
      status: 'active',
      recordedAt: addDays(RECEIVED_AT, 9),
    };

    const res = evaluateClaimWindowControl({
      obligation: baseObligation,
      asOfRecordedAt: evalAt,
      siiReceivedAt: RECEIVED_AT,
      snapshots: [snap],
      cessions: [makeCession()],
      creditNotes: [makeCreditNote()],
      priorDecisions: [priorApproval],
    });

    expect(() => ClaimWindowAssessmentSchema.parse(res)).not.toThrow();
    expect(res.controlKey).toBe('cl.sii_8day_claim_window');
    expect(res.result).toBe('exception');
    expect(res.reasonCode).toBe('CREDIT_NOTE_INOPONIBLE_LEY_19983');
    expect(res.cleanValidUntil).toBeNull();
    expect(res.irrevocablyAccepted).toBe(true);
    expect(res.claimedInWindow).toBe(false);
    expect(res.isCeded).toBe(true);
    expect(res.cessionIds).toEqual(['ces-1']);
    expect(res.linkedCreditNoteIds).toEqual(['cn-61-1']);
    expect(res.invalidatesPriorDecisionIds).toEqual(['dec-approve-1']);
    expect(res.daysElapsed).toBe(10);
    expect(res.daysRemaining).toBe(0);
    expect(res.claimDeadlineAt).toEqual(DEADLINE_AT);
  });

  it('Explicit acceptance before day 8 + RPETC cession + linked DTE 61 also raises CREDIT_NOTE_INOPONIBLE_LEY_19983', () => {
    const evalAt = addDays(RECEIVED_AT, 4);
    const acceptEvent = makeClaimEvent({
      id: 'ev-acd-1',
      action: 'accept_content',
      effectiveAt: addDays(RECEIVED_AT, 2),
      recordedAt: addDays(RECEIVED_AT, 2),
    });

    const res = evaluateClaimWindowControl({
      obligation: baseObligation,
      asOfRecordedAt: evalAt,
      siiReceivedAt: RECEIVED_AT,
      snapshots: [makeCompleteRcvSnapshot(evalAt)],
      claimEvents: [acceptEvent],
      cessions: [
        makeCession({
          effectiveAt: addDays(RECEIVED_AT, 3),
          recordedAt: addDays(RECEIVED_AT, 3),
        }),
      ],
      creditNotes: [
        makeCreditNote({
          issuedAt: addDays(RECEIVED_AT, 4),
          effectiveAt: addDays(RECEIVED_AT, 4),
          recordedAt: addDays(RECEIVED_AT, 4),
        }),
      ],
    });

    expect(res.result).toBe('exception');
    expect(res.reasonCode).toBe('CREDIT_NOTE_INOPONIBLE_LEY_19983');
    expect(res.irrevocablyAccepted).toBe(true);
    expect(res.cleanValidUntil).toBeNull();
  });

  it('Concrete Ley 19.983 inoponibilidad exception is NEVER masked by a missing or stale RCV snapshot', () => {
    const evalAt = addDays(RECEIVED_AT, 11);
    const res = evaluateClaimWindowControl({
      obligation: baseObligation,
      asOfRecordedAt: evalAt,
      siiReceivedAt: RECEIVED_AT,
      snapshots: [],
      cessions: [makeCession()],
      creditNotes: [makeCreditNote()],
    });

    expect(res.result).toBe('exception');
    expect(res.reasonCode).toBe('CREDIT_NOTE_INOPONIBLE_LEY_19983');
    expect(res.cleanValidUntil).toBeNull();
  });

  it('Bitemporal time-travel: AS OF t1 (before late DTE 61 recorded at t2) stays clean, AS OF t2 flips to exception', () => {
    const t1 = addDays(RECEIVED_AT, 9);
    const t2 = addDays(RECEIVED_AT, 10);
    const snapT1 = makeCompleteRcvSnapshot(t1, { id: 'rcv-t1' });
    const snapT2 = makeCompleteRcvSnapshot(t2, { id: 'rcv-t2' });
    const cession = makeCession({ effectiveAt: t1, recordedAt: t1 });
    const lateCreditNote = makeCreditNote({
      issuedAt: t1,
      effectiveAt: t1,
      recordedAt: t2, // recorded late at t2
    });
    const priorApproval: PriorDecision = {
      id: 'dec-t1',
      assessmentId: 'ass-t1',
      assessmentResult: 'clean',
      action: 'approve_for_payment',
      status: 'active',
      recordedAt: t1,
    };

    const atT1 = evaluateClaimWindowControl({
      obligation: baseObligation,
      asOfRecordedAt: t1,
      siiReceivedAt: RECEIVED_AT,
      snapshots: [snapT1, snapT2],
      cessions: [cession],
      creditNotes: [lateCreditNote],
      priorDecisions: [priorApproval],
    });
    expect(atT1.result).toBe('clean');
    expect(atT1.reasonCode).toBe('IRREVOCABLY_ACCEPTED_NO_CONFLICT');
    expect(atT1.cleanValidUntil).toEqual(snapT1.validUntil);
    expect(atT1.linkedCreditNoteIds).toEqual([]);

    const atT2 = evaluateClaimWindowControl({
      obligation: baseObligation,
      asOfRecordedAt: t2,
      siiReceivedAt: RECEIVED_AT,
      snapshots: [snapT1, snapT2],
      cessions: [cession],
      creditNotes: [lateCreditNote],
      priorDecisions: [priorApproval],
    });
    expect(atT2.result).toBe('exception');
    expect(atT2.reasonCode).toBe('CREDIT_NOTE_INOPONIBLE_LEY_19983');
    expect(atT2.cleanValidUntil).toBeNull();
    expect(atT2.invalidatesPriorDecisionIds).toEqual(['dec-t1']);
  });
});

describe('Feature 7: Control #4 — 8-Day SII Claim Window (Scenarios 7.1, 7.3–7.6)', () => {
  it('Scenario 7.1: Missing, incomplete, expired RCV snapshot and missing siiReceivedAt return missing_evidence (never clean)', () => {
    const evalAt = addDays(RECEIVED_AT, 3); // safe window (5 days remaining)

    // Missing snapshot
    const missing = evaluateClaimWindowControl({
      obligation: baseObligation,
      asOfRecordedAt: evalAt,
      siiReceivedAt: RECEIVED_AT,
      snapshots: [],
    });
    expect(missing.result).toBe('missing_evidence');
    expect(missing.reasonCode).toBe('RCV_SNAPSHOT_MISSING');
    expect(missing.cleanValidUntil).toBeNull();

    // Partial snapshot
    const partial = evaluateClaimWindowControl({
      obligation: baseObligation,
      asOfRecordedAt: evalAt,
      siiReceivedAt: RECEIVED_AT,
      snapshots: [makeCompleteRcvSnapshot(evalAt, { status: 'partial' })],
    });
    expect(partial.result).toBe('missing_evidence');
    expect(partial.reasonCode).toBe('RCV_SNAPSHOT_INCOMPLETE');
    expect(partial.cleanValidUntil).toBeNull();

    // Failed snapshot
    const failed = evaluateClaimWindowControl({
      obligation: baseObligation,
      asOfRecordedAt: evalAt,
      siiReceivedAt: RECEIVED_AT,
      snapshots: [makeCompleteRcvSnapshot(evalAt, { status: 'failed' })],
    });
    expect(failed.result).toBe('missing_evidence');
    expect(failed.reasonCode).toBe('RCV_SNAPSHOT_INCOMPLETE');
    expect(failed.cleanValidUntil).toBeNull();

    // Expired snapshot (validUntil < evaluatedAt)
    const expiredValidUntil = evaluateClaimWindowControl({
      obligation: baseObligation,
      asOfRecordedAt: evalAt,
      siiReceivedAt: RECEIVED_AT,
      snapshots: [
        makeCompleteRcvSnapshot(addHours(evalAt, -10), {
          validUntil: addHours(evalAt, -1),
        }),
      ],
    });
    expect(expiredValidUntil.result).toBe('missing_evidence');
    expect(expiredValidUntil.reasonCode).toBe('RCV_SNAPSHOT_EXPIRED');
    expect(expiredValidUntil.cleanValidUntil).toBeNull();

    // Expired snapshot (age > maxSnapshotAgeMs even if validUntil is far in future)
    const expiredMaxAge = evaluateClaimWindowControl({
      obligation: baseObligation,
      asOfRecordedAt: evalAt,
      siiReceivedAt: RECEIVED_AT,
      snapshots: [
        makeCompleteRcvSnapshot(addHours(evalAt, -30), {
          validUntil: addDays(evalAt, 5),
        }),
      ],
    });
    expect(expiredMaxAge.result).toBe('missing_evidence');
    expect(expiredMaxAge.reasonCode).toBe('RCV_SNAPSHOT_EXPIRED');
    expect(expiredMaxAge.cleanValidUntil).toBeNull();

    // Missing siiReceivedAt with complete fresh snapshot
    const missingReceipt = evaluateClaimWindowControl({
      obligation: baseObligation,
      asOfRecordedAt: evalAt,
      siiReceivedAt: null,
      snapshots: [makeCompleteRcvSnapshot(evalAt)],
    });
    expect(missingReceipt.result).toBe('missing_evidence');
    expect(missingReceipt.reasonCode).toBe('SII_RECEIPT_TIMESTAMP_MISSING');
    expect(missingReceipt.cleanValidUntil).toBeNull();
  });

  it('Scenario 7.3: Safe window (> 2 days remaining) returns clean (WITHIN_8_DAY_CLAIM_WINDOW) with cleanValidUntil bounded by snapshot & claimDeadlineAt', () => {
    const evalAt = addDays(RECEIVED_AT, 3); // 5 days remaining
    const snap = makeCompleteRcvSnapshot(evalAt, {
      validUntil: addHours(evalAt, 12),
    });

    const res = evaluateClaimWindowControl({
      obligation: baseObligation,
      asOfRecordedAt: evalAt,
      siiReceivedAt: RECEIVED_AT,
      snapshots: [snap],
    });

    expect(res.result).toBe('clean');
    expect(res.reasonCode).toBe('WITHIN_8_DAY_CLAIM_WINDOW');
    expect(res.daysElapsed).toBe(3);
    expect(res.daysRemaining).toBe(5);
    expect(res.claimDeadlineAt).toEqual(DEADLINE_AT);
    expect(res.irrevocablyAccepted).toBe(false);
    expect(res.cleanValidUntil).toEqual(addHours(evalAt, 12));

    // When claimDeadlineAt is sooner than snapshot.validUntil (with custom large TTL & small urgentThreshold)
    const nearEval = addDays(RECEIVED_AT, 7); // 1 day remaining
    const longSnap = makeCompleteRcvSnapshot(nearEval, {
      validUntil: addDays(nearEval, 10),
    });
    const resCappedByDeadline = evaluateClaimWindowControl({
      obligation: baseObligation,
      asOfRecordedAt: nearEval,
      siiReceivedAt: RECEIVED_AT,
      snapshots: [longSnap],
      urgentThresholdDays: 0,
      maxSnapshotAgeMs: 5 * MS_PER_DAY,
    });
    expect(resCappedByDeadline.result).toBe('clean');
    expect(resCappedByDeadline.reasonCode).toBe('WITHIN_8_DAY_CLAIM_WINDOW');
    expect(resCappedByDeadline.cleanValidUntil).toEqual(DEADLINE_AT);

    // M8 Regression: cleanValidUntil MUST be capped at (claimDeadlineAt - urgentThresholdDays)
    // so a clean verdict NEVER remains valid once the obligation enters the urgent window!
    const day5Eval = addDays(RECEIVED_AT, 5); // 3 days remaining (safe > 2d urgent threshold)
    const longSnapDay5 = makeCompleteRcvSnapshot(day5Eval, {
      validUntil: addDays(day5Eval, 5),
    });
    const resCappedByUrgent = evaluateClaimWindowControl({
      obligation: baseObligation,
      asOfRecordedAt: day5Eval,
      siiReceivedAt: RECEIVED_AT,
      snapshots: [longSnapDay5],
      urgentThresholdDays: 2,
      maxSnapshotAgeMs: 5 * MS_PER_DAY,
    });
    expect(resCappedByUrgent.result).toBe('clean');
    expect(resCappedByUrgent.reasonCode).toBe('WITHIN_8_DAY_CLAIM_WINDOW');
    expect(resCappedByUrgent.cleanValidUntil).toEqual(addDays(RECEIVED_AT, 6));
  });

  it('Scenario 7.4: Urgent window (0 <= daysRemaining <= 2) raises CLAIM_WINDOW_EXPIRING_URGENT', () => {
    for (const elapsedDays of [6, 7, 8]) {
      const evalAt = addDays(RECEIVED_AT, elapsedDays);
      const res = evaluateClaimWindowControl({
        obligation: baseObligation,
        asOfRecordedAt: evalAt,
        siiReceivedAt: RECEIVED_AT,
        snapshots: [makeCompleteRcvSnapshot(evalAt)],
      });

      expect(res.result).toBe('exception');
      expect(res.reasonCode).toBe('CLAIM_WINDOW_EXPIRING_URGENT');
      expect(res.cleanValidUntil).toBeNull();
      expect(res.daysElapsed).toBe(elapsedDays);
      expect(res.daysRemaining).toBe(8 - elapsedDays);
      expect(res.irrevocablyAccepted).toBe(false);
    }
  });

  it('Scenario 7.5: Timely SII claim within 8 days returns clean (CLAIMED_WITHIN_8_DAYS) and prevents irrevocable acceptance even past day 8', () => {
    const evalAt = addDays(RECEIVED_AT, 10);
    const snap = makeCompleteRcvSnapshot(evalAt);
    const timelyClaim = makeClaimEvent({
      id: 'ev-rcd-1',
      action: 'claim_content',
      effectiveAt: addDays(RECEIVED_AT, 6),
      recordedAt: addDays(RECEIVED_AT, 6),
    });

    const res = evaluateClaimWindowControl({
      obligation: baseObligation,
      asOfRecordedAt: evalAt,
      siiReceivedAt: RECEIVED_AT,
      snapshots: [snap],
      claimEvents: [timelyClaim],
      cessions: [makeCession()],
      creditNotes: [makeCreditNote()],
    });

    expect(res.result).toBe('clean');
    expect(res.reasonCode).toBe('CLAIMED_WITHIN_8_DAYS');
    expect(res.claimedInWindow).toBe(true);
    expect(res.irrevocablyAccepted).toBe(false);
    expect(res.cleanValidUntil).toEqual(snap.validUntil);
    expect(res.evidenceIds).toContain('ev-rcd-1');
  });

  it('Extemporaneous SII claim filed AFTER day 8 does NOT prevent irrevocable acceptance', () => {
    const evalAt = addDays(RECEIVED_AT, 10);
    const lateClaim = makeClaimEvent({
      id: 'ev-late-claim',
      action: 'claim_total_delivery',
      effectiveAt: addHours(DEADLINE_AT, 1), // after 8-day deadline
      recordedAt: addHours(DEADLINE_AT, 2),
    });

    const res = evaluateClaimWindowControl({
      obligation: baseObligation,
      asOfRecordedAt: evalAt,
      siiReceivedAt: RECEIVED_AT,
      snapshots: [makeCompleteRcvSnapshot(evalAt)],
      claimEvents: [lateClaim],
      cessions: [makeCession()],
      creditNotes: [makeCreditNote()],
    });

    expect(res.claimedInWindow).toBe(false);
    expect(res.irrevocablyAccepted).toBe(true);
    expect(res.result).toBe('exception');
    expect(res.reasonCode).toBe('CREDIT_NOTE_INOPONIBLE_LEY_19983');
  });

  it('Scenario 7.6: Irrevocably accepted (>8d or explicit acceptance) with NO post-cession DTE 61 conflict returns clean (IRREVOCABLY_ACCEPTED_NO_CONFLICT)', () => {
    const evalAt = addDays(RECEIVED_AT, 10);
    const snap = makeCompleteRcvSnapshot(evalAt);

    // Case A: >8 days elapsed, neither ceded nor credit note
    const plain = evaluateClaimWindowControl({
      obligation: baseObligation,
      asOfRecordedAt: evalAt,
      siiReceivedAt: RECEIVED_AT,
      snapshots: [snap],
    });
    expect(plain.result).toBe('clean');
    expect(plain.reasonCode).toBe('IRREVOCABLY_ACCEPTED_NO_CONFLICT');
    expect(plain.irrevocablyAccepted).toBe(true);
    expect(plain.cleanValidUntil).toEqual(snap.validUntil);

    // Case B: >8 days elapsed, ceded in RPETC but NO linked DTE 61 credit note
    const cededOnly = evaluateClaimWindowControl({
      obligation: baseObligation,
      asOfRecordedAt: evalAt,
      siiReceivedAt: RECEIVED_AT,
      snapshots: [snap],
      cessions: [makeCession()],
    });
    expect(cededOnly.result).toBe('clean');
    expect(cededOnly.reasonCode).toBe('IRREVOCABLY_ACCEPTED_NO_CONFLICT');
    expect(cededOnly.isCeded).toBe(true);

    // Case C: >8 days elapsed, linked DTE 61 credit note but NOT ceded in RPETC
    const creditNoteOnly = evaluateClaimWindowControl({
      obligation: baseObligation,
      asOfRecordedAt: evalAt,
      siiReceivedAt: RECEIVED_AT,
      snapshots: [snap],
      creditNotes: [makeCreditNote()],
    });
    expect(creditNoteOnly.result).toBe('clean');
    expect(creditNoteOnly.reasonCode).toBe('IRREVOCABLY_ACCEPTED_NO_CONFLICT');
    expect(creditNoteOnly.linkedCreditNoteIds).toEqual(['cn-61-1']);

    // Case D: Explicit acceptance (ERM) on day 2 with no conflict
    const day3 = addDays(RECEIVED_AT, 3);
    const snapDay3 = makeCompleteRcvSnapshot(day3);
    const explicit = evaluateClaimWindowControl({
      obligation: baseObligation,
      asOfRecordedAt: day3,
      siiReceivedAt: RECEIVED_AT,
      snapshots: [snapDay3],
      claimEvents: [
        makeClaimEvent({
          id: 'ev-erm-1',
          action: 'accept_delivery',
          effectiveAt: addDays(RECEIVED_AT, 2),
          recordedAt: addDays(RECEIVED_AT, 2),
        }),
      ],
    });
    expect(explicit.result).toBe('clean');
    expect(explicit.reasonCode).toBe('IRREVOCABLY_ACCEPTED_NO_CONFLICT');
    expect(explicit.irrevocablyAccepted).toBe(true);
    expect(explicit.cleanValidUntil).toEqual(snapDay3.validUntil);
  });

  it('Deterministic order-independence under reversed snapshots, events, cessions, and credit notes', () => {
    const evalAt = addDays(RECEIVED_AT, 10);
    const snaps = [
      makeCompleteRcvSnapshot(addHours(evalAt, -4), { id: 'rcv-a' }),
      makeCompleteRcvSnapshot(evalAt, { id: 'rcv-b' }),
    ];
    const cessions = [
      makeCession({ id: 'ces-a' }),
      makeCession({ id: 'ces-b' }),
    ];
    const creditNotes = [
      makeCreditNote({ id: 'cn-a' }),
      makeCreditNote({ id: 'cn-b' }),
    ];
    const priorDecisions: PriorDecision[] = [
      {
        id: 'dec-a',
        assessmentId: 'ass-1',
        assessmentResult: 'clean',
        action: 'approve_for_payment',
        status: 'active',
        recordedAt: addDays(RECEIVED_AT, 8),
      },
      {
        id: 'dec-b',
        assessmentId: 'ass-2',
        assessmentResult: 'clean',
        action: 'approve_for_payment',
        status: 'active',
        recordedAt: addDays(RECEIVED_AT, 9),
      },
    ];

    const forward = evaluateClaimWindowControl({
      obligation: baseObligation,
      asOfRecordedAt: evalAt,
      siiReceivedAt: RECEIVED_AT,
      snapshots: snaps,
      cessions,
      creditNotes,
      priorDecisions,
    });
    const reversed = evaluateClaimWindowControl({
      obligation: baseObligation,
      asOfRecordedAt: evalAt,
      siiReceivedAt: RECEIVED_AT,
      snapshots: [...snaps].reverse(),
      cessions: [...cessions].reverse(),
      creditNotes: [...creditNotes].reverse(),
      priorDecisions: [...priorDecisions].reverse(),
    });

    expect(reversed).toEqual(forward);
    expect(DEFAULT_CLAIM_WINDOW_DAYS).toBe(8);
    expect(DEFAULT_CLAIM_URGENT_THRESHOLD_DAYS).toBe(2);
    expect(DEFAULT_CLAIM_WINDOW_SNAPSHOT_MAX_AGE_MS).toBe(24 * 60 * 60 * 1000);
  });
});

// ---------------------------------------------------------------------------
// fast-check Property-Based Suites (300 runs each)
// ---------------------------------------------------------------------------

const docTypeArb = fc.constantFrom<DocumentType>(
  'dte_33',
  'dte_34',
  'dte_61',
  'dte_56',
  'dte_39',
  'other',
);

const nonApplicableDocTypeArb = fc.constantFrom<DocumentType>(
  'dte_61',
  'dte_34',
  'dte_39',
  'dte_56',
  'other',
);

const snapshotSourceArb = fc.constantFrom<SourceSnapshot['source']>(
  'sii_rcv',
  'sii_rpetc',
  'bank_feed',
  'erp_po',
);

const snapshotStatusArb = fc.constantFrom<SourceSnapshot['status']>(
  'complete',
  'partial',
  'failed',
);

describe('fast-check property suites for Control #4 (cl.sii_8day_claim_window)', () => {
  it('Property 1: NEVER clean when sii_rcv snapshot is missing, partial, failed, or expired (300 runs)', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 15 }), // elapsed days
        fc.constantFrom<'missing' | 'partial' | 'failed' | 'expired_valid_until' | 'expired_age' | 'wrong_source'>(
          'missing',
          'partial',
          'failed',
          'expired_valid_until',
          'expired_age',
          'wrong_source',
        ),
        fc.boolean(), // has timely claim
        fc.boolean(), // has explicit acceptance
        fc.boolean(), // has cession
        fc.boolean(), // has credit note
        (elapsedDays, badMode, hasClaim, hasAccept, hasCession, hasCn) => {
          const evalAt = addDays(RECEIVED_AT, elapsedDays);
          let snapshots: SourceSnapshot[] = [];

          if (badMode === 'partial') {
            snapshots = [makeCompleteRcvSnapshot(evalAt, { status: 'partial' })];
          } else if (badMode === 'failed') {
            snapshots = [makeCompleteRcvSnapshot(evalAt, { status: 'failed' })];
          } else if (badMode === 'expired_valid_until') {
            snapshots = [
              makeCompleteRcvSnapshot(addHours(evalAt, -4), {
                validUntil: addHours(evalAt, -1),
              }),
            ];
          } else if (badMode === 'expired_age') {
            snapshots = [
              makeCompleteRcvSnapshot(addHours(evalAt, -26), {
                validUntil: addHours(evalAt, 24),
              }),
            ];
          } else if (badMode === 'wrong_source') {
            snapshots = [
              makeCompleteRcvSnapshot(evalAt, { source: 'sii_rpetc' }),
              makeCompleteRcvSnapshot(evalAt, { id: 'bank-1', source: 'bank_feed' }),
            ];
          }

          const claimEvents: SiiClaimEvent[] = [];
          if (hasClaim && elapsedDays >= 1) {
            claimEvents.push(
              makeClaimEvent({
                id: 'ev-claim',
                action: 'claim_content',
                effectiveAt: addDays(RECEIVED_AT, Math.min(elapsedDays, 4)),
                recordedAt: addDays(RECEIVED_AT, Math.min(elapsedDays, 4)),
              }),
            );
          }
          if (hasAccept && elapsedDays >= 1) {
            claimEvents.push(
              makeClaimEvent({
                id: 'ev-accept',
                action: 'accept_content',
                effectiveAt: addDays(RECEIVED_AT, Math.min(elapsedDays, 2)),
                recordedAt: addDays(RECEIVED_AT, Math.min(elapsedDays, 2)),
              }),
            );
          }

          const res = evaluateClaimWindowControl({
            obligation: baseObligation,
            asOfRecordedAt: evalAt,
            siiReceivedAt: RECEIVED_AT,
            snapshots,
            claimEvents,
            cessions: hasCession ? [makeCession({ recordedAt: evalAt })] : [],
            creditNotes: hasCn ? [makeCreditNote({ recordedAt: evalAt })] : [],
          });

          expect(res.result).not.toBe('clean');
          expect(res.cleanValidUntil).toBeNull();
        },
      ),
      { numRuns: 300 },
    );
  });

  it('Property 2: dte_61 & dte_34 (and other non-applicable document types) ALWAYS return not_applicable (300 runs)', () => {
    fc.assert(
      fc.property(
        nonApplicableDocTypeArb,
        fc.integer({ min: 0, max: 20 }),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (docType, elapsedDays, hasSnap, hasReceipt, hasCession, hasCn) => {
          const evalAt = addDays(RECEIVED_AT, elapsedDays);
          const res = evaluateClaimWindowControl({
            obligation: { ...baseObligation, documentType: docType },
            asOfRecordedAt: evalAt,
            siiReceivedAt: hasReceipt ? RECEIVED_AT : null,
            snapshots: hasSnap ? [makeCompleteRcvSnapshot(evalAt)] : [],
            cessions: hasCession ? [makeCession({ recordedAt: evalAt })] : [],
            creditNotes: hasCn ? [makeCreditNote({ recordedAt: evalAt })] : [],
          });

          expect(res.result).toBe('not_applicable');
          expect(res.reasonCode).toBe('NON_APPLICABLE_DOCUMENT_TYPE');
          expect(res.cleanValidUntil).toBeNull();
          expect(res.irrevocablyAccepted).toBe(false);
        },
      ),
      { numRuns: 300 },
    );
  });

  it('Property 3: Any irrevocably accepted + ceded dte_33 with a linked dte_61 ALWAYS returns exception (CREDIT_NOTE_INOPONIBLE_LEY_19983) (300 runs)', () => {
    fc.assert(
      fc.property(
        fc.boolean(), // true => elapsed > 8d (tacit irrevocable); false => explicit acceptance within 0..8d
        fc.integer({ min: 0, max: 12 }),
        fc.integer({ min: 1, max: 3 }), // number of cessions
        fc.integer({ min: 1, max: 3 }), // number of linked credit notes
        snapshotStatusArb,
        fc.boolean(), // snapshot present?
        (tacitExpiry, offsetDays, cessionCount, cnCount, snapStatus, hasSnap) => {
          const evalAt = tacitExpiry
            ? addDays(RECEIVED_AT, 9 + offsetDays) // strictly > 8 days
            : addDays(RECEIVED_AT, Math.min(offsetDays, 8));

          const claimEvents: SiiClaimEvent[] = tacitExpiry
            ? []
            : [
                makeClaimEvent({
                  id: 'ev-explicit-accept',
                  action: offsetDays % 2 === 0 ? 'accept_content' : 'accept_delivery',
                  effectiveAt: RECEIVED_AT,
                  recordedAt: RECEIVED_AT,
                }),
              ];

          const cessions = Array.from({ length: cessionCount }, (_, i) =>
            makeCession({
              id: `ces-${i}`,
              effectiveAt: RECEIVED_AT,
              recordedAt: RECEIVED_AT,
            }),
          );
          const creditNotes = Array.from({ length: cnCount }, (_, i) =>
            makeCreditNote({
              id: `cn-${i}`,
              issuedAt: evalAt,
              effectiveAt: evalAt,
              recordedAt: evalAt,
            }),
          );

          const res = evaluateClaimWindowControl({
            obligation: baseObligation,
            asOfRecordedAt: evalAt,
            siiReceivedAt: RECEIVED_AT,
            snapshots: hasSnap
              ? [makeCompleteRcvSnapshot(evalAt, { status: snapStatus })]
              : [],
            claimEvents,
            cessions,
            creditNotes,
          });

          expect(res.result).toBe('exception');
          expect(res.reasonCode).toBe('CREDIT_NOTE_INOPONIBLE_LEY_19983');
          expect(res.cleanValidUntil).toBeNull();
          expect(res.irrevocablyAccepted).toBe(true);
          expect(res.isCeded).toBe(true);
          expect(res.linkedCreditNoteIds.length).toBe(cnCount);
        },
      ),
      { numRuns: 300 },
    );
  });

  it('Property 4: Whenever result === clean, cleanValidUntil is non-null, >= evaluatedAt, and <= latest visible complete sii_rcv snapshot validUntil (300 runs)', () => {
    fc.assert(
      fc.property(
        docTypeArb,
        fc.integer({ min: 0, max: 14 }), // elapsed days
        fc.boolean(), // has siiReceivedAt
        fc.array(
          fc.record({
            source: snapshotSourceArb,
            status: snapshotStatusArb,
            recordedOffsetHours: fc.integer({ min: -30, max: 4 }),
            ttlHours: fc.integer({ min: -5, max: 48 }),
          }),
          { minLength: 0, maxLength: 4 },
        ),
        fc.boolean(), // timely claim
        fc.boolean(), // explicit accept
        fc.boolean(), // ceded
        fc.boolean(), // linked credit note
        (
          docType,
          elapsedDays,
          hasReceipt,
          snapSpecs,
          hasClaim,
          hasAccept,
          hasCession,
          hasCn,
        ) => {
          const evalAt = addDays(RECEIVED_AT, elapsedDays);
          const snapshots: SourceSnapshot[] = snapSpecs.map((spec, idx) => {
            const recordedAt = addHours(evalAt, spec.recordedOffsetHours);
            return {
              id: `snap-${idx}`,
              source: spec.source,
              status: spec.status,
              effectiveAt: recordedAt,
              recordedAt,
              validUntil: addHours(recordedAt, spec.ttlHours),
            };
          });

          const claimEvents: SiiClaimEvent[] = [];
          if (hasClaim && hasReceipt) {
            claimEvents.push(
              makeClaimEvent({
                id: 'ev-claim',
                action: 'claim_partial_delivery',
                effectiveAt: RECEIVED_AT,
                recordedAt: RECEIVED_AT,
              }),
            );
          }
          if (hasAccept && hasReceipt) {
            claimEvents.push(
              makeClaimEvent({
                id: 'ev-accept',
                action: 'accept_delivery',
                effectiveAt: RECEIVED_AT,
                recordedAt: RECEIVED_AT,
              }),
            );
          }

          const res = evaluateClaimWindowControl({
            obligation: { ...baseObligation, documentType: docType },
            asOfRecordedAt: evalAt,
            siiReceivedAt: hasReceipt ? RECEIVED_AT : null,
            snapshots,
            claimEvents,
            cessions: hasCession ? [makeCession({ recordedAt: RECEIVED_AT })] : [],
            creditNotes: hasCn ? [makeCreditNote({ recordedAt: RECEIVED_AT })] : [],
          });

          expect(() => ClaimWindowAssessmentSchema.parse(res)).not.toThrow();

          if (res.result === 'clean') {
            expect(res.cleanValidUntil).not.toBeNull();
            expect(res.cleanValidUntil!.getTime()).toBeGreaterThanOrEqual(
              evalAt.getTime(),
            );

            // Find the latest visible sii_rcv snapshot
            const latestRcv = snapshots
              .filter(
                (s) =>
                  s.source === 'sii_rcv' &&
                  s.recordedAt.getTime() <= evalAt.getTime(),
              )
              .sort((a, b) => {
                const recDiff = b.recordedAt.getTime() - a.recordedAt.getTime();
                if (recDiff !== 0) return recDiff;
                const validDiff = b.validUntil.getTime() - a.validUntil.getTime();
                if (validDiff !== 0) return validDiff;
                return a.id.localeCompare(b.id);
              })[0];

            expect(latestRcv).toBeDefined();
            expect(latestRcv!.status).toBe('complete');
            expect(res.cleanValidUntil!.getTime()).toBeLessThanOrEqual(
              latestRcv!.validUntil.getTime(),
            );

            if (res.reasonCode === 'WITHIN_8_DAY_CLAIM_WINDOW') {
              expect(res.claimDeadlineAt).not.toBeNull();
              expect(res.cleanValidUntil!.getTime()).toBeLessThanOrEqual(
                res.claimDeadlineAt!.getTime(),
              );
            }
          } else {
            expect(res.cleanValidUntil).toBeNull();
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});
