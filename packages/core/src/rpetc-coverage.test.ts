import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  computeRpetcMissingRanges,
  planRpetcPeriods,
  resolveBankCoverage,
  resolveRpetcCoverage,
} from './rpetc-coverage.js';
import type { SourceSnapshot } from './types.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = new Date('2026-12-27T15:00:00Z');
const day = (iso: string) => new Date(`${iso}T00:00:00Z`);

let seq = 0;
/** `to` is inclusive, like the SII query. */
function file(from: string | null, to: string | null, extra: Partial<SourceSnapshot> = {}): SourceSnapshot {
  const downloaded = extra.effectiveAt ?? new Date(NOW.getTime() - HOUR);
  seq += 1;
  return {
    id: `f${seq}`,
    source: 'sii_rpetc',
    status: 'complete',
    effectiveAt: downloaded,
    recordedAt: downloaded,
    validUntil: new Date(downloaded.getTime() + DAY),
    windowStart: from ? day(from) : null,
    windowEnd: to ? new Date(day(to).getTime() + DAY) : null,
    ...extra,
  };
}
const resolve = (issued: string, snapshots: SourceSnapshot[]) =>
  resolveRpetcCoverage({ from: day(issued), snapshots, asOfRecordedAt: NOW });

describe('resolveRpetcCoverage', () => {
  it('needs every month from the issue date to today, and names the first missing day', () => {
    const nov = file('2026-11-01', '2026-11-30');
    const dec = file('2026-12-01', '2026-12-31');
    expect(resolve('2026-11-10', [nov, dec])).toMatchObject({ covered: true, snapshotIds: [nov.id, dec.id] });
    expect(resolve('2026-11-10', [dec])).toMatchObject({
      covered: false, gap: 'RPETC_PERIOD_NOT_COVERED', missingFrom: '2026-11-10', missingTo: '2026-11-30',
    });
    expect(resolve('2026-11-10', [nov])).toMatchObject({ covered: false, missingFrom: '2026-12-01', missingTo: '2026-12-27' });
    expect(resolve('2026-12-05', [dec])).toMatchObject({ covered: true });
    expect(resolve('2026-12-05', [])).toMatchObject({ gap: 'RPETC_SNAPSHOT_MISSING' });
  });

  it('expires with the oldest file it relies on', () => {
    const early = new Date(NOW.getTime() - 20 * HOUR);
    const nov = file('2026-11-01', '2026-11-30', { effectiveAt: early });
    const dec = file('2026-12-01', '2026-12-31');
    expect(resolve('2026-11-10', [nov, dec])).toMatchObject({
      covered: true, validUntil: new Date(early.getTime() + DAY),
    });
    const old = file('2026-11-01', '2026-11-30', { effectiveAt: new Date(NOW.getTime() - 25 * HOUR) });
    expect(resolve('2026-11-10', [old, dec])).toMatchObject({ gap: 'RPETC_SNAPSHOT_STALE' });
  });

  it('never trusts a complete file whose dates are unknown, nor days after its download', () => {
    expect(resolve('2026-12-05', [file(null, null)])).toMatchObject({ gap: 'RPETC_PERIOD_NOT_COVERED' });
    // Downloaded on 26-12 asking up to 31-12; a newer file starts on 28-12, so 27-12 is unproven.
    const downloaded26 = file('2026-12-01', '2026-12-31', { effectiveAt: new Date('2026-12-26T16:00:00Z') });
    const later = file('2026-12-28', '2026-12-31');
    expect(resolve('2026-12-05', [downloaded26])).toMatchObject({ covered: true });
    expect(resolve('2026-12-27', [downloaded26, later])).toMatchObject({ covered: false, missingFrom: '2026-12-27' });
  });

  it('a newer incomplete file voids older evidence for its days only', () => {
    const nov = file('2026-11-01', '2026-11-30');
    const dec = file('2026-12-01', '2026-12-31');
    const badNov = file('2026-11-01', '2026-11-30', { status: 'partial', recordedAt: NOW });
    expect(resolve('2026-11-10', [nov, dec, badNov])).toMatchObject({ gap: 'RPETC_SNAPSHOT_INCOMPLETE' });
    expect(resolve('2026-12-02', [nov, dec, badNov])).toMatchObject({ covered: true });
    const badUnknown = file(null, null, { status: 'partial', recordedAt: NOW });
    expect(resolve('2026-12-02', [nov, dec, badUnknown])).toMatchObject({ covered: false });
  });

  it('orders overlapping files by download time (effectiveAt), not upload time (recordedAt)', () => {
    const dec = file('2026-12-01', '2026-12-31');
    // Newer download (1h ago) was partial; older download (3h ago) uploaded AFTER it must NOT clear doubt.
    const newerPartial = file('2026-11-01', '2026-11-30', {
      status: 'partial',
      effectiveAt: new Date(NOW.getTime() - 1 * HOUR),
      recordedAt: new Date(NOW.getTime() - 10 * 60 * 1000),
    });
    const olderCompleteUploadedLater = file('2026-11-01', '2026-11-30', {
      status: 'complete',
      effectiveAt: new Date(NOW.getTime() - 3 * HOUR),
      recordedAt: NOW,
    });
    expect(resolve('2026-11-10', [dec, newerPartial, olderCompleteUploadedLater])).toMatchObject({
      covered: false,
      gap: 'RPETC_SNAPSHOT_INCOMPLETE',
    });

    // Conversely, a genuinely newer complete download supersedes an older partial download.
    const olderPartial = file('2026-11-01', '2026-11-30', {
      status: 'partial',
      effectiveAt: new Date(NOW.getTime() - 3 * HOUR),
      recordedAt: NOW,
    });
    const newerComplete = file('2026-11-01', '2026-11-30', {
      status: 'complete',
      effectiveAt: new Date(NOW.getTime() - 1 * HOUR),
      recordedAt: new Date(NOW.getTime() - 10 * 60 * 1000),
    });
    expect(resolve('2026-11-10', [dec, olderPartial, newerComplete])).toMatchObject({
      covered: true,
    });
  });

  it('reaches the newest download, not just the last day of an older file', () => {
    const now = new Date('2026-12-01T14:00:00Z');
    const nov = file('2026-11-01', '2026-11-30', { effectiveAt: new Date('2026-11-30T18:00:00Z') });
    const check = (...extra: SourceSnapshot[]) =>
      resolveRpetcCoverage({ from: day('2026-11-10'), snapshots: [nov, ...extra], asOfRecordedAt: now });
    const dec = (status: SourceSnapshot['status']) =>
      file('2026-12-01', '2026-12-01', { status, effectiveAt: new Date('2026-12-01T13:00:00Z') });
    expect(check()).toMatchObject({ covered: true });
    expect(check(dec('complete'))).toMatchObject({ covered: true });
    expect(check(dec('partial'))).toMatchObject({
      covered: false, gap: 'RPETC_SNAPSHOT_INCOMPLETE', missingFrom: '2026-12-01',
    });
    const [december] = planRpetcPeriods({
      issueDates: [day('2026-11-10')], snapshots: [nov, dec('partial')], evaluatedAt: now,
    });
    expect(december).toMatchObject({ from: '2026-12-01', covered: false });
  });

  it('property: covered means every single day has its own complete, unexpired file', () => {
    const base = day('2026-11-20').getTime();
    const fileArb = fc.record({
      start: fc.integer({ min: 0, max: 37 }),
      length: fc.integer({ min: 1, max: 38 }),
      status: fc.constantFrom('complete', 'complete', 'partial') as fc.Arbitrary<SourceSnapshot['status']>,
      ageHours: fc.integer({ min: 0, max: 30 }),
      known: fc.boolean(),
    });
    fc.assert(
      fc.property(fc.array(fileArb, { maxLength: 6 }), fc.integer({ min: 0, max: 37 }), (raw, issued) => {
        const snapshots = raw.map((r, i): SourceSnapshot => {
          const at = new Date(NOW.getTime() - r.ageHours * HOUR);
          return {
            id: String(i), source: 'sii_rpetc', status: r.status, effectiveAt: at, recordedAt: at,
            validUntil: new Date(at.getTime() + DAY),
            windowStart: r.known ? new Date(base + r.start * DAY) : null,
            windowEnd: r.known ? new Date(base + (r.start + r.length) * DAY) : null,
          };
        });
        const res = resolveRpetcCoverage({
          from: new Date(base + issued * DAY), snapshots, asOfRecordedAt: NOW,
        });
        if (!res.covered) return;
        expect(res.validUntil.getTime()).toBeGreaterThanOrEqual(NOW.getTime());
        const used = snapshots.filter((s) => res.snapshotIds.includes(s.id));
        expect(used.every((s) => s.status === 'complete' && s.windowStart && s.validUntil >= NOW)).toBe(true);
        const lastDownload = Math.max(...snapshots.map((s) => s.effectiveAt.getTime()));
        for (let d = base + issued * DAY; d + DAY <= lastDownload - 4 * HOUR; d += DAY) {
          expect(used.some((s) => s.windowStart!.getTime() <= d && d < s.windowEnd!.getTime())).toBe(true);
        }
      }),
      { numRuns: 500 },
    );
  });
});

