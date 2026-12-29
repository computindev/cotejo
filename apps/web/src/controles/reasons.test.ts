import { describe, expect, it } from 'vitest';
import {
  CESSION_REASONS,
  CLAIM_REASONS,
  DUPLICATE_REASONS,
  RECONCILIATION_REASONS,
  currentReason,
  deriveClaimWindowReason,
  describeReason,
} from './reasons';

const NOW = Date.parse('2026-12-28T12:00:00.000Z');
const clean = (cleanValidUntil: string | null) => ({ result: 'clean', reasonCode: 'NO_DUPLICATE_DETECTED', cleanValidUntil });

describe('control reasons', () => {
  it('never shows an expired, undated or unknown answer as reviewed', () => {
    expect(currentReason(clean('2026-12-28T12:00:01.000Z'), NOW)).toBe('NO_DUPLICATE_DETECTED');
    expect(currentReason(clean('2026-12-28T12:00:00.000Z'), NOW)).toBe('CLEAN_EXPIRED');
    expect(currentReason(clean(null), NOW)).toBe('CLEAN_EXPIRED');
    expect(currentReason(clean('not a date'), NOW)).toBe('CLEAN_EXPIRED');
    expect(currentReason(null, NOW)).toBe('NO_ASSESSMENT');
    for (const reasons of [CESSION_REASONS, RECONCILIATION_REASONS, DUPLICATE_REASONS, CLAIM_REASONS]) {
      for (const code of ['NO_ASSESSMENT', 'A_CODE_ADDED_LATER']) expect(describeReason(reasons, code).tone).toBe('missing');
    }
    for (const reasons of [RECONCILIATION_REASONS, DUPLICATE_REASONS, CLAIM_REASONS]) {
      expect(describeReason(reasons, 'CLEAN_EXPIRED').tone).toBe('missing');
    }
  });

  it('keeps a conflict after its files expire', () => {
    expect(currentReason({ result: 'exception', reasonCode: 'ECONOMIC_DUPLICATE_CANDIDATE', cleanValidUntil: null }, NOW))
      .toBe('ECONOMIC_DUPLICATE_CANDIDATE');
  });
});

describe('deriveClaimWindowReason', () => {
  const baseItem = {
    documentType: 'dte_33',
    daysRemaining: 1.5,
    irrevocablyAccepted: false,
    isCeded: false,
    linkedCreditNoteCount: 0,
    latestAssessment: {
      result: 'clean',
      reasonCode: 'WITHIN_8_DAY_CLAIM_WINDOW',
      cleanValidUntil: '2026-12-29T12:00:00.000Z',
    },
  };

  it('derives CLAIM_WINDOW_EXPIRING_URGENT when daysRemaining <= thresholdDays even if latestAssessment is clean or stale', () => {
    expect(deriveClaimWindowReason(baseItem, 2, NOW)).toBe('CLAIM_WINDOW_EXPIRING_URGENT');
    expect(
      deriveClaimWindowReason(
        {
          ...baseItem,
          latestAssessment: {
            result: 'clean',
            reasonCode: 'WITHIN_8_DAY_CLAIM_WINDOW',
            cleanValidUntil: '2026-12-27T12:00:00.000Z',
          },
        },
        2,
        NOW,
      ),
    ).toBe('CLAIM_WINDOW_EXPIRING_URGENT');
    // Respects a wider user-selected threshold (e.g. 3 days)
    expect(deriveClaimWindowReason({ ...baseItem, daysRemaining: 2.5 }, 2, NOW)).toBe(
      'WITHIN_8_DAY_CLAIM_WINDOW',
    );
    expect(deriveClaimWindowReason({ ...baseItem, daysRemaining: 2.5 }, 3, NOW)).toBe(
      'CLAIM_WINDOW_EXPIRING_URGENT',
    );
  });

  it('derives CLAIM_WINDOW_EXPIRED when daysRemaining <= 0 and not yet accepted/claimed, while preserving recorded IRREVOCABLY_ACCEPTED_NO_CONFLICT and CLAIMED_WITHIN_8_DAYS', () => {
    expect(deriveClaimWindowReason({ ...baseItem, daysRemaining: 0 }, 2, NOW)).toBe(
      'CLAIM_WINDOW_EXPIRED',
    );
    expect(
      deriveClaimWindowReason(
        {
          ...baseItem,
          daysRemaining: 0,
          irrevocablyAccepted: true,
          latestAssessment: {
            result: 'clean',
            reasonCode: 'IRREVOCABLY_ACCEPTED_NO_CONFLICT',
            cleanValidUntil: '2026-12-29T12:00:00.000Z',
          },
        },
        2,
        NOW,
      ),
    ).toBe('IRREVOCABLY_ACCEPTED_NO_CONFLICT');
    expect(
      deriveClaimWindowReason(
        {
          ...baseItem,
          daysRemaining: 0,
          latestAssessment: {
            result: 'clean',
            reasonCode: 'CLAIMED_WITHIN_8_DAYS',
            cleanValidUntil: '2026-12-29T12:00:00.000Z',
          },
        },
        2,
        NOW,
      ),
    ).toBe('CLAIMED_WITHIN_8_DAYS');
    expect(describeReason(CLAIM_REASONS, 'CLAIM_WINDOW_EXPIRED').tone).toBe('review');
  });
});
