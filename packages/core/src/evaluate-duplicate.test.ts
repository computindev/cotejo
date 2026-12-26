import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  DEFAULT_ECONOMIC_DUPLICATE_WINDOW_DAYS,
  DEFAULT_RCV_SNAPSHOT_MAX_AGE_MS,
  DuplicateAssessmentSchema,
  DuplicateControlInputSchema,
  EconomicDuplicateScanResultSchema,
  evaluateDuplicateControl,
  scanEconomicDuplicates,
  type IngestionOccurrence,
  type PeerObligationSummary,
} from './evaluate-duplicate.js';
import type { CreditNoteAdjustment } from './reconcile-payments.js';
import type { Obligation, PriorDecision, SourceSnapshot } from './types.js';

const T0 = new Date('2026-11-10T10:00:00Z');
const T1 = new Date('2026-11-12T10:00:00Z');
const T1_VALID_UNTIL = new Date('2026-11-13T10:00:00Z');
const T2_EXPIRED = new Date('2026-11-14T12:00:00Z');

const baseObligation: Obligation = {
  id: 'obl-1008',
  issuerRut: '76.086.428-5',
  folio: '1008',
  documentType: 'dte_33',
  amountClp: 1_500_000,
  issuedAt: T1,
  effectiveAt: T1,
  recordedAt: T1,
};

const completeRcvSnapshot: SourceSnapshot = {
  id: 'rcv-snap-1',
  source: 'sii_rcv',
  status: 'complete',
  effectiveAt: T1,
  recordedAt: T1,
  validUntil: T1_VALID_UNTIL,
};

function makeIngestion(
  overrides: Partial<IngestionOccurrence> & { id: string },
): IngestionOccurrence {
  return {
    obligationId: baseObligation.id,
    issuerRut: baseObligation.issuerRut,
    documentType: baseObligation.documentType,
    folio: baseObligation.folio,
    amountClp: baseObligation.amountClp,
    sourceSnapshotId: completeRcvSnapshot.id,
    contentDigest: 'sha256:rcv-export-nov-2026',
    recordedAt: T1,
    ...overrides,
  };
}

function makePeer(
  overrides: Partial<PeerObligationSummary> & { id: string },
): PeerObligationSummary {
  return {
    issuerRut: baseObligation.issuerRut,
    documentType: 'dte_33',
    folio: '1001',
    amountClp: 1_500_000,
    issuedAt: T0,
    effectiveAt: T0,
    recordedAt: T0,
    sourceSnapshotId: 'rcv-snap-0',
    ...overrides,
  };
}

function makeCreditNote(
  overrides: Partial<CreditNoteAdjustment> & { id: string; obligationId: string },
): CreditNoteAdjustment {
  return {
    folio: '9001',
    issuerRut: baseObligation.issuerRut,
    amountClp: 1_500_000,
    issuedAt: new Date('2026-11-11T10:00:00Z'),
    effectiveAt: new Date('2026-11-11T10:00:00Z'),
    recordedAt: new Date('2026-11-11T12:00:00Z'),
    sourceSnapshotId: 'rcv-snap-cn',
    ...overrides,
  };
}

