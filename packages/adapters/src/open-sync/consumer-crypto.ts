import crypto from 'node:crypto';
import {
  OpenSyncEd25519PublicJwkSchema,
  OpenSyncEnvelopeSchema,
  OpenSyncEnvelopeUnsignedSchema,
  OpenSyncStatusSchema,
} from './consumer-schemas.js';
import {
  OPEN_SYNC_MAX_CLOCK_SKEW_MS,
  OPEN_SYNC_MAX_CONFIRMATION_AGE_MS,
  OPEN_SYNC_PROTOCOL_VERSION,
  type OpenSyncEd25519PublicJwk,
  type OpenSyncEnvelope,
  type OpenSyncEnvelopeUnsigned,
  type OpenSyncStatus,
  type StrongConfirmationMethod,
  type StrongConfirmationProof,
} from './consumer-types.js';

// ---------------------------------------------------------------------------
// Verification-Only Crypto, Canonicalization & Wire-Hygiene Helpers
//
// Zero signer/private-key APIs, zero network, zero fs, zero wall-clock calls.
// ---------------------------------------------------------------------------

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /-----BEGIN\s+[A-Z0-9 ]+KEY-----/i,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /\bctk_[A-Za-z0-9_-]{8,}/i,
  /\b(?:clave[_\s-]?tributaria|password|passphrase|secret|cookie|private[_\s-]?key|api[_\s-]?key|access[_\s-]?token|refresh[_\s-]?token|session[_\s-]?token|authorization)\b/i,
];

