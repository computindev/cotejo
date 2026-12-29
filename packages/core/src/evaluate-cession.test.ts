import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { evaluateCessionControl } from './evaluate-cession.js';
import { DEFAULT_MAX_SNAPSHOT_AGE_MS } from './rpetc-coverage.js';
import type {
  CessionEvidence,
  Obligation,
  PriorDecision,
  SourceSnapshot,
} from './types.js';

const T0 = new Date('2026-11-01T10:00:00Z');
const T1 = new Date('2026-11-02T10:00:00Z');
const T1_VALID_UNTIL = new Date('2026-11-03T10:00:00Z');
const T2 = new Date('2026-11-02T14:00:00Z');

/** Dates covered by the test files: wide enough for every invoice here. */
const WINDOW = {
  windowStart: new Date('2020-01-01T00:00:00Z'),
  windowEnd: new Date('2100-01-01T00:00:00Z'),
};

const baseObligation: Obligation = {
  id: 'obl-1',
  issuerRut: '76.123.456-7',
  folio: '1042',
  documentType: 'dte_33',
  amountClp: 4_500_000,
  issuedAt: T0,
  effectiveAt: T0,
  recordedAt: T0,
};

describe('Feature 1: Bitemporal Cession Control & Coverage Truth (BDD)', () => {
  it('Scenario 1: Given no RPETC snapshot, When evaluated, Then result is missing_evidence (never clean)', () => {
    const assessment = evaluateCessionControl({
      obligation: baseObligation,
      asOfRecordedAt: T1,
      snapshots: [],
      cessions: [],
    });

    expect(assessment.result).toBe('missing_evidence');
    expect(assessment.reasonCode).toBe('RPETC_SNAPSHOT_MISSING');
    expect(assessment.cleanValidUntil).toBeNull();
  });

  it('Scenario 2: Given a partial or failed RPETC snapshot, When evaluated, Then result is missing_evidence', () => {
    const partialSnap: SourceSnapshot = {
      id: 'snap-partial',
      source: 'sii_rpetc',
      status: 'partial',
      effectiveAt: T1,
      recordedAt: T1,
      validUntil: T1_VALID_UNTIL,
    };

    const assessment = evaluateCessionControl({
      obligation: baseObligation,
      asOfRecordedAt: T1,
      snapshots: [partialSnap],
      cessions: [],
    });

    expect(assessment.result).toBe('missing_evidence');
    expect(assessment.reasonCode).toBe('RPETC_SNAPSHOT_INCOMPLETE');
    expect(assessment.cleanValidUntil).toBeNull();
  });

  it('Scenario 3: Given a stale RPETC snapshot, When evaluated after validUntil, Then result is missing_evidence', () => {
    const staleSnap: SourceSnapshot = {
      id: 'snap-stale',
      source: 'sii_rpetc',
      status: 'complete',
      ...WINDOW,
      effectiveAt: T0,
      recordedAt: T0,
      validUntil: new Date('2026-11-01T18:00:00Z'),
    };

    const assessment = evaluateCessionControl({
      obligation: baseObligation,
      asOfRecordedAt: T1,
      snapshots: [staleSnap],
      cessions: [],
    });

    expect(assessment.result).toBe('missing_evidence');
    expect(assessment.reasonCode).toBe('RPETC_SNAPSHOT_STALE');
    expect(assessment.cleanValidUntil).toBeNull();
  });

  it('Scenario 4 (Anchor Test): Clean at t1, then late cession arrives at t2 -> t1 remains clean, t2 becomes exception and invalidates D1', () => {
    const snapT1: SourceSnapshot = {
      id: 'snap-t1',
      source: 'sii_rpetc',
      status: 'complete',
      ...WINDOW,
      effectiveAt: T1,
      recordedAt: T1,
      validUntil: T1_VALID_UNTIL,
    };

    const decisionD1: PriorDecision = {
      id: 'dec-1',
      assessmentId: 'ass-t1',
      assessmentResult: 'clean',
      action: 'approve_for_payment',
      status: 'active',
      recordedAt: new Date('2026-11-02T11:00:00Z'),
    };

    // Late cession: happened in reality BEFORE t1, but reported by SII at t2
    const lateCession: CessionEvidence = {
      id: 'ces-late',
      obligationId: baseObligation.id,
      sourceSnapshotId: 'snap-t2',
      cessionaireRut: '96.888.777-K',
      cessionaireName: 'Factoring Andes SpA',
      effectiveAt: new Date('2026-11-02T09:00:00Z'),
      recordedAt: T2,
    };

    const snapT2: SourceSnapshot = {
      id: 'snap-t2',
      source: 'sii_rpetc',
      status: 'complete',
      ...WINDOW,
      effectiveAt: T2,
      recordedAt: T2,
      validUntil: new Date('2026-11-03T14:00:00Z'),
    };

    // Historical AS OF t1 MUST still be clean and NOT see lateCession
    const asOfT1 = evaluateCessionControl({
      obligation: baseObligation,
      asOfRecordedAt: T1,
      snapshots: [snapT1, snapT2],
      cessions: [lateCession],
      priorDecisions: [decisionD1],
    });
    expect(asOfT1.result).toBe('clean');
    expect(asOfT1.reasonCode).toBe('NO_CESSION_WITH_COMPLETE_SNAPSHOT');
    expect(asOfT1.cleanValidUntil).not.toBeNull();
    expect(asOfT1.invalidatesPriorDecisionIds).toEqual([]);

    // Current AS OF t2 MUST detect late cession and invalidate D1
    const asOfT2 = evaluateCessionControl({
      obligation: baseObligation,
      asOfRecordedAt: T2,
      snapshots: [snapT1, snapT2],
      cessions: [lateCession],
      priorDecisions: [decisionD1],
    });
    expect(asOfT2.result).toBe('exception');
    expect(asOfT2.reasonCode).toBe('LATE_CESSION_DETECTED');
    expect(asOfT2.cleanValidUntil).toBeNull();
    expect(asOfT2.evidenceIds).toEqual(['ces-late']);
    expect(asOfT2.invalidatesPriorDecisionIds).toEqual(['dec-1']);
  });

  it('Scenario 5: Given a Credit Note (DTE 61), When evaluated, Then result is not_applicable', () => {
    const assessment = evaluateCessionControl({
      obligation: { ...baseObligation, documentType: 'dte_61' },
      asOfRecordedAt: T1,
      snapshots: [],
      cessions: [],
    });

    expect(assessment.result).toBe('not_applicable');
    expect(assessment.reasonCode).toBe('DOCUMENT_TYPE_NOT_CEDIBLE');
  });

  it('Scenario 6 (tla-ts regression): Same-millisecond approval and cession ingestion still invalidates D1', () => {
    const decisionSameTick: PriorDecision = {
      id: 'dec-same-ms',
      assessmentId: 'ass-clean',
      assessmentResult: 'clean',
      action: 'approve_for_payment',
      status: 'active',
      recordedAt: T2,
    };
    const cessionSameTick: CessionEvidence = {
      id: 'ces-same-ms',
      obligationId: baseObligation.id,
      sourceSnapshotId: 'snap-t2',
      cessionaireRut: '96.888.777-K',
      cessionaireName: 'Factoring Andes SpA',
      effectiveAt: T1,
      recordedAt: T2,
    };

    const res = evaluateCessionControl({
      obligation: baseObligation,
      asOfRecordedAt: T2,
      snapshots: [],
      cessions: [cessionSameTick],
      priorDecisions: [decisionSameTick],
    });

    expect(res.result).toBe('exception');
    expect(res.invalidatesPriorDecisionIds).toEqual(['dec-same-ms']);
  });
});