describe('Feature 3: Control #3 — Documentary vs. Economic Duplicate Detection (BDD)', () => {
  it('Scenario 3.1: Idempotent re-import of identical documentary key & amount records occurrence and returns clean', () => {
    const ing1 = makeIngestion({
      id: 'ing-1',
      issuerRut: '76.086.428-5',
      folio: '1008',
      recordedAt: new Date('2026-11-12T08:00:00Z'),
    });
    const ing2 = makeIngestion({
      id: 'ing-2',
      issuerRut: '76086428-5', // normalized equivalent RUT
      folio: '001008', // normalized equivalent folio
      recordedAt: new Date('2026-11-12T09:30:00Z'),
    });

    const input = {
      obligation: baseObligation,
      asOfRecordedAt: T1,
      snapshots: [completeRcvSnapshot],
      ingestions: [ing1, ing2],
    };
    expect(() => DuplicateControlInputSchema.parse(input)).not.toThrow();

    const res = evaluateDuplicateControl(input);
    expect(() => DuplicateAssessmentSchema.parse(res)).not.toThrow();
    expect(res.controlKey).toBe('cl.duplicate_obligation');
    expect(res.result).toBe('clean');
    expect(res.reasonCode).toBe('IDEMPOTENT_REINGESTION_CLEAN');
    expect(res.cleanValidUntil).toEqual(T1_VALID_UNTIL);
    expect(res.matchedPeerObligationIds).toEqual([]);
    expect(res.dayDelta).toBeNull();
    expect(res.ingestionOccurrenceIds).toEqual(['ing-1', 'ing-2']);
    expect(res.conflictingIngestionIds).toEqual([]);
  });

  it('Scenario 3.2: Economic duplicate — folio 1001 & folio 1008 from issuer E1 for 1.500.000 CLP 2 days apart raises ECONOMIC_DUPLICATE_CANDIDATE', () => {
    const obl1008: Obligation = {
      id: 'obl-e1-1008',
      issuerRut: 'E1',
      folio: '1008',
      documentType: 'dte_33',
      amountClp: 1_500_000,
      issuedAt: new Date('2026-11-12T00:00:00Z'),
      effectiveAt: new Date('2026-11-12T00:00:00Z'),
      recordedAt: T1,
    };
    const peer1001 = makePeer({
      id: 'obl-e1-1001',
      issuerRut: 'E1',
      folio: '1001',
      amountClp: 1_500_000,
      issuedAt: new Date('2026-11-10T00:00:00Z'),
      recordedAt: T0,
    });
    const priorApproval: PriorDecision = {
      id: 'dec-prior-1',
      assessmentId: 'ass-1',
      assessmentResult: 'clean',
      action: 'approve_for_payment',
      status: 'active',
      recordedAt: new Date('2026-11-12T09:00:00Z'),
    };

    const res = evaluateDuplicateControl({
      obligation: obl1008,
      asOfRecordedAt: T1,
      snapshots: [completeRcvSnapshot],
      peerObligations: [peer1001],
      priorDecisions: [priorApproval],
    });

    expect(res.controlKey).toBe('cl.duplicate_obligation');
    expect(res.result).toBe('exception');
    expect(res.reasonCode).toBe('ECONOMIC_DUPLICATE_CANDIDATE');
    expect(res.cleanValidUntil).toBeNull();
    expect(res.matchedPeerObligationIds).toEqual(['obl-e1-1001']);
    expect(res.dayDelta).toBe(2);
    expect(res.invalidatesPriorDecisionIds).toEqual(['dec-prior-1']);
  });

  it('Documentary amount mismatch: same (issuerRut, documentType, folio) with conflicting amount raises DOCUMENTARY_AMOUNT_MISMATCH', () => {
    const ingOriginal = makeIngestion({ id: 'ing-orig', amountClp: 1_500_000 });
    const ingConflict = makeIngestion({
      id: 'ing-conflict',
      issuerRut: '76086428-5',
      folio: '01008',
      amountClp: 1_750_000,
      recordedAt: new Date('2026-11-12T09:55:00Z'),
    });

    const res = evaluateDuplicateControl({
      obligation: baseObligation,
      asOfRecordedAt: T1,
      snapshots: [], // even without a snapshot, known conflict MUST raise exception
      ingestions: [ingOriginal, ingConflict],
    });

    expect(res.result).toBe('exception');
    expect(res.reasonCode).toBe('DOCUMENTARY_AMOUNT_MISMATCH');
    expect(res.cleanValidUntil).toBeNull();
    expect(res.conflictingIngestionIds).toEqual(['ing-conflict']);
    expect(res.evidenceIds).toContain('ing-conflict');
  });

  it('Credit Note Offset Guard: re-invoicing after full dte_61 annulment of earlier folio is clean (REINVOICED_AFTER_CREDIT_NOTE_ANNULMENT)', () => {
    const peer1001 = makePeer({
      id: 'obl-1001',
      folio: '1001',
      amountClp: 1_500_000,
      issuedAt: T0,
      recordedAt: T0,
    });
    const fullAnnulmentCn = makeCreditNote({
      id: 'cn-full-1001',
      obligationId: 'obl-1001',
      amountClp: 1_500_000,
      issuedAt: new Date('2026-11-11T10:00:00Z'),
      effectiveAt: new Date('2026-11-11T10:00:00Z'),
      recordedAt: new Date('2026-11-11T12:00:00Z'),
    });

    const cleanReinvoice = evaluateDuplicateControl({
      obligation: baseObligation,
      asOfRecordedAt: T1,
      snapshots: [completeRcvSnapshot],
      peerObligations: [peer1001],
      creditNotes: [fullAnnulmentCn],
    });

    expect(cleanReinvoice.result).toBe('clean');
    expect(cleanReinvoice.reasonCode).toBe('REINVOICED_AFTER_CREDIT_NOTE_ANNULMENT');
    expect(cleanReinvoice.cleanValidUntil).toEqual(T1_VALID_UNTIL);
    expect(cleanReinvoice.matchedPeerObligationIds).toEqual([]);
    expect(cleanReinvoice.annulledPeerObligationIds).toEqual(['obl-1001']);
    expect(cleanReinvoice.annullingCreditNoteIds).toEqual(['cn-full-1001']);

    // Partial credit note (1,000,000 < 1,500,000) does NOT clear the economic duplicate
    const partialCn = makeCreditNote({
      id: 'cn-partial-1001',
      obligationId: 'obl-1001',
      amountClp: 1_000_000,
    });
    const partialRes = evaluateDuplicateControl({
      obligation: baseObligation,
      asOfRecordedAt: T1,
      snapshots: [completeRcvSnapshot],
      peerObligations: [peer1001],
      creditNotes: [partialCn],
    });
    expect(partialRes.result).toBe('exception');
    expect(partialRes.reasonCode).toBe('ECONOMIC_DUPLICATE_CANDIDATE');

    // Full credit note issued AFTER the new folio (Nov 13 > Nov 12) does NOT clear the duplicate
    const lateCn = makeCreditNote({
      id: 'cn-late-1001',
      obligationId: 'obl-1001',
      amountClp: 1_500_000,
      issuedAt: new Date('2026-11-13T10:00:00Z'),
      effectiveAt: new Date('2026-11-13T10:00:00Z'),
      recordedAt: new Date('2026-11-13T10:00:00Z'),
    });
    const lateCnRes = evaluateDuplicateControl({
      obligation: baseObligation,
      asOfRecordedAt: new Date('2026-11-13T12:00:00Z'),
      snapshots: [
        {
          ...completeRcvSnapshot,
          recordedAt: new Date('2026-11-13T11:00:00Z'),
          validUntil: new Date('2026-11-14T11:00:00Z'),
        },
      ],
      peerObligations: [peer1001],
      creditNotes: [lateCn],
    });
    expect(lateCnRes.result).toBe('exception');
    expect(lateCnRes.reasonCode).toBe('ECONOMIC_DUPLICATE_CANDIDATE');

    // Pre-resolved annulment metadata on PeerObligationSummary also clears the duplicate
    const preAnnulledPeer = makePeer({
      id: 'obl-1001-pre',
      folio: '1001',
      amountClp: 1_500_000,
      issuedAt: T0,
      recordedAt: T0,
      annulledByCreditNoteId: 'cn-pre-1001',
      annulledAt: new Date('2026-11-11T09:00:00Z'),
      annulledRecordedAt: new Date('2026-11-11T10:00:00Z'),
    });
    const preAnnulledRes = evaluateDuplicateControl({
      obligation: baseObligation,
      asOfRecordedAt: T1,
      snapshots: [completeRcvSnapshot],
      peerObligations: [preAnnulledPeer],
    });
    expect(preAnnulledRes.result).toBe('clean');
    expect(preAnnulledRes.reasonCode).toBe('REINVOICED_AFTER_CREDIT_NOTE_ANNULMENT');
    expect(preAnnulledRes.annulledPeerObligationIds).toEqual(['obl-1001-pre']);
    expect(preAnnulledRes.annullingCreditNoteIds).toEqual(['cn-pre-1001']);
  });

  it('Bitemporal cut-off: future peer obligations and future conflicting ingestions (recordedAt > asOfRecordedAt) remain invisible at T1', () => {
    const futurePeer = makePeer({
      id: 'obl-future',
      folio: '1009',
      amountClp: 1_500_000,
      issuedAt: T0,
      recordedAt: new Date('2026-11-12T15:00:00Z'), // recorded AFTER T1
    });
    const futureConflictIng = makeIngestion({
      id: 'ing-future-conflict',
      amountClp: 1_900_000,
      recordedAt: new Date('2026-11-12T15:00:00Z'), // recorded AFTER T1
    });

    const atT1 = evaluateDuplicateControl({
      obligation: baseObligation,
      asOfRecordedAt: T1,
      snapshots: [completeRcvSnapshot],
      peerObligations: [futurePeer],
      ingestions: [futureConflictIng],
    });
    expect(atT1.result).toBe('clean');
    expect(atT1.reasonCode).toBe('NO_DUPLICATE_DETECTED');
    expect(atT1.cleanValidUntil).toEqual(T1_VALID_UNTIL);
  });

  it('Missing, partial, failed, or expired sii_rcv snapshot NEVER returns clean (missing_evidence)', () => {
    const missing = evaluateDuplicateControl({
      obligation: baseObligation,
      asOfRecordedAt: T1,
      snapshots: [],
    });
    expect(missing.result).toBe('missing_evidence');
    expect(missing.reasonCode).toBe('RCV_SNAPSHOT_MISSING');
    expect(missing.cleanValidUntil).toBeNull();

    const partial = evaluateDuplicateControl({
      obligation: baseObligation,
      asOfRecordedAt: T1,
      snapshots: [{ ...completeRcvSnapshot, id: 'rcv-partial', status: 'partial' }],
    });
    expect(partial.result).toBe('missing_evidence');
    expect(partial.reasonCode).toBe('RCV_SNAPSHOT_INCOMPLETE');
    expect(partial.cleanValidUntil).toBeNull();

    const failed = evaluateDuplicateControl({
      obligation: baseObligation,
      asOfRecordedAt: T1,
      snapshots: [{ ...completeRcvSnapshot, id: 'rcv-failed', status: 'failed' }],
    });
    expect(failed.result).toBe('missing_evidence');
    expect(failed.reasonCode).toBe('RCV_SNAPSHOT_INCOMPLETE');
    expect(failed.cleanValidUntil).toBeNull();

    const expired = evaluateDuplicateControl({
      obligation: baseObligation,
      asOfRecordedAt: T2_EXPIRED,
      snapshots: [completeRcvSnapshot],
    });
    expect(expired.result).toBe('missing_evidence');
    expect(expired.reasonCode).toBe('RCV_SNAPSHOT_EXPIRED');
    expect(expired.cleanValidUntil).toBeNull();
  });

  it('Window boundary: 7 days apart IS flagged as ECONOMIC_DUPLICATE_CANDIDATE; 8 days apart is NO_DUPLICATE_DETECTED', () => {
    const peer7DaysEarlier = makePeer({
      id: 'obl-7d',
      folio: '1001',
      issuedAt: new Date('2026-11-05T10:00:00Z'), // exactly 7 days before 2026-11-12T10:00:00Z
      recordedAt: new Date('2026-11-05T10:00:00Z'),
    });
    const peer8DaysEarlier = makePeer({
      id: 'obl-8d',
      folio: '1000',
      issuedAt: new Date('2026-11-04T10:00:00Z'), // exactly 8 days before 2026-11-12T10:00:00Z
      recordedAt: new Date('2026-11-04T10:00:00Z'),
    });

    const at7Days = evaluateDuplicateControl({
      obligation: baseObligation,
      asOfRecordedAt: T1,
      snapshots: [completeRcvSnapshot],
      peerObligations: [peer7DaysEarlier],
    });
    expect(at7Days.result).toBe('exception');
    expect(at7Days.reasonCode).toBe('ECONOMIC_DUPLICATE_CANDIDATE');
    expect(at7Days.dayDelta).toBe(7);
    expect(at7Days.matchedPeerObligationIds).toEqual(['obl-7d']);

    const at8Days = evaluateDuplicateControl({
      obligation: baseObligation,
      asOfRecordedAt: T1,
      snapshots: [completeRcvSnapshot],
      peerObligations: [peer8DaysEarlier],
    });
    expect(at8Days.result).toBe('clean');
    expect(at8Days.reasonCode).toBe('NO_DUPLICATE_DETECTED');
    expect(at8Days.cleanValidUntil).toEqual(T1_VALID_UNTIL);
    expect(at8Days.matchedPeerObligationIds).toEqual([]);
    expect(at8Days.dayDelta).toBeNull();
  });

  it('Non-invoice document type (dte_61 credit note) returns not_applicable', () => {
    const cnObligation: Obligation = {
      ...baseObligation,
      id: 'obl-cn-61',
      documentType: 'dte_61',
    };
    const res = evaluateDuplicateControl({
      obligation: cnObligation,
      asOfRecordedAt: T1,
      snapshots: [],
    });
    expect(res.result).toBe('not_applicable');
    expect(res.reasonCode).toBe('NON_INVOICE_DOCUMENT_TYPE');
    expect(res.cleanValidUntil).toBeNull();
  });

  it('Batch scanner scanEconomicDuplicates deterministically flags economic duplicates, documentary conflicts, and clears annulled reinvoices', () => {
    const queue: PeerObligationSummary[] = [
      {
        id: 'obl-e1-1001',
        issuerRut: 'E1',
        documentType: 'dte_33',
        folio: '1001',
        amountClp: 1_500_000,
        issuedAt: new Date('2026-11-10T00:00:00Z'),
        recordedAt: T0,
      },
      {
        id: 'obl-e1-1008',
        issuerRut: 'E1',
        documentType: 'dte_33',
        folio: '1008',
        amountClp: 1_500_000,
        issuedAt: new Date('2026-11-12T00:00:00Z'),
        recordedAt: T1,
      },
      {
        id: 'obl-annulled-old',
        issuerRut: '76.111.222-3',
        documentType: 'dte_33',
        folio: '500',
        amountClp: 800_000,
        issuedAt: new Date('2026-11-10T00:00:00Z'),
        recordedAt: T0,
      },
      {
        id: 'obl-annulled-new',
        issuerRut: '76111222-3',
        documentType: 'dte_33',
        folio: '501',
        amountClp: 800_000,
        issuedAt: new Date('2026-11-12T00:00:00Z'),
        recordedAt: T1,
      },
      {
        id: 'obl-conflict-a',
        issuerRut: '77.555.666-K',
        documentType: 'dte_33',
        folio: '777',
        amountClp: 300_000,
        issuedAt: new Date('2026-11-10T00:00:00Z'),
        recordedAt: T0,
      },
      {
        id: 'obl-conflict-b',
        issuerRut: '77555666-k',
        documentType: 'dte_33',
        folio: '00777',
        amountClp: 350_000,
        issuedAt: new Date('2026-11-11T00:00:00Z'),
        recordedAt: T1,
      },
    ];

    const cnOffset = makeCreditNote({
      id: 'cn-500',
      obligationId: 'obl-annulled-old',
      issuerRut: '76.111.222-3',
      amountClp: 800_000,
      issuedAt: new Date('2026-11-11T00:00:00Z'),
      effectiveAt: new Date('2026-11-11T00:00:00Z'),
      recordedAt: new Date('2026-11-11T00:00:00Z'),
    });

    const scanForward = scanEconomicDuplicates(queue, {
      asOfRecordedAt: T1,
      creditNotes: [cnOffset],
    });
    const scanReversed = scanEconomicDuplicates([...queue].reverse(), {
      asOfRecordedAt: T1,
      creditNotes: [cnOffset],
    });

    expect(() => EconomicDuplicateScanResultSchema.parse(scanForward)).not.toThrow();
    expect(scanReversed).toEqual(scanForward);
    expect(scanForward.scannedCount).toBe(6);
    expect(scanForward.economicDuplicates).toEqual([
      {
        obligationIdA: 'obl-e1-1001',
        obligationIdB: 'obl-e1-1008',
        normalizedIssuerRut: 'E1',
        amountClp: 1_500_000,
        folioA: '1001',
        folioB: '1008',
        dayDelta: 2,
        reasonCode: 'ECONOMIC_DUPLICATE_CANDIDATE',
      },
    ]);
    expect(scanForward.documentaryConflicts).toEqual([
      {
        obligationIdA: 'obl-conflict-a',
        obligationIdB: 'obl-conflict-b',
        normalizedIssuerRut: '77555666-K',
        documentType: 'dte_33',
        normalizedFolio: '777',
        amountClpA: 300_000,
        amountClpB: 350_000,
        reasonCode: 'DOCUMENTARY_AMOUNT_MISMATCH',
      },
    ]);
    expect(scanForward.annulledReinvoices).toEqual([
      {
        earlierObligationId: 'obl-annulled-old',
        reissuedObligationId: 'obl-annulled-new',
        normalizedIssuerRut: '76111222-3',
        amountClp: 800_000,
        dayDelta: 2,
        annullingCreditNoteIds: ['cn-500'],
        reasonCode: 'REINVOICED_AFTER_CREDIT_NOTE_ANNULMENT',
      },
    ]);
    expect(scanForward.flaggedObligationIds).toEqual([
      'obl-conflict-a',
      'obl-conflict-b',
      'obl-e1-1001',
      'obl-e1-1008',
    ]);
  });
});

