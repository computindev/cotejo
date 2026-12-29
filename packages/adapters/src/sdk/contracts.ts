import crypto from 'node:crypto';
import {
  ControlResultSchema,
  DocumentTypeSchema,
  Ed25519PublicJwkSchema,
  SignedReviewReceiptSchema,
  TrustedIssuerRegistrySchema,
  evaluateCessionControl,
  type CessionEvidence,
  type Ed25519PublicJwk,
  type Obligation,
  type PriorDecision,
  type ReceiptVerificationReport,
  type SignedReviewReceipt,
  type SourceSnapshot,
  type TrustedIssuerRegistry,
} from '@cotejo/core';
import { z } from 'zod';
import { computeEd25519JwkThumbprint, verifyReviewReceiptOffline } from '../review-receipt-crypto.js';
import { parseIsoUtcMs } from '../shared/primitives.js';

export const OPEN_SDK_SCHEMA_VERSION = 'cotejo.open_erp_sdk.v1' as const;
export const OPEN_DRAFT_PROPOSAL_VERSION = 'cotejo.open_draft_proposal.v1' as const;
export const OPEN_OPERATOR_AUTH_VERSION = 'cotejo.operator_authorization.v1' as const;

/**
 * Hard SDK capability boundaries for external ERP and agent integrations.
 * Binding payment approvals, bank transfers, and bank account changes are strictly
 * excluded from the external SDK surface.
 */
export const OPEN_SDK_CAPABILITY_BOUNDARIES = Object.freeze({
  schemaVersion: OPEN_SDK_SCHEMA_VERSION,
  allowsReadControls: true as const,
  allowsDraftProposals: true as const,
  allowsReceiptVerification: true as const,
  allowsDeclarativeTemplates: true as const,
  allowsBindingDecisions: false as const,
  allowsTransfers: false as const,
  allowsBankAccountChanges: false as const,
  requiresThirdPartyCredentials: false as const,
});

export const SDK_ALLOWED_OPERATIONS = Object.freeze([
  'read_control',
  'propose_draft',
  'verify_receipt',
  'evaluate_template',
] as const);
export type SdkAllowedOperation = (typeof SDK_ALLOWED_OPERATIONS)[number];

export const SDK_FORBIDDEN_AGENT_OPERATIONS = Object.freeze([
  'binding_decision',
  'approve_for_payment',
  'execute_transfer',
  'initiate_payment',
  'change_bank_account',
  'modify_beneficiary',
  'export_payment_batch',
  'override_human_sign_off',
] as const);
export type SdkForbiddenAgentOperation = (typeof SDK_FORBIDDEN_AGENT_OPERATIONS)[number];

const UuidSchema = z.string().uuid();
const IsoUtcSchema = z.string().datetime({ offset: true });
const OpaqueIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._:@-]{2,95}$/, 'Expected lowercase opaque identifier');
const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/, 'Expected 64-char lowercase SHA-256 hex');
const Base64Url43Schema = z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'Expected 43-char base64url thumbprint');
const Ed25519SigSchema = z.string().regex(/^[A-Za-z0-9_-]{86}$/, 'Expected 86-char base64url Ed25519 signature');
const ChileanRutSchema = z.string().regex(/^[0-9]{1,9}-[0-9K]$/, 'Expected normalized Chilean RUT');

export const SdkOperationGuardResultSchema = z
  .object({
    allowed: z.boolean(),
    operation: z.string(),
    code: z.enum([
      'OPERATION_ALLOWED',
      'SDK_BINDING_ACTION_FORBIDDEN',
      'SDK_UNKNOWN_OPERATION',
    ]),
    reason: z.string().min(1),
  })
  .strict();
export type SdkOperationGuardResult = z.infer<typeof SdkOperationGuardResultSchema>;

/**
 * Runtime fail-closed guard ensuring binding decisions, transfers, and bank account changes
 * can never be dispatched through the open agent/ERP SDK.
 */
export function assertSdkOperationAllowed(operation: string): SdkOperationGuardResult {
  const normalized = operation.trim().toLowerCase();
  if ((SDK_ALLOWED_OPERATIONS as readonly string[]).includes(normalized)) {
    return {
      allowed: true,
      operation: normalized,
      code: 'OPERATION_ALLOWED',
      reason: 'Operation is within the read-only, draft-proposal, receipt-verification, or declarative-template SDK boundary.',
    };
  }
  if ((SDK_FORBIDDEN_AGENT_OPERATIONS as readonly string[]).includes(normalized)) {
    return {
      allowed: false,
      operation: normalized,
      code: 'SDK_BINDING_ACTION_FORBIDDEN',
      reason: 'Binding decisions, bank transfers, and bank account changes are strictly excluded from the agent/ERP SDK.',
    };
  }
  return {
    allowed: false,
    operation: normalized,
    code: 'SDK_UNKNOWN_OPERATION',
    reason: 'Unknown SDK operation rejected fail-closed.',
  };
}

