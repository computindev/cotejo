import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  IsoCalendarDateSchema,
  IsoUtcTimestampSchema,
  NormalizedRutSchema,
  RPETC_CONTRACT_VERSION,
  RPETC_ENVIRONMENTS,
  RPETC_MAX_REPORT_WINDOW_DAYS,
  RpetcAccessContextSchema,
  RpetcEnvironmentSchema,
  calendarDaysInclusive,
  evaluateRpetcAccessReadiness,
  type RpetcAccessContext,
  type RpetcDebtorScope,
  type RpetcEnvironment,
} from '../rpetc/contract.js';

// ---------------------------------------------------------------------------
// Closed Operation Catalog & Fixed Official Destinations (Criterion 1)
// ---------------------------------------------------------------------------

export const LOCAL_CONNECTOR_SCHEMA_VERSION = 'cotejo.local_connector.v1' as const;
export const LOCAL_CONNECTOR_PURPOSE = 'rpetc_debtor_cessions_check' as const;
export const LOCAL_SIGNER_PURPOSE = 'sii_rpetc_seed_auth' as const;

export const LocalConnectorOperationSchema = z.enum([
  'rpetc_auth_seed',
  'rpetc_auth_exchange_token',
  'create_debtor_report',
  'get_report_status',
  'download_report',
]);
export type LocalConnectorOperation = z.infer<typeof LocalConnectorOperationSchema>;

export const LOCAL_CONNECTOR_MAINTAINED_SIGNER_LIBRARIES: ReadonlySet<string> = new Set([
  'os-native-keychain-v2',
  'pkcs11-maintained-v3',
  'tpm2-tss-maintained-v4',
]);

export interface LocalConnectorCatalogEntry {
  readonly operation: LocalConnectorOperation;
  readonly environment: RpetcEnvironment;
  readonly allowedHost: string;
  readonly allowedMethod: 'GET' | 'POST';
  readonly fixedPathTemplate: string;
  readonly purpose: typeof LOCAL_CONNECTOR_PURPOSE;
  readonly requiresSigner: boolean;
  readonly requiredRpetcScope: RpetcDebtorScope | null;
}

function hostFromUrl(rawUrl: string): string {
  return new URL(rawUrl).hostname;
}

function buildCatalogForEnvironment(
  env: RpetcEnvironment,
): Readonly<Record<LocalConnectorOperation, LocalConnectorCatalogEntry>> {
  const envInfo = RPETC_ENVIRONMENTS[env];
  const apiHost = hostFromUrl(envInfo.apiBaseUrl);
  const authHost = envInfo.authReferenceHost;
  return Object.freeze({
    rpetc_auth_seed: Object.freeze({
      operation: 'rpetc_auth_seed' as const,
      environment: env,
      allowedHost: authHost,
      allowedMethod: 'GET' as const,
      fixedPathTemplate: '/DTEWS/CrSeed.jws',
      purpose: LOCAL_CONNECTOR_PURPOSE,
      requiresSigner: false,
      requiredRpetcScope: null,
    }),
    rpetc_auth_exchange_token: Object.freeze({
      operation: 'rpetc_auth_exchange_token' as const,
      environment: env,
      allowedHost: authHost,
      allowedMethod: 'POST' as const,
      fixedPathTemplate: '/DTEWS/GetTokenFromSeed.jws',
      purpose: LOCAL_CONNECTOR_PURPOSE,
      requiresSigner: true,
      requiredRpetcScope: null,
    }),
    create_debtor_report: Object.freeze({
      operation: 'create_debtor_report' as const,
      environment: env,
      allowedHost: apiHost,
      allowedMethod: 'POST' as const,
      fixedPathTemplate: '/recursos/v1/rpetc/deudor/informes',
      purpose: LOCAL_CONNECTOR_PURPOSE,
      requiresSigner: false,
      requiredRpetcScope: 'rpetc:debtor:report:create' as const,
    }),
    get_report_status: Object.freeze({
      operation: 'get_report_status' as const,
      environment: env,
      allowedHost: apiHost,
      allowedMethod: 'GET' as const,
      fixedPathTemplate: '/recursos/v1/rpetc/deudor/informes/{taskId}/estado',
      purpose: LOCAL_CONNECTOR_PURPOSE,
      requiresSigner: false,
      requiredRpetcScope: 'rpetc:debtor:report:status' as const,
    }),
    download_report: Object.freeze({
      operation: 'download_report' as const,
      environment: env,
      allowedHost: apiHost,
      allowedMethod: 'GET' as const,
      fixedPathTemplate: '/recursos/v1/rpetc/deudor/informes/{taskId}/descarga',
      purpose: LOCAL_CONNECTOR_PURPOSE,
      requiresSigner: false,
      requiredRpetcScope: 'rpetc:debtor:report:download' as const,
    }),
  });
}

export const LOCAL_CONNECTOR_CATALOG: Readonly<
  Record<RpetcEnvironment, Readonly<Record<LocalConnectorOperation, LocalConnectorCatalogEntry>>>
> = Object.freeze({
  certification: buildCatalogForEnvironment('certification'),
  production: buildCatalogForEnvironment('production'),
});

// ---------------------------------------------------------------------------
// Strict Schemas: Authorization, Signer Posture, Commands, Key Domains
// ---------------------------------------------------------------------------

const OpaqueIdSchema = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/, 'Expected opaque identifier');
const Sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/, 'Expected 64-char lowercase SHA-256 hex');
const SafeIssuerSchema = z.string().trim().min(3).max(160);

export const LocalConnectorAuthorizationSchema = z
  .object({
    grantId: OpaqueIdSchema,
    deviceId: OpaqueIdSchema,
    environment: RpetcEnvironmentSchema,
    issuer: SafeIssuerSchema,
    certificateSerialHash: Sha256HexSchema,
    legalEntityId: OpaqueIdSchema,
    debtorRut: NormalizedRutSchema,
    actorRut: NormalizedRutSchema,
    purpose: z.literal(LOCAL_CONNECTOR_PURPOSE),
    operations: z.array(LocalConnectorOperationSchema).min(1),
    allowedPeriodFrom: IsoCalendarDateSchema,
    allowedPeriodTo: IsoCalendarDateSchema,
    grantedAt: IsoUtcTimestampSchema,
    validUntil: IsoUtcTimestampSchema,
    status: z.enum(['active', 'revoked']),
    revokedAt: IsoUtcTimestampSchema.nullable(),
  })
  .strict()
  .superRefine((val, ctx) => {
    const span = calendarDaysInclusive(val.allowedPeriodFrom, val.allowedPeriodTo);
    if (span < 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['allowedPeriodTo'],
        message: 'allowedPeriodTo must be on or after allowedPeriodFrom',
      });
    }
    if (Date.parse(val.validUntil) <= Date.parse(val.grantedAt)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['validUntil'],
        message: 'validUntil must be strictly after grantedAt',
      });
    }
  });
export type LocalConnectorAuthorization = z.infer<typeof LocalConnectorAuthorizationSchema>;

export const SignerInterfaceKindSchema = z.enum([
  'os_keychain',
  'pkcs11_hsm',
  'tpm2',
  'software_file_exportable',
]);
export type SignerInterfaceKind = z.infer<typeof SignerInterfaceKindSchema>;

export const LocalSignerPostureSchema = z
  .object({
    signerId: OpaqueIdSchema,
    interfaceKind: SignerInterfaceKindSchema,
    keyExportable: z.boolean(),
    hardwareBacked: z.boolean(),
    libraryName: z.string().trim().min(1).max(128),
    libraryVersion: z.string().trim().min(1).max(64),
    libraryMaintained: z.boolean(),
    issuer: SafeIssuerSchema,
    certificateSerialHash: Sha256HexSchema,
    actorRut: NormalizedRutSchema,
    environment: RpetcEnvironmentSchema,
    keyDomain: z.literal('auth_signing'),
  })
  .strict();
export type LocalSignerPosture = z.infer<typeof LocalSignerPostureSchema>;

/**
 * Restricted SII seed signing challenge: ONLY accepts numeric SII seeds bound to
 * an explicit grant, actor, debtor, environment, and certificate serial hash.
 * Free-form messages, XML invoices, or payment payloads are rejected by construction.
 */
export const OfficialSiiSeedChallengeSchema = z
  .object({
    kind: z.literal('sii_rpetc_seed_challenge'),
    signerPurpose: z.literal(LOCAL_SIGNER_PURPOSE),
    environment: RpetcEnvironmentSchema,
    seed: z.string().regex(/^[0-9]{8,32}$/, 'Expected numeric official SII seed'),
    grantId: OpaqueIdSchema,
    actorRut: NormalizedRutSchema,
    debtorRut: NormalizedRutSchema,
    certificateSerialHash: Sha256HexSchema,
    issuedAt: IsoUtcTimestampSchema,
  })
  .strict();
