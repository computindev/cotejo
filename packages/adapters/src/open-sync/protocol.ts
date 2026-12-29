import crypto from 'node:crypto';
import {
  Ed25519PublicJwkSchema,
  SyncStatusSchema,
  checkCanaryLeakage,
  serializeCanonicalSyncStatus,
  type Ed25519PublicJwk,
} from '@cotejo/core';
import { z } from 'zod';
import { computeEd25519JwkThumbprint } from '../review-receipt-crypto.js';

export const OPEN_SYNC_PROTOCOL_VERSION = 'cotejo.open_sync.v1' as const;
export const OPEN_SYNC_DISCLOSURE_VERSION = 'cotejo.open_sync_disclosure.v1' as const;
export const OPEN_SYNC_MAX_MESSAGE_BYTES = 4096 as const;
export const OPEN_SYNC_MAX_MESSAGE_TTL_MS = 15 * 60 * 1000; // 15 minutes
export const OPEN_SYNC_MAX_CLOCK_SKEW_MS = 60 * 1000; // 60 seconds
export const OPEN_SYNC_MAX_CONFIRMATION_AGE_MS = 10 * 60 * 1000; // 10 minutes
export const OPEN_SYNC_MAX_SUPPORT_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours

/**
 * Conformance with this simulated protocol NEVER authorizes operating a live cloud service
 * with real taxpayer or financial data. Separate operational, legal, and security gates apply.
 */
export const OPEN_SYNC_CONFORMANCE_DISCLAIMER = Object.freeze({
  protocolVersion: OPEN_SYNC_PROTOCOL_VERSION,
  conformanceAuthorizesLiveServiceWithRealData: false as const,
  bindingApprovalRemainsLocal: true as const,
  cloudCanChooseDestination: false as const,
  cloudCanSignForUser: false as const,
  cloudCanOrderArbitraryExecution: false as const,
});

const UuidV4LowerSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
const UuidSchema = z.string().uuid();
const IsoUtcMsSchema = z.string().length(24).datetime({ precision: 3 });
const OpaqueDeviceIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._:-]{2,63}$/, 'Expected lowercase opaque device identifier');
const OpaqueActorIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._:@-]{2,95}$/, 'Expected opaque actor identifier');
const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/, 'Expected 64-char lowercase SHA-256 hex');
const Base64Url43Schema = z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'Expected 43-char base64url thumbprint');
const Ed25519SigSchema = z.string().regex(/^[A-Za-z0-9_-]{86}$/, 'Expected 86-char base64url Ed25519 signature');

export const OPEN_SYNC_ALLOWED_PAYLOAD_FIELDS = Object.freeze([
  'version',
  'caseId',
  'state',
  'revision',
  'validUntil',
] as const);

export const OPEN_SYNC_ALLOWED_OPERATIONS = Object.freeze([
  'sync_status_publish',
] as const);

export const OPEN_SYNC_FORBIDDEN_CLOUD_DIRECTIVES = Object.freeze([
  'choose_destination',
  'sign_for_user',
  'approve_for_payment',
  'execute_payment',
  'execute_command',
  'override_local_approval',
  'export_raw_dossier',
] as const);

export type OpenSyncEnvironment = 'local_simulator' | 'certification' | 'production';
export const OpenSyncEnvironmentSchema = z.enum(['local_simulator', 'certification', 'production']);

// ---------------------------------------------------------------------------
// Section 1: Pre-Sync Disclosure Contract (shown BEFORE syncing)
// ---------------------------------------------------------------------------

export interface OpenSyncDisclosureFieldSpec {
  readonly field: string;
  readonly location: 'payload' | 'envelope';
  readonly format: string;
  readonly purpose: string;
}

export interface OpenSyncDisclosureContract {
  readonly schemaVersion: typeof OPEN_SYNC_DISCLOSURE_VERSION;
  readonly protocolVersion: typeof OPEN_SYNC_PROTOCOL_VERSION;
  readonly fields: readonly OpenSyncDisclosureFieldSpec[];
  readonly excludedData: readonly string[];
  readonly purposes: readonly string[];
  readonly retention: {
    readonly syncedStatusProjectionMaxDays: number;
    readonly technicalAuditMetadataMaxDays: number;
    readonly revocationTombstonesRetainedForSafety: true;
  };
  readonly guarantees: {
    readonly bindingApprovalRemainsLocal: true;
    readonly cloudCannotChooseDestination: true;
    readonly cloudCannotSignForUser: true;
    readonly cloudCannotOrderArbitraryExecution: true;
    readonly localDossiersRemainIntactOnDisconnectOrRevoke: true;
    readonly pauseMechanismAvailable: true;
    readonly conformanceDoesNotAuthorizeLiveService: true;
  };
  readonly contractDigestSha256: string;
}

const DISCLOSURE_BODY = Object.freeze({
  schemaVersion: OPEN_SYNC_DISCLOSURE_VERSION,
  protocolVersion: OPEN_SYNC_PROTOCOL_VERSION,
  fields: Object.freeze([
    Object.freeze({
      field: 'version',
      location: 'payload' as const,
      format: 'integer literal 1',
      purpose: 'Identificar la versión del esquema mínimo de estado.',
    }),
    Object.freeze({
      field: 'caseId',
      location: 'payload' as const,
      format: 'UUID v4 aleatorio en minúsculas (nunca folio ni RUT)',
      purpose: 'Correlacionar el estado proyectado sin revelar identificadores de factura.',
    }),
    Object.freeze({
      field: 'state',
      location: 'payload' as const,
      format: '"held" | "ready"',
      purpose: 'Indicar si el expediente sigue retenido o listo para revisión local.',
    }),
    Object.freeze({
      field: 'revision',
      location: 'payload' as const,
      format: 'entero positivo monotónico',
      purpose: 'Rechazar revisiones antiguas o entregas fuera de orden.',
    }),
    Object.freeze({
      field: 'validUntil',
      location: 'payload' as const,
      format: 'ISO-8601 UTC con milisegundos',
      purpose: 'Impedir mostrar un estado "ready" vencido como vigente.',
    }),
    Object.freeze({
      field: 'deviceId, keyThumbprint, sequence, sentAt, expiresAt, signature',
      location: 'envelope' as const,
      format: 'metadatos opacos + firma Ed25519',
      purpose: 'Verificar autenticidad del dispositivo vinculado, secuencia monotónica y caducidad.',
    }),
  ]),
  excludedData: Object.freeze([
    'Archivos originales del SII (RCV, RPETC) y cartolas bancarias',
    'RUTs de emisores, deudores, cesionarios o personas',
    'Folios de DTE, montos, glosas, razones sociales y correos',
    'Destinos de pago, cuentas bancarias, nóminas y aprobaciones vinculantes',
    'Claves, certificados privados, cookies, tokens de sesión y secretos',
  ]),
  purposes: Object.freeze([
    'Mostrar únicamente estado proyectado ("held"/"ready"), revisión y vigencia entre equipos autorizados de la misma entidad.',
    'Permitir revocación, desconexión, pausa y retiro de dispositivos sin perder expedientes locales.',
  ]),
  retention: Object.freeze({
    syncedStatusProjectionMaxDays: 7,
    technicalAuditMetadataMaxDays: 30,
    revocationTombstonesRetainedForSafety: true as const,
  }),
  guarantees: Object.freeze({
    bindingApprovalRemainsLocal: true as const,
    cloudCannotChooseDestination: true as const,
    cloudCannotSignForUser: true as const,
    cloudCannotOrderArbitraryExecution: true as const,
    localDossiersRemainIntactOnDisconnectOrRevoke: true as const,
    pauseMechanismAvailable: true as const,
    conformanceDoesNotAuthorizeLiveService: true as const,
  }),
});

export const OPEN_SYNC_DISCLOSURE_CONTRACT: OpenSyncDisclosureContract = Object.freeze({
  ...DISCLOSURE_BODY,
  contractDigestSha256: crypto
    .createHash('sha256')
    .update(JSON.stringify(DISCLOSURE_BODY), 'utf8')
    .digest('hex'),
});

export const OPEN_SYNC_PROJECTION_RETENTION_MS =
  OPEN_SYNC_DISCLOSURE_CONTRACT.retention.syncedStatusProjectionMaxDays * 24 * 60 * 60 * 1000;
export const OPEN_SYNC_AUDIT_RETENTION_MS =
  OPEN_SYNC_DISCLOSURE_CONTRACT.retention.technicalAuditMetadataMaxDays * 24 * 60 * 60 * 1000;

export interface PreSyncDisclosureView {
  readonly title: string;
  readonly summary: string;
  readonly contractDigestSha256: string;
  readonly entityScopeLabel: string;
  readonly sharedFields: readonly OpenSyncDisclosureFieldSpec[];
  readonly neverShared: readonly string[];
  readonly purposes: readonly string[];
  readonly retentionSummary: string;
  readonly trustBoundaries: readonly string[];
  readonly requiresExplicitAcknowledgement: true;
  readonly requiresStrongConfirmation: true;
}

/**
 * Produces the structured pre-sync disclosure view shown to the owner before binding
 * or enabling synchronization on a device.
 */
export function buildPreSyncDisclosureView(input: {
  readonly legalEntityLabel: string;
  readonly deviceLabel: string;
}): PreSyncDisclosureView {
  return {
    title: 'Divulgación previa a sincronizar estado mínimo',
    summary: `Al vincular "${input.deviceLabel}" con "${input.legalEntityLabel}", solo se sincronizan referencia aleatoria, estado, revisión y vigencia firmados con Ed25519.`,
    contractDigestSha256: OPEN_SYNC_DISCLOSURE_CONTRACT.contractDigestSha256,
    entityScopeLabel: `${input.legalEntityLabel} · dispositivo ${input.deviceLabel}`,
    sharedFields: OPEN_SYNC_DISCLOSURE_CONTRACT.fields,
    neverShared: OPEN_SYNC_DISCLOSURE_CONTRACT.excludedData,
    purposes: OPEN_SYNC_DISCLOSURE_CONTRACT.purposes,
    retentionSummary: `Proyecciones de estado: máximo ${OPEN_SYNC_DISCLOSURE_CONTRACT.retention.syncedStatusProjectionMaxDays} días (eliminables a solicitud). Metadatos técnicos de auditoría: máximo ${OPEN_SYNC_DISCLOSURE_CONTRACT.retention.technicalAuditMetadataMaxDays} días. Las constancias de revocación se conservan para impedir restaurar permisos retirados.`,
    trustBoundaries: [
      'La aprobación vinculante de pago permanece siempre local.',
      'La nube no puede elegir destinos, firmar por el usuario ni ordenar ejecución arbitraria.',
      'Puedes pausar, desconectar, revocar o retirar este equipo y borrar proyecciones remotas sin perder tus expedientes locales.',
    ],
    requiresExplicitAcknowledgement: true,
    requiresStrongConfirmation: true,
  };
}

// ---------------------------------------------------------------------------
// Section 2: Strong Confirmation, Ed25519 Device Binding & Envelope Signing
// ---------------------------------------------------------------------------

export const StrongConfirmationMethodSchema = z.enum([
  'passkey_webauthn',
  'hardware_key',
  'local_step_up_challenge',
]);
export type StrongConfirmationMethod = z.infer<typeof StrongConfirmationMethodSchema>;

export const StrongConfirmationProofSchema = z
  .object({
    method: StrongConfirmationMethodSchema,
    challengeHash: Sha256HexSchema,
    confirmedByActorId: OpaqueActorIdSchema,
    confirmedAt: IsoUtcMsSchema,
    confirmationDigest: Sha256HexSchema,
  })
  .strict();
export type StrongConfirmationProof = z.infer<typeof StrongConfirmationProofSchema>;

export const DisclosureAcknowledgementSchema = z
  .object({
    schemaVersion: z.literal(OPEN_SYNC_DISCLOSURE_VERSION),
    contractDigestSha256: Sha256HexSchema,
    acknowledgedByActorId: OpaqueActorIdSchema,
    acknowledgedAt: IsoUtcMsSchema,
  })
  .strict();