// ---------------------------------------------------------------------------
// 1. Operator Authorization Contract (Ed25519 Authority-Signed & Trusted Registry)
// ---------------------------------------------------------------------------

export const OperatorAuthorizationScopeSchema = z.enum([
  'sdk:read_control',
  'sdk:propose_draft',
  'sdk:verify_receipt',
  'sdk:evaluate_template',
]);
export type OperatorAuthorizationScope = z.infer<typeof OperatorAuthorizationScopeSchema>;

export const TrustedOperatorAuthoritySchema = z
  .object({
    authorityId: OpaqueIdSchema,
    tenantId: UuidSchema,
    legalEntityId: UuidSchema,
    publicKeyJwk: Ed25519PublicJwkSchema,
    keyThumbprint: Base64Url43Schema,
    status: z.enum(['active', 'revoked']),
  })
  .strict();
export type TrustedOperatorAuthority = z.infer<typeof TrustedOperatorAuthoritySchema>;

export const OperatorAuthorityRegistrySchema = z
  .object({
    schemaVersion: z.literal('cotejo.operator_authority_registry.v1'),
    authorities: z.array(TrustedOperatorAuthoritySchema).min(1),
    revokedAuthorizationIds: z.array(UuidSchema).optional(),
  })
  .strict()
  .refine(
    (r) => new Set(r.authorities.map((a) => a.authorityId)).size === r.authorities.length,
    { message: 'Trusted operator authority IDs must be unique', path: ['authorities'] },
  );
export type OperatorAuthorityRegistry = z.infer<typeof OperatorAuthorityRegistrySchema>;

export interface GeneratedOperatorAuthorityKeyPair {
  readonly authorityId: string;
  readonly publicKeyJwk: Ed25519PublicJwk;
  readonly keyThumbprint: string;
  readonly privateKeyPem: string;
}

export function generateOperatorAuthorityKeyPair(authorityId: string): GeneratedOperatorAuthorityKeyPair {
  const parsedId = OpaqueIdSchema.parse(authorityId);
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const rawJwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
  const publicKeyJwk = Ed25519PublicJwkSchema.parse({
    kty: rawJwk['kty'],
    crv: rawJwk['crv'],
    x: rawJwk['x'],
  });
  const keyThumbprint = computeEd25519JwkThumbprint(publicKeyJwk);
  const privateKeyPem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  return { authorityId: parsedId, publicKeyJwk, keyThumbprint, privateKeyPem };
}

export const OperatorAuthorizationTokenSchema = z
  .object({
    schemaVersion: z.literal(OPEN_OPERATOR_AUTH_VERSION),
    authorizationId: UuidSchema,
    authorityId: OpaqueIdSchema,
    keyThumbprint: Base64Url43Schema,
    operatorId: OpaqueIdSchema,
    integratorId: OpaqueIdSchema,
    tenantId: UuidSchema,
    legalEntityId: UuidSchema,
    grantedByActorId: OpaqueIdSchema,
    scopes: z.array(OperatorAuthorizationScopeSchema).min(1),
    issuedAt: IsoUtcSchema,
    expiresAt: IsoUtcSchema,
    signature: Ed25519SigSchema,
  })
  .strict()
  .refine(
    (a) => Date.parse(a.expiresAt) > Date.parse(a.issuedAt),
    { message: 'expiresAt must be strictly after issuedAt', path: ['expiresAt'] },
  );
export type OperatorAuthorizationToken = z.infer<typeof OperatorAuthorizationTokenSchema>;

export function serializeCanonicalOperatorAuthorizationInput(input: {
  readonly authorizationId: string;
  readonly authorityId: string;
  readonly keyThumbprint: string;
  readonly operatorId: string;
  readonly integratorId: string;
  readonly tenantId: string;
  readonly legalEntityId: string;
  readonly grantedByActorId: string;
  readonly scopes: readonly OperatorAuthorizationScope[];
  readonly issuedAt: string;
  readonly expiresAt: string;
}): string {
  return [
    OPEN_OPERATOR_AUTH_VERSION,
    input.authorizationId,
    input.authorityId,
    input.keyThumbprint,
    input.operatorId,
    input.integratorId,
    input.tenantId,
    input.legalEntityId,
    input.grantedByActorId,
    [...new Set(input.scopes)].sort().join(','),
    input.issuedAt,
    input.expiresAt,
  ].join('|');
}

