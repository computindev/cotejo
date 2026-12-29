import { describe, expect, it } from 'vitest';
import {
  computeDayRangeWindow,
  computeRcvMonthWindow,
  evaluateSourceSnapshotFreshness,
  formatCoveredPeriodFromWindow,
  isClosedRcvMonthSnapshot,
  resolveSourceDownloadTime,
  SOURCE_FRESHNESS_POLICIES,
  SOURCE_SNAPSHOT_TTL_MS,
} from './source-freshness.js';
import { resolveBankCoverage, resolveRpetcCoverage } from './rpetc-coverage.js';
import { resolvePurchasesCoverage } from './purchases-coverage.js';

describe('Source Freshness & Validity Policy (Issue #79)', () => {
  it('defines explicit freshness policies for sii_rcv, sii_rpetc, and bank_feed', () => {
    expect(SOURCE_FRESHNESS_POLICIES.sii_rpetc.downloadTimestampRequired).toBe(true);
    expect(SOURCE_FRESHNESS_POLICIES.sii_rcv.downloadTimestampRequired).toBe(false);
    expect(SOURCE_FRESHNESS_POLICIES.bank_feed.downloadTimestampRequired).toBe(false);
    expect(SOURCE_FRESHNESS_POLICIES.sii_rpetc.maxTtlMs).toBe(SOURCE_SNAPSHOT_TTL_MS);
    expect(SOURCE_FRESHNESS_POLICIES.sii_rcv.closedMonthGraceDay).toBe(9);
  });

  describe('resolveSourceDownloadTime — controlled clocks & future skew clamping', () => {
    const receivedAt = new Date('2026-12-28T15:00:00.000Z');

    it('requires downloadedAt for sii_rpetc and rejects missing/invalid/future > 5m', () => {
      expect(resolveSourceDownloadTime('sii_rpetc', undefined, receivedAt)).toEqual({
        ok: false,
        source: 'sii_rpetc',
        error: 'RPETC_DOWNLOAD_TIME_REQUIRED',
      });
      expect(resolveSourceDownloadTime('sii_rpetc', 'not-a-date', receivedAt)).toEqual({
        ok: false,
        source: 'sii_rpetc',
        error: 'RPETC_DOWNLOAD_TIME_REQUIRED',
      });
      expect(
        resolveSourceDownloadTime('sii_rpetc', '2026-12-28T15:06:00.000Z', receivedAt),
      ).toEqual({
        ok: false,
        source: 'sii_rpetc',
        error: 'RPETC_DOWNLOAD_TIME_IN_FUTURE',
      });

      // Tolerated skew (+3m) is clamped to receivedAt so TTL is never extended
      const skewed = resolveSourceDownloadTime(
        'sii_rpetc',
        '2026-12-28T15:03:00.000Z',
        receivedAt,
      );
      expect(skewed).toEqual({
        ok: true,
        source: 'sii_rpetc',
        effectiveAt: receivedAt,
        attestedDownloadAt: receivedAt,
        origin: 'attested_download',
      });
    });

    it('supports attested downloadedAt and explicit server_received_fallback for sii_rcv and bank_feed', () => {
      for (const source of ['sii_rcv', 'bank_feed'] as const) {
        expect(resolveSourceDownloadTime(source, undefined, receivedAt)).toEqual({
          ok: true,
          source,
          effectiveAt: receivedAt,
          attestedDownloadAt: null,
          origin: 'server_received_fallback',
        });

        const attested = resolveSourceDownloadTime(
          source,
          '2026-12-28T12:00:00.000Z',
          receivedAt,
        );
        expect(attested).toEqual({
          ok: true,
          source,
          effectiveAt: new Date('2026-12-28T12:00:00.000Z'),
          attestedDownloadAt: new Date('2026-12-28T12:00:00.000Z'),
          origin: 'attested_download',
        });

        const futureErr = resolveSourceDownloadTime(
          source,
          '2026-12-28T15:10:00.000Z',
          receivedAt,
        );
        expect(futureErr.ok).toBe(false);
        expect(!futureErr.ok && futureErr.error).toBe(
          source === 'sii_rcv' ? 'RCV_DOWNLOAD_TIME_IN_FUTURE' : 'BANK_DOWNLOAD_TIME_IN_FUTURE',
        );
      }
    });
  });

  describe('evaluateSourceSnapshotFreshness — all 6 scenarios with controlled clocks', () => {
    const receivedAt = new Date('2026-12-28T14:00:00.000Z');
    const downloadedAt = new Date('2026-12-28T13:00:00.000Z');
    const validUntil = new Date('2026-12-29T13:00:00.000Z');

    it('1. Initial upload: fresh & usable across sii_rpetc, sii_rcv, and bank_feed', () => {
      const evaluatedAt = new Date('2026-12-28T15:00:00.000Z');

      const rpetc = evaluateSourceSnapshotFreshness({
        source: 'sii_rpetc',
        status: 'complete',
        coveredPeriod: { from: '2026-12-01', to: '2026-12-28', granularity: 'day_range', declared: true },
        attestedDownloadAt: downloadedAt,
        receivedAt,
        declaredValidUntil: validUntil,
        evaluatedAt,
      });
      expect(rpetc).toMatchObject({
        usable: true,
        holdOperation: false,
        reasonCode: 'FRESH_COMPLETE',
        downloadTimestampOrigin: 'attested_download',
        validUntil,
        requiredAction: 'none',
      });

      const rcv = evaluateSourceSnapshotFreshness({
        source: 'sii_rcv',
        status: 'complete',
        coveredPeriod: { from: '2026-12-01', to: '2026-12-31', granularity: 'month', declared: true },
        attestedDownloadAt: null,
        receivedAt,
        declaredValidUntil: new Date('2026-12-29T14:00:00.000Z'),
        evaluatedAt,
      });
      expect(rcv).toMatchObject({
        usable: true,
        holdOperation: false,
        reasonCode: 'FRESH_COMPLETE',
        downloadTimestampOrigin: 'server_received_fallback',
      });

      const bank = evaluateSourceSnapshotFreshness({
        source: 'bank_feed',
        status: 'complete',
        coveredPeriod: { from: '2026-12-20', to: '2026-12-28', granularity: 'day_range', declared: true },
        attestedDownloadAt: downloadedAt,
        receivedAt,
        declaredValidUntil: validUntil,
        evaluatedAt,
      });
      expect(bank).toMatchObject({
        usable: true,
        holdOperation: false,
        reasonCode: 'FRESH_COMPLETE',
      });
    });

    it('2. Expired file: fails closed at exact expiration instant (validUntil <= evaluatedAt)', () => {
      const atExpiry = new Date('2026-12-29T13:00:00.000Z');
      for (const source of ['sii_rpetc', 'sii_rcv', 'bank_feed'] as const) {
        const res = evaluateSourceSnapshotFreshness({
          source,
          status: 'complete',
          coveredPeriod: {
            from: '2026-12-01',
            to: '2026-12-28',
            granularity: source === 'sii_rcv' ? 'month' : 'day_range',
            declared: true,
          },
          attestedDownloadAt: downloadedAt,
          receivedAt,
          declaredValidUntil: validUntil,
          evaluatedAt: atExpiry,
        });
        expect(res.usable).toBe(false);
        expect(res.holdOperation).toBe(true);
        expect(res.reasonCode).toBe('SOURCE_SNAPSHOT_EXPIRED');
        expect(res.requiredAction).toBe(SOURCE_FRESHNESS_POLICIES[source].missingOrUncertainAction);
      }
    });

    it('3. Identical re-import without fresh attestation: NEVER renews validity', () => {
      const res = evaluateSourceSnapshotFreshness({
        source: 'sii_rpetc',
        status: 'complete',
        coveredPeriod: { from: '2026-12-01', to: '2026-12-28', granularity: 'day_range', declared: true },
        attestedDownloadAt: new Date('2026-12-29T16:00:00.000Z'),
        receivedAt: new Date('2026-12-29T16:00:00.000Z'),
        declaredValidUntil: validUntil,
        evaluatedAt: new Date('2026-12-29T16:00:00.000Z'),
        reimportedWithoutFreshAttestation: true,
      });
      expect(res.usable).toBe(false);
      expect(res.holdOperation).toBe(true);
      expect(res.reasonCode).toBe('REIMPORT_CANNOT_RENEW_FRESHNESS');
      expect(res.requiredAction).toBe('request_rpetc_evidence');
    });

    it('4. Uncertain or missing mandatory timestamp/period holds operation fail-closed', () => {
      const missingRpetcTime = evaluateSourceSnapshotFreshness({
        source: 'sii_rpetc',
        status: 'complete',
        coveredPeriod: { from: '2026-12-01', to: '2026-12-28', granularity: 'day_range', declared: true },
        attestedDownloadAt: null,
        receivedAt,
        declaredValidUntil: validUntil,
        evaluatedAt: new Date('2026-12-28T15:00:00.000Z'),
      });
      expect(missingRpetcTime).toMatchObject({
        usable: false,
        holdOperation: true,
        reasonCode: 'RPETC_DOWNLOAD_TIME_REQUIRED',
        downloadTimestampOrigin: 'missing',
        requiredAction: 'request_rpetc_evidence',
      });

      const missingPeriod = evaluateSourceSnapshotFreshness({
        source: 'bank_feed',
        status: 'complete',
        coveredPeriod: null,
        attestedDownloadAt: downloadedAt,
        receivedAt,
        declaredValidUntil: validUntil,
        evaluatedAt: new Date('2026-12-28T15:00:00.000Z'),
      });
      expect(missingPeriod).toMatchObject({
        usable: false,
        holdOperation: true,
        reasonCode: 'COVERED_PERIOD_UNCERTAIN',
        requiredAction: 'request_bank_statement',
      });
    });

    it('5. Chile timezone boundary (America/Santiago CLST UTC-3 & CLT UTC-4 midnight rollover)', () => {
      // Summer time (CLST = UTC-3): 2026-12-29T02:30:00Z is still 2026-12-28 23:30 in Santiago!
      const summerLateUtc = new Date('2026-12-29T02:30:00.000Z');
      const rpetcWindow = computeDayRangeWindow('2026-12-01', '2026-12-31')!;
      expect(
        formatCoveredPeriodFromWindow('sii_rpetc', {
          effectiveAt: summerLateUtc,
          ...rpetcWindow,
        }),
      ).toEqual({ from: '2026-12-01', to: '2026-12-28' });

      // 35 minutes later: 2026-12-29T03:05:00Z is 2026-12-29 00:05 in Santiago!
      const summerAfterMidnightUtc = new Date('2026-12-29T03:05:00.000Z');
      expect(
        formatCoveredPeriodFromWindow('sii_rpetc', {
          effectiveAt: summerAfterMidnightUtc,
          ...rpetcWindow,
        }),
      ).toEqual({ from: '2026-12-01', to: '2026-12-29' });

      // Winter time (CLT = UTC-4): 2026-06-15T03:30:00Z is still 2026-06-14 23:30 in Santiago!
      const winterLateUtc = new Date('2026-06-15T03:30:00.000Z');
      const bankWindow = computeDayRangeWindow('2026-06-01', '2026-06-30')!;
      expect(
        formatCoveredPeriodFromWindow('bank_feed', {
          effectiveAt: winterLateUtc,
          ...bankWindow,
        }),
      ).toEqual({ from: '2026-06-01', to: '2026-06-14' });

      // RCV month window keeps full month calendar bounds
      const rcvWindow = computeRcvMonthWindow('202611')!;
      expect(
        formatCoveredPeriodFromWindow('sii_rcv', {
          effectiveAt: new Date('2026-11-15T12:00:00.000Z'),
          ...rcvWindow,
        }),
      ).toEqual({ from: '2026-11-01', to: '2026-11-30' });

      // RCV closed month rule across Chile day-9 midnight (UTC-3 in Dec 2026 -> 03:00Z):
      // At 2026-12-09T02:30:00Z it is still 2026-12-08 23:30 in Chile -> NOT closed yet (24h TTL!)
      const beforeDay9Chile = new Date('2026-12-09T02:30:00.000Z');
      const rcvNotClosed = evaluateSourceSnapshotFreshness({
        source: 'sii_rcv',
        status: 'complete',
        coveredPeriod: { from: '2026-11-01', to: '2026-11-30', granularity: 'month', declared: true },
        attestedDownloadAt: beforeDay9Chile,
        receivedAt: beforeDay9Chile,
        declaredValidUntil: null,
        evaluatedAt: new Date('2026-12-11T12:00:00.000Z'),
        rcvClosedMonthScope: { month: '202611', allDocumentTypes: true, hasUnansweredUnreadRows: false },
      });
      expect(rcvNotClosed.usable).toBe(false);
      expect(rcvNotClosed.reasonCode).toBe('SOURCE_SNAPSHOT_EXPIRED');

      // At 2026-12-09T03:05:00Z it is 2026-12-09 00:05 in Chile -> closed month!
      const afterDay9Chile = new Date('2026-12-09T03:05:00.000Z');
      const rcvClosed = evaluateSourceSnapshotFreshness({
        source: 'sii_rcv',
        status: 'complete',
        coveredPeriod: { from: '2026-11-01', to: '2026-11-30', granularity: 'month', declared: true },
        attestedDownloadAt: afterDay9Chile,
        receivedAt: afterDay9Chile,
        declaredValidUntil: null,
        evaluatedAt: new Date('2026-12-20T12:00:00.000Z'),
        rcvClosedMonthScope: { month: '202611', allDocumentTypes: true, hasUnansweredUnreadRows: false },
      });
      expect(rcvClosed.usable).toBe(true);
      expect(rcvClosed.reasonCode).toBe('FRESH_COMPLETE');

      // Direct helper check for runtime readiness closed-month detection
      expect(
        isClosedRcvMonthSnapshot({
          effectiveAt: beforeDay9Chile,
          ...rcvWindow,
        }),
      ).toBe(false);
      expect(
        isClosedRcvMonthSnapshot({
          effectiveAt: afterDay9Chile,
          ...rcvWindow,
        }),
      ).toBe(true);
      expect(
        isClosedRcvMonthSnapshot({
          effectiveAt: afterDay9Chile,
          windowStart: null,
          windowEnd: null,
        }),
      ).toBe(false);
    });

    it('6. Missing gap/range fails closed across RPETC, Bank, and RCV coverage resolvers', () => {
      const evaluatedAt = new Date('2026-12-28T15:00:00.000Z');
      const rpetcGap = resolveRpetcCoverage({
        from: new Date('2026-11-15T00:00:00.000Z'),
        snapshots: [
          {
            id: 'snap-dec',
            source: 'sii_rpetc',
            status: 'complete',
            effectiveAt: new Date('2026-12-28T14:00:00.000Z'),
            recordedAt: new Date('2026-12-28T14:05:00.000Z'),
            validUntil: new Date('2026-12-29T14:00:00.000Z'),
            windowStart: new Date('2026-12-01T00:00:00.000Z'),
            windowEnd: new Date('2026-12-29T00:00:00.000Z'),
          },
        ],
        asOfRecordedAt: evaluatedAt,
        evaluatedAt,
      });
      expect(rpetcGap).toMatchObject({
        covered: false,
        gap: 'RPETC_PERIOD_NOT_COVERED',
        missingFrom: '2026-11-15',
        missingTo: '2026-11-30',
      });

      const bankGap = resolveBankCoverage({
        issuedAt: new Date('2026-12-20T00:00:00.000Z'),
        accounts: ['acct-1'],
        snapshots: [
          {
            id: 'bank-late',
            source: 'bank_feed',
            status: 'complete',
            accountKey: 'acct-1',
            effectiveAt: new Date('2026-12-28T14:00:00.000Z'),
            recordedAt: new Date('2026-12-28T14:05:00.000Z'),
            validUntil: new Date('2026-12-29T14:00:00.000Z'),
            windowStart: new Date('2026-12-20T00:00:00.000Z'),
            windowEnd: new Date('2026-12-29T00:00:00.000Z'),
          },
        ],
        evaluatedAt,
      });
      expect(bankGap).toMatchObject({
        covered: false,
        gap: 'BANK_PERIOD_NOT_COVERED',
        missingFrom: '2026-12-13',
        missingTo: '2026-12-19',
      });

      const rcvGap = resolvePurchasesCoverage({
        issuedAt: new Date('2026-11-15T00:00:00.000Z'),
        readings: [
          {
            recordedAt: new Date('2026-12-28T14:00:00.000Z'),
            reading: {
              scope: { section: 'REGISTRO', month: '202612', documentType: null },
              creditNotes: [],
              filename: null,
              contentSha256: '0'.repeat(64),
              downloadedAt: '2026-12-28T14:00:00.000Z',
              notReadCount: 0,
              answered: true,
              documentCount: 5,
            },
          },
        ],
        evaluatedAt,
      });
      expect(rcvGap).toMatchObject({
        covered: false,
        months: ['202611'],
      });
    });
  });
});
