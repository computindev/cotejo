import { describe, expect, it } from 'vitest';
import { evaluateClaimWindowControl } from './evaluate-claim-window.js';
import {
  planRpetcPeriods,
  resolveRpetcCoverage,
  rpetcCoveredDays,
} from './rpetc-coverage.js';
import type { Obligation, SourceSnapshot } from './types.js';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

function makeRpetcSnapshot(
  id: string,
  fromIso: string,
  toIso: string,
  effectiveAtIso: string,
): SourceSnapshot {
  const effectiveAt = new Date(effectiveAtIso);
  return {
    id,
    source: 'sii_rpetc',
    status: 'complete',
    effectiveAt,
    recordedAt: effectiveAt,
    validUntil: new Date(effectiveAt.getTime() + DAY_MS),
    windowStart: new Date(`${fromIso}T00:00:00Z`),
    windowEnd: new Date(Date.parse(`${toIso}T00:00:00Z`) + DAY_MS),
  };
}

function makeObligation(siiReceivedAtIso: string): Obligation {
  const siiReceivedAt = new Date(siiReceivedAtIso);
  return {
    id: 'obl-tz-1',
    issuerRut: '76111222-8',
    folio: '8801',
    documentType: 'dte_33',
    amountClp: 1_000_000,
    issuedAt: siiReceivedAt,
    effectiveAt: siiReceivedAt,
    recordedAt: siiReceivedAt,
  };
}

