import crypto from 'node:crypto';
import {
  Ed25519PublicJwkSchema,
  ISSUER_TRUST_STORE_SCHEMA_VERSION,
  REVIEW_RECEIPT_JWS_ALG,
  REVIEW_RECEIPT_JWS_TYP,
  REVIEW_RECEIPT_SCHEMA_VERSION,
  ReceiptCurrencyResponseSchema,
  ReviewReceiptPayloadSchema,
  ReviewReceiptProtectedHeaderSchema,
  SignedReviewReceiptSchema,
  TrustedIssuerRegistrySchema,
  canonicalizeReceiptJson,
  deriveReceiptAuthorization,
  type DocumentType,
  type Ed25519PublicJwk,
  type LocalVerificationReasonCode,
  type ReceiptCurrencyResponse,
  type ReceiptVerificationReport,
  type ReviewReceiptPayload,
  type ReviewReceiptProtectedHeader,
  type SignedReviewReceipt,
  type TrustedIssuerKey,
  type TrustedIssuerRegistry,
  type TrustedKeyStatus,
} from '@cotejo/core';
import { canonicalizeFolio } from './folio.js';
import { normalizeRut } from './rut.js';

function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input, 'utf8').digest('hex');
}

function toBase64Url(input: string | Uint8Array): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input);
  return buf.toString('base64url');
}

function timingSafeEqualUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * RFC 7638 JWK SHA-256 Thumbprint for an Ed25519 (`OKP`) public key.
 * Canonical member order for OKP is strictly `crv`, `kty`, `x`.
 */
export function computeEd25519JwkThumbprint(jwk: Ed25519PublicJwk): string {
  const validated = Ed25519PublicJwkSchema.parse(jwk);
  const canonicalJwk = JSON.stringify({
    crv: validated.crv,
    kty: validated.kty,
    x: validated.x,
  });
  return crypto.createHash('sha256').update(canonicalJwk, 'utf8').digest('base64url');
}

/**
 * Computes the minimal zero-disclosure `subject.documentRefHash` so an authorized
 * counterparty who already knows the invoice can verify it matches without raw fields
 * being exposed in an `external_counterparty` receipt.
 */
export function computeDocumentRefHash(input: {
  issuerRut: string;
  documentType: DocumentType;
  folio: string;
  amountClp: number;
  issuedAt: Date | string;
}): string {
  const rut = normalizeRut(input.issuerRut);
  const folio = canonicalizeFolio(input.folio);
  const issuedIsoDay =
    typeof input.issuedAt === 'string'
      ? input.issuedAt.slice(0, 10)
      : input.issuedAt.toISOString().slice(0, 10);
  return sha256Hex(
    `cotejo:doc-ref:v1|${rut}|${input.documentType}|${folio}|${input.amountClp}|${issuedIsoDay}`,
  );
}

export interface GeneratedReceiptKeyPair {
  kid: string;
  privateKeyPem: string;
  publicKeyJwk: Ed25519PublicJwk;
  keyThumbprint: string;
  validFrom: string;
}

/**
 * Generates an Ed25519 key pair for signing portable review receipts.
 */
export function generateReceiptSigningKeyPair(input: {
  kid: string;
  validFrom?: string;
}): GeneratedReceiptKeyPair {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const rawJwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
  const publicKeyJwk = Ed25519PublicJwkSchema.parse({
    kty: rawJwk['kty'],
    crv: rawJwk['crv'],
    x: rawJwk['x'],
  });
  const privateKeyPem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  const keyThumbprint = computeEd25519JwkThumbprint(publicKeyJwk);
  return {
    kid: input.kid,
    privateKeyPem,
    publicKeyJwk,
    keyThumbprint,
    validFrom: input.validFrom ?? '2026-01-01T00:00:00.000Z',
  };
}

/**
 * Derives the RFC 8037 Ed25519 public JWK and RFC 7638 thumbprint from a PKCS8 Ed25519 private key PEM.
 */
