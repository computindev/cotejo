import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  CoverageUpstreamErrorSchema,
  deriveCoverage,
  type CoverageProof,
  type CoverageUpstreamError,
} from './derive-coverage.js';

const COMPLETE_PROOF: CoverageProof = {
  paginationExhausted: true,
  pagesFetched: 2,
  expectedCount: 15,
  receivedCount: 15,
  rejectedRowCount: 0,
  accountMatched: true,
  currencyMatched: true,
  windowMatched: true,
  windowStart: '2026-11-01T00:00:00Z',
  windowEnd: '2026-11-30T23:59:59Z',
  upstreamError: null,
};

describe('deriveCoverage — Fail-Closed Pull Coverage Truth', () => {
  it('returns complete ONLY when every coverage precondition holds', () => {
    expect(deriveCoverage(COMPLETE_PROOF)).toEqual({
      status: 'complete',
      reasonCode: 'COMPLETE_VERIFIED',
    });
  });

  it('allows affirmative empty zero-count complete when expectedCount === 0 && receivedCount === 0', () => {
    expect(
      deriveCoverage({
        ...COMPLETE_PROOF,
        pagesFetched: 1,
        expectedCount: 0,
        receivedCount: 0,
      }),
    ).toEqual({
      status: 'complete',
      reasonCode: 'COMPLETE_EMPTY_VERIFIED',
    });
  });

  it('NEVER returns complete when expectedCount is null even if receivedCount is 0', () => {
    expect(
      deriveCoverage({
        ...COMPLETE_PROOF,
        pagesFetched: 1,
        expectedCount: null,
        receivedCount: 0,
      }),
    ).toEqual({
      status: 'partial',
      reasonCode: 'MISSING_TOTAL_COUNT',
    });
  });

  it('returns failed for every upstreamError variant', () => {
    for (const err of CoverageUpstreamErrorSchema.options) {
      expect(
        deriveCoverage({
          ...COMPLETE_PROOF,
          upstreamError: err,
        }),
      ).toEqual({
        status: 'failed',
        reasonCode: err,
      });
    }
  });

  it('returns explicit partial reason codes for each individual non-complete defect', () => {
    expect(
      deriveCoverage({ ...COMPLETE_PROOF, paginationExhausted: false }),
    ).toEqual({
      status: 'partial',
      reasonCode: 'PAGINATION_INCOMPLETE',
    });

    expect(deriveCoverage({ ...COMPLETE_PROOF, pagesFetched: 0 })).toEqual({
      status: 'partial',
      reasonCode: 'PAGINATION_INCOMPLETE',
    });

    expect(deriveCoverage({ ...COMPLETE_PROOF, rejectedRowCount: 1 })).toEqual({
      status: 'partial',
      reasonCode: 'ROWS_REJECTED',
    });

    expect(deriveCoverage({ ...COMPLETE_PROOF, expectedCount: null })).toEqual({
      status: 'partial',
      reasonCode: 'MISSING_TOTAL_COUNT',
    });

    expect(deriveCoverage({ ...COMPLETE_PROOF, receivedCount: 14 })).toEqual({
      status: 'partial',
      reasonCode: 'COUNT_MISMATCH',
    });

    expect(deriveCoverage({ ...COMPLETE_PROOF, accountMatched: false })).toEqual({
      status: 'partial',
      reasonCode: 'ACCOUNT_OR_CURRENCY_MISMATCH',
    });

    expect(deriveCoverage({ ...COMPLETE_PROOF, currencyMatched: false })).toEqual({
      status: 'partial',
      reasonCode: 'ACCOUNT_OR_CURRENCY_MISMATCH',
    });

    expect(deriveCoverage({ ...COMPLETE_PROOF, windowMatched: false })).toEqual({
      status: 'partial',
      reasonCode: 'WINDOW_MISMATCH',
    });
  });

  it('fast-check fault-injection property (300 runs): ANY injected fault NEVER returns complete', () => {
    const upstreamErrArb = fc.constantFrom<CoverageUpstreamError>(
      ...CoverageUpstreamErrorSchema.options,
    );

    const completeBaseArb = fc
      .record({
        pagesFetched: fc.integer({ min: 1, max: 50 }),
        count: fc.integer({ min: 0, max: 5000 }),
      })
      .map(
        ({ pagesFetched, count }): CoverageProof => ({
          paginationExhausted: true,
          pagesFetched,
          expectedCount: count,
          receivedCount: count,
          rejectedRowCount: 0,
          accountMatched: true,
          currencyMatched: true,
          windowMatched: true,
          upstreamError: null,
        }),
      );

    type FaultKind =
      | 'pagination_not_exhausted'
      | 'zero_pages'
      | 'rejected_rows'
      | 'count_mismatch'
      | 'missing_expected_count'
      | 'account_mismatch'
      | 'currency_mismatch'
      | 'window_mismatch'
      | 'upstream_error';

    const faultArb = fc.constantFrom<FaultKind>(
      'pagination_not_exhausted',
      'zero_pages',
      'rejected_rows',
      'count_mismatch',
      'missing_expected_count',
      'account_mismatch',
      'currency_mismatch',
      'window_mismatch',
      'upstream_error',
    );

    fc.assert(
      fc.property(
        completeBaseArb,
        fc.uniqueArray(faultArb, { minLength: 1, maxLength: 4 }),
        fc.integer({ min: 1, max: 50 }),
        upstreamErrArb,
        (base, faults, delta, upstreamErr) => {
          // Baseline without faults must be complete
          expect(deriveCoverage(base).status).toBe('complete');

          const mutated: CoverageProof = { ...base };
          for (const fault of faults) {
            switch (fault) {
              case 'pagination_not_exhausted':
                mutated.paginationExhausted = false;
                break;
              case 'zero_pages':
                mutated.pagesFetched = 0;
                break;
              case 'rejected_rows':
                mutated.rejectedRowCount = delta;
                break;
              case 'count_mismatch':
                mutated.receivedCount = (mutated.expectedCount ?? 0) + delta;
                break;
              case 'missing_expected_count':
                mutated.expectedCount = null;
                break;
              case 'account_mismatch':
                mutated.accountMatched = false;
                break;
              case 'currency_mismatch':
                mutated.currencyMatched = false;
                break;
              case 'window_mismatch':
                mutated.windowMatched = false;
                break;
              case 'upstream_error':
                mutated.upstreamError = upstreamErr;
                break;
            }
          }

          const derived = deriveCoverage(mutated);
          expect(derived.status).not.toBe('complete');
          if (mutated.upstreamError) {
            expect(derived.status).toBe('failed');
            expect(derived.reasonCode).toBe(mutated.upstreamError);
          } else {
            expect(derived.status).toBe('partial');
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it('fast-check biconditional property (300 runs): status === complete iff all strict invariants hold', () => {
    const upstreamErrOrNullArb = fc.option(
      fc.constantFrom<CoverageUpstreamError>(...CoverageUpstreamErrorSchema.options),
      { nil: null },
    );

    fc.assert(
      fc.property(
        fc.record({
          paginationExhausted: fc.boolean(),
          pagesFetched: fc.integer({ min: 0, max: 10 }),
          expectedCount: fc.option(fc.integer({ min: 0, max: 20 }), { nil: null }),
          receivedCount: fc.integer({ min: 0, max: 20 }),
          rejectedRowCount: fc.integer({ min: 0, max: 5 }),
          accountMatched: fc.boolean(),
          currencyMatched: fc.boolean(),
          windowMatched: fc.boolean(),
          upstreamError: upstreamErrOrNullArb,
        }),
        (proof) => {
          const derived = deriveCoverage(proof);
          const expectedComplete =
            proof.upstreamError === null &&
            proof.paginationExhausted === true &&
            proof.pagesFetched >= 1 &&
            proof.expectedCount !== null &&
            proof.expectedCount === proof.receivedCount &&
            proof.rejectedRowCount === 0 &&
            proof.accountMatched === true &&
            proof.currencyMatched === true &&
            proof.windowMatched === true;

          expect(derived.status === 'complete').toBe(expectedComplete);
          if (proof.upstreamError !== null) {
            expect(derived.status).toBe('failed');
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});