export function sha256HexBytes(bytes: Uint8Array): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function sha256HexString(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * RFC 7638 JWK SHA-256 thumbprint for a validated Ed25519 public key (`OKP`).
 * Canonical member order is strictly `crv`, `kty`, `x`.
 */
export function computeOpenSyncEd25519JwkThumbprint(jwk: OpenSyncEd25519PublicJwk): string {
  const validated = OpenSyncEd25519PublicJwkSchema.parse(jwk);
  const canonical = JSON.stringify({
    crv: validated.crv,
    kty: validated.kty,
    x: validated.x,
  });
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('base64url');
}

export function serializeCanonicalOpenSyncStatus(status: OpenSyncStatus): string {
  const parsed = OpenSyncStatusSchema.parse(status);
  return JSON.stringify({
    version: parsed.version,
    caseId: parsed.caseId,
    state: parsed.state,
    revision: parsed.revision,
    validUntil: parsed.validUntil,
  });
}

export function serializeCanonicalOpenSyncSigningInput(
  unsigned: OpenSyncEnvelopeUnsigned,
): string {
  const parsed = OpenSyncEnvelopeUnsignedSchema.parse(unsigned);
  const canonicalHeader = JSON.stringify({
    protocolVersion: parsed.protocolVersion,
    messageId: parsed.messageId,
    tenantId: parsed.tenantId,
    legalEntityId: parsed.legalEntityId,
    deviceId: parsed.deviceId,
    keyThumbprint: parsed.keyThumbprint,
    sequence: parsed.sequence,
    sentAt: parsed.sentAt,
    expiresAt: parsed.expiresAt,
  });
  const canonicalPayload = serializeCanonicalOpenSyncStatus(parsed.payload);
  return `${OPEN_SYNC_PROTOCOL_VERSION}\n${canonicalHeader}\n${canonicalPayload}`;
}

export function serializeCanonicalOpenSyncEnvelope(envelope: OpenSyncEnvelope): string {
  const parsed = OpenSyncEnvelopeSchema.parse(envelope);
  return JSON.stringify({
    protocolVersion: parsed.protocolVersion,
    messageId: parsed.messageId,
    tenantId: parsed.tenantId,
    legalEntityId: parsed.legalEntityId,
    deviceId: parsed.deviceId,
    keyThumbprint: parsed.keyThumbprint,
    sequence: parsed.sequence,
    sentAt: parsed.sentAt,
    expiresAt: parsed.expiresAt,
    payload: {
      version: parsed.payload.version,
      caseId: parsed.payload.caseId,
      state: parsed.payload.state,
      revision: parsed.payload.revision,
      validUntil: parsed.payload.validUntil,
    },
    signature: parsed.signature,
  });
}

export function buildDeviceBindingConfirmationScopeRef(input: {
  readonly keyThumbprint: string;
  readonly validFrom: string;
  readonly validUntil: string;
}): string {
  return `${input.keyThumbprint}:${input.validFrom}:${input.validUntil}`;
}

export function computeStrongConfirmationDigest(input: {
  readonly action: 'bind_device' | 'resume_protocol' | 'grant_support';
  readonly tenantId: string;
  readonly legalEntityId: string;
  readonly targetId: string;
  readonly keyOrScopeRef: string;
  readonly method: StrongConfirmationMethod;
  readonly challengeHash: string;
  readonly confirmedByActorId: string;
  readonly confirmedAt: string;
}): string {
  const canonical = [
    'cotejo:open-sync-confirm:v1',
    input.action,
    input.tenantId,
    input.legalEntityId,
    input.targetId,
    input.keyOrScopeRef,
    input.method,
    input.challengeHash,
    input.confirmedByActorId,
    input.confirmedAt,
  ].join('|');
  return sha256HexString(canonical);
}

/**
 * Verifies an Ed25519 envelope signature against a validated public JWK WITHOUT
 * mutating the envelope or any signed bytes.
 */
export function verifyOpenSyncEnvelopeSignature(
  envelope: OpenSyncEnvelope,
  publicKeyJwk: OpenSyncEd25519PublicJwk,
): boolean {
  try {
    const parsed = OpenSyncEnvelopeSchema.parse(envelope);
    const jwk = OpenSyncEd25519PublicJwkSchema.parse(publicKeyJwk);
    if (computeOpenSyncEd25519JwkThumbprint(jwk) !== parsed.keyThumbprint) {
      return false;
    }
    const pubKey = crypto.createPublicKey({
      key: { kty: jwk.kty, crv: jwk.crv, x: jwk.x },
      format: 'jwk',
    });
    const { signature, ...unsigned } = parsed;
    const signingInput = serializeCanonicalOpenSyncSigningInput(unsigned);
    const sigBuf = Buffer.from(signature, 'base64url');
    if (sigBuf.length !== 64) {
      return false;
    }
    return crypto.verify(null, Buffer.from(signingInput, 'utf8'), pubKey, sigBuf);
  } catch {
    return false;
  }
}

/**
 * Linear recursive-descent JSON key scanner detecting duplicate object keys that
 * standard `JSON.parse` would silently overwrite.
 */
export function hasDuplicateJsonKeys(raw: string): boolean {
  let i = 0;
  const n = raw.length;

  const skipWs = () => {
    while (i < n && (raw[i] === ' ' || raw[i] === '\t' || raw[i] === '\n' || raw[i] === '\r')) {
      i += 1;
    }
  };

  const readString = (): string => {
    const start = i;
    i += 1;
    while (i < n) {
      const ch = raw[i]!;
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === '"') {
        i += 1;
        return JSON.parse(raw.slice(start, i)) as string;
      }
      i += 1;
    }
    throw new Error('unterminated string');
  };

  const scanValue = (): boolean => {
    skipWs();
    if (i >= n) throw new Error('unexpected EOF');
    const ch = raw[i]!;
    if (ch === '"') {
      readString();
      return false;
    }
    if (ch === '{') {
      i += 1;
      skipWs();
      const keys = new Set<string>();
      if (raw[i] === '}') {
        i += 1;
        return false;
      }
      for (;;) {
        skipWs();
        if (raw[i] !== '"') throw new Error('expected object key');
        const key = readString();
        if (keys.has(key)) return true;
        keys.add(key);
        skipWs();
        if (raw[i] !== ':') throw new Error('expected colon');
        i += 1;
        if (scanValue()) return true;
        skipWs();
        if (raw[i] === ',') {
          i += 1;
          continue;
        }
        if (raw[i] === '}') {
          i += 1;
          return false;
        }
        throw new Error('expected comma or closing brace');
      }
    }
    if (ch === '[') {
      i += 1;
      skipWs();
      if (raw[i] === ']') {
        i += 1;
        return false;
      }
      for (;;) {
        if (scanValue()) return true;
        skipWs();
        if (raw[i] === ',') {
          i += 1;
          continue;
        }
        if (raw[i] === ']') {
          i += 1;
          return false;
        }
        throw new Error('expected comma or closing bracket');
      }
    }
    while (i < n && !/[\s,}\]]/.test(raw[i]!)) i += 1;
    return false;
  };

  try {
    return scanValue();
  } catch {
    return false;
  }
}