export function deriveEd25519PublicKeyFromPrivatePem(privateKeyPem: string): {
  publicKeyJwk: Ed25519PublicJwk;
  keyThumbprint: string;
} {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') {
    throw new Error(
      `INVALID_RECEIPT_KEY_TYPE: expected ed25519 private key, got ${privKey.asymmetricKeyType ?? 'unknown'}`,
    );
  }
  const pubKey = crypto.createPublicKey(privKey);
  const rawJwk = pubKey.export({ format: 'jwk' }) as Record<string, unknown>;
  const publicKeyJwk = Ed25519PublicJwkSchema.parse({
    kty: rawJwk['kty'],
    crv: rawJwk['crv'],
    x: rawJwk['x'],
  });
  return {
    publicKeyJwk,
    keyThumbprint: computeEd25519JwkThumbprint(publicKeyJwk),
  };
}

export interface ReceiptSignerConfig {
  kid: string;
  organizationId: string;
  privateKeyPem: string;
}

/**
 * Signs a validated `cotejo.review_receipt.v1` payload using RFC 7515 / RFC 8037 EdDSA (Ed25519).
 * The JWS protected header binds `alg`, `typ`, `kid`, and `iss` (`organizationId`) into the
 * signature input alongside the canonical JSON payload.
 */
export function signReviewReceipt(
  payload: ReviewReceiptPayload,
  signer: ReceiptSignerConfig,
): SignedReviewReceipt {
  const validatedPayload = ReviewReceiptPayloadSchema.parse(payload);
  if (signer.organizationId !== validatedPayload.issuer.organizationId) {
    throw new Error(
      `SIGNER_ORGANIZATION_MISMATCH: signer organization (${signer.organizationId}) does not match payload issuer (${validatedPayload.issuer.organizationId})`,
    );
  }

  const privKey = crypto.createPrivateKey(signer.privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') {
    throw new Error(
      `INVALID_RECEIPT_KEY_TYPE: expected ed25519 private key, got ${privKey.asymmetricKeyType ?? 'unknown'}`,
    );
  }

  const { keyThumbprint } = deriveEd25519PublicKeyFromPrivatePem(signer.privateKeyPem);
  const canonicalPayload = canonicalizeReceiptJson(validatedPayload);
  const payloadSha256 = sha256Hex(canonicalPayload);

  const protectedHeader: ReviewReceiptProtectedHeader = ReviewReceiptProtectedHeaderSchema.parse({
    alg: REVIEW_RECEIPT_JWS_ALG,
    typ: REVIEW_RECEIPT_JWS_TYP,
    kid: signer.kid,
    iss: validatedPayload.issuer.organizationId,
  });
  const encodedProtected = toBase64Url(canonicalizeReceiptJson(protectedHeader));
  const encodedPayload = toBase64Url(canonicalPayload);
  const signingInput = Buffer.from(`${encodedProtected}.${encodedPayload}`, 'utf8');
  const signatureBytes = crypto.sign(null, signingInput, privKey);
  const encodedSignature = toBase64Url(signatureBytes);

  return SignedReviewReceiptSchema.parse({
    payload: validatedPayload,
    proof: {
      algorithm: REVIEW_RECEIPT_JWS_ALG,
      kid: signer.kid,
      keyThumbprint,
      payloadSha256,
      protected: encodedProtected,
      signature: encodedSignature,
    },
  });
}

export interface ReceiptKeyringEntry {
  kid: string;
  status: TrustedKeyStatus;
  publicKeyJwk: Ed25519PublicJwk;
  keyThumbprint: string;
  validFrom: string;
  retiredAt?: string | null;
  revokedAt?: string | null;
  revocationReason?: string | null;
}

/**
 * Helper to build a valid `cotejo.issuer_trust_store.v1` document for one or more organizations.
 */
export function buildTrustedIssuerRegistry(input: {
  updatedAt: string;
  issuers: Array<{
    organizationId: string;
    tenantId: string;
    legalEntityId: string;
    issuerLabel: string;
    keys: TrustedIssuerKey[];
  }>;
}): TrustedIssuerRegistry {
  return TrustedIssuerRegistrySchema.parse({
    schemaVersion: ISSUER_TRUST_STORE_SCHEMA_VERSION,
    updatedAt: input.updatedAt,
    issuers: input.issuers,
  });
}