export function createOperatorAuthorizationToken(input: {
  readonly authorizationId: string;
  readonly authorityId: string;
  readonly authorityPrivateKeyPem: string;
  readonly operatorId: string;
  readonly integratorId: string;
  readonly tenantId: string;
  readonly legalEntityId: string;
  readonly grantedByActorId: string;
  readonly scopes: readonly OperatorAuthorizationScope[];
  readonly issuedAt: string;
  readonly expiresAt: string;
}): OperatorAuthorizationToken {
  const privKey = crypto.createPrivateKey(input.authorityPrivateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('INVALID_AUTHORITY_KEY_TYPE: expected ed25519 private key');
  }
  const pubKey = crypto.createPublicKey(privKey);
  const rawJwk = pubKey.export({ format: 'jwk' }) as Record<string, unknown>;
  const keyThumbprint = computeEd25519JwkThumbprint(
    Ed25519PublicJwkSchema.parse({
      kty: rawJwk['kty'],
      crv: rawJwk['crv'],
      x: rawJwk['x'],
    }),
  );
  const uniqueSortedScopes = [...new Set(input.scopes)].sort() as OperatorAuthorizationScope[];
  const signingInput = serializeCanonicalOperatorAuthorizationInput({
    authorizationId: input.authorizationId,
    authorityId: input.authorityId,
    keyThumbprint,
    operatorId: input.operatorId,
    integratorId: input.integratorId,
    tenantId: input.tenantId,
    legalEntityId: input.legalEntityId,
    grantedByActorId: input.grantedByActorId,
    scopes: uniqueSortedScopes,
    issuedAt: input.issuedAt,
    expiresAt: input.expiresAt,
  });
  const signature = crypto
    .sign(null, Buffer.from(signingInput, 'utf8'), privKey)
    .toString('base64url');

  return OperatorAuthorizationTokenSchema.parse({
    schemaVersion: OPEN_OPERATOR_AUTH_VERSION,
    authorizationId: input.authorizationId,
    authorityId: input.authorityId,
    keyThumbprint,
    operatorId: input.operatorId,
    integratorId: input.integratorId,
    tenantId: input.tenantId,
    legalEntityId: input.legalEntityId,
    grantedByActorId: input.grantedByActorId,
    scopes: uniqueSortedScopes,
    issuedAt: input.issuedAt,
    expiresAt: input.expiresAt,
    signature,
  });
}

export type OperatorAuthorizationCheckCode =
  | 'AUTHORIZED'
  | 'INVALID_AUTHORIZATION'
  | 'UNTRUSTED_AUTHORITY'
  | 'AUTHORITY_REVOKED'
  | 'AUTHORITY_KEY_MISMATCH'
  | 'INVALID_AUTHORIZATION_SIGNATURE'
  | 'AUTHORIZATION_REVOKED'
  | 'DESTINATION_REAUTHORIZATION_REQUIRED'
  | 'INTEGRATOR_MISMATCH'
  | 'CROSS_ENTITY_ISOLATION_VIOLATION'
  | 'SCOPE_NOT_GRANTED'
  | 'AUTHORIZATION_NOT_YET_VALID'
  | 'AUTHORIZATION_EXPIRED';

