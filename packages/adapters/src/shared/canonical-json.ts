import crypto from 'node:crypto';

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/**
 * Recursively canonicalizes plain objects by sorting own keys in deterministic code-unit order
 * and omitting properties whose value is `undefined`. Preserves array order, primitives,
 * and own `"__proto__"` keys via `Object.defineProperty`.
 */
export function canonicalizeJsonValue(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJsonValue(item));
  }
  if (!isPlainObject(value)) {
    return value;
  }
  const sorted: Record<string, unknown> = {};
  const keys = Object.keys(value).sort(compareCodeUnits);
  for (const key of keys) {
    const entry = value[key];
    if (entry === undefined) {
      continue;
    }
    Object.defineProperty(sorted, key, {
      value: canonicalizeJsonValue(entry),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return sorted;
}

/**
 * Serializes a value as deterministic canonical JSON with recursively sorted object keys.
 */
export function canonicalJsonString(value: unknown): string {
  return JSON.stringify(canonicalizeJsonValue(value));
}

/**
 * Computes the lowercase SHA-256 hex digest of a value's canonical JSON representation.
 */
export function sha256HexOfCanonical(value: unknown): string {
  const canonical = canonicalJsonString(value);
  if (typeof canonical !== 'string') {
    throw new Error('INVALID_CANONICAL_PAYLOAD: value serialized to undefined');
  }
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}
