import { describe, expect, it } from 'vitest';
import {
  CESSION_REASONS, CLAIM_REASONS, DUPLICATE_REASONS, RECONCILIATION_REASONS, currentReason, describeReason,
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