export type OfficialSiiSeedChallenge = z.infer<typeof OfficialSiiSeedChallengeSchema>;

export interface LocalSignerSignatureResult {
  readonly ok: true;
  readonly algorithm: 'ed25519-sii-seed-v1' | 'ecdsa-p256-sii-seed-v1';
  readonly keyDomain: 'auth_signing';
  readonly certificateSerialHash: string;
  readonly signatureBase64: string;
}

export interface LocalSignerFailureResult {
  readonly ok: false;
  readonly code:
    | 'ARBITRARY_SIGNING_FORBIDDEN'
    | 'EXPORTABLE_KEY_REJECTED'
    | 'UNMAINTAINED_SIGNER_LIBRARY'
    | 'UNTRUSTED_SIGNER_INTERFACE'
    | 'KEY_DOMAIN_VIOLATION'
    | 'SIGNER_IDENTITY_MISMATCH';
  readonly message: string;
  readonly fallbackChannel: 'manual_file_upload';
}

export interface RestrictedLocalSigner {
  readonly posture: LocalSignerPosture;
  signOfficialSeed(
    rawChallenge: unknown,
  ): LocalSignerSignatureResult | LocalSignerFailureResult;
}

/**
 * Strict closed command accepted from untrusted callers (UI/cloud/agent).
 * `.strict()` rejects raw URLs, arbitrary hosts, headers, code, scripts,
 * free-form messages to sign, or injected tokens.
 */
export const LocalConnectorCommandSchema = z.discriminatedUnion('operation', [
  z
    .object({
      operation: z.literal('create_debtor_report'),
      grantId: OpaqueIdSchema,
      environment: RpetcEnvironmentSchema,
      debtorRut: NormalizedRutSchema,
      actorRut: NormalizedRutSchema,
      periodFrom: IsoCalendarDateSchema,
      periodTo: IsoCalendarDateSchema,
      idempotencyKey: OpaqueIdSchema,
    })
    .strict(),
  z
    .object({
      operation: z.literal('get_report_status'),
      grantId: OpaqueIdSchema,
      environment: RpetcEnvironmentSchema,
      debtorRut: NormalizedRutSchema,
      actorRut: NormalizedRutSchema,
      taskId: OpaqueIdSchema,
    })
    .strict(),
  z
    .object({
      operation: z.literal('download_report'),
      grantId: OpaqueIdSchema,
      environment: RpetcEnvironmentSchema,
      debtorRut: NormalizedRutSchema,
      actorRut: NormalizedRutSchema,
      taskId: OpaqueIdSchema,
    })
    .strict(),
]);
export type LocalConnectorCommand = z.infer<typeof LocalConnectorCommandSchema>;

// ---------------------------------------------------------------------------
// 3-Domain Key Separation & Contextual AEAD Local Storage (Criterion 3)
// ---------------------------------------------------------------------------

export const KeyDomainSchema = z.enum([
  'device_identity',
  'auth_signing',
  'local_storage_encryption',
]);
export type KeyDomain = z.infer<typeof KeyDomainSchema>;

export const ContextualAadSchema = z
  .object({
    schemaVersion: z.literal(LOCAL_CONNECTOR_SCHEMA_VERSION),
    protectionMode: z.enum(['native_os_store', 'contextual_aead_v1']),
    keyVersion: z.string().regex(/^v[1-9][0-9]*$/),
    deviceId: OpaqueIdSchema,
    legalEntityId: OpaqueIdSchema,
    actorRut: NormalizedRutSchema,
    environment: RpetcEnvironmentSchema,
    recordKind: z.enum(['connector_binding', 'revocation_ledger', 'device_state']),
  })
  .strict();
export type ContextualAad = z.infer<typeof ContextualAadSchema>;

export const SealedLocalRecordSchema = z
  .object({
    schemaVersion: z.literal(LOCAL_CONNECTOR_SCHEMA_VERSION),
    keyDomain: z.literal('local_storage_encryption'),
    keyVersion: z.string().regex(/^v[1-9][0-9]*$/),
    protectionMode: z.enum(['native_os_store', 'contextual_aead_v1']),
    aad: ContextualAadSchema,
    ivBase64: z.string().min(12),
    authTagBase64: z.string().min(16),
    ciphertextBase64: z.string().min(1),
    sealedAt: IsoUtcTimestampSchema,
  })
  .strict();
export type SealedLocalRecord = z.infer<typeof SealedLocalRecordSchema>;

const FORBIDDEN_SECRET_KEY_RE =
  /token|secret|password|cookie|bearer|privatekey|passphrase|refresh|seedSignature/i;

export function assertNoForbiddenSecretFields(value: unknown, label = 'payload'): void {
  const seen = new Set<unknown>();
  const walk = (node: unknown, currentPath: string): void => {
    if (node === null || typeof node !== 'object') return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        walk(node[i], `${currentPath}[${i}]`);
      }
      return;
    }
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (FORBIDDEN_SECRET_KEY_RE.test(k)) {
        throw new Error(`FORBIDDEN_PERSISTENT_SECRET: disallowed field "${currentPath}.${k}"`);
      }
      walk(v, `${currentPath}.${k}`);
    }
  };
  walk(value, label);
}

export interface LocalConnectorKeyRing {
  readonly deviceId: string;
  readonly devicePublicKeyPem: string;
  readonly activeStorageKeyVersion: string;
  readonly retired: boolean;
  /** Sign a local device attestation ONLY under `device_identity` domain. */
  signDeviceAttestation(
    domain: KeyDomain,
    payload: { readonly deviceId: string; readonly grantId: string; readonly issuedAt: string },
  ): { readonly ok: true; readonly signatureBase64: string } | { readonly ok: false; readonly code: 'KEY_DOMAIN_VIOLATION' | 'DEVICE_RETIRED' };
  verifyDeviceAttestation(
    payload: { readonly deviceId: string; readonly grantId: string; readonly issuedAt: string },
    signatureBase64: string,
  ): boolean;
  /** Encrypt indispensable local persistent metadata with contextual AEAD + keyVersion. */
  sealPersistentRecord(
    domain: KeyDomain,
    context: Omit<ContextualAad, 'schemaVersion' | 'keyVersion'>,
    plaintextRecord: Record<string, unknown>,
    sealedAt: Date,
  ): SealedLocalRecord;
  /** Decrypt contextual AEAD record; fails closed on tampering or context mismatch. */
  unsealPersistentRecord(
    domain: KeyDomain,
    expectedContext: Omit<ContextualAad, 'schemaVersion' | 'keyVersion'>,
    sealed: SealedLocalRecord,
  ):
    | { readonly ok: true; readonly data: Record<string, unknown>; readonly keyVersion: string }
    | {
        readonly ok: false;
        readonly code:
          | 'KEY_DOMAIN_VIOLATION'
          | 'DEVICE_RETIRED'
          | 'UNKNOWN_KEY_VERSION'
          | 'CONTEXTUAL_AEAD_AUTH_FAILED';
      };
  /** Rotate local storage encryption key (`vN` -> `v(N+1)`) and optionally retire old decrypt keys. */
  rotateStorageKey(options?: { readonly retirePreviousKeys?: boolean }): string;
  /** Permanently retire this device key ring (loss/withdrawal). */
  retireDevice(): void;
}

export interface ProtectedKeyRingRecord {
  readonly deviceId: string;
  readonly devicePrivateKeyDer: Uint8Array;
  readonly devicePublicKeyPem: string;
  readonly versionCounter: number;
  readonly activeVersion: string;
  readonly storageKeys: Readonly<Record<string, Uint8Array>>;
  readonly retired: boolean;
}

/**
 * Abstraction for the OS/hardware protected key store (e.g. macOS Keychain,
 * Linux Secret Service / TPM2 sealed store, Windows DPAPI). Restores versioned
 * device & local-storage encryption keys across process restarts without ever
 * exposing keys in plaintext config files or connector outputs.
 */
export interface LocalProtectedKeyStore {
  load(deviceId: string): ProtectedKeyRingRecord | null;
  save(record: ProtectedKeyRingRecord): void;
}