function makeOfflineCurrency(detail: string): ReceiptVerificationReport['currencyVerification'] {
  return {
    mode: 'offline_unconfirmed',
    status: 'unknown',
    reasonCode: 'CURRENCY_UNCONFIRMED_OFFLINE',
    checkedAt: null,
    currentValidUntil: null,
    supersededByAssessmentId: null,
    supersededAt: null,
    decisionStatus: null,
    detail,
  };
}

function makeReport(input: {
  evaluatedAt: Date;
  payload: ReviewReceiptPayload | null;
  localVerification: ReceiptVerificationReport['localVerification'];
  currencyVerification?: ReceiptVerificationReport['currencyVerification'];
}): ReceiptVerificationReport {
  const currency =
    input.currencyVerification ??
    makeOfflineCurrency(
      'Verificación local solamente: sin consulta autenticada actual, la vigencia es desconocida y no puede usarse como autorización.',
    );
  const authorization = deriveReceiptAuthorization(input.localVerification, currency);
  return {
    schemaVersion: REVIEW_RECEIPT_SCHEMA_VERSION,
    evaluatedAt: input.evaluatedAt.toISOString(),
    receiptId: input.payload?.receiptId ?? null,
    organizationId: input.payload?.issuer.organizationId ?? null,
    audience: input.payload?.audience ?? null,
    obligationId: input.payload?.subject.obligationId ?? null,
    assessmentId: input.payload?.review.assessmentId ?? null,
    controlKey: input.payload?.review.controlKey ?? null,
    result: input.payload?.review.result ?? null,
    asOfRecordedAt: input.payload?.review.asOfRecordedAt ?? null,
    validUntil: input.payload?.review.validUntil ?? null,
    localVerification: input.localVerification,
    currencyVerification: currency,
    authorization,
  };
}

function failLocal(
  evaluatedAt: Date,
  payload: ReviewReceiptPayload | null,
  params: {
    integrityValid: boolean;
    locallyExpired: boolean;
    keyStatus: 'active' | 'rotated_grace' | 'revoked' | 'unknown';
    kid: string | null;
    reasonCode: LocalVerificationReasonCode;
    detail: string;
  },
): ReceiptVerificationReport {
  return makeReport({
    evaluatedAt,
    payload,
    localVerification: {
      integrityValid: params.integrityValid,
      provenanceValid: false,
      locallyExpired: params.locallyExpired,
      keyStatus: params.keyStatus,
      kid: params.kid,
      reasonCode: params.reasonCode,
      detail: params.detail,
    },
  });
}

/**
 * Pure 100% offline verification of a portable Ed25519 review receipt against a trusted issuer
 * registry (`cotejo.issuer_trust_store.v1`).
 *
 * Strictly separates local integrity & provenance from live currency/supersession:
 * - Always reports `currencyVerification.status = 'unknown'` (`mode: 'offline_unconfirmed'`)
 * - Always blocks use as current evidence (`authorization.mayUseAsCurrentEvidence = false`)
 * - Always enforces `authorization.mayAuthorizePayment = false` and `grantsSourceFileAccess = false`
 */