describe('planRpetcPeriods', () => {
  it('lists one query per month from the oldest unpaid invoice, newest first', () => {
    const issueDates = [day('2026-10-15'), day('2026-12-02'), day('2026-12-03')];
    const plan = planRpetcPeriods({
      issueDates, snapshots: [file('2026-12-01', '2026-12-31')], evaluatedAt: NOW,
    });
    expect(plan).toMatchObject([
      { from: '2026-12-01', to: '2026-12-27', invoiceCount: 2, covered: true },
      { from: '2026-11-01', to: '2026-11-30', invoiceCount: 0, covered: false },
      { from: '2026-10-01', to: '2026-10-31', invoiceCount: 1, covered: false },
    ]);
    expect(planRpetcPeriods({ issueDates: [], snapshots: [], evaluatedAt: NOW })).toEqual([]);
  });

  it('uses the Chilean calendar day', () => {
    const [current] = planRpetcPeriods({
      issueDates: [day('2026-12-02')], snapshots: [], evaluatedAt: new Date('2027-01-01T01:00:00Z'),
    });
    expect(current).toMatchObject({ from: '2026-12-01', to: '2026-12-31' });
  });

  it('handles 28/29/30/31-day months, leap years (Feb 2024/2028 vs Feb 2026), and year rollovers', () => {
    // Leap year February 2028 (29 days) + March (31 days) + April (30 days)
    const leapEval = new Date('2028-04-30T15:00:00Z');
    const mk = (from: string, to: string) =>
      file(from, to, {
        effectiveAt: new Date(leapEval.getTime() - HOUR),
        recordedAt: new Date(leapEval.getTime() - HOUR),
        validUntil: new Date(leapEval.getTime() + 23 * HOUR),
      });
    const feb28Only = mk('2028-02-01', '2028-02-28'); // Missing Feb 29 on leap year!
    const mar = mk('2028-03-01', '2028-03-31');
    const apr = mk('2028-04-01', '2028-04-30');

    expect(
      resolveRpetcCoverage({
        from: day('2028-02-15'),
        through: leapEval,
        snapshots: [feb28Only, mar, apr],
        asOfRecordedAt: leapEval,
      }),
    ).toMatchObject({ covered: false, gap: 'RPETC_PERIOD_NOT_COVERED', missingFrom: '2028-02-29' });

    const feb29 = mk('2028-02-01', '2028-02-29');
    expect(
      resolveRpetcCoverage({
        from: day('2028-02-15'),
        through: leapEval,
        snapshots: [feb29, mar, apr],
        asOfRecordedAt: leapEval,
      }),
    ).toMatchObject({ covered: true });

    const leapPlan = planRpetcPeriods({
      issueDates: [day('2028-02-15')],
      snapshots: [feb28Only, mar, apr],
      evaluatedAt: leapEval,
    });
    expect(leapPlan).toMatchObject([
      { from: '2028-04-01', to: '2028-04-30', covered: true, missingRanges: [] },
      { from: '2028-03-01', to: '2028-03-31', covered: true, missingRanges: [] },
      {
        from: '2028-02-01',
        to: '2028-02-29',
        covered: false,
        gap: 'RPETC_PERIOD_NOT_COVERED',
        missingFrom: '2028-02-29',
        missingRanges: [{ from: '2028-02-29', to: '2028-02-29', gap: 'RPETC_PERIOD_NOT_COVERED' }],
      },
    ]);

    // Non-leap February 2026 (28 days) + year rollover Dec 2025 -> Jan 2026 -> Feb 2026
    const nonLeapEval = new Date('2026-03-01T15:00:00Z');
    const mk26 = (from: string, to: string) =>
      file(from, to, {
        effectiveAt: new Date(nonLeapEval.getTime() - HOUR),
        recordedAt: new Date(nonLeapEval.getTime() - HOUR),
        validUntil: new Date(nonLeapEval.getTime() + 23 * HOUR),
      });
    const rolloverPlan = planRpetcPeriods({
      issueDates: [day('2025-12-20')],
      snapshots: [
        mk26('2025-12-01', '2025-12-31'),
        mk26('2026-01-01', '2026-01-31'),
        mk26('2026-02-01', '2026-02-28'),
        mk26('2026-03-01', '2026-03-01'),
      ],
      evaluatedAt: nonLeapEval,
    });
    expect(rolloverPlan.map((p) => [p.from, p.to, p.covered])).toEqual([
      ['2026-03-01', '2026-03-01', true],
      ['2026-02-01', '2026-02-28', true],
      ['2026-01-01', '2026-01-31', true],
      ['2025-12-01', '2025-12-31', true],
    ]);
  });

  it('computes exact missingRanges across multiple gaps, stale stretches, and partial stretches', () => {
    const freshEarly = file('2026-12-01', '2026-12-05');
    const staleMid = file('2026-12-06', '2026-12-10', {
      effectiveAt: new Date(NOW.getTime() - 26 * HOUR),
      recordedAt: new Date(NOW.getTime() - 26 * HOUR),
      validUntil: new Date(NOW.getTime() - 2 * HOUR),
    });
    const partialSlice = file('2026-12-15', '2026-12-18', { status: 'partial' });
    const freshTail = file('2026-12-19', '2026-12-22');

    const ranges = computeRpetcMissingRanges({
      from: day('2026-12-01'),
      through: NOW, // 2026-12-27 CL
      snapshots: [freshEarly, staleMid, partialSlice, freshTail],
      asOfRecordedAt: NOW,
    });
    expect(ranges).toEqual([
      { from: '2026-12-06', to: '2026-12-10', gap: 'RPETC_SNAPSHOT_STALE' },
      { from: '2026-12-11', to: '2026-12-14', gap: 'RPETC_PERIOD_NOT_COVERED' },
      { from: '2026-12-15', to: '2026-12-18', gap: 'RPETC_SNAPSHOT_INCOMPLETE' },
      { from: '2026-12-23', to: '2026-12-27', gap: 'RPETC_PERIOD_NOT_COVERED' },
    ]);

    const [decPeriod] = planRpetcPeriods({
      issueDates: [day('2026-12-01')],
      snapshots: [freshEarly, staleMid, partialSlice, freshTail],
      evaluatedAt: NOW,
    });
    expect(decPeriod).toMatchObject({
      from: '2026-12-01',
      to: '2026-12-27',
      covered: false,
      gap: 'RPETC_SNAPSHOT_STALE',
      missingFrom: '2026-12-06',
      missingRanges: ranges,
    });
  });

  it('covers back-to-back Nov 1-30 and Dec 1-20 bank statements with zero gap on Nov 30 (including legacy 23:59:59.999Z windowEnd)', () => {
    const evalAt = new Date('2026-12-20T18:00:00Z');
    const downloaded = new Date('2026-12-20T17:00:00Z');
    const validUntil = new Date('2026-12-21T17:00:00Z');

    const halfOpenSnapshots: SourceSnapshot[] = [
      {
        id: 'bank-nov',
        source: 'bank_feed',
        status: 'complete',
        accountKey: 'cta-1',
        effectiveAt: downloaded,
        recordedAt: downloaded,
        validUntil,
        windowStart: new Date('2026-11-01T00:00:00.000Z'),
        windowEnd: new Date('2026-12-01T00:00:00.000Z'),
      },
      {
        id: 'bank-dec',
        source: 'bank_feed',
        status: 'complete',
        accountKey: 'cta-1',
        effectiveAt: downloaded,
        recordedAt: downloaded,
        validUntil,
        windowStart: new Date('2026-12-01T00:00:00.000Z'),
        windowEnd: new Date('2026-12-21T00:00:00.000Z'),
      },
    ];
    expect(
      resolveBankCoverage({
        issuedAt: new Date('2026-11-15T00:00:00.000Z'),
        snapshots: halfOpenSnapshots,
        accounts: ['cta-1'],
        evaluatedAt: evalAt,
      }),
    ).toMatchObject({ covered: true });

    // Legacy inclusive `23:59:59.999Z` snapshots MUST normalize to next UTC midnight on read
    // so Nov 30 is never falsely reported as BANK_PERIOD_NOT_COVERED.
    const legacyInclusiveSnapshots: SourceSnapshot[] = [
      {
        ...halfOpenSnapshots[0]!,
        id: 'bank-nov-legacy',
        windowEnd: new Date('2026-11-30T23:59:59.999Z'),
      },
      {
        ...halfOpenSnapshots[1]!,
        id: 'bank-dec-legacy',
        windowEnd: new Date('2026-12-20T23:59:59.999Z'),
      },
    ];
    expect(
      resolveBankCoverage({
        issuedAt: new Date('2026-11-15T00:00:00.000Z'),
        snapshots: legacyInclusiveSnapshots,
        accounts: ['cta-1'],
        evaluatedAt: evalAt,
      }),
    ).toMatchObject({ covered: true });
  });
});