describe('Property-based Formal Invariants (fast-check)', () => {
  const statusArb = fc.constantFrom('complete', 'partial', 'failed') as fc.Arbitrary<
    SourceSnapshot['status']
  >;

  it('Invariant NoFalseCleanWithoutFreshSnapshot holds for all snapshot/cession permutations', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1_700_000_000_000, max: 1_800_000_000_000 }),
        fc.array(
          fc.record({
            id: fc.uuid(),
            status: statusArb,
            recordedOffsetMs: fc.integer({ min: -100_000_000, max: 100_000_000 }),
            validDurationMs: fc.integer({ min: -10_000_000, max: 100_000_000 }),
          }),
          { maxLength: 6 },
        ),
        fc.array(
          fc.record({
            id: fc.uuid(),
            recordedOffsetMs: fc.integer({ min: -100_000_000, max: 100_000_000 }),
          }),
          { maxLength: 4 },
        ),
        (evalMs, rawSnaps, rawCessions) => {
          const asOf = new Date(evalMs);
          const snapshots: SourceSnapshot[] = rawSnaps.map((s) => {
            const rec = new Date(evalMs + s.recordedOffsetMs);
            return {
              id: s.id,
              source: 'sii_rpetc',
              status: s.status,
              ...WINDOW,
              effectiveAt: rec,
              recordedAt: rec,
              validUntil: new Date(rec.getTime() + s.validDurationMs),
            };
          });
          const cessions: CessionEvidence[] = rawCessions.map((c) => {
            const rec = new Date(evalMs + c.recordedOffsetMs);
            return {
              id: c.id,
              obligationId: baseObligation.id,
              sourceSnapshotId: 'snap-ref',
              cessionaireRut: '99.111.222-3',
              cessionaireName: 'Factoring Test',
              effectiveAt: rec,
              recordedAt: rec,
            };
          });

          const res = evaluateCessionControl({
            obligation: baseObligation,
            asOfRecordedAt: asOf,
            snapshots,
            cessions,
          });

          const visibleCessions = cessions.filter(
            (c) => c.recordedAt.getTime() <= evalMs,
          );
          const visibleSnapshots = snapshots
            .filter((s) => s.recordedAt.getTime() <= evalMs)
            .sort((a, b) => b.recordedAt.getTime() - a.recordedAt.getTime());

          if (visibleCessions.length > 0) {
            expect(res.result).toBe('exception');
            expect(res.cleanValidUntil).toBeNull();
          }

          if (res.result === 'clean') {
            expect(visibleCessions.length).toBe(0);
            expect(res.cleanValidUntil).not.toBeNull();
            // Expired complete files are skipped; an incomplete one never is.
            const latest = visibleSnapshots.find((s) => res.snapshotIds.includes(s.id))!;
            const newer = visibleSnapshots.slice(0, visibleSnapshots.indexOf(latest));
            expect(newer.every((s) => s.status === 'complete')).toBe(true);
            expect(latest.status).toBe('complete');
            expect(latest.validUntil.getTime()).toBeGreaterThanOrEqual(evalMs);
            expect(evalMs - latest.recordedAt.getTime()).toBeLessThanOrEqual(
              DEFAULT_MAX_SNAPSHOT_AGE_MS,
            );
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});