export function createSimulatedProtectedKeyStore(): LocalProtectedKeyStore {
  const entries = new Map<string, ProtectedKeyRingRecord>();
  return {
    load(deviceId) {
      const existing = entries.get(deviceId);
      if (!existing) return null;
      const clonedKeys: Record<string, Uint8Array> = {};
      for (const [ver, bytes] of Object.entries(existing.storageKeys)) {
        clonedKeys[ver] = Uint8Array.from(bytes);
      }
      return {
        ...existing,
        devicePrivateKeyDer: Uint8Array.from(existing.devicePrivateKeyDer),
        storageKeys: clonedKeys,
      };
    },
    save(record) {
      const clonedKeys: Record<string, Uint8Array> = {};
      for (const [ver, bytes] of Object.entries(record.storageKeys)) {
        clonedKeys[ver] = Uint8Array.from(bytes);
      }
      entries.set(record.deviceId, {
        ...record,
        devicePrivateKeyDer: Uint8Array.from(record.devicePrivateKeyDer),
        storageKeys: clonedKeys,
      });
    },
  };
}

export function createLocalConnectorKeyRing(options: {
  readonly deviceId: string;
  readonly protectedKeyStore?: LocalProtectedKeyStore;
}): LocalConnectorKeyRing {
  const { deviceId, protectedKeyStore } = options;
  const restored = protectedKeyStore?.load(deviceId) ?? null;

  let devicePrivateKey: crypto.KeyObject;
  let devicePublicKey: crypto.KeyObject;
  let devicePublicKeyPem: string;
  const storageKeys = new Map<string, Buffer>();
  let versionCounter: number;
  let activeVersion: string;
  let retired: boolean;

  function saveState(): void {
    if (!protectedKeyStore) return;
    const serializedKeys: Record<string, Uint8Array> = {};
    for (const [ver, buf] of storageKeys.entries()) {
      serializedKeys[ver] = Uint8Array.from(buf);
    }
    const privDer = retired
      ? new Uint8Array(0)
      : Uint8Array.from(devicePrivateKey.export({ type: 'pkcs8', format: 'der' }));
    protectedKeyStore.save({
      deviceId,
      devicePrivateKeyDer: privDer,
      devicePublicKeyPem,
      versionCounter,
      activeVersion,
      storageKeys: serializedKeys,
      retired,
    });
  }

  if (restored) {
    devicePublicKeyPem = restored.devicePublicKeyPem;
    devicePublicKey = crypto.createPublicKey(devicePublicKeyPem);
    retired = restored.retired;
    devicePrivateKey = retired
      ? crypto.generateKeyPairSync('ed25519').privateKey
      : crypto.createPrivateKey({
          key: Buffer.from(restored.devicePrivateKeyDer),
          format: 'der',
          type: 'pkcs8',
        });
    versionCounter = restored.versionCounter;
    activeVersion = restored.activeVersion;
    for (const [ver, bytes] of Object.entries(restored.storageKeys)) {
      storageKeys.set(ver, Buffer.from(bytes));
    }
  } else {
    const devicePair = crypto.generateKeyPairSync('ed25519');
    devicePrivateKey = devicePair.privateKey;
    devicePublicKey = devicePair.publicKey;
    devicePublicKeyPem = devicePublicKey.export({ type: 'spki', format: 'pem' }).toString();
    versionCounter = 1;
    activeVersion = `v${versionCounter}`;
    storageKeys.set(activeVersion, crypto.randomBytes(32));
    retired = false;
    saveState();
  }

  return {
    deviceId,
    devicePublicKeyPem,
    get activeStorageKeyVersion() {
      return activeVersion;
    },
    get retired() {
      return retired;
    },

    signDeviceAttestation(domain, payload) {
      if (domain !== 'device_identity') {
        return { ok: false, code: 'KEY_DOMAIN_VIOLATION' };
      }
      if (retired) {
        return { ok: false, code: 'DEVICE_RETIRED' };
      }
      const canonical = Buffer.from(JSON.stringify(payload), 'utf8');
      const sig = crypto.sign(null, canonical, devicePrivateKey);
      return { ok: true, signatureBase64: sig.toString('base64') };
    },

    verifyDeviceAttestation(payload, signatureBase64) {
      if (retired) return false;
      const canonical = Buffer.from(JSON.stringify(payload), 'utf8');
      return crypto.verify(
        null,
        canonical,
        devicePublicKey,
        Buffer.from(signatureBase64, 'base64'),
      );
    },

    sealPersistentRecord(domain, context, plaintextRecord, sealedAt) {
      if (domain !== 'local_storage_encryption') {
        throw new Error('KEY_DOMAIN_VIOLATION: expected local_storage_encryption');
      }
      if (retired) {
        throw new Error('DEVICE_RETIRED: cannot seal persistent record on retired device');
      }
      assertNoForbiddenSecretFields(plaintextRecord, 'persistent_record');
      const key = storageKeys.get(activeVersion);
      if (!key) {
        throw new Error('UNKNOWN_KEY_VERSION');
      }
      const aad: ContextualAad = ContextualAadSchema.parse({
        ...context,
        schemaVersion: LOCAL_CONNECTOR_SCHEMA_VERSION,
        keyVersion: activeVersion,
      });
      const aadBytes = Buffer.from(JSON.stringify(aad), 'utf8');
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(aadBytes);
      const plaintext = Buffer.from(JSON.stringify(plaintextRecord), 'utf8');
      const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      const tag = cipher.getAuthTag();

      return SealedLocalRecordSchema.parse({
        schemaVersion: LOCAL_CONNECTOR_SCHEMA_VERSION,
        keyDomain: 'local_storage_encryption',
        keyVersion: activeVersion,
        protectionMode: aad.protectionMode,
        aad,
        ivBase64: iv.toString('base64'),
        authTagBase64: tag.toString('base64'),
        ciphertextBase64: ciphertext.toString('base64'),
        sealedAt: sealedAt.toISOString(),
      });
    },

    unsealPersistentRecord(domain, expectedContext, sealed) {
      if (domain !== 'local_storage_encryption') {
        return { ok: false, code: 'KEY_DOMAIN_VIOLATION' };
      }
      if (retired) {
        return { ok: false, code: 'DEVICE_RETIRED' };
      }
      const parsed = SealedLocalRecordSchema.safeParse(sealed);
      if (!parsed.success) {
        return { ok: false, code: 'CONTEXTUAL_AEAD_AUTH_FAILED' };
      }
      const key = storageKeys.get(parsed.data.keyVersion);
      if (!key) {
        return { ok: false, code: 'UNKNOWN_KEY_VERSION' };
      }
      const expectedAad: ContextualAad = ContextualAadSchema.parse({
        ...expectedContext,
        schemaVersion: LOCAL_CONNECTOR_SCHEMA_VERSION,
        keyVersion: parsed.data.keyVersion,
      });
      const aadBytes = Buffer.from(JSON.stringify(expectedAad), 'utf8');
      try {
        const decipher = crypto.createDecipheriv(
          'aes-256-gcm',
          key,
          Buffer.from(parsed.data.ivBase64, 'base64'),
        );
        decipher.setAAD(aadBytes);
        decipher.setAuthTag(Buffer.from(parsed.data.authTagBase64, 'base64'));
        const decrypted = Buffer.concat([
          decipher.update(Buffer.from(parsed.data.ciphertextBase64, 'base64')),
          decipher.final(),
        ]);
        const data = JSON.parse(decrypted.toString('utf8')) as Record<string, unknown>;
        assertNoForbiddenSecretFields(data, 'unsealed_record');
        return { ok: true, data, keyVersion: parsed.data.keyVersion };
      } catch {
        return { ok: false, code: 'CONTEXTUAL_AEAD_AUTH_FAILED' };
      }
    },

    rotateStorageKey(rotateOpts) {
      if (retired) {
        throw new Error('DEVICE_RETIRED: cannot rotate key on retired device');
      }
      const previousKeys = [...storageKeys.keys()];
      versionCounter += 1;
      activeVersion = `v${versionCounter}`;
      storageKeys.set(activeVersion, crypto.randomBytes(32));
      if (rotateOpts?.retirePreviousKeys) {
        for (const oldVer of previousKeys) {
          const oldBuf = storageKeys.get(oldVer);
          if (oldBuf) oldBuf.fill(0);
          storageKeys.delete(oldVer);
        }
      }
      saveState();
      return activeVersion;
    },

    retireDevice() {
      retired = true;
      for (const buf of storageKeys.values()) {
        buf.fill(0);
      }
      storageKeys.clear();
      saveState();
    },
  };
}

// ---------------------------------------------------------------------------
// Restricted Local Signer Posture Gate & Simulated Signer Double (Criterion 2)
// ---------------------------------------------------------------------------

