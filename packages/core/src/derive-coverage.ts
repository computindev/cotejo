import { z } from 'zod';
import {
  SourceCoverageStatusSchema,
  type SourceCoverageStatus,
} from './types.js';

export const CoverageUpstreamErrorSchema = z.enum([
  'AUTH_FAILED',
  'TRANSPORT_ERROR',
  'SCHEMA_MISMATCH',
  'HTML_LOGIN_PAGE',
  'REDIRECT_BLOCKED',
]);
export type CoverageUpstreamError = z.infer<typeof CoverageUpstreamErrorSchema>;

export const CoverageReasonCodeSchema = z.enum([
  'COMPLETE_VERIFIED',
  'COMPLETE_EMPTY_VERIFIED',
  'AUTH_FAILED',
  'TRANSPORT_ERROR',
  'SCHEMA_MISMATCH',
  'HTML_LOGIN_PAGE',
  'REDIRECT_BLOCKED',
  'PAGINATION_INCOMPLETE',
  'ROWS_REJECTED',
  'MISSING_TOTAL_COUNT',
  'COUNT_MISMATCH',
  'ACCOUNT_OR_CURRENCY_MISMATCH',
  'WINDOW_MISMATCH',
]);
export type CoverageReasonCode = z.infer<typeof CoverageReasonCodeSchema>;

export const CoverageProofSchema = z.object({
  paginationExhausted: z.boolean(),
  pagesFetched: z.number().int().nonnegative(),
  expectedCount: z.number().int().nonnegative().nullable(),
  receivedCount: z.number().int().nonnegative(),
  rejectedRowCount: z.number().int().nonnegative(),
  accountMatched: z.boolean(),
  currencyMatched: z.boolean(),
  windowMatched: z.boolean(),
  windowStart: z.string().min(1).nullable().optional(),
  windowEnd: z.string().min(1).nullable().optional(),
  upstreamError: CoverageUpstreamErrorSchema.nullable().optional(),
});
export type CoverageProof = z.infer<typeof CoverageProofSchema>;

export const DerivedCoverageSchema = z.object({
  status: SourceCoverageStatusSchema,
  reasonCode: CoverageReasonCodeSchema,
});
export type DerivedCoverage = {
  status: SourceCoverageStatus;
  reasonCode: CoverageReasonCode;
};

/**
 * Pure, fail-closed coverage derivation for external pull adapters and batch ingests.
 *
 * Adapters NEVER self-report `'complete'`; they emit a structured `CoverageProof` and
 * this function derives the authoritative coverage status:
 *
 * - `'failed'` if `upstreamError` is set (`AUTH_FAILED`, `TRANSPORT_ERROR`,
 *   `SCHEMA_MISMATCH`, `HTML_LOGIN_PAGE`, `REDIRECT_BLOCKED`).
 * - `'complete'` ONLY when ALL of the following hold:
 *     1. `paginationExhausted === true`
 *     2. `pagesFetched >= 1`
 *     3. `expectedCount !== null` (affirmative count evidence; `0 === 0` is valid
 *        complete ONLY when `expectedCount === 0`, NEVER when `expectedCount === null`)
 *     4. `expectedCount === receivedCount`
 *     5. `rejectedRowCount === 0`
 *     6. `accountMatched === true && currencyMatched === true`
 *     7. `windowMatched === true`
 * - Otherwise `'partial'` with an explicit allowlisted reason code.
 */
export function deriveCoverage(input: CoverageProof): DerivedCoverage {
  const proof = CoverageProofSchema.parse(input);

  if (proof.upstreamError) {
    return {
      status: 'failed',
      reasonCode: proof.upstreamError,
    };
  }

  if (!proof.paginationExhausted || proof.pagesFetched < 1) {
    return {
      status: 'partial',
      reasonCode: 'PAGINATION_INCOMPLETE',
    };
  }

  if (proof.rejectedRowCount > 0) {
    return {
      status: 'partial',
      reasonCode: 'ROWS_REJECTED',
    };
  }

  if (proof.expectedCount === null) {
    return {
      status: 'partial',
      reasonCode: 'MISSING_TOTAL_COUNT',
    };
  }

  if (proof.expectedCount !== proof.receivedCount) {
    return {
      status: 'partial',
      reasonCode: 'COUNT_MISMATCH',
    };
  }

  if (!proof.accountMatched || !proof.currencyMatched) {
    return {
      status: 'partial',
      reasonCode: 'ACCOUNT_OR_CURRENCY_MISMATCH',
    };
  }

  if (!proof.windowMatched) {
    return {
      status: 'partial',
      reasonCode: 'WINDOW_MISMATCH',
    };
  }

  return {
    status: 'complete',
    reasonCode:
      proof.expectedCount === 0 ? 'COMPLETE_EMPTY_VERIFIED' : 'COMPLETE_VERIFIED',
  };
}