export function verifyOperatorAuthorization(input: {
  readonly token: unknown;
  readonly trustedAuthorities: OperatorAuthorityRegistry;
  readonly expectedOperatorId: string;
  readonly expectedIntegratorId: string;
  readonly expectedTenantId: string;
  readonly expectedLegalEntityId: string;
  readonly requiredScope: OperatorAuthorizationScope;
  readonly evaluatedAt: string;
}):
  | { readonly ok: true; readonly token: OperatorAuthorizationToken }
  | { readonly ok: false; readonly code: OperatorAuthorizationCheckCode; readonly message: string } {
  const parsedRegistry = OperatorAuthorityRegistrySchema.safeParse(input.trustedAuthorities);
  if (!parsedRegistry.success) {
    return {
      ok: false,
      code: 'UNTRUSTED_AUTHORITY',
      message: 'Trusted operator authority registry failed strict schema validation',
    };
  }
  const parsed = OperatorAuthorizationTokenSchema.safeParse(input.token);
  if (!parsed.success) {
    return {
      ok: false,
      code: 'INVALID_AUTHORIZATION',
      message: 'Operator authorization token failed strict schema validation',
    };
  }
  const tok = parsed.data;
  const registry = parsedRegistry.data;

  // 1. Look up trusted authority in the verifier's own registry (never trust self-issued keys)
  const authority = registry.authorities.find((a) => a.authorityId === tok.authorityId);
  if (!authority) {
    return {
      ok: false,
      code: 'UNTRUSTED_AUTHORITY',
      message: 'Authorization issuer is not registered in the trusted authority store',
    };
  }
  if (authority.status !== 'active') {
    return {
      ok: false,
      code: 'AUTHORITY_REVOKED',
      message: 'Authorization issuer key has been revoked',
    };
  }
  const expectedThumb = computeEd25519JwkThumbprint(authority.publicKeyJwk);
  if (expectedThumb !== authority.keyThumbprint || expectedThumb !== tok.keyThumbprint) {
    return {
      ok: false,
      code: 'AUTHORITY_KEY_MISMATCH',
      message: 'Authorization key thumbprint does not match the trusted authority key',
    };
  }

  // 2. Verify Ed25519 cryptographic signature against the trusted authority's public key
  let sigValid = false;
  try {
    const pubKey = crypto.createPublicKey({
      key: {
        kty: authority.publicKeyJwk.kty,
        crv: authority.publicKeyJwk.crv,
        x: authority.publicKeyJwk.x,
      },
      format: 'jwk',
    });
    const signingInput = serializeCanonicalOperatorAuthorizationInput(tok);
    const sigBuf = Buffer.from(tok.signature, 'base64url');
    sigValid =
      sigBuf.length === 64 &&
      crypto.verify(null, Buffer.from(signingInput, 'utf8'), pubKey, sigBuf);
  } catch {
    sigValid = false;
  }
  if (!sigValid) {
    return {
      ok: false,
      code: 'INVALID_AUTHORIZATION_SIGNATURE',
      message: 'Ed25519 signature verification against trusted authority failed',
    };
  }

  // 3. Enforce authority-to-entity binding (Authority B can NEVER issue grants for Entity A)
  if (
    authority.tenantId !== tok.tenantId ||
    authority.legalEntityId !== tok.legalEntityId ||
    tok.tenantId !== input.expectedTenantId ||
    tok.legalEntityId !== input.expectedLegalEntityId
  ) {
    return {
      ok: false,
      code: 'CROSS_ENTITY_ISOLATION_VIOLATION',
      message: 'Authorization token or issuing authority does not match the target tenant or legal entity',
    };
  }

  // 4. Reject revoked authorization IDs
  if (registry.revokedAuthorizationIds?.includes(tok.authorizationId)) {
    return {
      ok: false,
      code: 'AUTHORIZATION_REVOKED',
      message: 'Operator authorization has been revoked',
    };
  }

  // 5. Enforce destination operator and integrator reauthorization
  if (tok.operatorId !== input.expectedOperatorId) {
    return {
      ok: false,
      code: 'DESTINATION_REAUTHORIZATION_REQUIRED',
      message: 'Switching operator requires an explicit new authorization bound to the destination operator',
    };
  }
  if (tok.integratorId !== input.expectedIntegratorId) {
    return {
      ok: false,
      code: 'INTEGRATOR_MISMATCH',
      message: 'Authorization token is bound to a different ERP integrator',
    };
  }
  if (!tok.scopes.includes(input.requiredScope)) {
    return {
      ok: false,
      code: 'SCOPE_NOT_GRANTED',
      message: `Authorization token lacks required scope ${input.requiredScope}`,
    };
  }
  const parsedEvalAt = IsoUtcSchema.safeParse(input.evaluatedAt);
  const evalMs = parsedEvalAt.success ? Date.parse(parsedEvalAt.data) : Number.NaN;
  if (!Number.isFinite(evalMs)) {
    return {
      ok: false,
      code: 'INVALID_AUTHORIZATION',
      message: 'evaluatedAt must be a valid ISO-8601 timestamp with offset',
    };
  }
  if (evalMs < Date.parse(tok.issuedAt)) {
    return {
      ok: false,
      code: 'AUTHORIZATION_NOT_YET_VALID',
      message: 'Authorization token is not yet valid',
    };
  }
  if (evalMs >= Date.parse(tok.expiresAt)) {
    return {
      ok: false,
      code: 'AUTHORIZATION_EXPIRED',
      message: 'Authorization token has expired',
    };
  }
  return { ok: true, token: structuredClone(tok) };
}

// ---------------------------------------------------------------------------
// 2. Open Read Control Contract (Strict Input + Runtime Validation)
// ---------------------------------------------------------------------------

export const OpenObligationInputSchema = z
  .object({
    id: UuidSchema,
    tenantId: UuidSchema,
    legalEntityId: UuidSchema,
    issuerRut: ChileanRutSchema,
    documentType: DocumentTypeSchema,
    folio: z.string().trim().min(1).max(32),
    amountClp: z.number().int().positive(),
    issuedAt: IsoUtcSchema,
    dueDate: IsoUtcSchema.nullable().optional(),
  })
  .strict();