describe('Property-based Formal Invariants for Control #3 (fast-check)', () => {
  const statusArb = fc.constantFrom('complete', 'partial', 'failed') as fc.Arbitrary<
    SourceSnapshot['status']
  >;
  const sourceArb = fc.constantFrom(
    'sii_rcv',
    'sii_rpetc',
    'bank_feed',
    'erp_po',
  ) as fc.Arbitrary<SourceSnapshot['source']>;

  it('Property 1 (NoFalseClean): NEVER clean when sii_rcv snapshot is missing, partial, failed, or expired', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1_700_000_000_000, max: 1_800_000_000_000 }),
        fc.integer({ min: 1000, max: 50_000_000 }),
        fc.array(
          fc.record({
            id: fc.uuid(),
            source: sourceArb,
            status: statusArb,
            recordedOffsetMs: fc.integer({ min: -120_000_000, max: 120_000_000 }),
            validDurationMs: fc.integer({ min: -20_000_000, max: 120_000_000 }),
          }),
          { maxLength: 6 },
        ),
        (evalMs, amountClp, rawSnaps) => {
          const asOf = new Date(evalMs);
          const obl: Obligation = {
            ...baseObligation,
            amountClp,
            issuedAt: new Date(evalMs - 86_400_000),
            effectiveAt: new Date(evalMs - 86_400_000),
            recordedAt: new Date(evalMs - 86_400_000),
          };
          const snapshots: SourceSnapshot[] = rawSnaps.map((s) => {
            const rec = new Date(evalMs + s.recordedOffsetMs);
            return {
              id: s.id,
              source: s.source,
              status: s.status,
              effectiveAt: rec,
              recordedAt: rec,
              validUntil: new Date(rec.getTime() + s.validDurationMs),
            };
          });

          const res = evaluateDuplicateControl({
            obligation: obl,
            asOfRecordedAt: asOf,
            snapshots,
          });

          const visibleRcvSnaps = snapshots
            .filter((s) => s.source === 'sii_rcv' && s.recordedAt.getTime() <= evalMs)
            .sort((a, b) => {
              const recDiff = b.recordedAt.getTime() - a.recordedAt.getTime();
              if (recDiff !== 0) return recDiff;
              const validDiff = b.validUntil.getTime() - a.validUntil.getTime();
              if (validDiff !== 0) return validDiff;
              return a.id.localeCompare(b.id);
            });

          const latest = visibleRcvSnaps[0];
          const isFreshComplete =
            latest !== undefined &&
            latest.status === 'complete' &&
            latest.validUntil.getTime() >= evalMs &&
            evalMs - latest.recordedAt.getTime() >= 0 &&
            evalMs - latest.recordedAt.getTime() <= DEFAULT_RCV_SNAPSHOT_MAX_AGE_MS;

          if (!isFreshComplete) {
            expect(res.result).not.toBe('clean');
            expect(res.cleanValidUntil).toBeNull();
          } else {
            expect(res.result).toBe('clean');
            expect(res.cleanValidUntil).not.toBeNull();
            expect(res.cleanValidUntil!.getTime()).toBeGreaterThanOrEqual(evalMs);
            expect(res.cleanValidUntil!.getTime()).toBeLessThanOrEqual(
              latest.validUntil.getTime(),
            );
            expect(res.cleanValidUntil!.getTime()).toBeLessThanOrEqual(
              latest.recordedAt.getTime() + DEFAULT_RCV_SNAPSHOT_MAX_AGE_MS,
            );
            expect(res.cleanValidUntil!.getTime()).toBeLessThanOrEqual(
              evalMs + DEFAULT_RCV_SNAPSHOT_MAX_AGE_MS,
            );
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it('Property 2 (EconomicDuplicateNeverClean): Any non-annulled same-issuer same-amount distinct-folio peer within windowDays ALWAYS produces exception (ECONOMIC_DUPLICATE_CANDIDATE)', () => {
    const rutVariantArb = fc.constantFrom(
      '76.086.428-5',
      '76086428-5',
      '076.086.428-5',
      '760864285',
    );
    fc.assert(
      fc.property(
        fc.integer({ min: 1_000, max: 50_000_000 }),
        fc.integer({ min: 1, max: 14 }),
        fc.integer({ min: 0, max: 14 }),
        fc.integer({ min: 1, max: 99_999 }),
        fc.integer({ min: 1, max: 99_999 }),
        rutVariantArb,
        rutVariantArb,
        fc.boolean(),
        (
          amountClp,
          windowDays,
          offsetDays,
          folioA,
          folioB,
          rutA,
          rutB,
          peerEarlier,
        ) => {
          fc.pre(folioA !== folioB && offsetDays <= windowDays);

          const baseIssuedMs = T1.getTime();
          const deltaMs = offsetDays * 24 * 60 * 60 * 1000;
          const peerIssuedAt = new Date(
            peerEarlier ? baseIssuedMs - deltaMs : baseIssuedMs + deltaMs,
          );
          const asOf = new Date(Math.max(baseIssuedMs, peerIssuedAt.getTime()) + 3_600_000);

          const obl: Obligation = {
            ...baseObligation,
            id: 'obl-target',
            issuerRut: rutA,
            folio: String(folioA),
            amountClp,
            issuedAt: new Date(baseIssuedMs),
            effectiveAt: new Date(baseIssuedMs),
            recordedAt: new Date(baseIssuedMs),
          };
          const peer: PeerObligationSummary = {
            id: 'obl-peer',
            issuerRut: rutB,
            documentType: 'dte_33',
            folio: String(folioB),
            amountClp,
            issuedAt: peerIssuedAt,
            effectiveAt: peerIssuedAt,
            recordedAt: peerIssuedAt,
          };
          const freshSnap: SourceSnapshot = {
            id: 'rcv-fresh',
            source: 'sii_rcv',
            status: 'complete',
            effectiveAt: asOf,
            recordedAt: asOf,
            validUntil: new Date(asOf.getTime() + DEFAULT_RCV_SNAPSHOT_MAX_AGE_MS),
          };

          const res = evaluateDuplicateControl({
            obligation: obl,
            asOfRecordedAt: asOf,
            snapshots: [freshSnap],
            peerObligations: [peer],
            windowDays,
          });

          expect(res.result).toBe('exception');
          expect(res.reasonCode).toBe('ECONOMIC_DUPLICATE_CANDIDATE');
          expect(res.cleanValidUntil).toBeNull();
          expect(res.matchedPeerObligationIds).toEqual(['obl-peer']);
          expect(res.dayDelta).toBe(offsetDays);
        },
      ),
      { numRuns: 300 },
    );
  });

  it('Property 3 (IdempotentReingestionIsClean): Idempotent re-ingestions of identical (issuerRut, documentType, folio, amountClp) NEVER escalate to exception', () => {
    const rutVariantArb = fc.constantFrom(
      '76.086.428-5',
      '76086428-5',
      '0760864285',
    );
    fc.assert(
      fc.property(
        fc.integer({ min: 1_000, max: 50_000_000 }),
        fc.integer({ min: 1, max: 99_999 }),
        fc.array(
          fc.record({
            id: fc.uuid(),
            rutVariant: rutVariantArb,
            leadingZeros: fc.integer({ min: 0, max: 3 }),
            recordedOffsetMs: fc.integer({ min: -3_600_000, max: 0 }),
          }),
          { minLength: 2, maxLength: 6 },
        ),
        fc.boolean(),
        (amountClp, folioNum, rawIngestions, hasCompleteSnapshot) => {
          const obl: Obligation = {
            ...baseObligation,
            folio: String(folioNum),
            amountClp,
          };
          const ingestions: IngestionOccurrence[] = rawIngestions.map((ing) => ({
            id: ing.id,
            obligationId: obl.id,
            issuerRut: ing.rutVariant,
            documentType: obl.documentType,
            folio: `${'0'.repeat(ing.leadingZeros)}${folioNum}`,
            amountClp,
            recordedAt: new Date(T1.getTime() + ing.recordedOffsetMs),
          }));

          const res = evaluateDuplicateControl({
            obligation: obl,
            asOfRecordedAt: T1,
            snapshots: hasCompleteSnapshot ? [completeRcvSnapshot] : [],
            ingestions,
          });

          expect(res.result).not.toBe('exception');
          if (hasCompleteSnapshot) {
            expect(res.result).toBe('clean');
            expect(res.reasonCode).toBe('IDEMPOTENT_REINGESTION_CLEAN');
            expect(res.cleanValidUntil).not.toBeNull();
          } else {
            expect(res.result).toBe('missing_evidence');
            expect(res.cleanValidUntil).toBeNull();
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it('Property 4 (Order-Independence): Evaluation & batch scan are 100% invariant under arbitrary permutations of peer obligations, ingestion occurrences, credit notes, and snapshots', () => {
    function permute<T>(arr: readonly T[], seed: number): T[] {
      const copy = [...arr];
      let s = seed >>> 0;
      for (let i = copy.length - 1; i > 0; i -= 1) {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
        const j = s % (i + 1);
        const tmp = copy[i]!;
        copy[i] = copy[j]!;
        copy[j] = tmp;
      }
      return copy;
    }

    fc.assert(
      fc.property(
        fc.integer({ min: 100_000, max: 5_000_000 }),
        fc.array(
          fc.record({
            id: fc.uuid(),
            status: statusArb,
            recordedDeltaMs: fc.integer({ min: -50_000_000, max: 10_000_000 }),
            validDurationMs: fc.integer({ min: 0, max: 100_000_000 }),
          }),
          { maxLength: 5 },
        ),
        fc.array(
          fc.record({
            id: fc.uuid(),
            folio: fc.integer({ min: 1000, max: 1012 }).map(String),
            sameAmount: fc.boolean(),
            otherAmount: fc.integer({ min: 100_000, max: 5_000_000 }),
            issuedOffsetDays: fc.integer({ min: -10, max: 2 }),
            annulled: fc.boolean(),
          }),
          { maxLength: 6 },
        ),
        fc.array(
          fc.record({
            id: fc.uuid(),
            sameAmount: fc.boolean(),
            otherAmount: fc.integer({ min: 100_000, max: 5_000_000 }),
            recordedDeltaMs: fc.integer({ min: -10_000_000, max: 0 }),
          }),
          { maxLength: 5 },
        ),
        fc.integer({ min: 1, max: 1_000_000 }),
        (amountClp, rawSnaps, rawPeers, rawIngs, seed) => {
          const obl: Obligation = { ...baseObligation, amountClp };
          const snapshots: SourceSnapshot[] = rawSnaps.map((s) => {
            const rec = new Date(T1.getTime() + s.recordedDeltaMs);
            return {
              id: s.id,
              source: 'sii_rcv',
              status: s.status,
              effectiveAt: rec,
              recordedAt: rec,
              validUntil: new Date(rec.getTime() + s.validDurationMs),
            };
          });
          const peers: PeerObligationSummary[] = rawPeers.map((p) => {
            const issued = new Date(
              T1.getTime() + p.issuedOffsetDays * 24 * 60 * 60 * 1000,
            );
            return {
              id: p.id,
              issuerRut: obl.issuerRut,
              documentType: 'dte_33',
              folio: p.folio,
              amountClp: p.sameAmount ? amountClp : p.otherAmount,
              issuedAt: issued,
              effectiveAt: issued,
              recordedAt: new Date(Math.min(issued.getTime(), T1.getTime())),
            };
          });
          const creditNotes: CreditNoteAdjustment[] = rawPeers
            .filter((p) => p.annulled && p.issuedOffsetDays < 0)
            .map((p, idx) => ({
              id: `cn-prop-${idx}-${p.id}`,
              obligationId: p.id,
              folio: String(8000 + idx),
              issuerRut: obl.issuerRut,
              amountClp: p.sameAmount ? amountClp : p.otherAmount,
              issuedAt: new Date(T1.getTime() - 3_600_000),
              effectiveAt: new Date(T1.getTime() - 3_600_000),
              recordedAt: new Date(T1.getTime() - 3_600_000),
            }));
          const ingestions: IngestionOccurrence[] = rawIngs.map((ing) => ({
            id: ing.id,
            obligationId: obl.id,
            issuerRut: obl.issuerRut,
            documentType: obl.documentType,
            folio: obl.folio,
            amountClp: ing.sameAmount ? amountClp : ing.otherAmount,
            recordedAt: new Date(T1.getTime() + ing.recordedDeltaMs),
          }));

          const evalA = evaluateDuplicateControl({
            obligation: obl,
            asOfRecordedAt: T1,
            snapshots,
            peerObligations: peers,
            ingestions,
            creditNotes,
            windowDays: DEFAULT_ECONOMIC_DUPLICATE_WINDOW_DAYS,
          });
          const evalB = evaluateDuplicateControl({
            obligation: obl,
            asOfRecordedAt: T1,
            snapshots: permute(snapshots, seed),
            peerObligations: permute(peers, seed + 13),
            ingestions: permute(ingestions, seed + 29),
            creditNotes: permute(creditNotes, seed + 47),
            windowDays: DEFAULT_ECONOMIC_DUPLICATE_WINDOW_DAYS,
          });
          expect(evalB).toEqual(evalA);

          const allObligations: PeerObligationSummary[] = [obl, ...peers];
          const scanA = scanEconomicDuplicates(allObligations, {
            asOfRecordedAt: T1,
            creditNotes,
          });
          const scanB = scanEconomicDuplicates(permute(allObligations, seed + 71), {
            asOfRecordedAt: T1,
            creditNotes: permute(creditNotes, seed + 89),
          });
          expect(scanB).toEqual(scanA);
        },
      ),
      { numRuns: 250 },
    );
  });
});