export function verifyReviewReceiptOffline(
  rawReceipt: unknown,
  rawTrustStore: unknown,
  options: { evaluatedAt?: Date } = {},
): ReceiptVerificationReport {
  const evaluatedAt = options.evaluatedAt ?? new Date();

  const parsedTrustStore = TrustedIssuerRegistrySchema.safeParse(rawTrustStore);
  if (!parsedTrustStore.success) {
    return failLocal(evaluatedAt, null, {
      integrityValid: false,
      locallyExpired: true,
      keyStatus: 'unknown',
      kid: null,
      reasonCode: 'INVALID_SCHEMA',
      detail: `Invalid issuer trust store schema: ${parsedTrustStore.error.issues[0]?.message ?? 'schema error'}`,
    });
  }

  const parsedReceipt = SignedReviewReceiptSchema.safeParse(rawReceipt);
  if (!parsedReceipt.success) {
    return failLocal(evaluatedAt, null, {
      integrityValid: false,
      locallyExpired: true,
      keyStatus: 'unknown',
      kid: null,
      reasonCode: 'INVALID_SCHEMA',
      detail: `Invalid review receipt schema: ${parsedReceipt.error.issues[0]?.message ?? 'schema error'}`,
    });
  }

  const { payload, proof } = parsedReceipt.data;
  const locallyExpired =
    payload.review.result !== 'clean' ||
    payload.review.validUntil === null ||
    Date.parse(payload.review.validUntil) <= evaluatedAt.getTime();

  // 1. Integrity check over canonical JSON payload (raw object, preserving exact transmitted fields).
  const rawPayload = (rawReceipt as { payload: unknown }).payload;
  const canonicalPayload = canonicalizeReceiptJson(rawPayload);
  const computedSha256 = sha256Hex(canonicalPayload);
  if (!timingSafeEqualUtf8(computedSha256, proof.payloadSha256)) {
    return failLocal(evaluatedAt, payload, {
      integrityValid: false,
      locallyExpired,
      keyStatus: 'unknown',
      kid: proof.kid,
      reasonCode: 'PAYLOAD_HASH_MISMATCH',
      detail: 'Canonical payload SHA-256 does not match proof.payloadSha256 (content was modified).',
    });
  }

  // 2. Decode and bind JWS protected header (`alg`, `typ`, `kid`, `iss`).
  let protectedHeader: ReviewReceiptProtectedHeader;
  try {
    const decodedJson = JSON.parse(
      Buffer.from(proof.protected, 'base64url').toString('utf8'),
    ) as unknown;
    const parsedHeader = ReviewReceiptProtectedHeaderSchema.safeParse(decodedJson);
    if (!parsedHeader.success) {
      return failLocal(evaluatedAt, payload, {
        integrityValid: true,
        locallyExpired,
        keyStatus: 'unknown',
        kid: proof.kid,
        reasonCode: 'PROTECTED_HEADER_MISMATCH',
        detail: 'JWS protected header failed schema validation.',
      });
    }
    protectedHeader = parsedHeader.data;
  } catch {
    return failLocal(evaluatedAt, payload, {
      integrityValid: true,
      locallyExpired,
      keyStatus: 'unknown',
      kid: proof.kid,
      reasonCode: 'PROTECTED_HEADER_MISMATCH',
      detail: 'JWS protected header could not be decoded as JSON.',
    });
  }

  if (protectedHeader.kid !== proof.kid) {
    return failLocal(evaluatedAt, payload, {
      integrityValid: true,
      locallyExpired,
      keyStatus: 'unknown',
      kid: proof.kid,
      reasonCode: 'PROTECTED_HEADER_MISMATCH',
      detail: 'JWS protected header kid does not match proof.kid.',
    });
  }

  if (protectedHeader.iss !== payload.issuer.organizationId) {
    return failLocal(evaluatedAt, payload, {
      integrityValid: true,
      locallyExpired,
      keyStatus: 'unknown',
      kid: proof.kid,
      reasonCode: 'ISSUER_ORGANIZATION_MISMATCH',
      detail:
        'JWS protected header iss does not match payload.issuer.organizationId (possible cross-organization confusion).',
    });
  }

  // 3. Look up issuer pinned in trust store and enforce strict tenant/entity organization binding.
  const trustStore = parsedTrustStore.data;
  const issuerEntry = trustStore.issuers.find(
    (item) => item.organizationId === payload.issuer.organizationId,
  );
  if (!issuerEntry) {
    return failLocal(evaluatedAt, payload, {
      integrityValid: true,
      locallyExpired,
      keyStatus: 'unknown',
      kid: proof.kid,
      reasonCode: 'UNKNOWN_ISSUER',
      detail: `Issuer "${payload.issuer.organizationId}" is not registered in the verifier trust store.`,
    });
  }

  if (
    issuerEntry.tenantId !== payload.issuer.tenantId ||
    issuerEntry.legalEntityId !== payload.issuer.legalEntityId
  ) {
    return failLocal(evaluatedAt, payload, {
      integrityValid: true,
      locallyExpired,
      keyStatus: 'unknown',
      kid: proof.kid,
      reasonCode: 'ISSUER_ORGANIZATION_MISMATCH',
      detail:
        'Receipt tenantId/legalEntityId does not match the organization binding in the trust store.',
    });
  }

  // 4. Look up key strictly within THIS organization's key set (never fall back to another org's key).
  const keyEntry = issuerEntry.keys.find((k) => k.kid === proof.kid);
  if (!keyEntry) {
    const belongsToOtherOrg = trustStore.issuers.some(
      (other) =>
        other.organizationId !== issuerEntry.organizationId &&
        other.keys.some(
          (k) => k.kid === proof.kid || k.keyThumbprint === proof.keyThumbprint,
        ),
    );
    return failLocal(evaluatedAt, payload, {
      integrityValid: true,
      locallyExpired,
      keyStatus: 'unknown',
      kid: proof.kid,
      reasonCode: belongsToOtherOrg ? 'ISSUER_ORGANIZATION_MISMATCH' : 'UNKNOWN_KEY',
      detail: belongsToOtherOrg
        ? `Signing key "${proof.kid}" belongs to a different organization in the trust store.`
        : `Signing key "${proof.kid}" is not registered for issuer "${issuerEntry.organizationId}".`,
    });
  }

  // 5. Verify RFC 7638 JWK thumbprint against both trust store entry and receipt proof.
  const derivedThumbprint = computeEd25519JwkThumbprint(keyEntry.publicKeyJwk);
  if (
    !timingSafeEqualUtf8(derivedThumbprint, keyEntry.keyThumbprint) ||
    !timingSafeEqualUtf8(derivedThumbprint, proof.keyThumbprint)
  ) {
    return failLocal(evaluatedAt, payload, {
      integrityValid: true,
      locallyExpired,
      keyStatus: keyEntry.status,
      kid: keyEntry.kid,
      reasonCode: 'KEY_THUMBPRINT_MISMATCH',
      detail: 'Ed25519 public JWK thumbprint does not match proof.keyThumbprint or trust store metadata.',
    });
  }

  // 6. Enforce key lifecycle: revocation (fail-closed) and rotation window.
  if (keyEntry.status === 'revoked') {
    return failLocal(evaluatedAt, payload, {
      integrityValid: true,
      locallyExpired,
      keyStatus: 'revoked',
      kid: keyEntry.kid,
      reasonCode: 'KEY_REVOKED',
      detail: `Signing key "${keyEntry.kid}" was revoked at ${keyEntry.revokedAt ?? 'unknown'}${keyEntry.revocationReason ? ` (${keyEntry.revocationReason})` : ''}.`,
    });
  }

  const issuedAtMs = Date.parse(payload.issuedAt);
  const validFromMs = Date.parse(keyEntry.validFrom);
  if (issuedAtMs < validFromMs) {
    return failLocal(evaluatedAt, payload, {
      integrityValid: true,
      locallyExpired,
      keyStatus: keyEntry.status,
      kid: keyEntry.kid,
      reasonCode: 'KEY_NOT_YET_VALID',
      detail: `Receipt issuedAt (${payload.issuedAt}) precedes key validFrom (${keyEntry.validFrom}).`,
    });
  }

  if (keyEntry.status === 'rotated_grace' && keyEntry.retiredAt) {
    if (issuedAtMs > Date.parse(keyEntry.retiredAt)) {
      return failLocal(evaluatedAt, payload, {
        integrityValid: true,
        locallyExpired,
        keyStatus: 'rotated_grace',
        kid: keyEntry.kid,
        reasonCode: 'KEY_RETIRED_BEFORE_ISSUANCE',
        detail: `Receipt issuedAt (${payload.issuedAt}) is after rotated key retiredAt (${keyEntry.retiredAt}).`,
      });
    }
  }

  // 7. Cryptographic Ed25519 verification over RFC 7515 signing input.
  let signatureOk = false;
  try {
    const publicKey = crypto.createPublicKey({
      key: keyEntry.publicKeyJwk,
      format: 'jwk',
    });
    const signingInput = Buffer.from(
      `${proof.protected}.${toBase64Url(canonicalPayload)}`,
      'utf8',
    );
    const sigBytes = Buffer.from(proof.signature, 'base64url');
    signatureOk = crypto.verify(null, signingInput, publicKey, sigBytes);
  } catch {
    signatureOk = false;
  }

  if (!signatureOk) {
    return failLocal(evaluatedAt, payload, {
      integrityValid: true,
      locallyExpired,
      keyStatus: keyEntry.status,
      kid: keyEntry.kid,
      reasonCode: 'SIGNATURE_INVALID',
      detail: 'Ed25519 JWS signature verification failed.',
    });
  }

  return makeReport({
    evaluatedAt,
    payload,
    localVerification: {
      integrityValid: true,
      provenanceValid: true,
      locallyExpired,
      keyStatus: keyEntry.status,
      kid: keyEntry.kid,
      reasonCode: 'OK',
      detail: locallyExpired
        ? 'Integridad y firma Ed25519 válidas, pero la revisión ya venció localmente o no es clean.'
        : 'Integridad y firma Ed25519 válidas contra emisor de confianza (vigencia actual pendiente de consulta autenticada).',
    },
  });
}