export type OpenObligationInput = z.infer<typeof OpenObligationInputSchema>;

export const OpenSnapshotInputSchema = z
  .object({
    id: UuidSchema,
    source: z.enum(['sii_rcv', 'sii_rpetc', 'bank_feed', 'erp_po']),
    status: z.enum(['complete', 'partial', 'failed']),
    effectiveAt: IsoUtcSchema,
    recordedAt: IsoUtcSchema,
    validUntil: IsoUtcSchema,
    windowStart: IsoUtcSchema.nullable().optional(),
    windowEnd: IsoUtcSchema.nullable().optional(),
  })
  .strict();
export type OpenSnapshotInput = z.infer<typeof OpenSnapshotInputSchema>;

export const OpenCessionEvidenceInputSchema = z
  .object({
    id: UuidSchema,
    obligationId: UuidSchema,
    cessionaireRut: ChileanRutSchema,
    cessionaireName: z.string().trim().min(1).max(160),
    effectiveAt: IsoUtcSchema,
    recordedAt: IsoUtcSchema,
    sourceSnapshotId: UuidSchema,
  })
  .strict();
export type OpenCessionEvidenceInput = z.infer<typeof OpenCessionEvidenceInputSchema>;

export const OpenPriorDecisionInputSchema = z
  .object({
    id: UuidSchema,
    obligationId: UuidSchema,
    assessmentId: UuidSchema,
    assessmentResult: ControlResultSchema,
    action: z.enum(['approve_for_payment', 'hold_payment', 'redirect_to_cessionaire', 'mark_duplicate', 'escalate']),
    status: z.enum(['active', 'superseded_by_recheck', 'revoked']),
    recordedAt: IsoUtcSchema,
  })
  .strict();
export type OpenPriorDecisionInput = z.infer<typeof OpenPriorDecisionInputSchema>;

export const OpenReadControlRequestSchema = z
  .object({
    schemaVersion: z.literal(OPEN_SDK_SCHEMA_VERSION),
    controlKey: z.literal('cl.sii.rpetc_cession'),
    ruleVersion: z.string().regex(/^v[0-9]+\.[0-9]+\.[0-9]+$/),
    asOfRecordedAt: IsoUtcSchema,
    evaluatedAt: IsoUtcSchema.optional(),
    obligation: OpenObligationInputSchema,
    snapshots: z.array(OpenSnapshotInputSchema),
    cessions: z.array(OpenCessionEvidenceInputSchema),
    priorDecisions: z.array(OpenPriorDecisionInputSchema).optional(),
  })
  .strict();
export type OpenReadControlRequest = z.infer<typeof OpenReadControlRequestSchema>;

export const OpenReadControlResponseSchema = z
  .object({
    schemaVersion: z.literal(OPEN_SDK_SCHEMA_VERSION),
    controlKey: z.literal('cl.sii.rpetc_cession'),
    ruleVersion: z.string().min(1),
    obligationId: UuidSchema,
    asOfRecordedAt: IsoUtcSchema,
    evaluatedAt: IsoUtcSchema,
    result: ControlResultSchema,
    reasonCode: z.string().min(1),
    summary: z.string().min(1),
    cleanValidUntil: IsoUtcSchema.nullable(),
    snapshotIds: z.array(UuidSchema),
    evidenceIds: z.array(UuidSchema),
    invalidatesPriorDecisionIds: z.array(UuidSchema),
    /** Hard invariants: reading a control NEVER authorizes payment or changes accounts. */
    bindingDecisionCreated: z.literal(false),
    authorizesPayment: z.literal(false),
    canonicalOutputSha256: Sha256HexSchema,
  })
  .strict()
  .refine(
    (r) => (r.result === 'clean' ? r.cleanValidUntil !== null : r.cleanValidUntil === null),
    { message: 'No False clean invariant violated: clean requires non-null cleanValidUntil', path: ['cleanValidUntil'] },
  );
export type OpenReadControlResponse = z.infer<typeof OpenReadControlResponseSchema>;