export interface LocalSignerPostureVerdict {
  readonly allowed: boolean;
  readonly blockers: readonly (
    | 'EXPORTABLE_KEY_REJECTED'
    | 'UNMAINTAINED_SIGNER_LIBRARY'
    | 'UNTRUSTED_SIGNER_INTERFACE'
    | 'KEY_DOMAIN_VIOLATION'
  )[];
  readonly fallbackChannel: 'manual_file_upload' | null;
}

export function evaluateLocalSignerPosture(rawPosture: unknown): LocalSignerPostureVerdict {
  const parsed = LocalSignerPostureSchema.safeParse(rawPosture);
  if (!parsed.success) {
    return {
      allowed: false,
      blockers: ['UNTRUSTED_SIGNER_INTERFACE'],
      fallbackChannel: 'manual_file_upload',
    };
  }
  const posture = parsed.data;
  const blockers: (
    | 'EXPORTABLE_KEY_REJECTED'
    | 'UNMAINTAINED_SIGNER_LIBRARY'
    | 'UNTRUSTED_SIGNER_INTERFACE'
    | 'KEY_DOMAIN_VIOLATION'
  )[] = [];

  if (posture.keyExportable) {
    blockers.push('EXPORTABLE_KEY_REJECTED');
  }
  if (posture.interfaceKind === 'software_file_exportable') {
    blockers.push('UNTRUSTED_SIGNER_INTERFACE');
  }
  if (
    !posture.libraryMaintained ||
    !LOCAL_CONNECTOR_MAINTAINED_SIGNER_LIBRARIES.has(posture.libraryName)
  ) {
    blockers.push('UNMAINTAINED_SIGNER_LIBRARY');
  }
  if (posture.keyDomain !== 'auth_signing') {
    blockers.push('KEY_DOMAIN_VIOLATION');
  }

  return {
    allowed: blockers.length === 0,
    blockers,
    fallbackChannel: blockers.length === 0 ? null : 'manual_file_upload',
  };
}

/**
 * Deterministic simulated signer double for tests: creates an isolated Ed25519
 * `auth_signing` key inside its closure (never exported!) and refuses any input
 * other than a strictly validated `OfficialSiiSeedChallenge`.
 */