describe('America/Santiago midnight (03:00Z summer / 04:00Z winter) timezone boundary regression', () => {
  it('rolls RPETC day coverage strictly at 03:00:00Z during summer CLT (UTC-3)', () => {
    const beforeMidnight = new Date('2026-12-29T02:59:59.999Z'); // 2026-12-28 23:59:59.999 -03:00
    const atMidnight = new Date('2026-12-29T03:00:00.000Z'); // 2026-12-29 00:00:00.000 -03:00

    const snapBefore = makeRpetcSnapshot(
      'snap-clt-summer-before',
      '2026-12-01',
      '2026-12-31',
      beforeMidnight.toISOString(),
    );
    const snapAt = makeRpetcSnapshot(
      'snap-clt-summer-at',
      '2026-12-01',
      '2026-12-31',
      atMidnight.toISOString(),
    );

    expect(rpetcCoveredDays(snapBefore)).toEqual({ from: '2026-12-01', to: '2026-12-28' });
    expect(rpetcCoveredDays(snapAt)).toEqual({ from: '2026-12-01', to: '2026-12-29' });

    expect(
      resolveRpetcCoverage({
        from: new Date('2026-12-10T00:00:00Z'),
        through: new Date('2026-12-29T00:00:00Z'),
        snapshots: [snapBefore],
        asOfRecordedAt: beforeMidnight,
      }),
    ).toMatchObject({
      covered: false,
      gap: 'RPETC_PERIOD_NOT_COVERED',
      missingFrom: '2026-12-29',
    });

    expect(
      resolveRpetcCoverage({
        from: new Date('2026-12-10T00:00:00Z'),
        through: new Date('2026-12-29T00:00:00Z'),
        snapshots: [snapAt],
        asOfRecordedAt: atMidnight,
      }),
    ).toMatchObject({ covered: true, snapshotIds: ['snap-clt-summer-at'] });
  });

  it('rolls RPETC day coverage strictly at 04:00:00Z during winter CLT (UTC-4)', () => {
    const beforeMidnight = new Date('2026-07-15T03:59:59.999Z'); // 2026-07-14 23:59:59.999 -04:00
    const atMidnight = new Date('2026-07-15T04:00:00.000Z'); // 2026-07-15 00:00:00.000 -04:00

    const snapBefore = makeRpetcSnapshot(
      'snap-clt-winter-before',
      '2026-07-01',
      '2026-07-31',
      beforeMidnight.toISOString(),
    );
    const snapAt = makeRpetcSnapshot(
      'snap-clt-winter-at',
      '2026-07-01',
      '2026-07-31',
      atMidnight.toISOString(),
    );

    expect(rpetcCoveredDays(snapBefore)).toEqual({ from: '2026-07-01', to: '2026-07-14' });
    expect(rpetcCoveredDays(snapAt)).toEqual({ from: '2026-07-01', to: '2026-07-15' });

    const periodsBefore = planRpetcPeriods({
      issueDates: [new Date('2026-07-05T00:00:00Z')],
      snapshots: [snapBefore],
      evaluatedAt: beforeMidnight,
    });
    const periodsAt = planRpetcPeriods({
      issueDates: [new Date('2026-07-05T00:00:00Z')],
      snapshots: [snapAt],
      evaluatedAt: atMidnight,
    });
    expect(periodsBefore[0]?.to).toBe('2026-07-14');
    expect(periodsAt[0]?.to).toBe('2026-07-15');
  });

  it('does not advance month/year in planRpetcPeriods until 03:00:00Z on New Year Santiago midnight', () => {
    const beforeNewYear = new Date('2027-01-01T02:59:59.000Z'); // 2026-12-31 23:59:59 -03:00
    const atNewYear = new Date('2027-01-01T03:00:00.000Z'); // 2027-01-01 00:00:00 -03:00

    const periodsBefore = planRpetcPeriods({
      issueDates: [new Date('2026-12-10T00:00:00Z')],
      snapshots: [],
      evaluatedAt: beforeNewYear,
    });
    expect(periodsBefore.map((p) => [p.from, p.to])).toEqual([['2026-12-01', '2026-12-31']]);

    const periodsAt = planRpetcPeriods({
      issueDates: [new Date('2026-12-10T00:00:00Z')],
      snapshots: [],
      evaluatedAt: atNewYear,
    });
    expect(periodsAt.map((p) => [p.from, p.to])).toEqual([
      ['2027-01-01', '2027-01-01'],
      ['2026-12-01', '2026-12-31'],
    ]);
  });

  it('keeps Ley 19.983 8-day claim window deadline identical across TZ=UTC and TZ=America/Santiago at 03:00Z and 04:00Z', () => {
    const cases = [
      { label: 'summer 03:00Z', receivedIso: '2026-12-21T03:00:00.000Z', deadlineIso: '2026-12-29T03:00:00.000Z' },
      { label: 'winter 04:00Z', receivedIso: '2026-07-07T04:00:00.000Z', deadlineIso: '2026-07-15T04:00:00.000Z' },
    ];

    for (const tc of cases) {
      const obligation = makeObligation(tc.receivedIso);
      const deadlineMs = Date.parse(tc.deadlineIso);
      const rcvSnapshot: SourceSnapshot = {
        id: `rcv-${tc.label}`,
        source: 'sii_rcv',
        status: 'complete',
        effectiveAt: new Date(deadlineMs - HOUR_MS),
        recordedAt: new Date(deadlineMs - HOUR_MS),
        validUntil: new Date(deadlineMs + DAY_MS),
        windowStart: null,
        windowEnd: null,
      };

      const justBefore = evaluateClaimWindowControl({
        obligation,
        siiReceivedAt: new Date(tc.receivedIso),
        snapshots: [rcvSnapshot],
        claimEvents: [],
        cessions: [],
        creditNotes: [],
        priorDecisions: [],
        asOfRecordedAt: new Date(deadlineMs - 1),
        evaluatedAt: new Date(deadlineMs - 1),
      });
      expect(justBefore.claimDeadlineAt?.toISOString()).toBe(tc.deadlineIso);
      expect(justBefore.irrevocablyAccepted).toBe(false);
      expect(justBefore.result).toBe('exception');
      expect(justBefore.reasonCode).toBe('CLAIM_WINDOW_EXPIRING_URGENT');

      const justAfter = evaluateClaimWindowControl({
        obligation,
        siiReceivedAt: new Date(tc.receivedIso),
        snapshots: [rcvSnapshot],
        claimEvents: [],
        cessions: [],
        creditNotes: [],
        priorDecisions: [],
        asOfRecordedAt: new Date(deadlineMs + 1),
        evaluatedAt: new Date(deadlineMs + 1),
      });
      expect(justAfter.claimDeadlineAt?.toISOString()).toBe(tc.deadlineIso);
      expect(justAfter.irrevocablyAccepted).toBe(true);
      expect(justAfter.result).toBe('clean');
      expect(justAfter.reasonCode).toBe('IRREVOCABLY_ACCEPTED_NO_CONFLICT');
    }
  });
});
