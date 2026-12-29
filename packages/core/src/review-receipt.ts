import { z } from 'zod';
import { ControlResultSchema, DocumentTypeSchema } from './types.js';

export const REVIEW_RECEIPT_SCHEMA_VERSION = 'cotejo.review_receipt.v1' as const;
export const REVIEW_RECEIPT_JWS_TYP = 'cotejo.review_receipt.v1+jws' as const;
export const REVIEW_RECEIPT_JWS_ALG = 'EdDSA' as const;
export const ISSUER_TRUST_STORE_SCHEMA_VERSION = 'cotejo.issuer_trust_store.v1' as const;
export const REVIEW_RECEIPT_STATUS_SCHEMA_VERSION = 'cotejo.review_receipt_status.v1' as const;
export const REVIEW_RECEIPT_PURPOSE = 'verification_only' as const;

export const ReceiptAudienceSchema = z.enum([
  'external_counterparty',
  'auditor',
  'internal_bpo',
]);
export type ReceiptAudience = z.infer<typeof ReceiptAudienceSchema>;

const HexSha256Schema = z.string().regex(/^[0-9a-f]{64}$/, 'Expected 64-char lowercase hex SHA-256');
const HexFingerprint16Schema = z
  .string()
  .regex(/^[0-9a-f]{16}$/, 'Expected 16-char lowercase hex key fingerprint');
const Base64UrlSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]+$/, 'Expected unpadded base64url string');
const IsoUtcTimestampSchema = z
  .string()
  .datetime({ offset: true })
  .refine((v) => v.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(v), 'Expected ISO-8601 timestamp');
const OrganizationIdSchema = z
  .string()
  .min(4)
  .max(200)
  .regex(
    /^[a-z0-9][a-z0-9:._-]{3,199}$/i,
    'Expected canonical organization identifier (e.g. urn:cotejo:org:<tenant>:<entity>)',
  );
const KeyIdSchema = z
  .string()
  .min(2)
  .max(128)
  .regex(/^[a-zA-Z0-9._:-]+$/, 'Expected key identifier (kid)');

/**
 * Single source of truth for the canonical input hashed by `subject.documentRefHash`
 * across both `@cotejo/db` (issuer) and `@cotejo/adapters` (verifier).
 * Matches `@cotejo/adapters`'s `normalizeRut` (strip non-[0-9kK], uppercase, strip leading zeros)
 * and `canonicalizeFolio` (trim, strip leading zeros preserving '0').
 */
export function buildDocumentRefCanonicalInput(input: {
  issuerRut: string;
  documentType: z.infer<typeof DocumentTypeSchema>;
  folio: string;
  amountClp: number;
  issuedAt: Date | string;
}): string {
  const cleanedRut = input.issuerRut.replace(/[^0-9kK]/g, '').toUpperCase();
  if (cleanedRut.length < 2) {
    throw new Error(`Invalid Chilean RUT: "${input.issuerRut}"`);
  }
  const rutBody = cleanedRut.slice(0, -1).replace(/^0+/, '') || '0';
  const rutDv = cleanedRut.slice(-1);
  const normalizedRut = `${rutBody}-${rutDv}`;

  const trimmedFolio = input.folio.trim();
  const strippedFolio = trimmedFolio.replace(/^0+/, '');
  const canonicalFolio = trimmedFolio.length === 0 ? '' : strippedFolio.length > 0 ? strippedFolio : '0';

  const issuedIsoDay =
    typeof input.issuedAt === 'string'
      ? input.issuedAt.slice(0, 10)
      : input.issuedAt.toISOString().slice(0, 10);

  return `cotejo:doc-ref:v1|${normalizedRut}|${input.documentType}|${canonicalFolio}|${input.amountClp}|${issuedIsoDay}`;
}

/**
 * Canonical organization identifier bound into both the receipt payload (`issuer.organizationId`),
 * the JWS protected header (`iss`), and every entry in the verifier's trust store.
 * Prevents cross-organization key confusion even when two orgs share one trust store.
 */
export function buildCanonicalOrganizationId(tenantId: string, legalEntityId: string): string {
  return `urn:cotejo:org:${tenantId.toLowerCase()}:${legalEntityId.toLowerCase()}`;
}