function containsCanaryValue(text: string, canaries: readonly string[]): boolean {
  if (canaries.length === 0) return false;
  const lowerText = text.toLowerCase();
  for (const canary of canaries) {
    if (!canary) continue;
    const candidates = new Set<string>([canary, canary.toLowerCase()]);
    if (canary.length >= 4) {
      const b64 = Buffer.from(canary, 'utf8').toString('base64');
      candidates.add(b64);
      candidates.add(b64.replace(/=+$/, ''));
      candidates.add(b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
      const urlEnc = encodeURIComponent(canary);
      candidates.add(urlEnc);
      candidates.add(urlEnc.toLowerCase());
      candidates.add(urlEnc.replaceAll('%20', '+'));
      candidates.add(JSON.stringify(canary).slice(1, -1));
    }
    for (const needle of candidates) {
      if (needle.length > 0 && (text.includes(needle) || lowerText.includes(needle.toLowerCase()))) {
        return true;
      }
    }
  }
  return false;
}

export function containsSecretMaterial(value: unknown, canaries: readonly string[]): boolean {
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (typeof cur === 'string') {
      for (const pattern of SECRET_VALUE_PATTERNS) {
        if (pattern.test(cur)) return true;
      }
      if (containsCanaryValue(cur, canaries)) return true;
    } else if (Array.isArray(cur)) {
      for (const item of cur) stack.push(item);
    } else if (cur && typeof cur === 'object') {
      for (const [k, v] of Object.entries(cur as Record<string, unknown>)) {
        for (const pattern of SECRET_VALUE_PATTERNS) {
          if (pattern.test(k)) return true;
        }
        if (containsCanaryValue(k, canaries)) return true;
        stack.push(v);
      }
    }
  }
  return false;
}

export function verifyConfirmationProof(input: {
  readonly proof: StrongConfirmationProof;
  readonly action: 'bind_device' | 'resume_protocol' | 'grant_support';
  readonly tenantId: string;
  readonly legalEntityId: string;
  readonly targetId: string;
  readonly keyOrScopeRef: string;
  readonly expectedActorId: string;
  readonly referenceNowMs: number;
}):
  | { readonly ok: true }
  | { readonly ok: false; readonly code: 'CONFIRMATION_MISMATCH' | 'CONFIRMATION_STALE_OR_FUTURE' } {
  const { proof } = input;
  if (proof.confirmedByActorId !== input.expectedActorId) {
    return { ok: false, code: 'CONFIRMATION_MISMATCH' };
  }
  const expectedDigest = computeStrongConfirmationDigest({
    action: input.action,
    tenantId: input.tenantId,
    legalEntityId: input.legalEntityId,
    targetId: input.targetId,
    keyOrScopeRef: input.keyOrScopeRef,
    method: proof.method,
    challengeHash: proof.challengeHash,
    confirmedByActorId: proof.confirmedByActorId,
    confirmedAt: proof.confirmedAt,
  });
  const a = Buffer.from(expectedDigest, 'utf8');
  const b = Buffer.from(proof.confirmationDigest, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, code: 'CONFIRMATION_MISMATCH' };
  }
  const confirmedMs = Date.parse(proof.confirmedAt);
  if (
    confirmedMs > input.referenceNowMs + OPEN_SYNC_MAX_CLOCK_SKEW_MS ||
    input.referenceNowMs - confirmedMs > OPEN_SYNC_MAX_CONFIRMATION_AGE_MS
  ) {
    return { ok: false, code: 'CONFIRMATION_STALE_OR_FUTURE' };
  }
  return { ok: true };
}