export function evaluateOpenReadControl(rawRequest: unknown): OpenReadControlResponse {
  const req = OpenReadControlRequestSchema.parse(rawRequest);
  const obligation: Obligation = {
    id: req.obligation.id,
    issuerRut: req.obligation.issuerRut,
    documentType: req.obligation.documentType,
    folio: req.obligation.folio,
    amountClp: req.obligation.amountClp,
    issuedAt: new Date(req.obligation.issuedAt),
    effectiveAt: new Date(req.obligation.issuedAt),
    recordedAt: new Date(req.obligation.issuedAt),
  };
  const snapshots: SourceSnapshot[] = req.snapshots
    .map((s) => ({
      id: s.id,
      source: s.source,
      status: s.status,
      effectiveAt: new Date(s.effectiveAt),
      recordedAt: new Date(s.recordedAt),
      validUntil: new Date(s.validUntil),
      windowStart: s.windowStart ? new Date(s.windowStart) : null,
      windowEnd: s.windowEnd ? new Date(s.windowEnd) : null,
    }))
    .sort(
      (a, b) =>
        a.recordedAt.getTime() - b.recordedAt.getTime() ||
        a.effectiveAt.getTime() - b.effectiveAt.getTime() ||
        a.id.localeCompare(b.id),
    );
  const cessions: CessionEvidence[] = req.cessions
    .map((c) => ({
      id: c.id,
      obligationId: c.obligationId,
      cessionaireRut: c.cessionaireRut,
      cessionaireName: c.cessionaireName,
      effectiveAt: new Date(c.effectiveAt),
      recordedAt: new Date(c.recordedAt),
      sourceSnapshotId: c.sourceSnapshotId,
    }))
    .sort(
      (a, b) =>
        a.recordedAt.getTime() - b.recordedAt.getTime() ||
        a.effectiveAt.getTime() - b.effectiveAt.getTime() ||
        a.id.localeCompare(b.id),
    );
  const priorDecisions: PriorDecision[] = (req.priorDecisions ?? [])
    .filter((d) => d.obligationId === req.obligation.id)
    .map((d) => ({
      id: d.id,
      assessmentId: d.assessmentId,
      assessmentResult: d.assessmentResult,
      action: d.action,
      status: d.status,
      recordedAt: new Date(d.recordedAt),
    }))
    .sort((a, b) => a.recordedAt.getTime() - b.recordedAt.getTime() || a.id.localeCompare(b.id));

  const asOfRecordedAt = new Date(req.asOfRecordedAt);
  const evaluatedAt = new Date(req.evaluatedAt ?? req.asOfRecordedAt);
  const assessment = evaluateCessionControl({
    obligation,
    asOfRecordedAt,
    evaluatedAt,
    snapshots,
    cessions,
    priorDecisions,
  });

  const body = {
    schemaVersion: OPEN_SDK_SCHEMA_VERSION,
    controlKey: req.controlKey,
    ruleVersion: req.ruleVersion,
    obligationId: req.obligation.id,
    asOfRecordedAt: asOfRecordedAt.toISOString(),
    evaluatedAt: assessment.evaluatedAt.toISOString(),
    result: assessment.result,
    reasonCode: assessment.reasonCode,
    summary: assessment.summary,
    cleanValidUntil: assessment.cleanValidUntil ? assessment.cleanValidUntil.toISOString() : null,
    snapshotIds: [...assessment.snapshotIds].sort(),
    evidenceIds: [...assessment.evidenceIds].sort(),
    invalidatesPriorDecisionIds: [...assessment.invalidatesPriorDecisionIds].sort(),
    bindingDecisionCreated: false as const,
    authorizesPayment: false as const,
  };
  const canonicalOutputSha256 = crypto
    .createHash('sha256')
    .update(JSON.stringify(body), 'utf8')
    .digest('hex');

  return OpenReadControlResponseSchema.parse({
    ...body,
    canonicalOutputSha256,
  });
}

// ---------------------------------------------------------------------------
// 3. Open Draft Proposal Contract (Compatible with Cotejo /review#draft=<token>)
// ---------------------------------------------------------------------------

export const OpenDraftActionSchema = z.enum([
  'approve_for_payment',
  'hold_payment',
  'redirect_to_cessionaire',
  'mark_duplicate',
  'escalate',
]);
export type OpenDraftAction = z.infer<typeof OpenDraftActionSchema>;

/**
 * Exact wire payload expected by `packages/mcp/src/draft-token.ts` and
 * `apps/server/src/review-routes.ts` (`/review#draft=<token>`).
 */
export const OpenDecisionDraftTokenPayloadSchema = z
  .object({
    tenantId: UuidSchema,
    legalEntityId: UuidSchema,
    obligationId: UuidSchema,
    expectedAssessmentId: UuidSchema,
    proposedAction: OpenDraftActionSchema,
    rationale: z.string().min(3).max(1000),
    agentLabel: z.string().min(1).max(120),
    requestedByUser: z.string().min(1).max(320).optional(),
    issuedAtEpochMs: z.number().int().positive(),
    expiresAtEpochMs: z.number().int().positive(),
  })
  .strict()
  .refine((p) => p.expiresAtEpochMs > p.issuedAtEpochMs, {
    message: 'expiresAtEpochMs must be strictly after issuedAtEpochMs',
  });