export const ReceiptIssuerSchema = z
  .object({
    organizationId: OrganizationIdSchema,
    tenantId: z.string().uuid(),
    legalEntityId: z.string().uuid(),
    issuerLabel: z.string().min(1).max(160),
    statusEndpoint: z
      .string()
      .url()
      .refine((u) => u.startsWith('https://') || u.startsWith('http://'), {
        message: 'statusEndpoint must be an http(s) URL',
      })
      .nullable()
      .optional(),
  })
  .strict();
export type ReceiptIssuer = z.infer<typeof ReceiptIssuerSchema>;

export const ReceiptSubjectSchema = z
  .object({
    obligationId: z.string().uuid(),
    /** SHA-256 of canonical `(issuerRut|documentType|folio|amountClp|issuedAt)` for zero-leak matching. */
    documentRefHash: HexSha256Schema,
    documentType: DocumentTypeSchema,
    /** Optional audience-gated fields (forbidden for `external_counterparty`). */
    folio: z.string().min(1).max(64).optional(),
    issuerRut: z.string().min(3).max(20).optional(),
    amountClp: z.number().int().nonnegative().optional(),
    issuedAt: IsoUtcTimestampSchema.optional(),
  })
  .strict();
export type ReceiptSubject = z.infer<typeof ReceiptSubjectSchema>;

export const ReceiptEvidencePointerSchema = z
  .object({
    /** Null for snapshot-only coverage links (e.g. clean RPETC snapshots with zero cession rows). */
    evidenceId: z.string().uuid().nullable(),
    kind: z.string().min(1).max(100),
    source: z.enum(['sii_rcv', 'sii_rpetc', 'bank_feed', 'derived']),
    sourceSnapshotId: z.string().uuid(),
    payloadSha256: HexSha256Schema.nullable(),
    effectiveAt: IsoUtcTimestampSchema,
    recordedAt: IsoUtcTimestampSchema,
    validUntil: IsoUtcTimestampSchema.nullable(),
  })
  .strict();
export type ReceiptEvidencePointer = z.infer<typeof ReceiptEvidencePointerSchema>;

export const ReceiptDecisionProjectionSchema = z
  .object({
    decisionId: z.string().uuid(),
    action: z.enum([
      'approve_for_payment',
      'hold_payment',
      'redirect_to_cessionaire',
      'mark_duplicate',
      'escalate',
    ]),
    status: z.enum(['active', 'superseded_by_recheck', 'revoked', 'overridden']),
    recordedAt: IsoUtcTimestampSchema,
    /** Optional actor identity — forbidden for `external_counterparty`. */
    actorId: z.string().min(1).max(320).optional(),
  })
  .strict();
export type ReceiptDecisionProjection = z.infer<typeof ReceiptDecisionProjectionSchema>;

export const ReceiptSupersedesSchema = z
  .object({
    previousAssessmentId: z.string().uuid().nullable(),
    previousDecisionId: z.string().uuid().nullable(),
    previousReceiptId: z.string().uuid().nullable(),
    reason: z.string().min(1).max(300).nullable(),
  })
  .strict();
export type ReceiptSupersedes = z.infer<typeof ReceiptSupersedesSchema>;

export const ReceiptAuditBundleLinkSchema = z
  .object({
    schemaVersion: z.literal('cotejo.audit_bundle.v1'),
    asOfRecordedAt: IsoUtcTimestampSchema,
    /**
     * Reproducible SHA-256 of canonical `cotejo.audit_bundle.v1` content excluding
     * export-time `exportedAt`, so any later download at `asOfRecordedAt` matches identically.
     */
    contentSha256: HexSha256Schema,
    keyFingerprint: HexFingerprint16Schema,
  })
  .strict();
export type ReceiptAuditBundleLink = z.infer<typeof ReceiptAuditBundleLinkSchema>;

