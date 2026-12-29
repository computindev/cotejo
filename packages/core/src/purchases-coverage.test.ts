import { describe, expect, it } from 'vitest';
import { purchasesDeadlineMs, resolvePurchasesCoverage } from './purchases-coverage.js';
import type { RecordedRcvReading } from './purchases-hold.js';

const file = (month: string, downloadedAt = '2026-12-28T12:00:00.000Z', documentCount = 1): RecordedRcvReading => ({
  recordedAt: new Date(downloadedAt),
  reading: {
    filename: 'f', contentSha256: 'a'.repeat(64), scope: { section: 'REGISTRO', month, documentType: null },
    notReadCount: 0, answered: false, creditNotes: [], documentCount, downloadedAt,
  },
});
const resolve = (issued: string, readings: RecordedRcvReading[], evaluatedAt = '2026-12-28T15:00:00Z') =>
  resolvePurchasesCoverage({ issuedAt: new Date(`${issued}T00:00:00Z`), readings, evaluatedAt: new Date(evaluatedAt) });

describe('resolvePurchasesCoverage', () => {
  it('names missing and expired months apart, in order, and shortens long runs', () => {
    expect(resolve('2026-11-30', [file('202611')])).toMatchObject({ covered: false, months: ['202612'], monthsEs: '12-2026' });
    const gap = resolve('2025-11-01', [file('202611', '2026-12-08T12:00:00.000Z'), file('202609')]);
    expect(gap).toMatchObject({ covered: false, monthsEs: '11-2025 a 08-2026 y 10-2026 a 12-2026' });
    expect(gap).toMatchObject({
      messageEs: expect.stringMatching(/^Faltan las compras del SII de 11-2025 a 08-2026, 10-2026 y 12-2026\. Vencieron las compras del SII de 11-2026:/),
    });
  });

  it('the 9th starts at midnight in Chile, also in winter', () => {
    for (const [month, eighth, ninth] of [
      ['202611', '2026-12-09T02:59:59.000Z', '2026-12-09T03:00:00.000Z'], ['202605', '2026-06-09T03:59:59.000Z', '2026-06-09T04:00:00.000Z'],
    ] as const) {
      const others = ['202605', '202606', '202607', '202608', '202609', '202610', '202611', '202612'].filter((m) => m !== month).map((m) => file(m));
      const issued = `${month.slice(0, 4)}-${month.slice(4)}-01`;
      expect(resolve(issued, [...others, file(month, eighth)])).toMatchObject({ covered: false, months: [month] });
      expect(resolve(issued, [...others, file(month, ninth)])).toMatchObject({ covered: true });
    }
  });

  it('expires with the earliest file, and at the latest when another month starts in Chile', () => {
    expect(resolve('2026-12-01', [file('202612', '2026-12-28T12:00:00.000Z')])).toEqual({ covered: true, validUntil: new Date('2026-12-29T12:00:00Z') });
    expect(resolve('2026-12-01', [file('202612', '2026-12-31T20:00:00.000Z')], '2026-12-31T21:00:00Z')).toEqual({
      covered: true, validUntil: new Date('2027-01-01T03:00:00Z'),
    });
    // 23:30 of December 31 in Chile is still December; half an hour later January is missing.
    expect(resolve('2026-12-01', [file('202612', '2026-12-31T20:00:00.000Z')], '2027-01-01T02:30:00Z').covered).toBe(true);
    expect(resolve('2026-12-01', [file('202612', '2026-12-31T20:00:00.000Z')], '2027-01-01T03:00:00Z')).toMatchObject({ months: ['202701'] });
  });

  it('an empty month loses to a file with documents, and an invoice dated ahead still needs this month', () => {
    expect(resolve('2026-12-01', [file('202612', undefined, 0)]).covered).toBe(true);
    expect(resolve('2026-12-01', [file('202612', '2026-12-20T12:00:00.000Z'), file('202612', undefined, 0)])).toMatchObject({ covered: false });
    expect(resolve('2027-03-01', [])).toMatchObject({ months: ['202612'] });
    expect(resolve('2026-12-01', [{ recordedAt: new Date('2026-12-28T12:00:00Z'), reading: null }]).covered).toBe(false);
  });

  it('ignores readings recorded or downloaded after evaluatedAt (bitemporal as-of)', () => {
    const dec29 = file('202612', '2026-12-29T12:00:00.000Z');
    // Evaluating Dec 28 with a Dec 29 recorded & downloaded file must not grant coverage.
    expect(resolve('2026-12-01', [dec29], '2026-12-28T15:00:00Z')).toMatchObject({
      covered: false,
      months: ['202612'],
    });
    // Recorded after evaluatedAt even if downloaded earlier.
    const recordedLater: RecordedRcvReading = {
      ...file('202612', '2026-12-28T12:00:00.000Z'),
      recordedAt: new Date('2026-12-29T12:00:00.000Z'),
    };
    expect(resolve('2026-12-01', [recordedLater], '2026-12-28T15:00:00Z')).toMatchObject({
      covered: false,
      months: ['202612'],
    });
    // Downloaded after evaluatedAt even if recordedAt <= evaluatedAt.
    const downloadedLater: RecordedRcvReading = {
      ...dec29,
      recordedAt: new Date('2026-12-28T12:00:00.000Z'),
    };
    expect(resolve('2026-12-01', [downloadedLater], '2026-12-28T15:00:00Z')).toMatchObject({
      covered: false,
      months: ['202612'],
    });
    expect(purchasesDeadlineMs(dec29.reading!, new Date('2026-12-28T15:00:00Z'))).toBeNull();
    // Same file covers Dec 2026 once evaluatedAt reaches Dec 29.
    expect(resolve('2026-12-01', [dec29], '2026-12-29T15:00:00Z').covered).toBe(true);
  });
});
