import type { BankMovementKind } from './types.js';

// --- Pure normalization & classification helpers ---

export function computeRutDv(bodyDigits: string): string {
  let sum = 0;
  let multiplier = 2;
  for (let i = bodyDigits.length - 1; i >= 0; i -= 1) {
    sum += Number(bodyDigits[i]) * multiplier;
    multiplier = multiplier === 7 ? 2 : multiplier + 1;
  }
  const remainder = 11 - (sum % 11);
  if (remainder === 11) return '0';
  if (remainder === 10) return 'K';
  return String(remainder);
}

export function normalizeRutPure(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/[^0-9kK]/g, '').toUpperCase();
  if (cleaned.length < 2) return null;
  const body = cleaned.slice(0, -1).replace(/^0+/, '') || '0';
  const dv = cleaned.slice(-1);
  if (!/^\d{1,9}$/.test(body) || !/^[0-9K]$/.test(dv)) return null;
  return `${body}-${dv}`;
}

export function isValidRutPure(normalized: string): boolean {
  const [body, dv] = normalized.split('-');
  if (!body || !dv || !/^\d{1,9}$/.test(body)) return false;
  return computeRutDv(body) === dv;
}

export function extractRutFromMemo(text: string | undefined): string | null {
  if (!text) return null;
  for (const m of text.matchAll(/\b(\d{1,2}\.?\d{3}\.?\d{3}-[\dkK])\b/g)) {
    const norm = normalizeRutPure(m[1]);
    if (norm && isValidRutPure(norm)) return norm;
  }
  for (const m of text.matchAll(/\bRUT\s*[:#-]?\s*(\d{7,8}[\dkK])\b/gi)) {
    const norm = normalizeRutPure(m[1]);
    if (norm && isValidRutPure(norm)) return norm;
  }
  return null;
}

export function normalizeFolioPure(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/^0+/, '');
  return trimmed.length > 0 ? trimmed.toUpperCase() : null;
}

export function extractFolioFromMemo(text: string | undefined): string | null {
  if (!text) return null;
  const patterns = [
    /\b(?:folio|fact(?:ura)?|doc(?:umento)?)\s*(?:n[°ºo.]?)?\s*[:#-]?\s*0*(\d{1,12})\b/i,
    /\bdte\s*(?:33|34|56|61|39)?\s*(?:folio|n[°ºo.]?)?\s*[:#-]?\s*0*(\d{1,12})\b/i,
    /\bF-0*(\d{1,12})\b/i,
  ];
  for (const pat of patterns) {
    const m = pat.exec(text);
    if (m?.[1]) return normalizeFolioPure(m[1]);
  }
  return null;
}

export const REFUND_OR_RETURN_RE =
  /\b(?:devoluci[oó]n|devuelto|reversa|reverso|reintegro|retorno|refund|returned|chargeback)\b/i;
export const REJECTION_RE =
  /\b(?:rechazo|rechazad[oa]|tef\s+rechazad[oa]|pago\s+rechazad[oa]|rejected|bounced)\b/i;
export const GROUPED_BATCH_RE = /\b(?:n[oó]mina|lote|pago\s+agrupado|batch)\b/i;

/**
 * Classifies an imported bank movement into a reproducible movement kind without
 * ever mutating raw bank data.
 */
export function classifyBankMovementKind(input: {
  direction: 'outflow' | 'inflow';
  description: string;
}): BankMovementKind {
  if (input.direction === 'inflow') {
    if (REJECTION_RE.test(input.description)) {
      return 'bank_rejection_notice';
    }
    if (REFUND_OR_RETURN_RE.test(input.description)) {
      return 'refund_or_return_inflow';
    }
    return 'credit_inflow';
  }
  if (GROUPED_BATCH_RE.test(input.description)) {
    return 'grouped_payment_outflow';
  }
  return 'payment_outflow';
}

export interface SubsetSearchResult {
  subsets: Array<Array<{ obligationId: string; remainingClp: number }>>;
  searchTruncated: boolean;
  /** All eligible candidate obligation IDs (`0 < remainingClp <= targetAmountClp + toleranceClp`). */
  eligibleObligationIds: string[];
}

/**
 * Finds subsets of `items` (capped at `maxItems` and `maxSubsetSize=6`) whose
 * `remainingClp` sums to `targetAmountClp` (within `toleranceClp`).
 * Stops early as soon as 2 distinct subsets are found (proving ambiguity!) AND marks
 * `searchTruncated = true` whenever early termination or cap limits could hide additional
 * matching subsets/candidates so callers retain every eligible obligation in the hold.
 */
export function findMatchingSubsets(
  items: ReadonlyArray<{ obligationId: string; remainingClp: number }>,
  targetAmountClp: number,
  toleranceClp: number,
  maxItems = 12,
  maxSubsetSize = 6,
): SubsetSearchResult {
  const eligible = items.filter(
    (i) => i.remainingClp > 0 && i.remainingClp <= targetAmountClp + toleranceClp,
  );
  const eligibleObligationIds = eligible.map((e) => e.obligationId);
  let searchTruncated = eligible.length > maxItems;
  const candidates = eligible.slice(0, maxItems);
  const found: Array<Array<{ obligationId: string; remainingClp: number }>> = [];

  function dfs(
    idx: number,
    sum: number,
    chosen: Array<{ obligationId: string; remainingClp: number }>,
  ) {
    if (found.length >= 2) {
      // Early stop before exploring remaining candidates/subsets: mark truncated so callers
      // include every eligible obligation rather than omitting unvisited candidates (e.g. D).
      searchTruncated = true;
      return;
    }
    if (chosen.length >= 2 && Math.abs(sum - targetAmountClp) <= toleranceClp) {
      found.push([...chosen]);
      return;
    }
    if (sum > targetAmountClp + toleranceClp || idx >= candidates.length) {
      return;
    }
    if (chosen.length >= maxSubsetSize) {
      // Another item could still complete a larger subset summing to targetAmountClp
      searchTruncated = true;
      return;
    }
    const item = candidates[idx]!;
    chosen.push(item);
    dfs(idx + 1, sum + item.remainingClp, chosen);
    chosen.pop();
    dfs(idx + 1, sum, chosen);
  }

  dfs(0, 0, []);
  return { subsets: found, searchTruncated, eligibleObligationIds };
}