export type DisclosureAcknowledgement = z.infer<typeof DisclosureAcknowledgementSchema>;

export const DeviceVisibleScopeSchema = z
  .object({
    allowedFields: z.tuple([
      z.literal('version'),
      z.literal('caseId'),
      z.literal('state'),
      z.literal('revision'),
      z.literal('validUntil'),
    ]),
    operations: z.tuple([z.literal('sync_status_publish')]),
    bindingApprovalRemainsLocal: z.literal(true),
    cloudCanChooseDestination: z.literal(false),
    cloudCanSignForUser: z.literal(false),
    cloudCanOrderExecution: z.literal(false),
    validFrom: IsoUtcMsSchema,
    validUntil: IsoUtcMsSchema,
  })
  .strict()
  .refine(
    (s) => Date.parse(s.validUntil) > Date.parse(s.validFrom),
    { message: 'visibleScope.validUntil must be strictly after validFrom', path: ['validUntil'] },
  );
export type DeviceVisibleScope = z.infer<typeof DeviceVisibleScopeSchema>;

export const DeviceBindingStatusSchema = z.enum([
  'active',
  'disconnected',
  'revoked',
  'retired',
  'wiped',
]);
export type DeviceBindingStatus = z.infer<typeof DeviceBindingStatusSchema>;

export const DeviceBindingSchema = z
  .object({
    protocolVersion: z.literal(OPEN_SYNC_PROTOCOL_VERSION),
    bindingId: UuidSchema,
    tenantId: UuidSchema,
    legalEntityId: UuidSchema,
    deviceId: OpaqueDeviceIdSchema,
    deviceLabel: z.string().trim().min(1).max(80),
    actorId: OpaqueActorIdSchema,
    environment: OpenSyncEnvironmentSchema,
    publicKeyJwk: Ed25519PublicJwkSchema,
    keyThumbprint: Base64Url43Schema,
    visibleScope: DeviceVisibleScopeSchema,
    strongConfirmation: StrongConfirmationProofSchema,
    disclosureAcknowledgement: DisclosureAcknowledgementSchema,
    boundAt: IsoUtcMsSchema,
    status: DeviceBindingStatusSchema,
    statusChangedAt: IsoUtcMsSchema,
    statusReason: z.string().trim().min(1).max(160).nullable(),
  })
  .strict();
export type DeviceBinding = z.infer<typeof DeviceBindingSchema>;

export interface GeneratedDeviceKeyPair {
  readonly publicKeyJwk: Ed25519PublicJwk;
  readonly keyThumbprint: string;
  readonly privateKeyPem: string;
}

export function generateDeviceEd25519KeyPair(): GeneratedDeviceKeyPair {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const rawJwk = publicKey.export({ format: 'jwk' }) as Record<string, unknown>;
  const publicKeyJwk = Ed25519PublicJwkSchema.parse({
    kty: rawJwk['kty'],
    crv: rawJwk['crv'],
    x: rawJwk['x'],
  });
  const keyThumbprint = computeEd25519JwkThumbprint(publicKeyJwk);
  const privateKeyPem = privateKey.export({ format: 'pem', type: 'pkcs8' }).toString();
  return { publicKeyJwk, keyThumbprint, privateKeyPem };
}

export function buildDeviceBindingConfirmationScopeRef(input: {
  readonly keyThumbprint: string;
  readonly validFrom: string;
  readonly validUntil: string;
}): string {
  return `${input.keyThumbprint}:${input.validFrom}:${input.validUntil}`;
}

export function buildSupportConfirmationScopeRef(input: {
  readonly grantId: string;
  readonly scopes: readonly string[];
  readonly validFrom: string;
  readonly validUntil: string;
}): string {
  const sortedScopes = [...input.scopes].sort().join(',');
  return `${input.grantId}:${sortedScopes}:${input.validFrom}:${input.validUntil}`;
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
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function createStrongConfirmationProof(input: {
  readonly action: 'bind_device' | 'resume_protocol' | 'grant_support';
  readonly tenantId: string;
  readonly legalEntityId: string;
  readonly targetId: string;
  readonly keyOrScopeRef: string;
  readonly method: StrongConfirmationMethod;
  readonly challengeHash: string;
  readonly confirmedByActorId: string;
  readonly confirmedAt: string;
}): StrongConfirmationProof {
  return StrongConfirmationProofSchema.parse({
    method: input.method,
    challengeHash: input.challengeHash,
    confirmedByActorId: input.confirmedByActorId,
    confirmedAt: input.confirmedAt,
    confirmationDigest: computeStrongConfirmationDigest(input),
  });
}

export function createDisclosureAcknowledgement(input: {
  readonly acknowledgedByActorId: string;
  readonly acknowledgedAt: string;
}): DisclosureAcknowledgement {
  return DisclosureAcknowledgementSchema.parse({
    schemaVersion: OPEN_SYNC_DISCLOSURE_VERSION,
    contractDigestSha256: OPEN_SYNC_DISCLOSURE_CONTRACT.contractDigestSha256,
    acknowledgedByActorId: input.acknowledgedByActorId,
    acknowledgedAt: input.acknowledgedAt,
  });
}

export const OpenSyncEnvelopeUnsignedSchema = z
  .object({
    protocolVersion: z.literal(OPEN_SYNC_PROTOCOL_VERSION),
    messageId: UuidV4LowerSchema,
    tenantId: UuidSchema,
    legalEntityId: UuidSchema,
    deviceId: OpaqueDeviceIdSchema,
    keyThumbprint: Base64Url43Schema,
    sequence: z.number().int().safe().positive(),
    sentAt: IsoUtcMsSchema,
    expiresAt: IsoUtcMsSchema,
    payload: SyncStatusSchema,
  })
  .strict();
export type OpenSyncEnvelopeUnsigned = z.infer<typeof OpenSyncEnvelopeUnsignedSchema>;

export const OpenSyncEnvelopeSchema = OpenSyncEnvelopeUnsignedSchema.extend({
  signature: Ed25519SigSchema,
}).strict();
export type OpenSyncEnvelope = z.infer<typeof OpenSyncEnvelopeSchema>;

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
  const canonicalPayload = serializeCanonicalSyncStatus(parsed.payload);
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

export function signOpenSyncEnvelope(
  unsigned: OpenSyncEnvelopeUnsigned,
  privateKeyPem: string,
): OpenSyncEnvelope {
  const parsed = OpenSyncEnvelopeUnsignedSchema.parse(unsigned);
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('INVALID_KEY_TYPE: expected ed25519 private key');
  }
  const pubKey = crypto.createPublicKey(privKey);
  const rawJwk = pubKey.export({ format: 'jwk' }) as Record<string, unknown>;
  const derivedThumbprint = computeEd25519JwkThumbprint(
    Ed25519PublicJwkSchema.parse({
      kty: rawJwk['kty'],
      crv: rawJwk['crv'],
      x: rawJwk['x'],
    }),
  );
  if (derivedThumbprint !== parsed.keyThumbprint) {
    throw new Error('SIGNER_THUMBPRINT_MISMATCH: private key does not match envelope keyThumbprint');
  }
  const signingInput = serializeCanonicalOpenSyncSigningInput(parsed);
  const sigBuf = crypto.sign(null, Buffer.from(signingInput, 'utf8'), privKey);
  return OpenSyncEnvelopeSchema.parse({
    ...parsed,
    signature: sigBuf.toString('base64url'),
  });
}

export function verifyOpenSyncEnvelopeSignature(
  envelope: OpenSyncEnvelope,
  publicKeyJwk: Ed25519PublicJwk,
): boolean {
  try {
    const parsed = OpenSyncEnvelopeSchema.parse(envelope);
    const jwk = Ed25519PublicJwkSchema.parse(publicKeyJwk);
    const expectedThumb = computeEd25519JwkThumbprint(jwk);
    if (expectedThumb !== parsed.keyThumbprint) return false;

    const pubKey = crypto.createPublicKey({
      key: { kty: jwk.kty, crv: jwk.crv, x: jwk.x },
      format: 'jwk',
    });
    const { signature, ...unsigned } = parsed;
    const signingInput = serializeCanonicalOpenSyncSigningInput(unsigned);
    const sigBuf = Buffer.from(signature, 'base64url');
    if (sigBuf.length !== 64) return false;
    return crypto.verify(null, Buffer.from(signingInput, 'utf8'), pubKey, sigBuf);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Section 3: Strict Raw-JSON Duplicate-Key & Secret / Undeclared Field Scanner
// ---------------------------------------------------------------------------

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /-----BEGIN\s+[A-Z0-9 ]+KEY-----/i,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /\bctk_[A-Za-z0-9_-]{8,}/i,
  /\b(?:clave[_\s-]?tributaria|password|passphrase|secret|cookie|private[_\s-]?key|api[_\s-]?key|access[_\s-]?token|refresh[_\s-]?token|session[_\s-]?token|authorization)\b/i,
];

const ALLOWED_ENVELOPE_KEYS = new Set([
  'protocolVersion',
  'messageId',
  'tenantId',
  'legalEntityId',
  'deviceId',
  'keyThumbprint',
  'sequence',
  'sentAt',
  'expiresAt',
  'payload',
  'signature',
]);

const ALLOWED_PAYLOAD_KEYS = new Set<string>(OPEN_SYNC_ALLOWED_PAYLOAD_FIELDS);

/**
 * Linear recursive-descent JSON key scanner that detects duplicate keys in any object
 * (which standard `JSON.parse` silently overwrites).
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
    i += 1; // opening quote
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
    // primitive (number, true, false, null)
    while (i < n && !/[\s,}\]]/.test(raw[i]!)) i += 1;
    return false;
  };

  try {
    return scanValue();
  } catch {
    return false;
  }
}

function containsSecretMaterial(
  value: unknown,
  canaryMap: Readonly<Record<string, string>>,
  hasCanaries: boolean,
): boolean {
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (typeof cur === 'string') {
      for (const pattern of SECRET_VALUE_PATTERNS) {
        if (pattern.test(cur)) return true;
      }
      if (hasCanaries && checkCanaryLeakage(cur, canaryMap).leaked) {
        return true;
      }
    } else if (Array.isArray(cur)) {
      for (const item of cur) stack.push(item);
    } else if (cur && typeof cur === 'object') {
      for (const [k, v] of Object.entries(cur as Record<string, unknown>)) {
        for (const pattern of SECRET_VALUE_PATTERNS) {
          if (pattern.test(k)) return true;
        }
        if (hasCanaries && checkCanaryLeakage(k, canaryMap).leaked) {
          return true;
        }
        stack.push(v);
      }
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// Section 4: Temporary Authorized Support Access
// ---------------------------------------------------------------------------

export const SupportScopeSchema = z.enum([
  'read_sync_audit_metadata',
  'read_device_health',
]);
export type SupportScope = z.infer<typeof SupportScopeSchema>;

export const SupportAccessGrantSchema = z
  .object({
    grantId: UuidSchema,
    tenantId: UuidSchema,
    legalEntityId: UuidSchema,
    supportActorId: OpaqueActorIdSchema,
    grantedByActorId: OpaqueActorIdSchema,
    ticketRef: z.string().regex(/^[A-Za-z0-9._:-]{3,64}$/),
    scopes: z.array(SupportScopeSchema).min(1),
    validFrom: IsoUtcMsSchema,
    validUntil: IsoUtcMsSchema,
    strongConfirmation: StrongConfirmationProofSchema,
    status: z.enum(['active', 'revoked']),
    revokedAt: IsoUtcMsSchema.nullable(),
  })
  .strict();
export type SupportAccessGrant = z.infer<typeof SupportAccessGrantSchema>;

export type SupportAccessRejectCode =
  | 'INVALID_SUPPORT_GRANT'
  | 'FORBIDDEN_SUPPORT_SCOPE'
  | 'SUPPORT_TTL_EXCEEDS_LIMIT'
  | 'STRONG_CONFIRMATION_REQUIRED'
  | 'CONFIRMATION_MISMATCH'
  | 'SUPPORT_GRANT_NOT_FOUND'
  | 'SUPPORT_ACCESS_REVOKED'
  | 'SUPPORT_ACCESS_NOT_YET_VALID'
  | 'SUPPORT_ACCESS_EXPIRED'
  | 'CROSS_ENTITY_SUPPORT_MISMATCH'
  | 'PROTOCOL_PAUSED';

// ---------------------------------------------------------------------------
// Section 5: Simulated Receiver, Device Lifecycle, Pause & Safe Recovery
// ---------------------------------------------------------------------------

export type OpenSyncRejectCode =
  | 'MESSAGE_TOO_LARGE'
  | 'BOM_OR_NUL_REJECTED'
  | 'INVALID_JSON'
  | 'DUPLICATE_JSON_KEY'
  | 'SECRET_OR_SENSITIVE_MATERIAL_REJECTED'
  | 'UNDECLARED_FIELD_REJECTED'
  | 'INVALID_ENVELOPE'
  | 'CLOUD_COMMAND_FORBIDDEN'
  | 'PROTOCOL_PAUSED'
  | 'UNKNOWN_DEVICE'
  | 'CROSS_ENTITY_DEVICE_MISMATCH'
  | 'DEVICE_KEY_MISMATCH'
  | 'DEVICE_REVOKED'
  | 'DEVICE_RETIRED'
  | 'DEVICE_WIPED'
  | 'DEVICE_DISCONNECTED'
  | 'BINDING_NOT_YET_VALID'
  | 'BINDING_EXPIRED'
  | 'DISCLOSURE_NOT_ACKNOWLEDGED'
  | 'INVALID_SIGNATURE'
  | 'FUTURE_MESSAGE_TIMESTAMP'
  | 'MESSAGE_TTL_EXCEEDED'
  | 'MESSAGE_EXPIRED'
  | 'STATUS_ALREADY_EXPIRED'
  | 'REPLAY_MESSAGE_ID'
  | 'NON_MONOTONIC_SEQUENCE'
  | 'STALE_REVISION_REJECTED';

export type DeviceBindRejectCode =
  | 'INVALID_BINDING'
  | 'STRONG_CONFIRMATION_REQUIRED'
  | 'CONFIRMATION_MISMATCH'
  | 'CONFIRMATION_STALE_OR_FUTURE'
  | 'DISCLOSURE_NOT_ACKNOWLEDGED'
  | 'KEY_THUMBPRINT_MISMATCH'
  | 'DEVICE_ALREADY_BOUND'
  | 'DEVICE_ALREADY_BOUND_ELSEWHERE'
  | 'KEY_ALREADY_BOUND_ELSEWHERE'
  | 'REVOKED_PERMISSION_CANNOT_BE_REVIVED'
  | 'RETIRED_DEVICE_CANNOT_BE_REVIVED';

export interface SyncedStatusProjection {
  readonly tenantId: string;
  readonly legalEntityId: string;
  readonly caseId: string;
  readonly state: 'held' | 'ready';
  readonly revision: number;
  readonly validUntil: string;
  readonly sourceDeviceId: string;
  readonly acceptedSequence: number;
  readonly acceptedAt: string;
  /** Hard protocol guarantees: projection NEVER authorizes payment or remote control. */
  readonly bindingApprovalRemainsLocal: true;
  readonly authorizesPayment: false;
  readonly cloudControlGranted: false;
}

