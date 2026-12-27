/**
 * Canonicalizes Chilean DTE document folios across SII RCV, SII RPETC,
 * and PostgreSQL ledger lookups by trimming whitespace and stripping leading
 * zeros while preserving `'0'` (e.g., `'004002'` -> `'4002'`, `'000'` -> `'0'`).
 * Empty/whitespace-only inputs return `''` so schema validation rejects them.
 */
export function canonicalizeFolio(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return '';
  const stripped = trimmed.replace(/^0+/, '');
  return stripped.length > 0 ? stripped : '0';
}
