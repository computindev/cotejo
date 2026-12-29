/**
 * Shared provenance string normalization helpers (avoids circular imports across DB repos).
 * Strips control characters, collapses whitespace, and clamps by Unicode code points; empty -> NULL.
 */
export const ISSUER_NAME_MAX_LENGTH = 300;
export const RECORDED_BY_MAX_LENGTH = 320;

export function normalizeOptionalText(
  raw: string | null | undefined,
  maxLength: number,
): string | null {
  if (raw === null || raw === undefined) return null;
  const cleaned = String(raw)
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length === 0) return null;
  return Array.from(cleaned).slice(0, maxLength).join('');
}