export interface RevocationTombstone {
  readonly tenantId: string;
  readonly legalEntityId: string;
  readonly deviceId: string;
  readonly keyThumbprint: string;
  readonly terminalStatus: 'revoked' | 'retired' | 'wiped';
  readonly recordedAt: string;
  readonly actorId: string;
  readonly reason: string;
}

export interface OpenSyncAuditEvent {
  readonly at: string;
  readonly kind:
    | 'device_bound'
    | 'device_disconnected'
    | 'device_reconnected'
    | 'device_revoked'
    | 'device_retired'
    | 'device_wiped'
    | 'sync_accepted'
    | 'sync_rejected'
    | 'cloud_directive_rejected'
    | 'projections_deleted'
    | 'protocol_paused'
    | 'protocol_resumed'
    | 'support_granted'
    | 'support_revoked'
    | 'recovery_completed';
  readonly tenantId: string | null;
  readonly legalEntityId: string | null;
  readonly deviceId: string | null;
  readonly code: string;
}

export interface PauseState {
  readonly paused: boolean;
  readonly pauseId: string | null;
  readonly pausedAt: string | null;
  readonly pausedByActorId: string | null;
  readonly reason: string | null;
}

export interface RecoverableBackupSnapshot {
  readonly snapshotAt: string;
  readonly localDossierIds: readonly string[];
  readonly bindings: readonly DeviceBinding[];
  readonly supportGrants: readonly SupportAccessGrant[];
  readonly tombstones?: readonly RevocationTombstone[];
  readonly revokedSupportGrantIds?: readonly string[];
  readonly pauseStates?: {
    readonly pauseCounter?: number;
    readonly globalPause: PauseState;
    readonly entityPauses: Readonly<Record<string, PauseState>>;
  };
  readonly replayWatermarks?: {
    readonly seenMessageIdsByDevice: Readonly<Record<string, readonly string[]>>;
    readonly lastSeqByDevice: Readonly<Record<string, number>>;
    readonly lastRevisionByCase: Readonly<Record<string, number>>;
  };
}

export interface RecoveryReport {
  readonly recoveredAt: string;
  readonly localDossiersPreserved: readonly string[];
  readonly activeBindingsRestored: readonly string[];
  readonly blockedRevivalDeviceIds: readonly string[];
  readonly blockedRevivalSupportGrantIds: readonly string[];
  readonly revokedPermissionsRestored: 0;
}

export interface OpenSyncSimulatedReceiverOptions {
  readonly clock: () => Date;
  /** Optional synthetic canaries tested for zero leakage & immediate rejection. */
  readonly canaries?: readonly string[];
  readonly maxMessageBytes?: number;
}

export interface OpenSyncSimulatedReceiver {
  readonly disclaimer: typeof OPEN_SYNC_CONFORMANCE_DISCLAIMER;
  bindDevice(rawBinding: unknown):
    | { readonly ok: true; readonly binding: DeviceBinding }
    | { readonly ok: false; readonly code: DeviceBindRejectCode; readonly message: string };
  ingestRawEnvelope(rawPayload: string | Uint8Array):
    | { readonly ok: true; readonly projection: SyncedStatusProjection }
    | { readonly ok: false; readonly code: OpenSyncRejectCode; readonly message: string };
  ingestEnvelope(envelope: unknown):
    | { readonly ok: true; readonly projection: SyncedStatusProjection }
    | { readonly ok: false; readonly code: OpenSyncRejectCode; readonly message: string };
  rejectCloudDirective(input: {
    readonly directive: string;
    readonly tenantId: string;
    readonly legalEntityId: string;
  }): {
    readonly ok: false;
    readonly code: 'CLOUD_COMMAND_FORBIDDEN';
    readonly bindingApprovalRemainsLocal: true;
    readonly executed: false;
  };
  disconnectDevice(input: {
    readonly tenantId: string;
    readonly legalEntityId: string;
    readonly deviceId: string;
    readonly actorId: string;
    readonly reason: string;
  }): { readonly ok: boolean; readonly localDossiersIntact: true };
  reconnectDevice(input: {
    readonly tenantId: string;
    readonly legalEntityId: string;
    readonly deviceId: string;
    readonly actorId: string;
  }): { readonly ok: boolean; readonly code: string };
  revokeDevice(input: {
    readonly tenantId: string;
    readonly legalEntityId: string;
    readonly deviceId: string;
    readonly actorId: string;
    readonly reason: string;
  }): { readonly ok: boolean; readonly tombstone: RevocationTombstone | null };
  retireDevice(input: {
    readonly tenantId: string;
    readonly legalEntityId: string;
    readonly deviceId: string;
    readonly actorId: string;
    readonly reason: string;
  }): { readonly ok: boolean; readonly tombstone: RevocationTombstone | null; readonly autonomousReturnReady: true };
  wipeDevice(input: {
    readonly tenantId: string;
    readonly legalEntityId: string;
    readonly deviceId: string;
    readonly actorId: string;
    readonly reason: string;
  }): {
    readonly ok: boolean;
    readonly tombstone: RevocationTombstone | null;
    readonly deletedProjectionCount: number;
  };
  deleteSyncedProjections(input: {
    readonly tenantId: string;
    readonly legalEntityId: string;
    readonly actorId: string;
    readonly deviceId?: string;
    readonly caseId?: string;
  }): {
    readonly deletedCount: number;
    readonly tombstonesPreserved: true;
    readonly revokedPermissionsRestored: false;
    readonly localDossiersAffected: false;
  };
  pauseProtocol(
    input:
      | {
          readonly scope: 'global';
          readonly actorId: string;
          readonly reason: string;
        }
      | {
          readonly scope: 'entity';
          readonly tenantId: string;
          readonly legalEntityId: string;
          readonly actorId: string;
          readonly reason: string;
        },
  ): PauseState;
  resumeProtocol(
    input:
      | {
          readonly scope: 'global';
          readonly actorId: string;
          readonly strongConfirmation: StrongConfirmationProof;
        }
      | {
          readonly scope: 'entity';
          readonly tenantId: string;
          readonly legalEntityId: string;
          readonly actorId: string;
          readonly strongConfirmation: StrongConfirmationProof;
        },
  ): { readonly ok: boolean; readonly code: string; readonly pauseState: PauseState };
  grantSupportAccess(rawGrant: unknown):
    | { readonly ok: true; readonly grant: SupportAccessGrant }
    | { readonly ok: false; readonly code: SupportAccessRejectCode; readonly message: string };
  evaluateSupportAccess(input: {
    readonly grantId: string;
    readonly tenantId: string;
    readonly legalEntityId: string;
    readonly supportActorId: string;
    readonly requestedScope: string;
  }): { readonly allowed: boolean; readonly code: string };
  revokeSupportAccess(input: {
    readonly grantId: string;
    readonly actorId: string;
    readonly reason: string;
  }): { readonly ok: boolean };
  exportBackupSnapshot(localDossierIds: readonly string[]): RecoverableBackupSnapshot;
  recoverFromBackupSnapshot(snapshot: RecoverableBackupSnapshot): RecoveryReport;
  pruneExpiredRetention(): {
    readonly purgedProjectionCount: number;
    readonly purgedAuditEventCount: number;
    readonly tombstonesPreserved: true;
    readonly watermarksPreserved: true;
  };
  listProjections(tenantId: string, legalEntityId: string): readonly SyncedStatusProjection[];
  getDeviceBinding(tenantId: string, legalEntityId: string, deviceId: string): DeviceBinding | null;
  getTombstones(): readonly RevocationTombstone[];
  getAuditEvents(): readonly OpenSyncAuditEvent[];
  getPauseState(tenantId?: string, legalEntityId?: string): PauseState;
}

function entityKey(tenantId: string, legalEntityId: string): string {
  return `${tenantId}:${legalEntityId}`;
}

function deviceKey(tenantId: string, legalEntityId: string, deviceId: string): string {
  return `${tenantId}:${legalEntityId}:${deviceId}`;
}

function caseKey(tenantId: string, legalEntityId: string, caseId: string): string {
  return `${tenantId}:${legalEntityId}:${caseId}`;
}

