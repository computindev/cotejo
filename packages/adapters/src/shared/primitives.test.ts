import crypto from 'node:crypto';
import type { Ed25519PublicJwk } from '@cotejo/core';
import { describe, expect, it } from 'vitest';
import {
  assertUniqueIds,
  canonicalJsonString,
  canonicalizeJsonValue,
  compareBitemporalRecords,
  formatUtcDateMs,
  isValidCalendarDate,
  parseIsoDateUtcMs,
  parseIsoUtcMs,
  safeAddInt,
  safeSubInt,
  sha256HexOfCanonical,
  signCanonicalEd25519,
  verifyCanonicalEd25519,
} from './index.js';

function createEd25519Fixture(): {
  readonly privateKeyPem: string;
  readonly publicKeyJwk: Ed25519PublicJwk;
} {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
  const publicKeyJwk: Ed25519PublicJwk = {
    kty: 'OKP',
    crv: 'Ed25519',
    x: raw['x'] as string,
  };
  const privateKeyPem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  return { privateKeyPem, publicKeyJwk };
}

describe('shared/primitives', () => {
  describe('isValidCalendarDate', () => {
    it('accepts valid Gregorian dates including leap years', () => {
      expect(isValidCalendarDate('2024-02-29')).toBe(true);
      expect(isValidCalendarDate('2000-02-29')).toBe(true);
      expect(isValidCalendarDate('2026-01-01')).toBe(true);
      expect(isValidCalendarDate('2026-12-31')).toBe(true);
      expect(isValidCalendarDate('2026-04-30')).toBe(true);
    });

    it('rejects non-leap Feb 29, rollover dates, out-of-range months, and malformed strings', () => {
      expect(isValidCalendarDate('2026-02-29')).toBe(false);
      expect(isValidCalendarDate('1900-02-29')).toBe(false);
      expect(isValidCalendarDate('2026-02-30')).toBe(false);
      expect(isValidCalendarDate('2026-04-31')).toBe(false);
      expect(isValidCalendarDate('2026-13-01')).toBe(false);
      expect(isValidCalendarDate('2026-00-10')).toBe(false);
      expect(isValidCalendarDate('2026-01-00')).toBe(false);
      expect(isValidCalendarDate('2026-1-1')).toBe(false);
      expect(isValidCalendarDate(' 2026-01-01')).toBe(false);
      expect(isValidCalendarDate('2026-01-01T00:00:00Z')).toBe(false);
      expect(isValidCalendarDate('')).toBe(false);
    });
  });

  describe('timestamp parsing and formatting', () => {
    it('parses valid ISO UTC timestamps and rejects invalid/NaN values', () => {
      const ms = parseIsoUtcMs('2026-03-15T12:30:00.000Z');
      expect(Number.isFinite(ms)).toBe(true);
      expect(new Date(ms).toISOString()).toBe('2026-03-15T12:30:00.000Z');

      expect(parseIsoUtcMs('2026-03-15T09:30:00-03:00')).toBe(ms);
      expect(() => parseIsoUtcMs('not-a-date')).toThrow(/INVALID_ISO_TIMESTAMP/);
      expect(() => parseIsoUtcMs('')).toThrow(/INVALID_ISO_TIMESTAMP/);
    });

    it('parses strict YYYY-MM-DD dates at UTC midnight and rejects invalid calendar dates', () => {
      const ms = parseIsoDateUtcMs('2024-02-29');
      expect(new Date(ms).toISOString()).toBe('2024-02-29T00:00:00.000Z');

      expect(() => parseIsoDateUtcMs('2026-02-29')).toThrow(/INVALID_CALENDAR_DATE/);
      expect(() => parseIsoDateUtcMs('2026-02-30')).toThrow(/INVALID_CALENDAR_DATE/);
      expect(() => parseIsoDateUtcMs('2026-13-01')).toThrow(/INVALID_CALENDAR_DATE/);
    });

    it('formats finite UTC timestamps and rejects NaN, Infinity, and out-of-range years', () => {
      expect(formatUtcDateMs(parseIsoDateUtcMs('2026-07-04'))).toBe('2026-07-04');
      expect(formatUtcDateMs(parseIsoUtcMs('2026-07-04T23:59:59.999Z'))).toBe('2026-07-04');
      expect(() => formatUtcDateMs(Number.NaN)).toThrow(/INVALID_UTC_TIMESTAMP_MS/);
      expect(() => formatUtcDateMs(Number.POSITIVE_INFINITY)).toThrow(/INVALID_UTC_TIMESTAMP_MS/);
      expect(() => formatUtcDateMs(Number.NEGATIVE_INFINITY)).toThrow(/INVALID_UTC_TIMESTAMP_MS/);
      expect(() => formatUtcDateMs(Date.UTC(10_000, 0, 1))).toThrow(/UTC_DATE_OUT_OF_RANGE/);
    });
  });

  describe('canonical JSON and SHA-256 digest', () => {
    it('recursively sorts plain-object keys, omits undefined values, and preserves array order', () => {
      const a = {
        z: 1,
        nested: { b: 'two', drop: undefined, a: [3, { y: true, x: false }] },
        m: null,
        gone: undefined,
      };
      const b = {
        m: null,
        z: 1,
        nested: { a: [3, { x: false, y: true }], b: 'two' },
      };

      expect(canonicalizeJsonValue(a)).toEqual(canonicalizeJsonValue(b));
      expect(canonicalJsonString(a)).toBe(
        '{"m":null,"nested":{"a":[3,{"x":false,"y":true}],"b":"two"},"z":1}',
      );
      expect(canonicalJsonString(a)).toBe(canonicalJsonString(b));
      expect(sha256HexOfCanonical(a)).toBe(sha256HexOfCanonical(b));
      expect(sha256HexOfCanonical(a)).toMatch(/^[0-9a-f]{64}$/);
    });

    it('preserves primitives, array order differences, and null-prototype objects', () => {
      expect(canonicalizeJsonValue(42)).toBe(42);
      expect(canonicalizeJsonValue('abc')).toBe('abc');
      expect(canonicalizeJsonValue(true)).toBe(true);
      expect(canonicalizeJsonValue(null)).toBeNull();

      expect(sha256HexOfCanonical([1, 2])).not.toBe(sha256HexOfCanonical([2, 1]));

      const nullProto = Object.create(null) as Record<string, unknown>;
      nullProto['b'] = 2;
      nullProto['a'] = 1;
      expect(canonicalJsonString(nullProto)).toBe('{"a":1,"b":2}');
    });

    it('throws when computing SHA-256 of undefined payload', () => {
      expect(() => sha256HexOfCanonical(undefined)).toThrow(/INVALID_CANONICAL_PAYLOAD/);
    });

    it('handles __proto__ own property without mutating prototype', () => {
      const raw = JSON.parse('{"__proto__":{"polluted":true},"a":1}') as unknown;
      const canonical = canonicalizeJsonValue(raw) as Record<string, unknown>;
      expect(Object.getPrototypeOf(canonical)).toBe(Object.prototype);
      expect(Object.prototype.hasOwnProperty.call(canonical, '__proto__')).toBe(true);
      expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    });
  });

  describe('safe integer arithmetic', () => {
    it('adds and subtracts safe integers accurately', () => {
      expect(safeAddInt(1_000_000, 2_500_000, 'balance')).toBe(3_500_000);
      expect(safeSubInt(2_500_000, 1_000_000, 'balance')).toBe(1_500_000);
      expect(safeAddInt(-50, 50, 'net')).toBe(0);
    });

    it('throws on overflow, non-integers, and unsafe operands', () => {
      expect(() => safeAddInt(Number.MAX_SAFE_INTEGER, 1, 'sum')).toThrow(/INTEGER_OVERFLOW.*sum/);
      expect(() => safeSubInt(Number.MIN_SAFE_INTEGER, 1, 'diff')).toThrow(/INTEGER_OVERFLOW.*diff/);
      expect(() => safeAddInt(1.5, 2, 'frac')).toThrow(/UNSAFE_INTEGER_OPERAND.*frac/);
      expect(() => safeSubInt(Number.MAX_SAFE_INTEGER + 1, 1, 'unsafe')).toThrow(
        /UNSAFE_INTEGER_OPERAND.*unsafe/,
      );
      expect(() => safeAddInt(Number.NaN, 1, 'nan')).toThrow(/UNSAFE_INTEGER_OPERAND.*nan/);
    });
  });

  describe('compareBitemporalRecords', () => {
    it('sorts deterministically by recordedAt, then effectiveAt, then id', () => {
      const items = [
        { id: 'c', recordedAt: '2026-01-02T00:00:00Z', effectiveAt: '2026-01-01T00:00:00Z' },
        { id: 'b', recordedAt: '2026-01-01T00:00:00Z', effectiveAt: '2026-01-02T00:00:00Z' },
        { id: 'a-2', recordedAt: '2026-01-01T00:00:00Z', effectiveAt: '2026-01-01T00:00:00Z' },
        { id: 'a-1', recordedAt: '2026-01-01T00:00:00Z', effectiveAt: '2026-01-01T00:00:00Z' },
      ];
      const sorted = [...items].sort((x, y) => compareBitemporalRecords(x, y, x.id, y.id));
      expect(sorted.map((x) => x.id)).toEqual(['a-1', 'a-2', 'b', 'c']);
    });

    it('compares equivalent ISO timestamps with different offsets accurately', () => {
      const a = { recordedAt: '2026-01-01T00:00:00Z', effectiveAt: '2026-01-01T00:00:00Z' };
      const b = { recordedAt: '2025-12-31T21:00:00-03:00', effectiveAt: '2026-01-01T00:00:00Z' };
      expect(compareBitemporalRecords(a, b, 'id-1', 'id-2')).toBe(-1);
      expect(compareBitemporalRecords(b, a, 'id-2', 'id-1')).toBe(1);
      expect(compareBitemporalRecords(a, b, 'same', 'same')).toBe(0);
    });
  });

  describe('assertUniqueIds', () => {
    it('returns null for unique IDs and error string for duplicates', () => {
      expect(assertUniqueIds([], (x: { id: string }) => x.id, 'invoice')).toBeNull();
      expect(
        assertUniqueIds([{ id: 'inv-1' }, { id: 'inv-2' }], (x) => x.id, 'invoice'),
      ).toBeNull();
      expect(
        assertUniqueIds(
          [{ id: 'inv-1' }, { id: 'inv-2' }, { id: 'inv-1' }],
          (x) => x.id,
          'invoice',
        ),
      ).toBe('Duplicate invoice id: inv-1');
    });
  });

  describe('Ed25519 canonical signing and verification', () => {
    it('signs canonical JSON independent of key insertion order and verifies validly', () => {
      const { privateKeyPem, publicKeyJwk } = createEd25519Fixture();
      const payloadA = { amount: 1500, meta: { b: 2, a: 1, opt: undefined } };
      const payloadB = { meta: { a: 1, b: 2 }, amount: 1500 };

      const sig = signCanonicalEd25519(payloadA, privateKeyPem);
      expect(sig).toMatch(/^[A-Za-z0-9_-]{86}$/);
      expect(verifyCanonicalEd25519(payloadA, sig, publicKeyJwk)).toBe(true);
      expect(verifyCanonicalEd25519(payloadB, sig, publicKeyJwk)).toBe(true);
    });

    it('rejects tampered payloads, wrong keys, malformed signatures, and private JWK fields', () => {
      const keyA = createEd25519Fixture();
      const keyB = createEd25519Fixture();
      const payload = { amount: 1500, currency: 'CLP' };
      const sig = signCanonicalEd25519(payload, keyA.privateKeyPem);

      expect(verifyCanonicalEd25519({ ...payload, amount: 1501 }, sig, keyA.publicKeyJwk)).toBe(
        false,
      );
      expect(verifyCanonicalEd25519(payload, sig, keyB.publicKeyJwk)).toBe(false);
      expect(verifyCanonicalEd25519(payload, 'not-a-valid-sig', keyA.publicKeyJwk)).toBe(false);
      expect(verifyCanonicalEd25519(payload, `${sig}=`, keyA.publicKeyJwk)).toBe(false);
      expect(
        verifyCanonicalEd25519(payload, sig, {
          ...keyA.publicKeyJwk,
          d: 'forbidden-private-field',
        } as unknown as Ed25519PublicJwk),
      ).toBe(false);
    });

    it('rejects non-Ed25519 private keys during signing', () => {
      const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
      const rsaPem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
      expect(() => signCanonicalEd25519({ ok: true }, rsaPem)).toThrow(/INVALID_KEY_TYPE/);
    });
  });
});
