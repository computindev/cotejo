import { z } from 'zod';

/**
 * Canonical DB-aligned currency code regex matching PostgreSQL CHECK constraints:
 * `CHECK (currency ~ '^[A-Z]{2,5}$')` in `packages/db/sql/019_batch_bank_reconciliation.sql`.
 */
export const CURRENCY_CODE_PATTERN = /^[A-Z]{2,5}$/;

/**
 * Input-friendly ASCII currency code regex accepted before uppercase normalization.
 */
export const CURRENCY_CODE_INPUT_PATTERN = /^[A-Za-z]{2,5}$/;

/**
 * Canonical currency code schema aligned with PostgreSQL `CHECK (currency ~ '^[A-Z]{2,5}$')`.
 * Trims surrounding whitespace, accepts ASCII letters of length 2..5, and normalizes
 * to uppercase so validated output always satisfies the database constraint.
 */
export const CurrencyCodeSchema = z
  .string()
  .trim()
  .min(2)
  .max(5)
  .regex(CURRENCY_CODE_INPUT_PATTERN)
  .transform((value) => value.toUpperCase());

export type CurrencyCode = z.infer<typeof CurrencyCodeSchema>;

/**
 * Canonical default currency code for Cotejo obligations and CLP bank statements.
 */
export const DEFAULT_CURRENCY_CODE: CurrencyCode = 'CLP';

/**
 * Canonical uppercase cause-code regex shared across reconciliation resolutions and HTTP routes.
 */
export const CAUSE_CODE_PATTERN = /^[A-Z0-9_.:-]+$/;

/**
 * Canonical cause-code schema (trimmed, length 2..120, uppercase ASCII alphanumerics + `_.:-`).
 */
export const CauseCodeSchema = z
  .string()
  .trim()
  .min(2)
  .max(120)
  .regex(CAUSE_CODE_PATTERN);

export type CauseCode = z.infer<typeof CauseCodeSchema>;