function verifyConfirmationProof(input: {
  readonly proof: StrongConfirmationProof;
  readonly action: 'bind_device' | 'resume_protocol' | 'grant_support';
  readonly tenantId: string;
  readonly legalEntityId: string;
  readonly targetId: string;
  readonly keyOrScopeRef: string;
  readonly expectedActorId: string;
  readonly referenceNowMs: number;
}): { readonly ok: true } | { readonly ok: false; readonly code: 'CONFIRMATION_MISMATCH' | 'CONFIRMATION_STALE_OR_FUTURE' } {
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

/**
 * 100% network-free, deterministic simulated receiver for the Cotejo Open Sync Protocol v1.
 * Zero wall-clock reads (injected `clock`), zero persistence of raw secrets, strict
 * Ed25519 authenticity, monotonic sequence & case revision, device retirement,
 * tombstone-enforced non-revival, bounded support access, and emergency pause mechanism.
 */
export function createOpenSyncSimulatedReceiver(
  options: OpenSyncSimulatedReceiverOptions,
): OpenSyncSimulatedReceiver {
  const {
    clock,
    canaries = [],
    maxMessageBytes = OPEN_SYNC_MAX_MESSAGE_BYTES,
  } = options;
  const canaryMap: Record<string, string> = {};
  for (let idx = 0; idx < canaries.length; idx += 1) {
    canaryMap[`canary_${idx}`] = canaries[idx]!;
  }
  const hasCanaries = canaries.length > 0;

  const bindingsByKey = new Map<string, DeviceBinding>();
  const ownerByDeviceId = new Map<string, { tenantId: string; legalEntityId: string }>();
  const ownerByThumbprint = new Map<
    string,
    { tenantId: string; legalEntityId: string; deviceId: string }
  >();
  const tombstonesByDeviceKey = new Map<string, RevocationTombstone>();
  const tombstonesByThumbprint = new Map<string, RevocationTombstone>();
  const seenMessageIdsByDevice = new Map<string, Set<string>>();
  const lastSeqByDevice = new Map<string, number>();
  const lastRevisionByCase = new Map<string, number>();
  const projectionsByCase = new Map<string, SyncedStatusProjection>();
  const supportGrantsById = new Map<string, SupportAccessGrant>();
  const revokedSupportGrantIds = new Set<string>();
  const auditEvents: OpenSyncAuditEvent[] = [];

  let globalPause: PauseState = {
    paused: false,
    pauseId: null,
    pausedAt: null,
    pausedByActorId: null,
    reason: null,
  };
  const entityPauses = new Map<string, PauseState>();
  let pauseCounter = 0;

  const nowIso = () => clock().toISOString();

  const purgeExpiredRetention = (): {
    readonly purgedProjectionCount: number;
    readonly purgedAuditEventCount: number;
    readonly tombstonesPreserved: true;
    readonly watermarksPreserved: true;
  } => {
    const nowMs = clock().getTime();
    let purgedProjectionCount = 0;
    for (const [ck, proj] of projectionsByCase.entries()) {
      if (nowMs - Date.parse(proj.acceptedAt) >= OPEN_SYNC_PROJECTION_RETENTION_MS) {
        projectionsByCase.delete(ck);
        purgedProjectionCount += 1;
      }
    }

    let purgedAuditEventCount = 0;
    if (auditEvents.length > 0) {
      let writeIdx = 0;
      for (let readIdx = 0; readIdx < auditEvents.length; readIdx += 1) {
        const ev = auditEvents[readIdx]!;
        if (nowMs - Date.parse(ev.at) >= OPEN_SYNC_AUDIT_RETENTION_MS) {
          purgedAuditEventCount += 1;
        } else {
          auditEvents[writeIdx] = ev;
          writeIdx += 1;
        }
      }
      auditEvents.length = writeIdx;
    }

    // Revocation tombstones and replay/revision watermarks are NEVER purged by retention.
    return {
      purgedProjectionCount,
      purgedAuditEventCount,
      tombstonesPreserved: true,
      watermarksPreserved: true,
    };
  };

  const recordAudit = (
    kind: OpenSyncAuditEvent['kind'],
    code: string,
    ctx: { tenantId?: string | null; legalEntityId?: string | null; deviceId?: string | null } = {},
  ) => {
    purgeExpiredRetention();
    auditEvents.push({
      at: nowIso(),
      kind,
      tenantId: ctx.tenantId ?? null,
      legalEntityId: ctx.legalEntityId ?? null,
      deviceId: ctx.deviceId ?? null,
      code,
    });
  };

  const getEffectivePause = (tenantId?: string, legalEntityId?: string): PauseState => {
    if (globalPause.paused) return structuredClone(globalPause);
    if (tenantId && legalEntityId) {
      const ep = entityPauses.get(entityKey(tenantId, legalEntityId));
      if (ep?.paused) return structuredClone(ep);
    }
    return {
      paused: false,
      pauseId: null,
      pausedAt: null,
      pausedByActorId: null,
      reason: null,
    };
  };

  const terminateDevice = (
    terminalStatus: 'revoked' | 'retired' | 'wiped',
    input: {
      readonly tenantId: string;
      readonly legalEntityId: string;
      readonly deviceId: string;
      readonly actorId: string;
      readonly reason: string;
    },
  ): { ok: boolean; tombstone: RevocationTombstone | null; deletedProjectionCount: number } => {
    const dk = deviceKey(input.tenantId, input.legalEntityId, input.deviceId);
    const existing = bindingsByKey.get(dk);
    if (!existing) {
      return { ok: false, tombstone: null, deletedProjectionCount: 0 };
    }
    const at = nowIso();
    const updated: DeviceBinding = {
      ...existing,
      status: terminalStatus,
      statusChangedAt: at,
      statusReason: input.reason,
    };
    bindingsByKey.set(dk, updated);

    const tombstone: RevocationTombstone = {
      tenantId: existing.tenantId,
      legalEntityId: existing.legalEntityId,
      deviceId: existing.deviceId,
      keyThumbprint: existing.keyThumbprint,
      terminalStatus,
      recordedAt: at,
      actorId: input.actorId,
      reason: input.reason,
    };
    tombstonesByDeviceKey.set(dk, tombstone);
    tombstonesByThumbprint.set(existing.keyThumbprint, tombstone);

    let deletedProjectionCount = 0;
    if (terminalStatus === 'wiped') {
      for (const [ck, proj] of projectionsByCase.entries()) {
        if (
          proj.tenantId === existing.tenantId &&
          proj.legalEntityId === existing.legalEntityId &&
          proj.sourceDeviceId === existing.deviceId
        ) {
          projectionsByCase.delete(ck);
          deletedProjectionCount += 1;
        }
      }
      // Also revoke any active support grants on entity wipe for fail-closed hygiene
      for (const [gid, grant] of supportGrantsById.entries()) {
        if (
          grant.tenantId === existing.tenantId &&
          grant.legalEntityId === existing.legalEntityId &&
          grant.status === 'active'
        ) {
          supportGrantsById.set(gid, { ...grant, status: 'revoked', revokedAt: at });
          revokedSupportGrantIds.add(gid);
        }
      }
    }

    const eventKind =
      terminalStatus === 'revoked'
        ? 'device_revoked'
        : terminalStatus === 'retired'
          ? 'device_retired'
          : 'device_wiped';
    recordAudit(eventKind, `DEVICE_${terminalStatus.toUpperCase()}`, {
      tenantId: existing.tenantId,
      legalEntityId: existing.legalEntityId,
      deviceId: existing.deviceId,
    });
    return { ok: true, tombstone: structuredClone(tombstone), deletedProjectionCount };
  };

  const sanitizeAuditId = (val: unknown, schema: z.ZodType<string>): string | null => {
    const parsedId = schema.safeParse(val);
    if (!parsedId.success) return null;
    if (containsSecretMaterial(parsedId.data, canaryMap, hasCanaries)) return null;
    return parsedId.data;
  };

  const evaluateParsedEnvelope = (
    rawObj: unknown,
  ):
    | { readonly ok: true; readonly projection: SyncedStatusProjection }
    | { readonly ok: false; readonly code: OpenSyncRejectCode; readonly message: string } => {
    const reject = (
      code: OpenSyncRejectCode,
      message: string,
      ctx: { tenantId?: string | null; legalEntityId?: string | null; deviceId?: string | null } = {},
    ) => {
      recordAudit('sync_rejected', code, ctx);
      return { ok: false as const, code, message };
    };

    if (!rawObj || typeof rawObj !== 'object' || Array.isArray(rawObj)) {
      return reject('INVALID_ENVELOPE', 'Sync envelope must be a JSON object');
    }

    const recordObj = rawObj as Record<string, unknown>;
    const safeTenant = sanitizeAuditId(recordObj.tenantId, UuidSchema);
    const safeEntity = sanitizeAuditId(recordObj.legalEntityId, UuidSchema);
    const safeDevice = sanitizeAuditId(recordObj.deviceId, OpaqueDeviceIdSchema);
    const auditCtx = { tenantId: safeTenant, legalEntityId: safeEntity, deviceId: safeDevice };

    // 1. Reject cloud commands / remote directives immediately (using sanitized audit identifiers)
    if (
      typeof recordObj.directive === 'string' ||
      typeof recordObj.command === 'string' ||
      typeof recordObj.execute === 'string' ||
      typeof recordObj.action === 'string'
    ) {
      recordAudit('cloud_directive_rejected', 'CLOUD_COMMAND_FORBIDDEN', auditCtx);
      return reject('CLOUD_COMMAND_FORBIDDEN', 'Remote cloud directives are forbidden by protocol', auditCtx);
    }

    // 2. Reject secret / canary material BEFORE accepting any fields; never log untrusted identifiers
    if (containsSecretMaterial(rawObj, canaryMap, hasCanaries)) {
      return reject(
        'SECRET_OR_SENSITIVE_MATERIAL_REJECTED',
        'Secret or sensitive material detected in sync envelope',
        {},
      );
    }

    // 3. Reject any undeclared keys on envelope or payload explicitly (without echoing untrusted key names)
    for (const k of Object.keys(recordObj)) {
      if (!ALLOWED_ENVELOPE_KEYS.has(k)) {
        return reject('UNDECLARED_FIELD_REJECTED', 'Undeclared envelope field rejected', auditCtx);
      }
    }
    if (recordObj.payload && typeof recordObj.payload === 'object' && !Array.isArray(recordObj.payload)) {
      for (const pk of Object.keys(recordObj.payload as Record<string, unknown>)) {
        if (!ALLOWED_PAYLOAD_KEYS.has(pk)) {
          return reject('UNDECLARED_FIELD_REJECTED', 'Undeclared payload field rejected', auditCtx);
        }
      }
    }

    const parsed = OpenSyncEnvelopeSchema.safeParse(rawObj);
    if (!parsed.success) {
      return reject('INVALID_ENVELOPE', 'Envelope failed strict schema validation', auditCtx);
    }
    const env = parsed.data;
    const ctx = { tenantId: env.tenantId, legalEntityId: env.legalEntityId, deviceId: env.deviceId };

    // 4. Pause gate (global or entity)
    if (getEffectivePause(env.tenantId, env.legalEntityId).paused) {
      return reject('PROTOCOL_PAUSED', 'Sync protocol is currently paused', ctx);
    }

    // 5. Device binding & cross-entity / cross-device isolation
    const dk = deviceKey(env.tenantId, env.legalEntityId, env.deviceId);
    const binding = bindingsByKey.get(dk);
    if (!binding) {
      const otherOwner = ownerByDeviceId.get(env.deviceId);
      if (otherOwner) {
        return reject(
          'CROSS_ENTITY_DEVICE_MISMATCH',
          'Device is bound to a different tenant or legal entity',
          ctx,
        );
      }
      const otherKeyOwner = ownerByThumbprint.get(env.keyThumbprint);
      if (otherKeyOwner) {
        return reject(
          otherKeyOwner.tenantId !== env.tenantId || otherKeyOwner.legalEntityId !== env.legalEntityId
            ? 'CROSS_ENTITY_DEVICE_MISMATCH'
            : 'DEVICE_KEY_MISMATCH',
          'Signing key belongs to a different device or entity',
          ctx,
        );
      }
      return reject('UNKNOWN_DEVICE', 'Device is not bound to this legal entity', ctx);
    }

    if (binding.keyThumbprint !== env.keyThumbprint) {
      return reject('DEVICE_KEY_MISMATCH', 'Envelope keyThumbprint does not match bound device key', ctx);
    }

    // 6. Device lifecycle state & tombstone enforcement
    const tombstone =
      tombstonesByDeviceKey.get(dk) ?? tombstonesByThumbprint.get(binding.keyThumbprint);
    if (binding.status === 'revoked' || tombstone?.terminalStatus === 'revoked') {
      return reject('DEVICE_REVOKED', 'Device binding has been revoked', ctx);
    }
    if (binding.status === 'retired' || tombstone?.terminalStatus === 'retired') {
      return reject('DEVICE_RETIRED', 'Device has been retired', ctx);
    }
    if (binding.status === 'wiped' || tombstone?.terminalStatus === 'wiped') {
      return reject('DEVICE_WIPED', 'Device has been wiped', ctx);
    }
    if (binding.status === 'disconnected') {
      return reject('DEVICE_DISCONNECTED', 'Device is currently disconnected', ctx);
    }

    // 7. Disclosure & binding time-window checks
    if (
      binding.disclosureAcknowledgement.contractDigestSha256 !==
      OPEN_SYNC_DISCLOSURE_CONTRACT.contractDigestSha256
    ) {
      return reject('DISCLOSURE_NOT_ACKNOWLEDGED', 'Device binding lacks valid disclosure acknowledgement', ctx);
    }

    const nowMs = clock().getTime();
    if (nowMs < Date.parse(binding.visibleScope.validFrom)) {
      return reject('BINDING_NOT_YET_VALID', 'Device binding is not yet valid', ctx);
    }
    if (nowMs >= Date.parse(binding.visibleScope.validUntil)) {
      return reject('BINDING_EXPIRED', 'Device binding has expired', ctx);
    }

    // 8. Ed25519 signature authenticity (verified BEFORE replay/sequence/revision state checks)
    if (!verifyOpenSyncEnvelopeSignature(env, binding.publicKeyJwk)) {
      return reject('INVALID_SIGNATURE', 'Ed25519 signature verification failed', ctx);
    }

    // 9. Message TTL, clock skew, message expiry, and projected status expiry
    const sentMs = Date.parse(env.sentAt);
    const expiresMs = Date.parse(env.expiresAt);
    if (sentMs > nowMs + OPEN_SYNC_MAX_CLOCK_SKEW_MS) {
      return reject('FUTURE_MESSAGE_TIMESTAMP', 'Envelope sentAt is in the future beyond allowed skew', ctx);
    }
    if (expiresMs <= sentMs || expiresMs - sentMs > OPEN_SYNC_MAX_MESSAGE_TTL_MS) {
      return reject('MESSAGE_TTL_EXCEEDED', 'Envelope TTL is invalid or exceeds protocol maximum', ctx);
    }
    if (nowMs >= expiresMs) {
      return reject('MESSAGE_EXPIRED', 'Sync envelope has expired', ctx);
    }
    const statusValidUntilMs = Date.parse(env.payload.validUntil);
    if (env.payload.state === 'ready' && statusValidUntilMs <= nowMs) {
      return reject('STATUS_ALREADY_EXPIRED', 'Projected ready status is already expired', ctx);
    }

    // 10. Replay protection & per-device monotonic sequence
    const seenIds = seenMessageIdsByDevice.get(dk) ?? new Set<string>();
    if (seenIds.has(env.messageId)) {
      return reject('REPLAY_MESSAGE_ID', 'Duplicate messageId replay rejected', ctx);
    }
    const lastSeq = lastSeqByDevice.get(dk) ?? 0;
    if (env.sequence <= lastSeq) {
      return reject(
        'NON_MONOTONIC_SEQUENCE',
        `Sequence ${env.sequence} is not strictly greater than last accepted sequence ${lastSeq}`,
        ctx,
      );
    }

    // 11. Per-case monotonic revision across all devices in the entity
    const ck = caseKey(env.tenantId, env.legalEntityId, env.payload.caseId);
    const lastRev = lastRevisionByCase.get(ck) ?? 0;
    if (env.payload.revision <= lastRev) {
      return reject(
        'STALE_REVISION_REJECTED',
        `Revision ${env.payload.revision} is not strictly greater than last accepted revision ${lastRev}`,
        ctx,
      );
    }

    // 12. Commit minimal projection ONLY after every single check passes
    seenIds.add(env.messageId);
    seenMessageIdsByDevice.set(dk, seenIds);
    lastSeqByDevice.set(dk, env.sequence);
    lastRevisionByCase.set(ck, env.payload.revision);

    const projection: SyncedStatusProjection = {
      tenantId: env.tenantId,
      legalEntityId: env.legalEntityId,
      caseId: env.payload.caseId,
      state: env.payload.state,
      revision: env.payload.revision,
      validUntil: env.payload.validUntil,
      sourceDeviceId: env.deviceId,
      acceptedSequence: env.sequence,
      acceptedAt: nowIso(),
      bindingApprovalRemainsLocal: true,
      authorizesPayment: false,
      cloudControlGranted: false,
    };
    projectionsByCase.set(ck, projection);
    recordAudit('sync_accepted', 'SYNC_STATUS_ACCEPTED', ctx);
    return { ok: true, projection: structuredClone(projection) };
  };

  return {
    disclaimer: OPEN_SYNC_CONFORMANCE_DISCLAIMER,

    bindDevice(rawBinding: unknown) {
      const parsed = DeviceBindingSchema.safeParse(rawBinding);
      if (!parsed.success) {
        return {
          ok: false,
          code: 'INVALID_BINDING',
          message: 'Device binding failed strict schema validation',
        };
      }
      const binding = parsed.data;
      if (
        binding.status !== 'active' ||
        binding.statusReason !== null ||
        binding.statusChangedAt !== binding.boundAt
      ) {
        return {
          ok: false,
          code: 'INVALID_BINDING',
          message: 'New device bindings must start in active status with matching boundAt timestamp',
        };
      }
      if (Date.parse(binding.boundAt) > clock().getTime() + OPEN_SYNC_MAX_CLOCK_SKEW_MS) {
        return {
          ok: false,
          code: 'CONFIRMATION_STALE_OR_FUTURE',
          message: 'Device binding timestamp cannot be in the future',
        };
      }

      const derivedThumb = computeEd25519JwkThumbprint(binding.publicKeyJwk);
      if (derivedThumb !== binding.keyThumbprint) {
        return {
          ok: false,
          code: 'KEY_THUMBPRINT_MISMATCH',
          message: 'keyThumbprint does not match publicKeyJwk',
        };
      }

      const dk = deviceKey(binding.tenantId, binding.legalEntityId, binding.deviceId);
      const existingTombstone =
        tombstonesByDeviceKey.get(dk) ?? tombstonesByThumbprint.get(binding.keyThumbprint);
      if (existingTombstone) {
        return {
          ok: false,
          code:
            existingTombstone.terminalStatus === 'retired'
              ? 'RETIRED_DEVICE_CANNOT_BE_REVIVED'
              : 'REVOKED_PERMISSION_CANNOT_BE_REVIVED',
          message: `Device or key has a terminal ${existingTombstone.terminalStatus} tombstone and cannot be revived`,
        };
      }

      if (bindingsByKey.has(dk)) {
        return {
          ok: false,
          code: 'DEVICE_ALREADY_BOUND',
          message: 'Device is already bound to this legal entity',
        };
      }

      const existingOwner = ownerByDeviceId.get(binding.deviceId);
      if (
        existingOwner &&
        (existingOwner.tenantId !== binding.tenantId ||
          existingOwner.legalEntityId !== binding.legalEntityId)
      ) {
        return {
          ok: false,
          code: 'DEVICE_ALREADY_BOUND_ELSEWHERE',
          message: 'Device identifier is already bound to another legal entity',
        };
      }

      const existingKeyOwner = ownerByThumbprint.get(binding.keyThumbprint);
      if (
        existingKeyOwner &&
        (existingKeyOwner.tenantId !== binding.tenantId ||
          existingKeyOwner.legalEntityId !== binding.legalEntityId ||
          existingKeyOwner.deviceId !== binding.deviceId)
      ) {
        return {
          ok: false,
          code: 'KEY_ALREADY_BOUND_ELSEWHERE',
          message: 'Ed25519 key is already bound to another device or legal entity',
        };
      }

      // Mandatory disclosure acknowledgement BEFORE binding/syncing
      if (
        binding.disclosureAcknowledgement.contractDigestSha256 !==
          OPEN_SYNC_DISCLOSURE_CONTRACT.contractDigestSha256 ||
        binding.disclosureAcknowledgement.acknowledgedByActorId !== binding.actorId ||
        Date.parse(binding.disclosureAcknowledgement.acknowledgedAt) > Date.parse(binding.boundAt)
      ) {
        return {
          ok: false,
          code: 'DISCLOSURE_NOT_ACKNOWLEDGED',
          message: 'Valid pre-sync disclosure acknowledgement is required before binding',
        };
      }

      // Mandatory strong confirmation bound to (tenantId, legalEntityId, deviceId, keyThumbprint, validFrom, validUntil)
      const confirmCheck = verifyConfirmationProof({
        proof: binding.strongConfirmation,
        action: 'bind_device',
        tenantId: binding.tenantId,
        legalEntityId: binding.legalEntityId,
        targetId: binding.deviceId,
        keyOrScopeRef: buildDeviceBindingConfirmationScopeRef({
          keyThumbprint: binding.keyThumbprint,
          validFrom: binding.visibleScope.validFrom,
          validUntil: binding.visibleScope.validUntil,
        }),
        expectedActorId: binding.actorId,
        referenceNowMs: Date.parse(binding.boundAt),
      });
      if (!confirmCheck.ok) {
        return {
          ok: false,
          code: confirmCheck.code,
          message: 'Strong confirmation verification failed for device binding',
        };
      }

      const storedBinding = structuredClone(binding);
      bindingsByKey.set(dk, storedBinding);
      ownerByDeviceId.set(binding.deviceId, {
        tenantId: binding.tenantId,
        legalEntityId: binding.legalEntityId,
      });
      ownerByThumbprint.set(binding.keyThumbprint, {
        tenantId: binding.tenantId,
        legalEntityId: binding.legalEntityId,
        deviceId: binding.deviceId,
      });
      recordAudit('device_bound', 'DEVICE_BOUND', {
        tenantId: binding.tenantId,
        legalEntityId: binding.legalEntityId,
        deviceId: binding.deviceId,
      });
      return { ok: true, binding: structuredClone(storedBinding) };
    },

    ingestRawEnvelope(rawPayload: string | Uint8Array) {
      const bytes =
        typeof rawPayload === 'string' ? new TextEncoder().encode(rawPayload) : rawPayload;
      if (bytes.byteLength > maxMessageBytes) {
        recordAudit('sync_rejected', 'MESSAGE_TOO_LARGE');
        return {
          ok: false,
          code: 'MESSAGE_TOO_LARGE',
          message: `Sync message exceeds maximum ${maxMessageBytes} bytes`,
        };
      }
      if (
        bytes.includes(0x00) ||
        (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
      ) {
        recordAudit('sync_rejected', 'BOM_OR_NUL_REJECTED');
        return {
          ok: false,
          code: 'BOM_OR_NUL_REJECTED',
          message: 'UTF-8 BOM and NUL bytes are forbidden in sync messages',
        };
      }
      let text: string;
      try {
        text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        recordAudit('sync_rejected', 'INVALID_JSON');
        return { ok: false, code: 'INVALID_JSON', message: 'Invalid UTF-8 encoding' };
      }
      if (hasDuplicateJsonKeys(text)) {
        recordAudit('sync_rejected', 'DUPLICATE_JSON_KEY');
        return { ok: false, code: 'DUPLICATE_JSON_KEY', message: 'Duplicate JSON object keys are forbidden' };
      }
      let decoded: unknown;
      try {
        decoded = JSON.parse(text);
      } catch {
        recordAudit('sync_rejected', 'INVALID_JSON');
        return { ok: false, code: 'INVALID_JSON', message: 'Malformed JSON payload' };
      }
      return evaluateParsedEnvelope(decoded);
    },

    ingestEnvelope(envelope: unknown) {
      return evaluateParsedEnvelope(envelope);
    },

    rejectCloudDirective(input) {
      recordAudit('cloud_directive_rejected', 'CLOUD_COMMAND_FORBIDDEN', {
        tenantId: sanitizeAuditId(input.tenantId, UuidSchema),
        legalEntityId: sanitizeAuditId(input.legalEntityId, UuidSchema),
      });
      return {
        ok: false,
        code: 'CLOUD_COMMAND_FORBIDDEN',
        bindingApprovalRemainsLocal: true,
        executed: false,
      };
    },

    disconnectDevice(input) {
      const dk = deviceKey(input.tenantId, input.legalEntityId, input.deviceId);
      const existing = bindingsByKey.get(dk);
      if (!existing || existing.status !== 'active') {
        return { ok: false, localDossiersIntact: true };
      }
      bindingsByKey.set(dk, {
        ...existing,
        status: 'disconnected',
        statusChangedAt: nowIso(),
        statusReason: input.reason,
      });
      recordAudit('device_disconnected', 'DEVICE_DISCONNECTED', {
        tenantId: existing.tenantId,
        legalEntityId: existing.legalEntityId,
        deviceId: existing.deviceId,
      });
      return { ok: true, localDossiersIntact: true };
    },

    reconnectDevice(input) {
      const dk = deviceKey(input.tenantId, input.legalEntityId, input.deviceId);
      const existing = bindingsByKey.get(dk);
      if (!existing) return { ok: false, code: 'UNKNOWN_DEVICE' };
      const tombstone =
        tombstonesByDeviceKey.get(dk) ?? tombstonesByThumbprint.get(existing.keyThumbprint);
      if (tombstone) {
        return {
          ok: false,
          code:
            tombstone.terminalStatus === 'retired'
              ? 'RETIRED_DEVICE_CANNOT_BE_REVIVED'
              : 'REVOKED_PERMISSION_CANNOT_BE_REVIVED',
        };
      }
      if (existing.status !== 'disconnected') {
        return { ok: false, code: `CANNOT_RECONNECT_FROM_${existing.status.toUpperCase()}` };
      }
      bindingsByKey.set(dk, {
        ...existing,
        status: 'active',
        statusChangedAt: nowIso(),
        statusReason: null,
      });
      recordAudit('device_reconnected', 'DEVICE_RECONNECTED', {
        tenantId: existing.tenantId,
        legalEntityId: existing.legalEntityId,
        deviceId: existing.deviceId,
      });
      return { ok: true, code: 'DEVICE_RECONNECTED' };
    },

    revokeDevice(input) {
      const res = terminateDevice('revoked', input);
      return { ok: res.ok, tombstone: res.tombstone };
    },

    retireDevice(input) {
      const res = terminateDevice('retired', input);
      return { ok: res.ok, tombstone: res.tombstone, autonomousReturnReady: true };
    },

    wipeDevice(input) {
      return terminateDevice('wiped', input);
    },

    deleteSyncedProjections(input) {
      purgeExpiredRetention();
      let deletedCount = 0;
      for (const [ck, proj] of projectionsByCase.entries()) {
        if (proj.tenantId !== input.tenantId || proj.legalEntityId !== input.legalEntityId) continue;
        if (input.deviceId && proj.sourceDeviceId !== input.deviceId) continue;
        if (input.caseId && proj.caseId !== input.caseId) continue;
        projectionsByCase.delete(ck);
        deletedCount += 1;
      }
      // Note: tombstonesByDeviceKey, tombstonesByThumbprint, lastSeqByDevice, and
      // lastRevisionByCase are intentionally preserved so deletion NEVER revives permissions
      // or permits replaying stale revisions.
      recordAudit('projections_deleted', 'PROJECTIONS_DELETED', {
        tenantId: input.tenantId,
        legalEntityId: input.legalEntityId,
        deviceId: input.deviceId ?? null,
      });
      return {
        deletedCount,
        tombstonesPreserved: true,
        revokedPermissionsRestored: false,
        localDossiersAffected: false,
      };
    },

    pauseProtocol(input) {
      pauseCounter += 1;
      const state: PauseState = {
        paused: true,
        pauseId: `pause-${String(pauseCounter).padStart(4, '0')}-${crypto.randomUUID()}`,
        pausedAt: nowIso(),
        pausedByActorId: input.actorId,
        reason: input.reason,
      };
      if (input.scope === 'global') {
        globalPause = state;
        recordAudit('protocol_paused', 'GLOBAL_PROTOCOL_PAUSED');
      } else {
        entityPauses.set(entityKey(input.tenantId, input.legalEntityId), state);
        recordAudit('protocol_paused', 'ENTITY_PROTOCOL_PAUSED', {
          tenantId: input.tenantId,
          legalEntityId: input.legalEntityId,
        });
      }
      return structuredClone(state);
    },

    resumeProtocol(input) {
      const targetPause =
        input.scope === 'global'
          ? globalPause
          : entityPauses.get(entityKey(input.tenantId, input.legalEntityId));

      if (!targetPause?.paused || !targetPause.pauseId) {
        return {
          ok: false,
          code: 'NOT_PAUSED',
          pauseState:
            input.scope === 'global'
              ? getEffectivePause()
              : getEffectivePause(input.tenantId, input.legalEntityId),
        };
      }

      const check = verifyConfirmationProof({
        proof: input.strongConfirmation,
        action: 'resume_protocol',
        tenantId:
          input.scope === 'entity' ? input.tenantId : '00000000-0000-4000-8000-000000000000',
        legalEntityId:
          input.scope === 'entity' ? input.legalEntityId : '00000000-0000-4000-8000-000000000000',
        targetId: targetPause.pauseId,
        keyOrScopeRef: input.scope,
        expectedActorId: input.actorId,
        referenceNowMs: clock().getTime(),
      });
      if (!check.ok) {
        return {
          ok: false,
          code: check.code,
          pauseState: structuredClone(targetPause),
        };
      }

      const cleared: PauseState = {
        paused: false,
        pauseId: null,
        pausedAt: null,
        pausedByActorId: null,
        reason: null,
      };
      if (input.scope === 'global') {
        globalPause = cleared;
        recordAudit('protocol_resumed', 'GLOBAL_PROTOCOL_RESUMED');
      } else {
        entityPauses.set(entityKey(input.tenantId, input.legalEntityId), cleared);
        recordAudit('protocol_resumed', 'ENTITY_PROTOCOL_RESUMED', {
          tenantId: input.tenantId,
          legalEntityId: input.legalEntityId,
        });
      }
      return { ok: true, code: 'PROTOCOL_RESUMED', pauseState: structuredClone(cleared) };
    },

    grantSupportAccess(rawGrant: unknown) {
      if (rawGrant && typeof rawGrant === 'object' && Array.isArray((rawGrant as Record<string, unknown>).scopes)) {
        const rawScopes = (rawGrant as Record<string, unknown>).scopes as unknown[];
        const allowed = new Set<string>(SupportScopeSchema.options);
        if (rawScopes.some((s) => typeof s !== 'string' || !allowed.has(s))) {
          return {
            ok: false,
            code: 'FORBIDDEN_SUPPORT_SCOPE',
            message: 'Support access is strictly limited to read-only technical diagnostics',
          };
        }
      }

      const parsed = SupportAccessGrantSchema.safeParse(rawGrant);
      if (!parsed.success) {
        return {
          ok: false,
          code: 'INVALID_SUPPORT_GRANT',
          message: 'Support grant failed strict schema validation',
        };
      }
      const grant = parsed.data;
      if (getEffectivePause(grant.tenantId, grant.legalEntityId).paused) {
        return {
          ok: false,
          code: 'PROTOCOL_PAUSED',
          message: 'Cannot grant support access while sync protocol is paused',
        };
      }
      if (grant.status !== 'active' || grant.revokedAt !== null) {
        return {
          ok: false,
          code: 'INVALID_SUPPORT_GRANT',
          message: 'New support grants must start active',
        };
      }
      if (revokedSupportGrantIds.has(grant.grantId)) {
        return {
          ok: false,
          code: 'SUPPORT_ACCESS_REVOKED',
          message: 'Revoked support grant cannot be revived',
        };
      }
      if (supportGrantsById.has(grant.grantId)) {
        return {
          ok: false,
          code: 'INVALID_SUPPORT_GRANT',
          message: 'Support grant identifier already exists',
        };
      }

      const fromMs = Date.parse(grant.validFrom);
      const untilMs = Date.parse(grant.validUntil);
      if (untilMs <= fromMs || untilMs - fromMs > OPEN_SYNC_MAX_SUPPORT_TTL_MS) {
        return {
          ok: false,
          code: 'SUPPORT_TTL_EXCEEDS_LIMIT',
          message: 'Support access duration cannot exceed 4 hours',
        };
      }

      const confirm = verifyConfirmationProof({
        proof: grant.strongConfirmation,
        action: 'grant_support',
        tenantId: grant.tenantId,
        legalEntityId: grant.legalEntityId,
        targetId: grant.supportActorId,
        keyOrScopeRef: buildSupportConfirmationScopeRef({
          grantId: grant.grantId,
          scopes: grant.scopes,
          validFrom: grant.validFrom,
          validUntil: grant.validUntil,
        }),
        expectedActorId: grant.grantedByActorId,
        referenceNowMs: clock().getTime(),
      });
      if (!confirm.ok) {
        return {
          ok: false,
          code: 'CONFIRMATION_MISMATCH',
          message: 'Strong owner confirmation failed for temporary support access',
        };
      }

      const storedGrant = structuredClone(grant);
      supportGrantsById.set(grant.grantId, storedGrant);
      recordAudit('support_granted', 'SUPPORT_GRANTED', {
        tenantId: grant.tenantId,
        legalEntityId: grant.legalEntityId,
      });
      return { ok: true, grant: structuredClone(storedGrant) };
    },

    evaluateSupportAccess(input) {
      if (getEffectivePause(input.tenantId, input.legalEntityId).paused) {
        return { allowed: false, code: 'PROTOCOL_PAUSED' };
      }
      const allowedScopes = new Set<string>(SupportScopeSchema.options);
      if (!allowedScopes.has(input.requestedScope)) {
        return { allowed: false, code: 'FORBIDDEN_SUPPORT_SCOPE' };
      }
      const grant = supportGrantsById.get(input.grantId);
      if (!grant) return { allowed: false, code: 'SUPPORT_GRANT_NOT_FOUND' };
      if (grant.tenantId !== input.tenantId || grant.legalEntityId !== input.legalEntityId) {
        return { allowed: false, code: 'CROSS_ENTITY_SUPPORT_MISMATCH' };
      }
      if (grant.supportActorId !== input.supportActorId) {
        return { allowed: false, code: 'SUPPORT_GRANT_NOT_FOUND' };
      }
      if (grant.status !== 'active' || revokedSupportGrantIds.has(grant.grantId)) {
        return { allowed: false, code: 'SUPPORT_ACCESS_REVOKED' };
      }
      if (!grant.scopes.includes(input.requestedScope as SupportScope)) {
        return { allowed: false, code: 'FORBIDDEN_SUPPORT_SCOPE' };
      }
      const nowMs = clock().getTime();
      if (nowMs < Date.parse(grant.validFrom)) {
        return { allowed: false, code: 'SUPPORT_ACCESS_NOT_YET_VALID' };
      }
      if (nowMs >= Date.parse(grant.validUntil)) {
        return { allowed: false, code: 'SUPPORT_ACCESS_EXPIRED' };
      }
      return { allowed: true, code: 'SUPPORT_ACCESS_ALLOWED' };
    },

    revokeSupportAccess(input) {
      const grant = supportGrantsById.get(input.grantId);
      if (!grant) return { ok: false };
      supportGrantsById.set(input.grantId, {
        ...grant,
        status: 'revoked',
        revokedAt: nowIso(),
      });
      revokedSupportGrantIds.add(input.grantId);
      recordAudit('support_revoked', 'SUPPORT_REVOKED', {
        tenantId: grant.tenantId,
        legalEntityId: grant.legalEntityId,
      });
      return { ok: true };
    },

    exportBackupSnapshot(localDossierIds: readonly string[]): RecoverableBackupSnapshot {
      purgeExpiredRetention();
      const seenMessageIds: Record<string, readonly string[]> = {};
      for (const [dk, ids] of seenMessageIdsByDevice.entries()) {
        seenMessageIds[dk] = [...ids];
      }
      const lastSeq: Record<string, number> = {};
      for (const [dk, seq] of lastSeqByDevice.entries()) {
        lastSeq[dk] = seq;
      }
      const lastRevision: Record<string, number> = {};
      for (const [ck, rev] of lastRevisionByCase.entries()) {
        lastRevision[ck] = rev;
      }
      const activeEntityPauses: Record<string, PauseState> = {};
      for (const [ek, ep] of entityPauses.entries()) {
        if (ep.paused) {
          activeEntityPauses[ek] = structuredClone(ep);
        }
      }
      return {
        snapshotAt: nowIso(),
        localDossierIds: [...localDossierIds],
        bindings: [...bindingsByKey.values()].map((b) => structuredClone(b)),
        supportGrants: [...supportGrantsById.values()].map((g) => structuredClone(g)),
        tombstones: [...tombstonesByDeviceKey.values()].map((t) => structuredClone(t)),
        revokedSupportGrantIds: [...revokedSupportGrantIds],
        pauseStates: {
          pauseCounter,
          globalPause: structuredClone(globalPause),
          entityPauses: activeEntityPauses,
        },
        replayWatermarks: {
          seenMessageIdsByDevice: seenMessageIds,
          lastSeqByDevice: lastSeq,
          lastRevisionByCase: lastRevision,
        },
      };
    },

    recoverFromBackupSnapshot(snapshot: RecoverableBackupSnapshot): RecoveryReport {
      purgeExpiredRetention();
      const activeBindingsRestored: string[] = [];
      const blockedRevivalDeviceIds: string[] = [];
      const blockedRevivalSupportGrantIds: string[] = [];

      // Restore active emergency pauses fail-closed FIRST (never clearing a live pause)
      const isValidActivePause = (p: PauseState | undefined): p is PauseState =>
        Boolean(
          p &&
            p.paused === true &&
            typeof p.pauseId === 'string' &&
            p.pauseId.length > 0 &&
            typeof p.pausedAt === 'string' &&
            IsoUtcMsSchema.safeParse(p.pausedAt).success &&
            typeof p.pausedByActorId === 'string' &&
            OpaqueActorIdSchema.safeParse(p.pausedByActorId).success &&
            typeof p.reason === 'string' &&
            p.reason.trim().length > 0,
        );
      const syncPauseCounter = (pauseId: string) => {
        const m = /^pause-(\d+)(?:-[0-9a-f-]+)?$/.exec(pauseId);
        if (m) {
          const num = Number.parseInt(m[1]!, 10);
          if (Number.isSafeInteger(num) && num > pauseCounter) {
            pauseCounter = num;
          }
        }
      };
      if (snapshot.pauseStates) {
        if (
          typeof snapshot.pauseStates.pauseCounter === 'number' &&
          Number.isSafeInteger(snapshot.pauseStates.pauseCounter) &&
          snapshot.pauseStates.pauseCounter > pauseCounter
        ) {
          pauseCounter = snapshot.pauseStates.pauseCounter;
        }
        if (isValidActivePause(snapshot.pauseStates.globalPause) && !globalPause.paused) {
          globalPause = structuredClone(snapshot.pauseStates.globalPause);
          if (globalPause.pauseId) syncPauseCounter(globalPause.pauseId);
        }
        if (snapshot.pauseStates.entityPauses && typeof snapshot.pauseStates.entityPauses === 'object') {
          for (const [ek, ep] of Object.entries(snapshot.pauseStates.entityPauses)) {
            if (isValidActivePause(ep) && !entityPauses.get(ek)?.paused) {
              entityPauses.set(ek, structuredClone(ep));
              if (ep.pauseId) syncPauseCounter(ep.pauseId);
            }
          }
        }
      }

      // Restore permanent tombstones and revoked support IDs monotonically first
      if (snapshot.tombstones) {
        for (const t of snapshot.tombstones) {
          if (
            !UuidSchema.safeParse(t.tenantId).success ||
            !UuidSchema.safeParse(t.legalEntityId).success ||
            !OpaqueDeviceIdSchema.safeParse(t.deviceId).success ||
            !Base64Url43Schema.safeParse(t.keyThumbprint).success ||
            !IsoUtcMsSchema.safeParse(t.recordedAt).success ||
            (t.terminalStatus !== 'revoked' &&
              t.terminalStatus !== 'retired' &&
              t.terminalStatus !== 'wiped')
          ) {
            continue;
          }
          const dk = deviceKey(t.tenantId, t.legalEntityId, t.deviceId);
          if (!tombstonesByDeviceKey.has(dk)) {
            tombstonesByDeviceKey.set(dk, { ...t });
          }
          if (!tombstonesByThumbprint.has(t.keyThumbprint)) {
            tombstonesByThumbprint.set(t.keyThumbprint, { ...t });
          }
          if (!ownerByDeviceId.has(t.deviceId)) {
            ownerByDeviceId.set(t.deviceId, {
              tenantId: t.tenantId,
              legalEntityId: t.legalEntityId,
            });
          }
          if (!ownerByThumbprint.has(t.keyThumbprint)) {
            ownerByThumbprint.set(t.keyThumbprint, {
              tenantId: t.tenantId,
              legalEntityId: t.legalEntityId,
              deviceId: t.deviceId,
            });
          }
        }
      }

      if (snapshot.revokedSupportGrantIds) {
        for (const gid of snapshot.revokedSupportGrantIds) {
          if (UuidSchema.safeParse(gid).success) {
            revokedSupportGrantIds.add(gid);
          }
        }
      }

      // Restore replay, sequence, and revision watermarks monotonically (never rolling back newer live values)
      if (snapshot.replayWatermarks) {
        for (const [dk, ids] of Object.entries(snapshot.replayWatermarks.seenMessageIdsByDevice)) {
          if (!Array.isArray(ids)) continue;
          const liveSet = seenMessageIdsByDevice.get(dk) ?? new Set<string>();
          for (const mid of ids) {
            if (UuidV4LowerSchema.safeParse(mid).success) {
              liveSet.add(mid);
            }
          }
          if (liveSet.size > 0) {
            seenMessageIdsByDevice.set(dk, liveSet);
          }
        }
        for (const [dk, seq] of Object.entries(snapshot.replayWatermarks.lastSeqByDevice)) {
          if (typeof seq === 'number' && Number.isSafeInteger(seq) && seq > 0) {
            const liveSeq = lastSeqByDevice.get(dk) ?? 0;
            if (seq > liveSeq) {
              lastSeqByDevice.set(dk, seq);
            }
          }
        }
        for (const [ck, rev] of Object.entries(snapshot.replayWatermarks.lastRevisionByCase)) {
          if (typeof rev === 'number' && Number.isSafeInteger(rev) && rev > 0) {
            const liveRev = lastRevisionByCase.get(ck) ?? 0;
            if (rev > liveRev) {
              lastRevisionByCase.set(ck, rev);
            }
          }
        }
      }

      for (const rawB of snapshot.bindings) {
        const parsedB = DeviceBindingSchema.safeParse(rawB);
        if (!parsedB.success) continue;
        const b = parsedB.data;
        if (computeEd25519JwkThumbprint(b.publicKeyJwk) !== b.keyThumbprint) {
          blockedRevivalDeviceIds.push(b.deviceId);
          continue;
        }
        const dk = deviceKey(b.tenantId, b.legalEntityId, b.deviceId);
        const existingDeviceOwner = ownerByDeviceId.get(b.deviceId);
        if (
          existingDeviceOwner &&
          (existingDeviceOwner.tenantId !== b.tenantId ||
            existingDeviceOwner.legalEntityId !== b.legalEntityId)
        ) {
          blockedRevivalDeviceIds.push(b.deviceId);
          continue;
        }
        const existingKeyOwner = ownerByThumbprint.get(b.keyThumbprint);
        if (
          existingKeyOwner &&
          (existingKeyOwner.tenantId !== b.tenantId ||
            existingKeyOwner.legalEntityId !== b.legalEntityId ||
            existingKeyOwner.deviceId !== b.deviceId)
        ) {
          blockedRevivalDeviceIds.push(b.deviceId);
          continue;
        }
        const tombstone =
          tombstonesByDeviceKey.get(dk) ?? tombstonesByThumbprint.get(b.keyThumbprint);
        if (tombstone || b.status === 'revoked' || b.status === 'retired' || b.status === 'wiped') {
          blockedRevivalDeviceIds.push(b.deviceId);
          if (
            tombstone &&
            (tombstone.tenantId !== b.tenantId ||
              tombstone.legalEntityId !== b.legalEntityId ||
              tombstone.deviceId !== b.deviceId)
          ) {
            continue;
          }
          const effectiveTombstone: RevocationTombstone = tombstone ?? {
            tenantId: b.tenantId,
            legalEntityId: b.legalEntityId,
            deviceId: b.deviceId,
            keyThumbprint: b.keyThumbprint,
            terminalStatus: b.status === 'retired' ? 'retired' : b.status === 'wiped' ? 'wiped' : 'revoked',
            recordedAt: b.statusChangedAt,
            actorId: b.actorId,
            reason: b.statusReason ?? 'restored_terminal_tombstone',
          };
          tombstonesByDeviceKey.set(dk, effectiveTombstone);
          tombstonesByThumbprint.set(b.keyThumbprint, effectiveTombstone);
          bindingsByKey.set(dk, {
            ...b,
            status: effectiveTombstone.terminalStatus,
            statusChangedAt: effectiveTombstone.recordedAt,
            statusReason: effectiveTombstone.reason,
          });
          continue;
        }
        // Never overwrite a live disconnected binding back to active or swap keys on a live device
        const live = bindingsByKey.get(dk);
        if (live && (live.status === 'disconnected' || live.keyThumbprint !== b.keyThumbprint)) {
          blockedRevivalDeviceIds.push(b.deviceId);
          continue;
        }
        // Verify disclosure & strong confirmation (including authorized validity window) before restoring
        const confirmOk = verifyConfirmationProof({
          proof: b.strongConfirmation,
          action: 'bind_device',
          tenantId: b.tenantId,
          legalEntityId: b.legalEntityId,
          targetId: b.deviceId,
          keyOrScopeRef: buildDeviceBindingConfirmationScopeRef({
            keyThumbprint: b.keyThumbprint,
            validFrom: b.visibleScope.validFrom,
            validUntil: b.visibleScope.validUntil,
          }),
          expectedActorId: b.actorId,
          referenceNowMs: Date.parse(b.boundAt),
        }).ok;
        if (
          !confirmOk ||
          b.disclosureAcknowledgement.contractDigestSha256 !==
            OPEN_SYNC_DISCLOSURE_CONTRACT.contractDigestSha256 ||
          b.disclosureAcknowledgement.acknowledgedByActorId !== b.actorId ||
          Date.parse(b.disclosureAcknowledgement.acknowledgedAt) > Date.parse(b.boundAt)
        ) {
          blockedRevivalDeviceIds.push(b.deviceId);
          continue;
        }
        bindingsByKey.set(dk, structuredClone(b));
        ownerByDeviceId.set(b.deviceId, { tenantId: b.tenantId, legalEntityId: b.legalEntityId });
        ownerByThumbprint.set(b.keyThumbprint, {
          tenantId: b.tenantId,
          legalEntityId: b.legalEntityId,
          deviceId: b.deviceId,
        });
        if (b.status === 'active') {
          activeBindingsRestored.push(b.deviceId);
        }
      }

      const nowMs = clock().getTime();
      for (const rawG of snapshot.supportGrants) {
        const parsedG = SupportAccessGrantSchema.safeParse(rawG);
        if (!parsedG.success) continue;
        const g = parsedG.data;
        if (revokedSupportGrantIds.has(g.grantId) || g.status === 'revoked' || g.revokedAt !== null) {
          revokedSupportGrantIds.add(g.grantId);
          blockedRevivalSupportGrantIds.push(g.grantId);
          continue;
        }
        const existingGrant = supportGrantsById.get(g.grantId);
        if (
          existingGrant &&
          (existingGrant.tenantId !== g.tenantId ||
            existingGrant.legalEntityId !== g.legalEntityId ||
            existingGrant.supportActorId !== g.supportActorId)
        ) {
          blockedRevivalSupportGrantIds.push(g.grantId);
          continue;
        }
        const fromMs = Date.parse(g.validFrom);
        const untilMs = Date.parse(g.validUntil);
        const ttl = untilMs - fromMs;
        if (ttl <= 0 || ttl > OPEN_SYNC_MAX_SUPPORT_TTL_MS) {
          blockedRevivalSupportGrantIds.push(g.grantId);
          continue;
        }
        // Verify original owner strong confirmation binding (including authorized validity window)
        const expectedSupportDigest = computeStrongConfirmationDigest({
          action: 'grant_support',
          tenantId: g.tenantId,
          legalEntityId: g.legalEntityId,
          targetId: g.supportActorId,
          keyOrScopeRef: buildSupportConfirmationScopeRef({
            grantId: g.grantId,
            scopes: g.scopes,
            validFrom: g.validFrom,
            validUntil: g.validUntil,
          }),
          method: g.strongConfirmation.method,
          challengeHash: g.strongConfirmation.challengeHash,
          confirmedByActorId: g.strongConfirmation.confirmedByActorId,
          confirmedAt: g.strongConfirmation.confirmedAt,
        });
        const digestA = Buffer.from(expectedSupportDigest, 'utf8');
        const digestB = Buffer.from(g.strongConfirmation.confirmationDigest, 'utf8');
        const confirmedMs = Date.parse(g.strongConfirmation.confirmedAt);
        const supportConfirmValid =
          g.strongConfirmation.confirmedByActorId === g.grantedByActorId &&
          digestA.length === digestB.length &&
          crypto.timingSafeEqual(digestA, digestB) &&
          confirmedMs <= untilMs &&
          confirmedMs <= nowMs + OPEN_SYNC_MAX_CLOCK_SKEW_MS;
        if (!supportConfirmValid) {
          blockedRevivalSupportGrantIds.push(g.grantId);
          continue;
        }
        supportGrantsById.set(g.grantId, structuredClone(g));
      }

      recordAudit('recovery_completed', 'RECOVERY_WITHOUT_PERMISSION_REVIVAL');
      return {
        recoveredAt: nowIso(),
        localDossiersPreserved: [...snapshot.localDossierIds],
        activeBindingsRestored,
        blockedRevivalDeviceIds,
        blockedRevivalSupportGrantIds,
        revokedPermissionsRestored: 0,
      };
    },

    pruneExpiredRetention() {
      return purgeExpiredRetention();
    },

    listProjections(tenantId: string, legalEntityId: string) {
      purgeExpiredRetention();
      return [...projectionsByCase.values()]
        .filter((p) => p.tenantId === tenantId && p.legalEntityId === legalEntityId)
        .map((p) => structuredClone(p));
    },

    getDeviceBinding(tenantId: string, legalEntityId: string, deviceId: string) {
      const binding = bindingsByKey.get(deviceKey(tenantId, legalEntityId, deviceId));
      return binding ? structuredClone(binding) : null;
    },

    getTombstones() {
      return [...tombstonesByDeviceKey.values()].map((t) => structuredClone(t));
    },

    getAuditEvents() {
      purgeExpiredRetention();
      return auditEvents.map((ev) => structuredClone(ev));
    },

    getPauseState(tenantId?: string, legalEntityId?: string) {
      return getEffectivePause(tenantId, legalEntityId);
    },
  };
}

// ---------------------------------------------------------------------------
// Section 6: Device Local Outbox Queue (Queued Revocation & Out-of-Order Retries)
// ---------------------------------------------------------------------------

export interface QueuedSyncItem {
  readonly envelope: OpenSyncEnvelope;
  readonly rawCanonical: string;
  status: 'queued' | 'delivered' | 'rejected' | 'cancelled_on_revocation';
  rejectCode: OpenSyncRejectCode | null;
}

export interface DeviceSyncOutbox {
  readonly deviceId: string;
  enqueue(envelope: OpenSyncEnvelope): QueuedSyncItem;
  cancelAllOnRevocation(): number;
  deliverNext(receiver: OpenSyncSimulatedReceiver, index?: number): QueuedSyncItem | null;
  retryItem(receiver: OpenSyncSimulatedReceiver, index: number): QueuedSyncItem | null;
  getItems(): readonly QueuedSyncItem[];
}

export function createDeviceSyncOutbox(deviceId: string): DeviceSyncOutbox {
  const items: QueuedSyncItem[] = [];
  let revoked = false;

  const attemptDelivery = (
    target: QueuedSyncItem,
    receiver: OpenSyncSimulatedReceiver,
  ): QueuedSyncItem => {
    const res = receiver.ingestRawEnvelope(target.rawCanonical);
    if (res.ok) {
      target.status = 'delivered';
      target.rejectCode = null;
    } else {
      target.status = 'rejected';
      target.rejectCode = res.code;
    }
    return structuredClone(target);
  };

  return {
    deviceId,

    enqueue(envelope: OpenSyncEnvelope): QueuedSyncItem {
      const item: QueuedSyncItem = {
        envelope: structuredClone(envelope),
        rawCanonical: serializeCanonicalOpenSyncEnvelope(envelope),
        status: revoked ? 'cancelled_on_revocation' : 'queued',
        rejectCode: revoked ? 'DEVICE_REVOKED' : null,
      };
      items.push(item);
      return structuredClone(item);
    },

    cancelAllOnRevocation(): number {
      revoked = true;
      let cancelled = 0;
      for (const item of items) {
        if (item.status === 'queued' || item.status === 'rejected') {
          item.status = 'cancelled_on_revocation';
          item.rejectCode = 'DEVICE_REVOKED';
          cancelled += 1;
        }
      }
      return cancelled;
    },

    deliverNext(receiver: OpenSyncSimulatedReceiver, index?: number): QueuedSyncItem | null {
      if (revoked) return null;
      const target =
        index !== undefined
          ? items[index]
          : items.find((it) => it.status === 'queued');
      if (!target || target.status !== 'queued') return null;
      return attemptDelivery(target, receiver);
    },

    retryItem(receiver: OpenSyncSimulatedReceiver, index: number): QueuedSyncItem | null {
      if (revoked) return null;
      const target = items[index];
      if (!target || target.status === 'cancelled_on_revocation') return null;
      return attemptDelivery(target, receiver);
    },

    getItems() {
      return items.map((it) => structuredClone(it));
    },
  };
}

// ---------------------------------------------------------------------------
// Section 7: Conformance Vector Verification Helper
// ---------------------------------------------------------------------------

export const ConformanceVectorFileSchema = z
  .object({
    vectorId: z.string().min(1),
    description: z.string().min(1),
    evaluatedAt: IsoUtcMsSchema,
    preconditions: z
      .object({
        seedEvaluatedAt: IsoUtcMsSchema.optional(),
        seedEnvelopes: z.array(z.unknown()).optional(),
        revokeDeviceIds: z
          .array(
            z.object({
              tenantId: UuidSchema,
              legalEntityId: UuidSchema,
              deviceId: OpaqueDeviceIdSchema,
            }),
          )
          .optional(),
        pauseGlobal: z.boolean().optional(),
      })
      .optional(),
    envelope: z.unknown().optional(),
    rawEnvelope: z.string().optional(),
    expected: z.object({
      accepted: z.boolean(),
      code: z.string().optional(),
    }),
  })
  .strict()
  .refine(
    (v) => v.envelope !== undefined || v.rawEnvelope !== undefined,
    { message: 'Vector must provide either envelope or rawEnvelope' },
  );
export type ConformanceVectorFile = z.infer<typeof ConformanceVectorFileSchema>;

export const ConformanceTrustBindingsFileSchema = z
  .object({
    schemaVersion: z.literal('cotejo.open_sync_conformance_bindings.v1'),
    syntheticOnly: z.literal(true),
    disclosureContractDigestSha256: Sha256HexSchema,
    bindings: z.array(DeviceBindingSchema).min(1),
  })
  .strict();
export type ConformanceTrustBindingsFile = z.infer<typeof ConformanceTrustBindingsFileSchema>;

export function runConformanceVector(
  trustBindings: ConformanceTrustBindingsFile,
  vector: ConformanceVectorFile,
): { readonly passed: boolean; readonly actualAccepted: boolean; readonly actualCode: string } {
  const parsedTrust = ConformanceTrustBindingsFileSchema.parse(trustBindings);
  const parsedVector = ConformanceVectorFileSchema.parse(vector);
  if (parsedTrust.disclosureContractDigestSha256 !== OPEN_SYNC_DISCLOSURE_CONTRACT.contractDigestSha256) {
    return { passed: false, actualAccepted: false, actualCode: 'DISCLOSURE_DIGEST_DRIFT' };
  }

  let now = new Date(parsedVector.preconditions?.seedEvaluatedAt ?? parsedVector.evaluatedAt);

  const receiver = createOpenSyncSimulatedReceiver({ clock: () => now });
  for (const binding of parsedTrust.bindings) {
    const bound = receiver.bindDevice(binding);
    if (!bound.ok) {
      return { passed: false, actualAccepted: false, actualCode: `BIND_FAILED:${bound.code}` };
    }
  }

  if (parsedVector.preconditions?.seedEnvelopes) {
    for (const seed of parsedVector.preconditions.seedEnvelopes) {
      const res = receiver.ingestRawEnvelope(JSON.stringify(seed));
      if (!res.ok) {
        return { passed: false, actualAccepted: false, actualCode: `SEED_FAILED:${res.code}` };
      }
    }
  }

  if (parsedVector.preconditions?.revokeDeviceIds) {
    for (const target of parsedVector.preconditions.revokeDeviceIds) {
      receiver.revokeDevice({
        ...target,
        actorId: 'owner@synthetic.example',
        reason: 'conformance_vector_precondition',
      });
    }
  }

  if (parsedVector.preconditions?.pauseGlobal) {
    receiver.pauseProtocol({
      scope: 'global',
      actorId: 'owner@synthetic.example',
      reason: 'conformance_vector_pause',
    });
  }

  now = new Date(parsedVector.evaluatedAt);
  const rawPayload =
    parsedVector.rawEnvelope !== undefined
      ? parsedVector.rawEnvelope
      : JSON.stringify(parsedVector.envelope);
  const result = receiver.ingestRawEnvelope(rawPayload);
  const actualAccepted = result.ok;
  const actualCode = result.ok ? 'SYNC_STATUS_ACCEPTED' : result.code;

  const passed =
    actualAccepted === parsedVector.expected.accepted &&
    (parsedVector.expected.code === undefined || actualCode === parsedVector.expected.code);

  return { passed, actualAccepted, actualCode };
}