export const ReviewReceiptPayloadSchema = z
  .object({
    schemaVersion: z.literal(REVIEW_RECEIPT_SCHEMA_VERSION),
    receiptId: z.string().uuid(),
    issuedAt: IsoUtcTimestampSchema,
    audience: ReceiptAudienceSchema,
    /** Explicit non-authorization invariant: receipts never authorize payments or source-file access. */
    purpose: z.literal(REVIEW_RECEIPT_PURPOSE),
    issuer: ReceiptIssuerSchema,
    subject: ReceiptSubjectSchema,
    review: z
      .object({
        assessmentId: z.string().uuid(),
        controlKey: z.string().min(1).max(120),
        ruleVersion: z.string().min(1).max(120).nullable(),
        result: ControlResultSchema,
        reasonCode: z.string().min(1).max(120),
        asOfRecordedAt: IsoUtcTimestampSchema,
        validUntil: IsoUtcTimestampSchema.nullable(),
        evidence: z.array(ReceiptEvidencePointerSchema),
        decision: ReceiptDecisionProjectionSchema.nullable(),
        supersedes: ReceiptSupersedesSchema.nullable(),
        auditBundleRef: ReceiptAuditBundleLinkSchema.optional(),
      })
      .strict(),
  })
  .strict()
  .superRefine((val, ctx) => {
    // Hard Invariant #1: clean MUST have explicit validUntil; non-clean MUST have validUntil = null.
    if (val.review.result === 'clean' && val.review.validUntil === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['review', 'validUntil'],
        message: 'A clean review receipt MUST specify a non-null validUntil timestamp',
      });
    }
    if (val.review.result !== 'clean' && val.review.validUntil !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['review', 'validUntil'],
        message: 'A non-clean review receipt MUST NOT specify a non-null validUntil timestamp',
      });
    }

    // Audience disclosure guard: external counterparties receive minimal projection only.
    if (val.audience === 'external_counterparty') {
      const forbiddenSubjectFields = ['folio', 'issuerRut', 'amountClp', 'issuedAt'] as const;
      for (const field of forbiddenSubjectFields) {
        if (val.subject[field] !== undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['subject', field],
            message: `Field subject.${field} is forbidden for audience external_counterparty`,
          });
        }
      }
      if (val.review.decision?.actorId !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['review', 'decision', 'actorId'],
          message: 'Field review.decision.actorId is forbidden for audience external_counterparty',
        });
      }
    }

    // Canonical organizationId must stay bound to tenantId and legalEntityId if using Cotejo URN scheme.
    if (val.issuer.organizationId.startsWith('urn:cotejo:org:')) {
      const expectedOrgId = buildCanonicalOrganizationId(
        val.issuer.tenantId,
        val.issuer.legalEntityId,
      );
      if (val.issuer.organizationId !== expectedOrgId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['issuer', 'organizationId'],
          message: 'issuer.organizationId does not match issuer.tenantId and issuer.legalEntityId',
        });
      }
    }
  });
export type ReviewReceiptPayload = z.infer<typeof ReviewReceiptPayloadSchema>;

/**
 * RFC 8037 Ed25519 Public JWK (strictly public key material only: kty, crv, x; NEVER private `d`).
 */
export const Ed25519PublicJwkSchema = z
  .object({
    kty: z.literal('OKP'),
    crv: z.literal('Ed25519'),
    x: Base64UrlSchema.refine((v) => v.length === 43, 'Ed25519 public key x must be 32 bytes (43 base64url chars)'),
  })
  .strict();
export type Ed25519PublicJwk = z.infer<typeof Ed25519PublicJwkSchema>;

export const ReviewReceiptProtectedHeaderSchema = z
  .object({
    alg: z.literal(REVIEW_RECEIPT_JWS_ALG),
    typ: z.literal(REVIEW_RECEIPT_JWS_TYP),
    kid: KeyIdSchema,
    iss: OrganizationIdSchema,
  })
  .strict();
export type ReviewReceiptProtectedHeader = z.infer<typeof ReviewReceiptProtectedHeaderSchema>;

export const ReviewReceiptSignatureSchema = z
  .object({
    algorithm: z.literal(REVIEW_RECEIPT_JWS_ALG),
    kid: KeyIdSchema,
    /** RFC 7638 JWK SHA-256 thumbprint (base64url) of the Ed25519 public key. */
    keyThumbprint: Base64UrlSchema.refine((v) => v.length === 43, 'Expected 32-byte base64url JWK thumbprint'),
    payloadSha256: HexSha256Schema,
    /** Standard RFC 7515 base64url-encoded protected JWS header JSON (`{ alg, typ, kid, iss }`). */
    protected: Base64UrlSchema,
    /** Standard RFC 7515 / RFC 8037 base64url-encoded 64-byte Ed25519 signature over `<protected>.<base64url(canonicalPayload)>`. */
    signature: Base64UrlSchema.refine((v) => v.length === 86, 'Ed25519 JWS signature must be 64 bytes (86 base64url chars)'),
  })
  .strict();