export type CurrencyLookupOutcome =
  | { kind: 'response'; response: unknown }
  | { kind: 'unreachable'; error: string };

/**
 * Combines a local offline verification report with the result of an authenticated live
 * currency/supersession lookup. Fail-closed on network/auth errors or mismatched responses.
 */
export function applyReceiptCurrencyLookup(
  offlineReport: ReceiptVerificationReport,
  outcome: CurrencyLookupOutcome,
): ReceiptVerificationReport {
  if (outcome.kind === 'unreachable') {
    const currency: ReceiptVerificationReport['currencyVerification'] = {
      mode: 'online_unreachable',
      status: 'unknown',
      reasonCode: 'CURRENCY_LOOKUP_UNAVAILABLE',
      checkedAt: null,
      currentValidUntil: null,
      supersededByAssessmentId: null,
      supersededAt: null,
      decisionStatus: null,
      detail: outcome.error,
    };
    return {
      ...offlineReport,
      currencyVerification: currency,
      authorization: deriveReceiptAuthorization(offlineReport.localVerification, currency),
    };
  }

  const parsed = ReceiptCurrencyResponseSchema.safeParse(outcome.response);
  if (!parsed.success) {
    const currency: ReceiptVerificationReport['currencyVerification'] = {
      mode: 'online_unreachable',
      status: 'unknown',
      reasonCode: 'CURRENCY_RESPONSE_INVALID',
      checkedAt: null,
      currentValidUntil: null,
      supersededByAssessmentId: null,
      supersededAt: null,
      decisionStatus: null,
      detail: `Currency endpoint returned invalid payload: ${parsed.error.issues[0]?.message ?? 'schema error'}`,
    };
    return {
      ...offlineReport,
      currencyVerification: currency,
      authorization: deriveReceiptAuthorization(offlineReport.localVerification, currency),
    };
  }

  const res: ReceiptCurrencyResponse = parsed.data;
  if (
    res.organizationId !== offlineReport.organizationId ||
    res.obligationId !== offlineReport.obligationId ||
    res.assessmentId !== offlineReport.assessmentId ||
    res.controlKey !== offlineReport.controlKey
  ) {
    const currency: ReceiptVerificationReport['currencyVerification'] = {
      mode: 'online_unreachable',
      status: 'unknown',
      reasonCode: 'CURRENCY_RESPONSE_MISMATCH',
      checkedAt: res.checkedAt,
      currentValidUntil: null,
      supersededByAssessmentId: null,
      supersededAt: null,
      decisionStatus: null,
      detail:
        'Currency response identifiers do not match the verified receipt (organizationId/obligationId/assessmentId/controlKey mismatch).',
    };
    return {
      ...offlineReport,
      currencyVerification: currency,
      authorization: deriveReceiptAuthorization(offlineReport.localVerification, currency),
    };
  }

  const currency: ReceiptVerificationReport['currencyVerification'] = {
    mode: 'online_confirmed',
    status: res.status,
    reasonCode: res.reasonCode,
    checkedAt: res.checkedAt,
    currentValidUntil: res.currentValidUntil,
    supersededByAssessmentId: res.supersededByAssessmentId,
    supersededAt: res.supersededAt,
    decisionStatus: res.decisionStatus,
    detail:
      res.status === 'current'
        ? 'Vigencia confirmada en línea por el emisor; el comprobante no autoriza pagos ni da acceso a archivos fuente.'
        : `El emisor reportó estado "${res.status}" (${res.reasonCode}).`,
  };

  return {
    ...offlineReport,
    currencyVerification: currency,
    authorization: deriveReceiptAuthorization(offlineReport.localVerification, currency),
  };
}