export function createSimulatedRestrictedSigner(
  rawPosture: LocalSignerPosture,
): RestrictedLocalSigner {
  const posture = LocalSignerPostureSchema.parse(rawPosture);
  const { privateKey } = crypto.generateKeyPairSync('ed25519');

  return {
    posture,
    signOfficialSeed(rawChallenge) {
      const postureCheck = evaluateLocalSignerPosture(posture);
      if (!postureCheck.allowed) {
        return {
          ok: false,
          code: postureCheck.blockers[0] ?? 'UNTRUSTED_SIGNER_INTERFACE',
          message: `Signer posture rejected for automatic mode: ${postureCheck.blockers.join(', ')}; use manual file upload`,
          fallbackChannel: 'manual_file_upload',
        };
      }

      const parsed = OfficialSiiSeedChallengeSchema.safeParse(rawChallenge);
      if (!parsed.success) {
        return {
          ok: false,
          code: 'ARBITRARY_SIGNING_FORBIDDEN',
          message: 'Local signer ONLY signs official numeric SII RPETC seed challenges',
          fallbackChannel: 'manual_file_upload',
        };
      }

      const challenge = parsed.data;
      if (
        challenge.actorRut !== posture.actorRut ||
        challenge.environment !== posture.environment ||
        challenge.certificateSerialHash !== posture.certificateSerialHash
      ) {
        return {
          ok: false,
          code: 'SIGNER_IDENTITY_MISMATCH',
          message: 'Seed challenge actor, environment, or certificate serial does not match signer',
          fallbackChannel: 'manual_file_upload',
        };
      }

      const canonical = Buffer.from(JSON.stringify(challenge), 'utf8');
      const sig = crypto.sign(null, canonical, privateKey);
      return {
        ok: true,
        algorithm: 'ed25519-sii-seed-v1',
        keyDomain: 'auth_signing',
        certificateSerialHash: posture.certificateSerialHash,
        signatureBase64: sig.toString('base64'),
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Egress Policy Revalidation & Permission Widening Guard (Criterion 1)
// ---------------------------------------------------------------------------

export type LocalConnectorBlockCode =
  | 'UNTRUSTED_COMMAND_REJECTED'
  | 'FREE_DESTINATION_REJECTED'
  | 'REDIRECT_REJECTED'
  | 'GRANT_NOT_FOUND'
  | 'DEVICE_RETIRED'
  | 'DEVICE_MISMATCH'
  | 'PERMISSION_REVOKED'
  | 'PERMISSION_EXPIRED'
  | 'PERMISSION_NOT_YET_VALID'
  | 'PERMISSION_WIDENING_BLOCKED'
  | 'OPERATION_NOT_ALLOWED'
  | 'ENVIRONMENT_MISMATCH'
  | 'ISSUER_MISMATCH'
  | 'CERTIFICATE_MISMATCH'
  | 'DEBTOR_MISMATCH'
  | 'ACTOR_MISMATCH'
  | 'PERIOD_OUT_OF_AUTHORIZED_INTERVAL'
  | 'TASK_SCOPE_UNKNOWN'
  | 'EXPORTABLE_KEY_REJECTED'
  | 'UNMAINTAINED_SIGNER_LIBRARY'
  | 'UNTRUSTED_SIGNER_INTERFACE'
  | 'KEY_DOMAIN_VIOLATION'
  | 'ARBITRARY_SIGNING_FORBIDDEN'
  | 'SIGNER_IDENTITY_MISMATCH'
  | 'UPSTREAM_REJECTED'
  | 'RPETC_ACCESS_BLOCKED';

/**
 * Verifies that `currentPolicy` did NOT widen any dimension of `originalGrant`
 * (immutable binding: operations, interval, expiry, entity, actor, issuer, environment, device).
 * Narrowing (e.g. removing an operation, shortening validUntil, or revoking) is allowed;
 * widening is strictly blocked.
 */
export function detectPermissionWidening(
  originalGrant: LocalConnectorAuthorization,
  currentPolicy: LocalConnectorAuthorization,
): readonly string[] {
  const violations: string[] = [];
  if (currentPolicy.grantId !== originalGrant.grantId) violations.push('grantId');
  if (currentPolicy.deviceId !== originalGrant.deviceId) violations.push('deviceId');
  if (currentPolicy.environment !== originalGrant.environment) violations.push('environment');
  if (currentPolicy.issuer !== originalGrant.issuer) violations.push('issuer');
  if (currentPolicy.certificateSerialHash !== originalGrant.certificateSerialHash) {
    violations.push('certificateSerialHash');
  }
  if (currentPolicy.legalEntityId !== originalGrant.legalEntityId) violations.push('legalEntityId');
  if (currentPolicy.debtorRut !== originalGrant.debtorRut) violations.push('debtorRut');
  if (currentPolicy.actorRut !== originalGrant.actorRut) violations.push('actorRut');
  if (currentPolicy.purpose !== originalGrant.purpose) violations.push('purpose');

  const origOps = new Set(originalGrant.operations);
  for (const op of currentPolicy.operations) {
    if (!origOps.has(op)) {
      violations.push(`operation:${op}`);
    }
  }
  if (currentPolicy.allowedPeriodFrom < originalGrant.allowedPeriodFrom) {
    violations.push('allowedPeriodFrom');
  }
  if (currentPolicy.allowedPeriodTo > originalGrant.allowedPeriodTo) {
    violations.push('allowedPeriodTo');
  }
  if (Date.parse(currentPolicy.validUntil) > Date.parse(originalGrant.validUntil)) {
    violations.push('validUntil');
  }
  if (Date.parse(currentPolicy.grantedAt) < Date.parse(originalGrant.grantedAt)) {
    violations.push('grantedAt');
  }
  if (originalGrant.status === 'revoked' && currentPolicy.status === 'active') {
    violations.push('revocation_reverted');
  }
  return violations;
}

// ---------------------------------------------------------------------------
// Outbound-Only Simulated Transport Port (Criterion 4, zero real network)
// ---------------------------------------------------------------------------

export interface OutboundCatalogRequest {
  readonly operation: LocalConnectorOperation;
  readonly environment: RpetcEnvironment;
  readonly method: 'GET' | 'POST';
  readonly host: string;
  readonly path: string;
  /** Strictly connector-managed headers (never caller-supplied). */
  readonly sessionToken?: string;
  readonly signedSeedEnvelope?: {
    readonly seed: string;
    readonly signatureBase64: string;
    readonly certificateSerialHash: string;
  };
  readonly body?: Record<string, unknown>;
}

export type OutboundTransportResponse =
  | {
      readonly httpStatus: 200 | 201 | 202;
      readonly redirectLocation?: undefined;
      readonly payload: Record<string, unknown>;
    }
  | {
      readonly httpStatus: 301 | 302 | 303 | 307 | 308;
      readonly redirectLocation: string;
      readonly payload?: undefined;
    }
  | {
      readonly httpStatus: 400 | 401 | 403 | 404 | 429 | 500 | 503;
      readonly redirectLocation?: undefined;
      readonly errorCode: string;
      readonly message: string;
    };

export interface SimulatedOutboundTransport {
  readonly direction: 'outbound_only';
  send(request: OutboundCatalogRequest): OutboundTransportResponse;
}

// ---------------------------------------------------------------------------
// Privacy-Safe Typed Audit Event & Connector Results (Criteria 2 & 4)
// ---------------------------------------------------------------------------

export interface LocalConnectorAuditEvent {
  readonly schemaVersion: typeof LOCAL_CONNECTOR_SCHEMA_VERSION;
  readonly timestamp: string;
  readonly deviceId: string;
  readonly grantId: string | null;
  readonly operation: string;
  readonly environment: RpetcEnvironment | null;
  readonly outcome: 'allowed' | 'blocked';
  readonly reasonCode: string;
  readonly fallbackChannel: 'manual_file_upload' | null;
  readonly ephemeralSessionOnly: true;
}

export type LocalConnectorResult<TData = Record<string, unknown>> =
  | {
      readonly ok: true;
      readonly operation: LocalConnectorOperation;
      readonly environment: RpetcEnvironment;
      readonly grantId: string;
      readonly deviceId: string;
      readonly fallbackChannel: null;
      readonly data: TData;
      readonly auditEvent: LocalConnectorAuditEvent;
    }
  | {
      readonly ok: false;
      readonly operation: string;
      readonly environment: RpetcEnvironment | null;
      readonly grantId: string | null;
      readonly deviceId: string;
      readonly code: LocalConnectorBlockCode;
      readonly message: string;
      readonly fallbackChannel: 'manual_file_upload' | null;
      readonly auditEvent: LocalConnectorAuditEvent;
    };

// ---------------------------------------------------------------------------
// Local Connector Isolated Process Controller
// ---------------------------------------------------------------------------

export interface LocalConnectorPolicyStore {
  getOriginalGrant(grantId: string): LocalConnectorAuthorization | null;
  getCurrentPolicy(grantId: string): LocalConnectorAuthorization | null;
}

export interface LocalConnectorPersistentFileStore {
  saveSealedBinding(record: SealedLocalRecord): void;
  loadSealedBinding(): SealedLocalRecord | null;
  dumpRawDiskContent(): string;
}

export function createFilePersistentBindingStore(
  filePath: string,
): LocalConnectorPersistentFileStore {
  const resolved = path.resolve(filePath);
  return {
    saveSealedBinding(record) {
      const validated = SealedLocalRecordSchema.parse(record);
      fs.mkdirSync(path.dirname(resolved), { recursive: true });
      const tmp = `${resolved}.tmp.${crypto.randomBytes(6).toString('hex')}`;
      const fd = fs.openSync(tmp, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(validated, null, 2), 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, resolved);
    },
    loadSealedBinding() {
      if (!fs.existsSync(resolved)) return null;
      const raw = JSON.parse(fs.readFileSync(resolved, 'utf8'));
      return SealedLocalRecordSchema.parse(raw);
    },
    dumpRawDiskContent() {
      if (!fs.existsSync(resolved)) return '';
      return fs.readFileSync(resolved, 'utf8');
    },
  };
}

interface EphemeralSessionEntry {
  readonly sessionToken: string;
  readonly expiresAtMs: number;
  readonly environment: RpetcEnvironment;
  readonly actorRut: string;
  readonly debtorRut: string;
  readonly certificateSerialHash: string;
}

export const LocalConnectorTaskScopeBindingSchema = z
  .object({
    grantId: OpaqueIdSchema,
    taskId: OpaqueIdSchema,
    environment: RpetcEnvironmentSchema,
    actorRut: NormalizedRutSchema,
    debtorRut: NormalizedRutSchema,
    periodFrom: IsoCalendarDateSchema,
    periodTo: IsoCalendarDateSchema,
  })
  .strict();
export type LocalConnectorTaskScopeBinding = z.infer<typeof LocalConnectorTaskScopeBindingSchema>;

export interface LocalRpetcConnectorOptions {
  readonly keyRing: LocalConnectorKeyRing;
  readonly signer: RestrictedLocalSigner;
  readonly policyStore: LocalConnectorPolicyStore;
  readonly transport: SimulatedOutboundTransport;
  readonly clock: () => Date;
  readonly rpetcAccessResolver: (grantId: string) => RpetcAccessContext | null;
  readonly persistentStore?: LocalConnectorPersistentFileStore;
  /** Optional verified task-to-period bindings restored from local state across restart. */
  readonly initialTaskBindings?: readonly LocalConnectorTaskScopeBinding[];
}

export function createLocalRpetcConnector(options: LocalRpetcConnectorOptions) {
  const { keyRing, signer, policyStore, transport, clock, rpetcAccessResolver, persistentStore } =
    options;

  if (transport.direction !== 'outbound_only') {
    throw new Error('Local connector requires an outbound_only transport');
  }

  function compositeTaskKey(grantId: string, taskId: string): string {
    return JSON.stringify([grantId, taskId]);
  }

  // Strictly in-memory ephemeral token cache (NEVER persisted, ZERO refresh tokens retained).
  const ephemeralSessions = new Map<string, EphemeralSessionEntry>();
  const ephemeralDownloadTokens = new Map<
    string,
    { readonly grantId: string; readonly token: string; readonly expiresAtMs: number }
  >();
  const taskBindings = new Map<string, LocalConnectorTaskScopeBinding>();
  for (const rawBinding of options.initialTaskBindings ?? []) {
    const parsedBinding = LocalConnectorTaskScopeBindingSchema.parse(rawBinding);
    taskBindings.set(compositeTaskKey(parsedBinding.grantId, parsedBinding.taskId), parsedBinding);
  }
  const auditEvents: LocalConnectorAuditEvent[] = [];

  function recordAudit(event: LocalConnectorAuditEvent): LocalConnectorAuditEvent {
    assertNoForbiddenSecretFields(event, 'audit_event');
    auditEvents.push(event);
    return event;
  }

  function makeBlocked(
    operation: string,
    environment: RpetcEnvironment | null,
    grantId: string | null,
    code: LocalConnectorBlockCode,
    message: string,
    fallbackChannel: 'manual_file_upload' | null = null,
  ): LocalConnectorResult<never> {
    const auditEvent = recordAudit({
      schemaVersion: LOCAL_CONNECTOR_SCHEMA_VERSION,
      timestamp: clock().toISOString(),
      deviceId: keyRing.deviceId,
      grantId,
      operation,
      environment,
      outcome: 'blocked',
      reasonCode: code,
      fallbackChannel,
      ephemeralSessionOnly: true,
    });
    return {
      ok: false,
      operation,
      environment,
      grantId,
      deviceId: keyRing.deviceId,
      code,
      message,
      fallbackChannel,
      auditEvent,
    };
  }

  function wipeGrantMemory(grantId: string): void {
    ephemeralSessions.delete(grantId);
    for (const [key, entry] of [...ephemeralDownloadTokens.entries()]) {
      if (entry.grantId === grantId) {
        ephemeralDownloadTokens.delete(key);
      }
    }
  }

  function wipeAllMemory(): void {
    ephemeralSessions.clear();
    ephemeralDownloadTokens.clear();
  }

  /**
   * Revalidate EVERY egress call against:
   * - active non-retired device keyRing
   * - non-exportable maintained signer posture
   * - original immutable grant vs current live policy (revocation, expiry, zero widening)
   * - closed operation catalog & exact host binding
   * - #7 RPETC access readiness
   */
  function revalidateAtEgressBoundary(params: {
    readonly operation: LocalConnectorOperation;
    readonly grantId: string;
    readonly environment: RpetcEnvironment;
    readonly actorRut: string;
    readonly debtorRut: string;
    readonly periodFrom?: string;
    readonly periodTo?: string;
  }):
    | {
        readonly ok: true;
        readonly catalogEntry: LocalConnectorCatalogEntry;
        readonly grant: LocalConnectorAuthorization;
      }
    | { readonly ok: false; readonly failure: LocalConnectorResult<never> } {
    const now = clock();

    if (keyRing.retired) {
      wipeAllMemory();
      return {
        ok: false,
        failure: makeBlocked(
          params.operation,
          params.environment,
          params.grantId,
          'DEVICE_RETIRED',
          'Local connector device has been retired; all operations blocked',
          'manual_file_upload',
        ),
      };
    }

    const postureCheck = evaluateLocalSignerPosture(signer.posture);
    if (!postureCheck.allowed) {
      wipeGrantMemory(params.grantId);
      return {
        ok: false,
        failure: makeBlocked(
          params.operation,
          params.environment,
          params.grantId,
          postureCheck.blockers[0] ?? 'UNTRUSTED_SIGNER_INTERFACE',
          `Automatic connector requires non-exportable key and maintained signer library (${postureCheck.blockers.join(', ')}); offer manual file upload instead`,
          'manual_file_upload',
        ),
      };
    }

    const rawOriginal = policyStore.getOriginalGrant(params.grantId);
    const rawCurrent = policyStore.getCurrentPolicy(params.grantId);
    if (!rawOriginal || !rawCurrent) {
      wipeGrantMemory(params.grantId);
      return {
        ok: false,
        failure: makeBlocked(
          params.operation,
          params.environment,
          params.grantId,
          'GRANT_NOT_FOUND',
          'Authorization grant not found in local policy store',
        ),
      };
    }

    const originalGrant = LocalConnectorAuthorizationSchema.parse(rawOriginal);
    const currentPolicy = LocalConnectorAuthorizationSchema.parse(rawCurrent);

    // Block ANY permission widening relative to original immutable grant!
    const widening = detectPermissionWidening(originalGrant, currentPolicy);
    if (widening.length > 0) {
      wipeGrantMemory(params.grantId);
      return {
        ok: false,
        failure: makeBlocked(
          params.operation,
          params.environment,
          params.grantId,
          'PERMISSION_WIDENING_BLOCKED',
          `Current policy attempted to widen original grant (${widening.join(', ')})`,
        ),
      };
    }

    if (currentPolicy.deviceId !== keyRing.deviceId) {
      wipeGrantMemory(params.grantId);
      return {
        ok: false,
        failure: makeBlocked(
          params.operation,
          params.environment,
          params.grantId,
          'DEVICE_MISMATCH',
          'Grant is bound to a different local device',
        ),
      };
    }

    if (currentPolicy.status !== 'active' || currentPolicy.revokedAt !== null) {
      wipeGrantMemory(params.grantId);
      return {
        ok: false,
        failure: makeBlocked(
          params.operation,
          params.environment,
          params.grantId,
          'PERMISSION_REVOKED',
          'Authorization grant has been revoked; next operation blocked',
        ),
      };
    }

    if (Date.parse(currentPolicy.grantedAt) > now.getTime()) {
      return {
        ok: false,
        failure: makeBlocked(
          params.operation,
          params.environment,
          params.grantId,
          'PERMISSION_NOT_YET_VALID',
          'Authorization grant is not yet valid',
        ),
      };
    }

    if (Date.parse(currentPolicy.validUntil) <= now.getTime()) {
      wipeGrantMemory(params.grantId);
      return {
        ok: false,
        failure: makeBlocked(
          params.operation,
          params.environment,
          params.grantId,
          'PERMISSION_EXPIRED',
          'Authorization grant has expired; next operation blocked',
        ),
      };
    }

    if (currentPolicy.environment !== params.environment || signer.posture.environment !== params.environment) {
      return {
        ok: false,
        failure: makeBlocked(
          params.operation,
          params.environment,
          params.grantId,
          'ENVIRONMENT_MISMATCH',
          'Operation environment does not match authorized grant and signer environment',
        ),
      };
    }

    if (currentPolicy.actorRut !== params.actorRut || signer.posture.actorRut !== params.actorRut) {
      return {
        ok: false,
        failure: makeBlocked(
          params.operation,
          params.environment,
          params.grantId,
          'ACTOR_MISMATCH',
          'Actor RUT does not match authorized grant and signer certificate',
        ),
      };
    }

    if (currentPolicy.debtorRut !== params.debtorRut) {
      return {
        ok: false,
        failure: makeBlocked(
          params.operation,
          params.environment,
          params.grantId,
          'DEBTOR_MISMATCH',
          'Debtor RUT does not match authorized legal entity',
        ),
      };
    }

    if (currentPolicy.issuer !== signer.posture.issuer) {
      return {
        ok: false,
        failure: makeBlocked(
          params.operation,
          params.environment,
          params.grantId,
          'ISSUER_MISMATCH',
          'Signer certificate issuer does not match authorized issuer',
        ),
      };
    }

    if (currentPolicy.certificateSerialHash !== signer.posture.certificateSerialHash) {
      return {
        ok: false,
        failure: makeBlocked(
          params.operation,
          params.environment,
          params.grantId,
          'CERTIFICATE_MISMATCH',
          'Signer certificate serial hash does not match authorized grant',
        ),
      };
    }

    if (!currentPolicy.operations.includes(params.operation)) {
      return {
        ok: false,
        failure: makeBlocked(
          params.operation,
          params.environment,
          params.grantId,
          'OPERATION_NOT_ALLOWED',
          `Operation "${params.operation}" is not authorized in this grant`,
        ),
      };
    }

    if (params.periodFrom !== undefined && params.periodTo !== undefined) {
      const span = calendarDaysInclusive(params.periodFrom, params.periodTo);
      if (
        span < 1 ||
        span > RPETC_MAX_REPORT_WINDOW_DAYS ||
        params.periodFrom < currentPolicy.allowedPeriodFrom ||
        params.periodTo > currentPolicy.allowedPeriodTo
      ) {
        return {
          ok: false,
          failure: makeBlocked(
            params.operation,
            params.environment,
            params.grantId,
            'PERIOD_OUT_OF_AUTHORIZED_INTERVAL',
            'Requested period falls outside authorized interval or exceeds 31-day window',
          ),
        };
      }
    }

    const catalogEntry = LOCAL_CONNECTOR_CATALOG[params.environment][params.operation];

    // Cross-check #7 RPETC access readiness AND verify resolved context matches the connector grant.
    if (
      params.operation === 'create_debtor_report' ||
      params.operation === 'get_report_status' ||
      params.operation === 'download_report'
    ) {
      const rpetcAccess = rpetcAccessResolver(params.grantId);
      const parsedAccess = RpetcAccessContextSchema.safeParse(rpetcAccess);
      const gate = evaluateRpetcAccessReadiness(
        rpetcAccess,
        params.environment,
        params.operation,
        now,
      );
      if (!gate.allowed || !parsedAccess.success) {
        wipeGrantMemory(params.grantId);
        return {
          ok: false,
          failure: makeBlocked(
            params.operation,
            params.environment,
            params.grantId,
            'RPETC_ACCESS_BLOCKED',
            `RPETC v1 access readiness blocked: ${gate.blockers.join(', ')}`,
            gate.blockers.includes('AUTOMATIC_CHANNEL_DISABLED') ? 'manual_file_upload' : null,
          ),
        };
      }
      const ctx = parsedAccess.data;
      const identityMismatch =
        ctx.permission.grantId !== currentPolicy.grantId ||
        ctx.permission.environment !== currentPolicy.environment ||
        ctx.debtorEntity.legalEntityId !== currentPolicy.legalEntityId ||
        ctx.debtorEntity.debtorRut !== currentPolicy.debtorRut ||
        ctx.certificateActor.actorRut !== currentPolicy.actorRut ||
        ctx.certificateActor.certificateSerialHash !== currentPolicy.certificateSerialHash ||
        ctx.certificateActor.certificateEnvironment !== currentPolicy.environment;
      if (identityMismatch) {
        wipeGrantMemory(params.grantId);
        return {
          ok: false,
          failure: makeBlocked(
            params.operation,
            params.environment,
            params.grantId,
            'RPETC_ACCESS_BLOCKED',
            'Resolved RPETC access context does not match authorized connector grant identities',
          ),
        };
      }
    }

    return { ok: true, catalogEntry, grant: currentPolicy };
  }

  function sendCatalogRequest(
    entry: LocalConnectorCatalogEntry,
    resolvedPath: string,
    extra: {
      readonly sessionToken?: string;
      readonly signedSeedEnvelope?: OutboundCatalogRequest['signedSeedEnvelope'];
      readonly body?: Record<string, unknown>;
    } = {},
  ):
    | { readonly ok: true; readonly payload: Record<string, unknown> }
    | { readonly ok: false; readonly code: LocalConnectorBlockCode; readonly message: string } {
    // Reject any path traversal or protocol/host injection in resolvedPath!
    if (!resolvedPath.startsWith('/') || resolvedPath.includes('://') || resolvedPath.includes('..')) {
      return {
        ok: false,
        code: 'FREE_DESTINATION_REJECTED',
        message: 'Resolved catalog path failed strict fixed-destination validation',
      };
    }

    const req: OutboundCatalogRequest = {
      operation: entry.operation,
      environment: entry.environment,
      method: entry.allowedMethod,
      host: entry.allowedHost,
      path: resolvedPath,
      ...(extra.sessionToken !== undefined ? { sessionToken: extra.sessionToken } : {}),
      ...(extra.signedSeedEnvelope !== undefined
        ? { signedSeedEnvelope: extra.signedSeedEnvelope }
        : {}),
      ...(extra.body !== undefined ? { body: extra.body } : {}),
    };

    const res = transport.send(req);
    if ('payload' in res && res.payload !== undefined) {
      return { ok: true, payload: res.payload };
    }
    if ('redirectLocation' in res && res.redirectLocation !== undefined) {
      return {
        ok: false,
        code: 'REDIRECT_REJECTED',
        message: `HTTP ${res.httpStatus} redirect refused at local connector egress boundary`,
      };
    }
    return {
      ok: false,
      code: 'UPSTREAM_REJECTED',
      message: `Upstream returned HTTP ${res.httpStatus} (${'errorCode' in res ? res.errorCode : 'UNKNOWN'})`,
    };
  }

  /**
   * Acquires or reuses an in-memory ephemeral session token via official seed + restricted signer.
   * NEVER stores refresh tokens; NEVER returns tokens in connector output.
   */
  function ensureEphemeralSession(
    grant: LocalConnectorAuthorization,
  ):
    | { readonly ok: true; readonly sessionToken: string }
    | { readonly ok: false; readonly failure: LocalConnectorResult<never> } {
    const now = clock();
    const cached = ephemeralSessions.get(grant.grantId);
    if (
      cached &&
      cached.expiresAtMs > now.getTime() &&
      cached.environment === grant.environment &&
      cached.actorRut === grant.actorRut &&
      cached.debtorRut === grant.debtorRut &&
      cached.certificateSerialHash === grant.certificateSerialHash
    ) {
      return { ok: true, sessionToken: cached.sessionToken };
    }

    // Step 1: Fetch official seed (revalidated at egress boundary).
    const seedGate = revalidateAtEgressBoundary({
      operation: 'rpetc_auth_seed',
      grantId: grant.grantId,
      environment: grant.environment,
      actorRut: grant.actorRut,
      debtorRut: grant.debtorRut,
    });
    if (!seedGate.ok) return { ok: false, failure: seedGate.failure };

    const seedHttp = sendCatalogRequest(
      seedGate.catalogEntry,
      seedGate.catalogEntry.fixedPathTemplate,
    );
    if (!seedHttp.ok) {
      return {
        ok: false,
        failure: makeBlocked(
          'rpetc_auth_seed',
          grant.environment,
          grant.grantId,
          seedHttp.code,
          seedHttp.message,
        ),
      };
    }

    const seedValue = typeof seedHttp.payload.seed === 'string' ? seedHttp.payload.seed : '';

    // Step 2: Sign ONLY the official numeric SII seed challenge (revalidated at egress boundary).
    const exchangeGate = revalidateAtEgressBoundary({
      operation: 'rpetc_auth_exchange_token',
      grantId: grant.grantId,
      environment: grant.environment,
      actorRut: grant.actorRut,
      debtorRut: grant.debtorRut,
    });
    if (!exchangeGate.ok) return { ok: false, failure: exchangeGate.failure };

    const sigRes = signer.signOfficialSeed({
      kind: 'sii_rpetc_seed_challenge',
      signerPurpose: LOCAL_SIGNER_PURPOSE,
      environment: grant.environment,
      seed: seedValue,
      grantId: grant.grantId,
      actorRut: grant.actorRut,
      debtorRut: grant.debtorRut,
      certificateSerialHash: grant.certificateSerialHash,
      issuedAt: clock().toISOString(),
    });
    if (!sigRes.ok) {
      return {
        ok: false,
        failure: makeBlocked(
          'rpetc_auth_exchange_token',
          grant.environment,
          grant.grantId,
          sigRes.code === 'KEY_DOMAIN_VIOLATION' ? 'UNTRUSTED_SIGNER_INTERFACE' : sigRes.code,
          sigRes.message,
          sigRes.fallbackChannel,
        ),
      };
    }

    // Revalidate AFTER signing and immediately BEFORE crossing the egress boundary
    // (catches revocation or expiry occurring during slow hardware-backed signing).
    const postSignGate = revalidateAtEgressBoundary({
      operation: 'rpetc_auth_exchange_token',
      grantId: grant.grantId,
      environment: grant.environment,
      actorRut: grant.actorRut,
      debtorRut: grant.debtorRut,
    });
    if (!postSignGate.ok) {
      wipeGrantMemory(grant.grantId);
      return { ok: false, failure: postSignGate.failure };
    }

    const tokenHttp = sendCatalogRequest(
      postSignGate.catalogEntry,
      postSignGate.catalogEntry.fixedPathTemplate,
      {
        signedSeedEnvelope: {
          seed: seedValue,
          signatureBase64: sigRes.signatureBase64,
          certificateSerialHash: sigRes.certificateSerialHash,
        },
      },
    );
    if (!tokenHttp.ok) {
      return {
        ok: false,
        failure: makeBlocked(
          'rpetc_auth_exchange_token',
          grant.environment,
          grant.grantId,
          tokenHttp.code,
          tokenHttp.message,
        ),
      };
    }

    const sessionToken =
      typeof tokenHttp.payload.sessionToken === 'string' &&
      tokenHttp.payload.sessionToken.length > 0
        ? tokenHttp.payload.sessionToken
        : null;
    if (!sessionToken) {
      return {
        ok: false,
        failure: makeBlocked(
          'rpetc_auth_exchange_token',
          grant.environment,
          grant.grantId,
          'UPSTREAM_REJECTED',
          'Upstream token exchange did not return a valid session token',
        ),
      };
    }

    // Explicitly IGNORE/DISCARD any refreshToken or refresh_token returned by upstream!
    const ttlSeconds =
      typeof tokenHttp.payload.expiresInSeconds === 'number' &&
      tokenHttp.payload.expiresInSeconds > 0
        ? Math.min(tokenHttp.payload.expiresInSeconds, 900)
        : 300;
    const grantValidUntilMs = Date.parse(grant.validUntil);
    const expiresAtMs = Math.min(clock().getTime() + ttlSeconds * 1000, grantValidUntilMs);

    ephemeralSessions.set(grant.grantId, {
      sessionToken,
      expiresAtMs,
      environment: grant.environment,
      actorRut: grant.actorRut,
      debtorRut: grant.debtorRut,
      certificateSerialHash: grant.certificateSerialHash,
    });

    return { ok: true, sessionToken };
  }

  /**
   * Persist ONLY non-secret local activation metadata using contextual AEAD + keyVersion.
   */
  function persistSealedActivationBinding(grant: LocalConnectorAuthorization): SealedLocalRecord {
    const validated = LocalConnectorAuthorizationSchema.parse(grant);
    const sealed = keyRing.sealPersistentRecord(
      'local_storage_encryption',
      {
        protectionMode: 'contextual_aead_v1',
        deviceId: keyRing.deviceId,
        legalEntityId: validated.legalEntityId,
        actorRut: validated.actorRut,
        environment: validated.environment,
        recordKind: 'connector_binding',
      },
      {
        grantId: validated.grantId,
        issuer: validated.issuer,
        certificateSerialHash: validated.certificateSerialHash,
        debtorRut: validated.debtorRut,
        purpose: validated.purpose,
        operations: validated.operations,
        allowedPeriodFrom: validated.allowedPeriodFrom,
        allowedPeriodTo: validated.allowedPeriodTo,
        validUntil: validated.validUntil,
      },
      clock(),
    );
    persistentStore?.saveSealedBinding(sealed);
    return sealed;
  }

  /**
   * Execute a strictly typed closed-catalog command from an untrusted caller.
   * Rejects any raw URL, custom headers, arbitrary code, or free-form message to sign.
   */
  function executeCommand(rawCommand: unknown): LocalConnectorResult {
    const parsedCmd = LocalConnectorCommandSchema.safeParse(rawCommand);
    if (!parsedCmd.success) {
      const opGuess =
        rawCommand && typeof rawCommand === 'object' && typeof (rawCommand as Record<string, unknown>).operation === 'string'
          ? String((rawCommand as Record<string, unknown>).operation)
          : 'unknown';
      const hasFreeDest =
        rawCommand !== null &&
        typeof rawCommand === 'object' &&
        ('url' in rawCommand ||
          'targetUrl' in rawCommand ||
          'host' in rawCommand ||
          'headers' in rawCommand ||
          'redirectUrl' in rawCommand);
      return makeBlocked(
        opGuess,
        null,
        null,
        hasFreeDest ? 'FREE_DESTINATION_REJECTED' : 'UNTRUSTED_COMMAND_REJECTED',
        'Command rejected by strict closed connector schema (no raw URLs, headers, code, or free signing allowed)',
      );
    }

    const cmd = parsedCmd.data;

    // Resolve bound authorized period for status/download tasks.
    let boundPeriod: { readonly periodFrom: string; readonly periodTo: string } | undefined;
    let missingOrMismatchedTaskBinding = false;
    if (cmd.operation === 'create_debtor_report') {
      boundPeriod = { periodFrom: cmd.periodFrom, periodTo: cmd.periodTo };
    } else {
      const binding = taskBindings.get(compositeTaskKey(cmd.grantId, cmd.taskId));
      if (
        !binding ||
        binding.grantId !== cmd.grantId ||
        binding.taskId !== cmd.taskId ||
        binding.environment !== cmd.environment ||
        binding.actorRut !== cmd.actorRut ||
        binding.debtorRut !== cmd.debtorRut
      ) {
        missingOrMismatchedTaskBinding = true;
      } else {
        boundPeriod = { periodFrom: binding.periodFrom, periodTo: binding.periodTo };
      }
    }

    // Revalidate BEFORE obtaining/reusing session token (always validates bound period when known).
    const preGate = revalidateAtEgressBoundary({
      operation: cmd.operation,
      grantId: cmd.grantId,
      environment: cmd.environment,
      actorRut: cmd.actorRut,
      debtorRut: cmd.debtorRut,
      ...(boundPeriod ? { periodFrom: boundPeriod.periodFrom, periodTo: boundPeriod.periodTo } : {}),
    });
    if (!preGate.ok) {
      if (cmd.operation !== 'create_debtor_report') {
        ephemeralDownloadTokens.delete(compositeTaskKey(cmd.grantId, cmd.taskId));
      }
      return preGate.failure;
    }

    // Fail-closed if status/download references a task whose authorized period cannot be established.
    if (missingOrMismatchedTaskBinding) {
      if (cmd.operation !== 'create_debtor_report') {
        ephemeralDownloadTokens.delete(compositeTaskKey(cmd.grantId, cmd.taskId));
      }
      return makeBlocked(
        cmd.operation,
        cmd.environment,
        cmd.grantId,
        'TASK_SCOPE_UNKNOWN',
        'Task has no verified grant/period binding in connector state; refusing status or download',
      );
    }

    // Acquire/reuse ephemeral in-memory session token via official seed + restricted signer.
    const session = ensureEphemeralSession(preGate.grant);
    if (!session.ok) return session.failure;

    // Revalidate AGAIN right at the egress boundary (catches revocation or period narrowing during auth!).
    const egressGate = revalidateAtEgressBoundary({
      operation: cmd.operation,
      grantId: cmd.grantId,
      environment: cmd.environment,
      actorRut: cmd.actorRut,
      debtorRut: cmd.debtorRut,
      ...(boundPeriod ? { periodFrom: boundPeriod.periodFrom, periodTo: boundPeriod.periodTo } : {}),
    });
    if (!egressGate.ok) {
      if (cmd.operation !== 'create_debtor_report') {
        ephemeralDownloadTokens.delete(compositeTaskKey(cmd.grantId, cmd.taskId));
      }
      return egressGate.failure;
    }

    let resolvedPath = egressGate.catalogEntry.fixedPathTemplate;
    let body: Record<string, unknown> | undefined;

    if (cmd.operation === 'create_debtor_report') {
      body = {
        contractVersion: RPETC_CONTRACT_VERSION,
        debtorRut: cmd.debtorRut,
        actorRut: cmd.actorRut,
        periodFrom: cmd.periodFrom,
        periodTo: cmd.periodTo,
        idempotencyKey: cmd.idempotencyKey,
      };
    } else if (cmd.operation === 'get_report_status') {
      resolvedPath = resolvedPath.replace('{taskId}', encodeURIComponent(cmd.taskId));
    } else {
      const dlKey = compositeTaskKey(cmd.grantId, cmd.taskId);
      const cachedDl = ephemeralDownloadTokens.get(dlKey);
      if (!cachedDl || cachedDl.grantId !== cmd.grantId || cachedDl.expiresAtMs <= clock().getTime()) {
        return makeBlocked(
          cmd.operation,
          cmd.environment,
          cmd.grantId,
          'UPSTREAM_REJECTED',
          'No valid ephemeral in-memory download token available; poll status first',
        );
      }
      resolvedPath = resolvedPath.replace('{taskId}', encodeURIComponent(cmd.taskId));
      body = { downloadToken: cachedDl.token };
    }

    const httpRes = sendCatalogRequest(egressGate.catalogEntry, resolvedPath, {
      sessionToken: session.sessionToken,
      ...(body !== undefined ? { body } : {}),
    });
    if (!httpRes.ok) {
      return makeBlocked(
        cmd.operation,
        cmd.environment,
        cmd.grantId,
        httpRes.code,
        httpRes.message,
      );
    }

    // Scrub/internalize ephemeral downloadToken on status response — NEVER expose in output!
    let sanitizedData: Record<string, unknown>;
    if (cmd.operation === 'create_debtor_report') {
      const {
        downloadToken: _dt,
        sessionToken: _st,
        refreshToken: _rt,
        refresh_token: _r2,
        ...safeFields
      } = httpRes.payload;
      if (typeof httpRes.payload.taskId === 'string' && httpRes.payload.taskId.length > 0) {
        const binding = LocalConnectorTaskScopeBindingSchema.parse({
          grantId: cmd.grantId,
          taskId: httpRes.payload.taskId,
          environment: cmd.environment,
          actorRut: cmd.actorRut,
          debtorRut: cmd.debtorRut,
          periodFrom: cmd.periodFrom,
          periodTo: cmd.periodTo,
        });
        taskBindings.set(compositeTaskKey(binding.grantId, binding.taskId), binding);
      }
      sanitizedData = safeFields;
    } else if (cmd.operation === 'get_report_status') {
      const { downloadToken, sessionToken: _st, refreshToken: _rt, ...safeFields } = httpRes.payload;
      if (typeof downloadToken === 'string' && downloadToken.length > 0) {
        ephemeralDownloadTokens.set(compositeTaskKey(cmd.grantId, cmd.taskId), {
          grantId: cmd.grantId,
          token: downloadToken,
          expiresAtMs: Math.min(clock().getTime() + 300_000, Date.parse(egressGate.grant.validUntil)),
        });
      }
      sanitizedData = { ...safeFields, downloadReadyInConnectorMemory: typeof downloadToken === 'string' };
    } else {
      const {
        downloadToken: _dt,
        sessionToken: _st,
        refreshToken: _rt,
        refresh_token: _r2,
        ...safeFields
      } = httpRes.payload;
      sanitizedData = safeFields;
    }

    assertNoForbiddenSecretFields(sanitizedData, 'connector_output');

    const auditEvent = recordAudit({
      schemaVersion: LOCAL_CONNECTOR_SCHEMA_VERSION,
      timestamp: clock().toISOString(),
      deviceId: keyRing.deviceId,
      grantId: cmd.grantId,
      operation: cmd.operation,
      environment: cmd.environment,
      outcome: 'allowed',
      reasonCode: 'OK',
      fallbackChannel: null,
      ephemeralSessionOnly: true,
    });

    return {
      ok: true,
      operation: cmd.operation,
      environment: cmd.environment,
      grantId: cmd.grantId,
      deviceId: keyRing.deviceId,
      fallbackChannel: null,
      data: sanitizedData,
      auditEvent,
    };
  }

  return {
    outboundOnly: true as const,
    executeCommand,
    persistSealedActivationBinding,
    revokeLocalSession(grantId: string): void {
      wipeGrantMemory(grantId);
    },
    retireDevice(): void {
      wipeAllMemory();
      keyRing.retireDevice();
    },
    shutdown(): void {
      wipeAllMemory();
    },
    getEphemeralCacheStats() {
      return {
        sessionCount: ephemeralSessions.size,
        downloadTokenCount: ephemeralDownloadTokens.size,
        refreshTokenCount: 0 as const,
      };
    },
    getAuditEvents(): readonly LocalConnectorAuditEvent[] {
      return [...auditEvents];
    },
  };
}