export type ReviewReceiptSignature = z.infer<typeof ReviewReceiptSignatureSchema>;

export const SignedReviewReceiptSchema = z
  .object({
    payload: ReviewReceiptPayloadSchema,
    proof: ReviewReceiptSignatureSchema,
  })
  .strict();
export type SignedReviewReceipt = z.infer<typeof SignedReviewReceiptSchema>;

export const TrustedKeyStatusSchema = z.enum(['active', 'rotated_grace', 'revoked']);
export type TrustedKeyStatus = z.infer<typeof TrustedKeyStatusSchema>;

export const TrustedIssuerKeySchema = z
  .object({
    kid: KeyIdSchema,
    status: TrustedKeyStatusSchema,
    publicKeyJwk: Ed25519PublicJwkSchema,
    /** RFC 7638 JWK SHA-256 thumbprint; verified against publicKeyJwk before trusting. */
    keyThumbprint: Base64UrlSchema.refine((v) => v.length === 43, 'Expected 32-byte base64url JWK thumbprint'),
    validFrom: IsoUtcTimestampSchema,
    /** Required when status === 'rotated_grace': receipts issued AFTER retiredAt are rejected. */
    retiredAt: IsoUtcTimestampSchema.nullable().optional(),
    /** Required when status === 'revoked': revoked keys are always rejected fail-closed. */
    revokedAt: IsoUtcTimestampSchema.nullable().optional(),
    revocationReason: z.string().min(1).max(200).nullable().optional(),
  })
  .strict()
  .superRefine((key, ctx) => {
    if (key.status === 'rotated_grace' && !key.retiredAt) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['retiredAt'],
        message: 'rotated_grace key must declare retiredAt',
      });
    }
    if (key.status === 'revoked' && !key.revokedAt) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['revokedAt'],
        message: 'revoked key must declare revokedAt',
      });
    }
  });
export type TrustedIssuerKey = z.infer<typeof TrustedIssuerKeySchema>;

export const TrustedIssuerEntrySchema = z
  .object({
    organizationId: OrganizationIdSchema,
    tenantId: z.string().uuid(),
    legalEntityId: z.string().uuid(),
    issuerLabel: z.string().min(1).max(160),
    keys: z.array(TrustedIssuerKeySchema).min(1),
  })
  .strict();
export type TrustedIssuerEntry = z.infer<typeof TrustedIssuerEntrySchema>;

export const TrustedIssuerRegistrySchema = z
  .object({
    schemaVersion: z.literal(ISSUER_TRUST_STORE_SCHEMA_VERSION),
    updatedAt: IsoUtcTimestampSchema,
    issuers: z.array(TrustedIssuerEntrySchema),
  })
  .strict();
export type TrustedIssuerRegistry = z.infer<typeof TrustedIssuerRegistrySchema>;

export const ReceiptCurrencyStatusSchema = z.enum([
  'current',
  'expired',
  'superseded',
  'revoked',
  'not_found',
  'unknown',
]);
export type ReceiptCurrencyStatus = z.infer<typeof ReceiptCurrencyStatusSchema>;

export const ReceiptCurrencyResponseSchema = z
  .object({
    schemaVersion: z.literal(REVIEW_RECEIPT_STATUS_SCHEMA_VERSION),
    checkedAt: IsoUtcTimestampSchema,
    organizationId: OrganizationIdSchema,
    obligationId: z.string().uuid(),
    assessmentId: z.string().uuid(),
    controlKey: z.string().min(1).max(120),
    status: ReceiptCurrencyStatusSchema,
    reasonCode: z.string().min(1).max(120),
    keyStatus: z.enum(['active', 'rotated_grace', 'revoked', 'unknown']),
    currentValidUntil: IsoUtcTimestampSchema.nullable(),
    supersededByAssessmentId: z.string().uuid().nullable(),
    supersededAt: IsoUtcTimestampSchema.nullable(),
    decisionStatus: z
      .enum(['active', 'superseded_by_recheck', 'revoked', 'overridden'])
      .nullable(),
    mayAuthorizePayment: z.literal(false),
    grantsSourceFileAccess: z.literal(false),
  })
  .strict();