export type OpenDecisionDraftTokenPayload = z.infer<typeof OpenDecisionDraftTokenPayloadSchema>;

function toBase64UrlUtf8(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

function fromBase64UrlUtf8(str: string): string {
  return Buffer.from(str, 'base64url').toString('utf8');
}

/** Domain-separated HMAC matching `packages/mcp/src/draft-token.ts` (`cotejo:decision-draft:v1`). */
function computeDecisionDraftHmac(encoded: string, secret: string): string {
  const key = Buffer.from(crypto.hkdfSync('sha256', secret, '', 'cotejo:decision-draft:v1', 32));
  return toBase64UrlUtf8(crypto.createHmac('sha256', key).update(encoded).digest());
}

export function signOpenDecisionDraftToken(
  payload: OpenDecisionDraftTokenPayload,
  draftSigningSecret: string,
): string {
  if (!draftSigningSecret || draftSigningSecret.length < 16) {
    throw new Error('INVALID_DRAFT_SIGNING_SECRET: expected secret of at least 16 characters');
  }
  const validated = OpenDecisionDraftTokenPayloadSchema.parse(payload);
  const encoded = toBase64UrlUtf8(JSON.stringify(validated));
  return `${encoded}.${computeDecisionDraftHmac(encoded, draftSigningSecret)}`;
}

export function verifyOpenDecisionDraftToken(
  token: string,
  draftSigningSecret: string,
  nowMs: number,
): OpenDecisionDraftTokenPayload {
  if (!Number.isFinite(nowMs)) {
    throw new Error('INVALID_EVALUATION_TIME');
  }
  const parts = token.split('.');
  if (parts.length !== 2) {
    throw new Error('INVALID_DRAFT_TOKEN_FORMAT');
  }
  const [encoded, sigPart] = parts as [string, string];
  const expectedSig = computeDecisionDraftHmac(encoded, draftSigningSecret);
  const a = Buffer.from(sigPart, 'utf8');
  const b = Buffer.from(expectedSig, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    throw new Error('INVALID_DRAFT_TOKEN_SIGNATURE');
  }
  const parsed = OpenDecisionDraftTokenPayloadSchema.parse(
    JSON.parse(fromBase64UrlUtf8(encoded)),
  );
  if (parsed.expiresAtEpochMs < nowMs) {
    throw new Error('DRAFT_TOKEN_EXPIRED');
  }
  return parsed;
}

export const OpenDraftProposalRequestSchema = z
  .object({
    schemaVersion: z.literal(OPEN_DRAFT_PROPOSAL_VERSION),
    tenantId: UuidSchema,
    legalEntityId: UuidSchema,
    obligationId: UuidSchema,
    expectedAssessmentId: UuidSchema,
    proposedAction: OpenDraftActionSchema,
    rationale: z.string().trim().min(5).max(500),
    agentLabel: z.string().trim().min(2).max(100),
    reviewBaseUrl: z
      .string()
      .url()
      .refine((u) => {
        try {
          const parsed = new URL(u);
          if (parsed.username !== '' || parsed.password !== '') return false;
          if (parsed.protocol === 'https:') return true;
          return parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1';
        } catch {
          return false;
        }
      }, {
        message: 'reviewBaseUrl must use https:// or http://127.0.0.1 (parsed hostname)',
      }),
    issuedAt: IsoUtcSchema,
    ttlSeconds: z.number().int().min(60).max(86_400),
  })
  .strict();
export type OpenDraftProposalRequest = z.infer<typeof OpenDraftProposalRequestSchema>;

export const OpenDraftProposalResponseSchema = z
  .object({
    schemaVersion: z.literal(OPEN_DRAFT_PROPOSAL_VERSION),
    obligationId: UuidSchema,
    expectedAssessmentId: UuidSchema,
    proposedAction: OpenDraftActionSchema,
    issuedAt: IsoUtcSchema,
    expiresAt: IsoUtcSchema,
    /** Real Cotejo review URL (`/review#draft=<signed-token>`) consumable by ReviewPage & /api/drafts/verify. */
    reviewUrl: z
      .string()
      .url()
      .refine((u) => {
        const parsed = new URL(u);
        const token = new URLSearchParams(parsed.hash.replace(/^#/, '')).get('draft');
        return parsed.pathname.endsWith('/review') && Boolean(token && token.includes('.'));
      }, 'reviewUrl must target /review#draft=<signed-token>'),
    draftToken: z.string().min(10),
    /** Hard invariants: draft proposals NEVER bind decisions or execute transfers. */
    binding: z.literal(false),
    requiresHumanSignOff: z.literal(true),
    executesTransfer: z.literal(false),
    changesBankAccount: z.literal(false),
  })
  .strict();
export type OpenDraftProposalResponse = z.infer<typeof OpenDraftProposalResponseSchema>;

export type OpenDraftTokenIssuer = (
  payload: OpenDecisionDraftTokenPayload,
  reviewBaseUrl: string,
) => { readonly reviewUrl: string; readonly draftToken: string };

/**
 * Builds a short-lived, signed non-binding review URL compatible with Cotejo's
 * `/review#draft=<token>` human sign-off flow (`ReviewPage.tsx` + `review-routes.ts`).
 * External ERPs pass a server-backed `issuer` delegate (e.g. calling MCP
 * `propose_decision_draft` or `POST /api/drafts`); local/synthetic tests may supply
 * `draftSigningSecret` for deterministic offline signing.
 */
export function buildOpenDraftProposal(
  rawRequest: unknown,
  signer:
    | { readonly draftSigningSecret: string }
    | { readonly issuer: OpenDraftTokenIssuer },
): OpenDraftProposalResponse {
  const req = OpenDraftProposalRequestSchema.parse(rawRequest);
  const issuedAtEpochMs = parseIsoUtcMs(req.issuedAt);
  const expiresAtEpochMs = issuedAtEpochMs + req.ttlSeconds * 1000;
  const expiresAt = new Date(expiresAtEpochMs).toISOString();

  const tokenPayload: OpenDecisionDraftTokenPayload = {
    tenantId: req.tenantId,
    legalEntityId: req.legalEntityId,
    obligationId: req.obligationId,
    expectedAssessmentId: req.expectedAssessmentId,
    proposedAction: req.proposedAction,
    rationale: req.rationale,
    agentLabel: req.agentLabel,
    issuedAtEpochMs,
    expiresAtEpochMs,
  };

  let reviewUrl: string;
  let draftToken: string;
  if ('issuer' in signer) {
    const issued = signer.issuer(structuredClone(tokenPayload), req.reviewBaseUrl);
    reviewUrl = issued.reviewUrl;
    draftToken = issued.draftToken;
    const parsedUrl = new URL(reviewUrl);
    const expectedBase = new URL(req.reviewBaseUrl);
    const fragmentDraft = new URLSearchParams(parsedUrl.hash.replace(/^#/, '')).get('draft');
    if (parsedUrl.origin !== expectedBase.origin || fragmentDraft !== draftToken) {
      throw new Error('INVALID_ISSUED_DRAFT_URL');
    }
  } else {
    draftToken = signOpenDecisionDraftToken(tokenPayload, signer.draftSigningSecret);
    const baseClean = req.reviewBaseUrl.replace(/\/+$/, '');
    reviewUrl = `${baseClean}/review#draft=${draftToken}`;
  }

  return OpenDraftProposalResponseSchema.parse({
    schemaVersion: OPEN_DRAFT_PROPOSAL_VERSION,
    obligationId: req.obligationId,
    expectedAssessmentId: req.expectedAssessmentId,
    proposedAction: req.proposedAction,
    issuedAt: req.issuedAt,
    expiresAt,
    reviewUrl,
    draftToken,
    binding: false,
    requiresHumanSignOff: true,
    executesTransfer: false,
    changesBankAccount: false,
  });
}

// ---------------------------------------------------------------------------
// 4. Open Portable Receipt Verification Contract (100% Offline, No Credentials)
// ---------------------------------------------------------------------------

export const OpenReceiptVerifyRequestSchema = z
  .object({
    schemaVersion: z.literal(OPEN_SDK_SCHEMA_VERSION),
    receipt: SignedReviewReceiptSchema,
    trustStore: TrustedIssuerRegistrySchema,
    evaluatedAt: IsoUtcSchema,
  })
  .strict();
export type OpenReceiptVerifyRequest = z.infer<typeof OpenReceiptVerifyRequestSchema>;

export interface OpenReceiptVerifyResponse {
  readonly schemaVersion: typeof OPEN_SDK_SCHEMA_VERSION;
  readonly report: ReceiptVerificationReport;
  readonly mayAuthorizePayment: false;
  readonly grantsSourceFileAccess: false;
}

export function verifyOpenReceipt(rawRequest: unknown): OpenReceiptVerifyResponse {
  const req = OpenReceiptVerifyRequestSchema.parse(rawRequest);
  const report = verifyReviewReceiptOffline(
    req.receipt as SignedReviewReceipt,
    req.trustStore as TrustedIssuerRegistry,
    { evaluatedAt: new Date(req.evaluatedAt) },
  );
  return {
    schemaVersion: OPEN_SDK_SCHEMA_VERSION,
    report: structuredClone(report),
    mayAuthorizePayment: false,
    grantsSourceFileAccess: false,
  };
}
