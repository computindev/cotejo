import crypto from 'node:crypto';
import { Ed25519PublicJwkSchema, type Ed25519PublicJwk } from '@cotejo/core';

const CALENDAR_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ED25519_SIG_BASE64URL_RE = /^[A-Za-z0-9_-]{86}$/;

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
 * Validates a strict Gregorian calendar date formatted as `YYYY-MM-DD`.
 * Rejects rollover dates such as `2026-02-30`, `2026-02-29`, `1900-02-29`, and `2026-13-01`.
 */
export function isValidCalendarDate(dateStr: string): boolean {
  if (typeof dateStr !== 'string' || !CALENDAR_DATE_RE.test(dateStr)) {
    return false;
  }
  const year = Number.parseInt(dateStr.slice(0, 4), 10);
  const month = Number.parseInt(dateStr.slice(5, 7), 10);
  const day = Number.parseInt(dateStr.slice(8, 10), 10);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const d = new Date(0);
  d.setUTCFullYear(year, month - 1, day);
  return (
    d.getUTCFullYear() === year &&
    d.getUTCMonth() === month - 1 &&
    d.getUTCDate() === day
  );
}

/**
 * Parses an ISO-8601 timestamp string into finite UTC epoch milliseconds.
 * Throws if parsing yields `NaN` or a non-finite number.
 */
export function parseIsoUtcMs(iso: string): number {
  if (typeof iso !== 'string' || iso.length === 0) {
    throw new Error('INVALID_ISO_TIMESTAMP: expected non-empty string');
  }
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) {
    throw new Error(`INVALID_ISO_TIMESTAMP: "${iso}"`);
  }
  return ms;
}

/**
 * Validates a strict `YYYY-MM-DD` calendar date and parses it as UTC midnight epoch milliseconds.
 */
export function parseIsoDateUtcMs(dateStr: string): number {
  if (!isValidCalendarDate(dateStr)) {
    throw new Error(`INVALID_CALENDAR_DATE: "${dateStr}"`);
  }
  const ms = Date.parse(`${dateStr}T00:00:00.000Z`);
  if (!Number.isFinite(ms)) {
    throw new Error(`INVALID_CALENDAR_DATE: "${dateStr}"`);
  }
  return ms;
}

/**
 * Formats finite UTC epoch milliseconds as `YYYY-MM-DD`.
 * Throws if `ms` is not finite or falls outside Gregorian years `0000..9999`.
 */
export function formatUtcDateMs(ms: number): string {
  if (!Number.isFinite(ms)) {
    throw new Error(`INVALID_UTC_TIMESTAMP_MS: ${String(ms)}`);
  }
  const d = new Date(ms);
  const year = d.getUTCFullYear();
  if (!Number.isFinite(year) || year < 0 || year > 9999) {
    throw new Error(`UTC_DATE_OUT_OF_RANGE: year ${String(year)}`);
  }
  const y = String(year).padStart(4, '0');
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Recursively canonicalizes plain objects by sorting own keys in deterministic code-unit order
 * and omitting properties whose value is `undefined`. Preserves array order and primitives.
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

/**
 * Adds two safe integers and throws if either operand or the result leaves the safe integer range.
 */
export function safeAddInt(a: number, b: number, label: string): number {
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) {
    throw new Error(`UNSAFE_INTEGER_OPERAND (${label}): ${String(a)} + ${String(b)}`);
  }
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) {
    throw new Error(`INTEGER_OVERFLOW (${label}): ${String(a)} + ${String(b)}`);
  }
  return sum;
}

/**
 * Subtracts two safe integers and throws if either operand or the result leaves the safe integer range.
 */
export function safeSubInt(a: number, b: number, label: string): number {
  if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b)) {
    throw new Error(`UNSAFE_INTEGER_OPERAND (${label}): ${String(a)} - ${String(b)}`);
  }
  const diff = a - b;
  if (!Number.isSafeInteger(diff)) {
    throw new Error(`INTEGER_OVERFLOW (${label}): ${String(a)} - ${String(b)}`);
  }
  return diff;
}

/**
 * Deterministic ascending bitemporal comparator ordered by `(recordedAtMs, effectiveAtMs, id)`.
 */
export function compareBitemporalRecords<
  T extends { readonly recordedAt: string; readonly effectiveAt: string },
>(a: T, b: T, idA: string, idB: string): number {
  const recA = parseIsoUtcMs(a.recordedAt);
  const recB = parseIsoUtcMs(b.recordedAt);
  if (recA !== recB) {
    return recA < recB ? -1 : 1;
  }
  const effA = parseIsoUtcMs(a.effectiveAt);
  const effB = parseIsoUtcMs(b.effectiveAt);
  if (effA !== effB) {
    return effA < effB ? -1 : 1;
  }
  return compareCodeUnits(idA, idB);
}

/**
 * Checks that all items yield unique IDs; returns a descriptive error message on the first
 * duplicate or `null` when all IDs are distinct.
 */
export function assertUniqueIds<T>(
  items: readonly T[],
  getId: (item: T) => string,
  kind: string,
): string | null {
  const seen = new Set<string>();
  for (const item of items) {
    const id = getId(item);
    if (seen.has(id)) {
      return `Duplicate ${kind} id: ${id}`;
    }
    seen.add(id);
  }
  return null;
}

/**
 * Signs the canonical JSON representation of `payload` using an Ed25519 private key in PEM format.
 * Returns the 64-byte signature encoded as unpadded `base64url` (86 characters).
 */
export function signCanonicalEd25519(payload: unknown, privateKeyPem: string): string {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('INVALID_KEY_TYPE: expected ed25519 private key');
  }
  const canonical = canonicalJsonString(payload);
  if (typeof canonical !== 'string') {
    throw new Error('INVALID_CANONICAL_PAYLOAD: payload serialized to undefined');
  }
  return crypto.sign(null, Buffer.from(canonical, 'utf8'), privKey).toString('base64url');
}

/**
 * Fail-closed Ed25519 verification of a `base64url` signature over the canonical JSON
 * representation of `payload` against a validated `Ed25519PublicJwk`.
 */
export function verifyCanonicalEd25519(
  payload: unknown,
  signatureBase64Url: string,
  publicKeyJwk: Ed25519PublicJwk,
): boolean {
  try {
    if (typeof signatureBase64Url !== 'string' || !ED25519_SIG_BASE64URL_RE.test(signatureBase64Url)) {
      return false;
    }
    const jwk = Ed25519PublicJwkSchema.parse(publicKeyJwk);
    const canonical = canonicalJsonString(payload);
    if (typeof canonical !== 'string') {
      return false;
    }
    const sigBuf = Buffer.from(signatureBase64Url, 'base64url');
    if (sigBuf.length !== 64) {
      return false;
    }
    const pubKey = crypto.createPublicKey({
      key: { kty: jwk.kty, crv: jwk.crv, x: jwk.x },
      format: 'jwk',
    });
    return crypto.verify(null, Buffer.from(canonical, 'utf8'), pubKey, sigBuf);
  } catch {
    return false;
  }
}