export type ReceiptCurrencyResponse = z.infer<typeof ReceiptCurrencyResponseSchema>;

export interface AudienceDisclosureRule {
  readonly audience: ReceiptAudience;
  readonly description: string;
  readonly includedSubjectFields: readonly string[];
  readonly omittedSubjectFields: readonly string[];
  readonly includesDecisionActorId: boolean;
  readonly includesRawSourceFiles: false;
  readonly authorizesPayments: false;
}

export const RECEIPT_AUDIENCE_DISCLOSURE_POLICY: Readonly<
  Record<ReceiptAudience, AudienceDisclosureRule>
> = Object.freeze({
  external_counterparty: Object.freeze({
    audience: 'external_counterparty',
    description:
      'Proyección mínima para terceros autorizados (factoring, proveedor, contraparte): sin RUT, folio, monto ni correo del aprobador; coincidencia verificable por documentRefHash.',
    includedSubjectFields: ['obligationId', 'documentRefHash', 'documentType'],
    omittedSubjectFields: ['folio', 'issuerRut', 'amountClp', 'issuedAt'],
    includesDecisionActorId: false,
    includesRawSourceFiles: false,
    authorizesPayments: false,
  }),
  auditor: Object.freeze({
    audience: 'auditor',
    description:
      'Proyección para auditoría externa o revisión contable: admite identificación tributaria acotada y vínculo al paquete HMAC interno, nunca cartolas crudas ni archivos originales.',
    includedSubjectFields: [
      'obligationId',
      'documentRefHash',
      'documentType',
      'folio',
      'issuerRut',
      'amountClp',
      'issuedAt',
    ],
    omittedSubjectFields: [],
    includesDecisionActorId: true,
    includesRawSourceFiles: false,
    authorizesPayments: false,
  }),
  internal_bpo: Object.freeze({
    audience: 'internal_bpo',
    description:
      'Proyección operativa interna entre áreas o instalaciones propias del grupo/BPO: incluye metadatos completos de revisión y referencia al paquete HMAC interno, sin archivos crudos ni autorización de pago.',
    includedSubjectFields: [
      'obligationId',
      'documentRefHash',
      'documentType',
      'folio',
      'issuerRut',
      'amountClp',
      'issuedAt',
    ],
    omittedSubjectFields: [],
    includesDecisionActorId: true,
    includesRawSourceFiles: false,
    authorizesPayments: false,
  }),
});

export type LocalVerificationReasonCode =
  | 'OK'
  | 'INVALID_SCHEMA'
  | 'PAYLOAD_HASH_MISMATCH'
  | 'PROTECTED_HEADER_MISMATCH'
  | 'UNKNOWN_ISSUER'
  | 'ISSUER_ORGANIZATION_MISMATCH'
  | 'UNKNOWN_KEY'
  | 'KEY_THUMBPRINT_MISMATCH'
  | 'KEY_REVOKED'
  | 'KEY_NOT_YET_VALID'
  | 'KEY_RETIRED_BEFORE_ISSUANCE'
  | 'SIGNATURE_INVALID';

