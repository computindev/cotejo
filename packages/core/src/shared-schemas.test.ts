import { describe, expect, it } from 'vitest';
import {
  CAUSE_CODE_PATTERN,
  CURRENCY_CODE_INPUT_PATTERN,
  CURRENCY_CODE_PATTERN,
  CauseCodeSchema,
  CurrencyCodeSchema,
  DEFAULT_CURRENCY_CODE,
} from './shared-schemas.js';

describe('shared-schemas', () => {
  describe('CurrencyCodeSchema', () => {
    it('exports the canonical default currency and DB-aligned pattern', () => {
      expect(DEFAULT_CURRENCY_CODE).toBe('CLP');
      expect(CURRENCY_CODE_PATTERN.source).toBe('^[A-Z]{2,5}$');
      expect(CURRENCY_CODE_INPUT_PATTERN.source).toBe('^[A-Za-z]{2,5}$');
    });

    it('accepts valid 2-5 letter ASCII codes, trims whitespace, and normalizes to uppercase', () => {
      expect(CurrencyCodeSchema.parse('CLP')).toBe('CLP');
      expect(CurrencyCodeSchema.parse('usd')).toBe('USD');
      expect(CurrencyCodeSchema.parse('  eur  ')).toBe('EUR');
      expect(CurrencyCodeSchema.parse('uf')).toBe('UF');
      expect(CurrencyCodeSchema.parse('usdc')).toBe('USDC');
      expect(CurrencyCodeSchema.parse('abcde')).toBe('ABCDE');

      for (const valid of ['CLP', 'usd', '  eur  ', 'uf', 'usdc', 'abcde']) {
        const normalized = CurrencyCodeSchema.parse(valid);
        expect(normalized).toMatch(CURRENCY_CODE_PATTERN);
      }
    });

    it('supports .default(DEFAULT_CURRENCY_CODE) cleanly', () => {
      const withDefault = CurrencyCodeSchema.default(DEFAULT_CURRENCY_CODE);
      expect(withDefault.parse(undefined)).toBe('CLP');
      expect(withDefault.parse('usd')).toBe('USD');
    });

    it('rejects invalid currency codes that violate CHECK (currency ~ \'^[A-Z]{2,5}$\')', () => {
      const invalidCases = [
        '',
        '   ',
        'A',
        'TOOLONG',
        'ABCDEF',
        'USD-1',
        'US1',
        '123',
        'CL P',
        'U$',
        'CLP!',
        'CL_P',
        'CŁP',
        'CLÉ',
      ];
      for (const raw of invalidCases) {
        expect(CurrencyCodeSchema.safeParse(raw).success, `expected '${raw}' to be rejected`).toBe(
          false,
        );
      }
    });
  });

  describe('CauseCodeSchema', () => {
    it('accepts canonical uppercase cause codes and trims surrounding whitespace', () => {
      expect(CAUSE_CODE_PATTERN.source).toBe('^[A-Z0-9_.:-]+$');
      expect(CauseCodeSchema.parse('BANK_REJECTION_CONFIRMED')).toBe('BANK_REJECTION_CONFIRMED');
      expect(CauseCodeSchema.parse('  MANUAL:2026.01-A  ')).toBe('MANUAL:2026.01-A');
    });

    it('rejects lowercase, whitespace-containing, too-short, or too-long cause codes', () => {
      const invalidCases = ['', 'A', 'lowercase', 'HAS SPACE', 'BAD/CHAR', 'X'.repeat(121)];
      for (const raw of invalidCases) {
        expect(CauseCodeSchema.safeParse(raw).success, `expected '${raw}' to be rejected`).toBe(
          false,
        );
      }
    });
  });
});
