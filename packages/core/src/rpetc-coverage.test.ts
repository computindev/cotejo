import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { planRpetcPeriods, resolveRpetcCoverage } from './rpetc-coverage.js';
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
      covered: false, gap: 'RPETC_PERIOD_NOT_COVERED', missingFrom: '2026-11-10',
    });
    expect(resolve('2026-11-10', [nov])).toMatchObject({ covered: false, missingFrom: '2026-12-01' });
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
});