export interface ReceiptVerificationReport {
  schemaVersion: typeof REVIEW_RECEIPT_SCHEMA_VERSION;
  evaluatedAt: string;
  receiptId: string | null;
  organizationId: string | null;
  audience: ReceiptAudience | null;
  obligationId: string | null;
  assessmentId: string | null;
  controlKey: string | null;
  result: string | null;
  asOfRecordedAt: string | null;
  validUntil: string | null;
  localVerification: {
    integrityValid: boolean;
    provenanceValid: boolean;
    locallyExpired: boolean;
    keyStatus: 'active' | 'rotated_grace' | 'revoked' | 'unknown';
    kid: string | null;
    reasonCode: LocalVerificationReasonCode;
    detail: string;
  };
  currencyVerification: {
    mode: 'offline_unconfirmed' | 'online_confirmed' | 'online_unreachable';
    status: ReceiptCurrencyStatus;
    reasonCode: string;
    checkedAt: string | null;
    currentValidUntil: string | null;
    supersededByAssessmentId: string | null;
    supersededAt: string | null;
    decisionStatus: 'active' | 'superseded_by_recheck' | 'revoked' | 'overridden' | null;
    detail: string;
  };
  authorization: {
    /** ALWAYS false: presenting a receipt never authorizes a payment. */
    mayAuthorizePayment: false;
    /** ALWAYS false: presenting a receipt never grants access to raw source files or bank statements. */
    grantsSourceFileAccess: false;
    /** True ONLY when local integrity/provenance passed, not expired, AND online currency confirmed 'current'. */
    mayUseAsCurrentEvidence: boolean;
    blockedReason: string | null;
  };
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Deterministic canonical JSON serialization (lexicographical UTF-16 code-unit key order,
 * zero insignificant whitespace). Byte-identical with `@cotejo/db`'s `canonicalizeJson`.
 */
export function canonicalizeReceiptJson(value: unknown): string {
  if (value === null) return 'null';
  const t = typeof value;
  if (t === 'boolean' || t === 'string') return JSON.stringify(value);
  if (t === 'number') return Number.isFinite(value as number) ? JSON.stringify(value) : 'null';
  if (t === 'undefined' || t === 'function' || t === 'symbol') return 'null';
  if (t === 'bigint') return JSON.stringify((value as bigint).toString());
  if (
    typeof value === 'object' &&
    value !== null &&
    'toJSON' in value &&
    typeof (value as { toJSON?: unknown }).toJSON === 'function'
  ) {
    return canonicalizeReceiptJson((value as { toJSON: () => unknown }).toJSON());
  }
  if (Array.isArray(value)) {
    const items = value.map((item) =>
      item === undefined || typeof item === 'function' || typeof item === 'symbol'
        ? 'null'
        : canonicalizeReceiptJson(item),
    );
    return `[${items.join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort(compareCodeUnits);
  const parts: string[] = [];
  for (const key of keys) {
    const entry = record[key];
    if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') {
      continue;
    }
    parts.push(`${JSON.stringify(key)}:${canonicalizeReceiptJson(entry)}`);
  }
  return `{${parts.join(',')}}`;
}

/**
 * Computes the strict authorization decision from separated local & currency verifications.
 * Fail-closed: any missing/offline/unreachable currency confirmation blocks use as current evidence,
 * and `mayAuthorizePayment` / `grantsSourceFileAccess` are unconditionally `false`.
 */
export function deriveReceiptAuthorization(
  local: ReceiptVerificationReport['localVerification'],
  currency: ReceiptVerificationReport['currencyVerification'],
): ReceiptVerificationReport['authorization'] {
  if (!local.integrityValid || !local.provenanceValid) {
    return {
      mayAuthorizePayment: false,
      grantsSourceFileAccess: false,
      mayUseAsCurrentEvidence: false,
      blockedReason: `LOCAL_VERIFICATION_FAILED:${local.reasonCode}`,
    };
  }
  if (local.locallyExpired) {
    return {
      mayAuthorizePayment: false,
      grantsSourceFileAccess: false,
      mayUseAsCurrentEvidence: false,
      blockedReason: 'RECEIPT_LOCALLY_EXPIRED',
    };
  }
  if (currency.mode !== 'online_confirmed') {
    return {
      mayAuthorizePayment: false,
      grantsSourceFileAccess: false,
      mayUseAsCurrentEvidence: false,
      blockedReason:
        currency.mode === 'online_unreachable'
          ? 'CURRENCY_LOOKUP_UNAVAILABLE'
          : 'CURRENCY_UNCONFIRMED_OFFLINE',
    };
  }
  if (currency.status !== 'current') {
    return {
      mayAuthorizePayment: false,
      grantsSourceFileAccess: false,
      mayUseAsCurrentEvidence: false,
      blockedReason: `RECEIPT_NOT_CURRENT:${currency.status.toUpperCase()}`,
    };
  }
  return {
    mayAuthorizePayment: false,
    grantsSourceFileAccess: false,
    mayUseAsCurrentEvidence: true,
    blockedReason: null,
  };
}
