import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LOCAL_CONNECTOR_CATALOG,
  LOCAL_CONNECTOR_PURPOSE,
  LOCAL_SIGNER_PURPOSE,
  assertNoForbiddenSecretFields,
  createFilePersistentBindingStore,
  createLocalConnectorKeyRing,
  createLocalRpetcConnector,
  createSimulatedProtectedKeyStore,
  createSimulatedRestrictedSigner,
  detectPermissionWidening,
  evaluateLocalSignerPosture,
  type LocalConnectorAuthorization,
  type LocalConnectorPolicyStore,
  type LocalSignerPosture,
  type OutboundCatalogRequest,
  type OutboundTransportResponse,
  type SimulatedOutboundTransport,
} from './index.js';
import type { RpetcAccessContext } from '../rpetc/contract.js';

const SYNTHETIC_CERT_HASH =
  '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
const OTHER_CERT_HASH =
  'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';

const CANARY_SESSION_TOKEN = 'CANARY_SESSION_TOK_9a8b7c6d5e4f';
const CANARY_DOWNLOAD_TOKEN = 'CANARY_DOWNLOAD_TOK_1a2b3c4d5e6f';
const CANARY_REFRESH_TOKEN = 'CANARY_REFRESH_TOK_NEVER_RETAIN_7788';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createFakeClock(initialIso = '2026-12-01T12:00:00.000Z') {
  let ms = Date.parse(initialIso);
  return {
    now: () => new Date(ms),
    advanceSeconds: (s: number) => {
      ms += s * 1000;
    },
    setIso: (iso: string) => {
      ms = Date.parse(iso);
    },
  };
}

function makeTempFile(name: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'cotejo-local-connector-'));
  tempDirs.push(dir);
  return path.join(dir, name);
}

function makeSignerPosture(overrides: Partial<LocalSignerPosture> = {}): LocalSignerPosture {
  return {
    signerId: 'signer-hsm-01',
    interfaceKind: 'os_keychain',
    keyExportable: false,
    hardwareBacked: true,
    libraryName: 'os-native-keychain-v2',
    libraryVersion: '2.4.1',
    libraryMaintained: true,
    issuer: 'E-Cert Chile Autoridad Certificadora Sintetica',
    certificateSerialHash: SYNTHETIC_CERT_HASH,
    actorRut: '11111111-1',
    environment: 'certification',
    keyDomain: 'auth_signing',
    ...overrides,
  };
}

function makeGrant(
  overrides: Partial<LocalConnectorAuthorization> = {},
): LocalConnectorAuthorization {
  return {
    grantId: 'grant-conn-001',
    deviceId: 'device-local-01',
    environment: 'certification',
    issuer: 'E-Cert Chile Autoridad Certificadora Sintetica',
    certificateSerialHash: SYNTHETIC_CERT_HASH,
    legalEntityId: 'entity-debtor-01',
    debtorRut: '76000001-9',
    actorRut: '11111111-1',
    purpose: LOCAL_CONNECTOR_PURPOSE,
    operations: [
      'rpetc_auth_seed',
      'rpetc_auth_exchange_token',
      'create_debtor_report',
      'get_report_status',
      'download_report',
    ],
    allowedPeriodFrom: '2026-11-01',
    allowedPeriodTo: '2026-11-30',
    grantedAt: '2026-11-01T00:00:00.000Z',
    validUntil: '2026-12-31T23:59:59.000Z',
    status: 'active',
    revokedAt: null,
    ...overrides,
  };
}

function makeRpetcAccess(overrides: Partial<RpetcAccessContext> = {}): RpetcAccessContext {
  return {
    certificateActor: {
      actorRut: '11111111-1',
      certificateSerialHash: SYNTHETIC_CERT_HASH,
      certificateEnvironment: 'certification',
    },
    debtorEntity: {
      legalEntityId: 'entity-debtor-01',
      debtorRut: '76000001-9',
    },
    representation: {
      kind: 'authorized_user',
      verificationStatus: 'verified_official',
      verifiedAt: '2026-11-01T00:00:00.000Z',
      evidenceRef: 'sii-auth-evidence-001',
      revocationChannel: 'sii_portal_authorized_users',
    },
    permission: {
      grantId: 'grant-conn-001',
      environment: 'certification',
      debtorRut: '76000001-9',
      actorRut: '11111111-1',
      scopes: [
        'rpetc:debtor:report:create',
        'rpetc:debtor:report:status',
        'rpetc:debtor:report:download',
      ],
      status: 'active',
      grantedAt: '2026-11-01T00:00:00.000Z',
      validUntil: '2026-12-31T23:59:59.000Z',
      revokedAt: null,
    },
    executionMode: 'offline_simulator',
    ...overrides,
  };
}

function createSimulatedTransport(options: {
  readonly redirectOnOperation?: OutboundCatalogRequest['operation'];
  readonly onRequest?: (req: OutboundCatalogRequest) => void;
} = {}): SimulatedOutboundTransport & { readonly requests: OutboundCatalogRequest[] } {
  const requests: OutboundCatalogRequest[] = [];
  return {
    direction: 'outbound_only',
    requests,
    send(req): OutboundTransportResponse {
      requests.push(req);
      options.onRequest?.(req);

      if (options.redirectOnOperation && req.operation === options.redirectOnOperation) {
        return {
          httpStatus: 302,
          redirectLocation: 'https://untrusted.example.invalid/steal',
        };
      }

      switch (req.operation) {
        case 'rpetc_auth_seed':
          return {
            httpStatus: 200,
            payload: { seed: '20261201987654321' },
          };
        case 'rpetc_auth_exchange_token':
          return {
            httpStatus: 200,
            payload: {
              sessionToken: CANARY_SESSION_TOKEN,
              refreshToken: CANARY_REFRESH_TOKEN,
              expiresInSeconds: 300,
            },
          };
        case 'create_debtor_report':
          return {
            httpStatus: 202,
            payload: {
              taskId: 'rpetc-task-sim-0001',
              status: 'queued',
            },
          };
        case 'get_report_status':
          return {
            httpStatus: 200,
            payload: {
              taskId: 'rpetc-task-sim-0001',
              status: 'ready',
              recordCount: 1,
              downloadToken: CANARY_DOWNLOAD_TOKEN,
            },
          };
        case 'download_report':
          return {
            httpStatus: 200,
            payload: {
              taskId: 'rpetc-task-sim-0001',
              recordCount: 1,
              payloadSha256: SYNTHETIC_CERT_HASH,
            },
          };
      }
    },
  };
}

function makePolicyStore(
  original: LocalConnectorAuthorization,
  getCurrent: () => LocalConnectorAuthorization,
): LocalConnectorPolicyStore {
  return {
    getOriginalGrant(grantId) {
      return grantId === original.grantId ? original : null;
    },
    getCurrentPolicy(grantId) {
      return grantId === original.grantId ? getCurrent() : null;
    },
  };
}

// ---------------------------------------------------------------------------
// 1. Static outbound-only & zero-network / zero-eval / zero-wall-clock audit
// ---------------------------------------------------------------------------

describe('Local connector static safety boundaries', () => {
  it('contains zero network imports, zero eval/Function, and zero wall-clock calls in local-connector.ts', () => {
    const source = readFileSync(
      fileURLToPath(new URL('./local-connector.ts', import.meta.url)),
      'utf8',
    );
    expect(source).not.toMatch(/\bfrom\s+['"](?:node:)?(?:http|https|http2|net|tls|dns|dgram)['"]/);
    expect(source).not.toMatch(/\bfetch\s*\(/);
    expect(source).not.toMatch(/\beval\s*\(/);
    expect(source).not.toMatch(/\bnew\s+Function\s*\(/);
    expect(source).not.toMatch(/\bDate\.now\s*\(/);
    expect(source).not.toMatch(/\bnew\s+Date\s*\(\s*\)/);
  });

  it('pins fixed official SII hosts per environment in the closed catalog', () => {
    expect(LOCAL_CONNECTOR_CATALOG.certification.rpetc_auth_seed.allowedHost).toBe('maullin.sii.cl');
    expect(LOCAL_CONNECTOR_CATALOG.certification.create_debtor_report.allowedHost).toBe('apicert.sii.cl');
    expect(LOCAL_CONNECTOR_CATALOG.production.rpetc_auth_seed.allowedHost).toBe('palena.sii.cl');
    expect(LOCAL_CONNECTOR_CATALOG.production.create_debtor_report.allowedHost).toBe('api.sii.cl');
  });
});

// ---------------------------------------------------------------------------
// 2. Double-signer posture, restricted seed-only signing & fallback to files
// ---------------------------------------------------------------------------

describe('Double-signer posture and restricted official-flow-only signing', () => {
  it('accepts non-exportable maintained signer, blocks exportable/unmaintained signer with manual_file_upload fallback, and forbids free-form message signing', () => {
    const validSigner = createSimulatedRestrictedSigner(makeSignerPosture());
    const exportableSigner = createSimulatedRestrictedSigner(
      makeSignerPosture({
        signerId: 'signer-soft-exportable',
        interfaceKind: 'software_file_exportable',
        keyExportable: true,
        hardwareBacked: false,
      }),
    );
    const unmaintainedSigner = createSimulatedRestrictedSigner(
      makeSignerPosture({
        signerId: 'signer-old-lib',
        libraryName: 'legacy-pkcs11-abandoned',
        libraryMaintained: false,
      }),
    );

    expect(evaluateLocalSignerPosture(validSigner.posture)).toEqual({
      allowed: true,
      blockers: [],
      fallbackChannel: null,
    });

    const exportableVerdict = evaluateLocalSignerPosture(exportableSigner.posture);
    expect(exportableVerdict.allowed).toBe(false);
    expect(exportableVerdict.blockers).toContain('EXPORTABLE_KEY_REJECTED');
    expect(exportableVerdict.fallbackChannel).toBe('manual_file_upload');

    const unmaintainedVerdict = evaluateLocalSignerPosture(unmaintainedSigner.posture);
    expect(unmaintainedVerdict.allowed).toBe(false);
    expect(unmaintainedVerdict.blockers).toContain('UNMAINTAINED_SIGNER_LIBRARY');
    expect(unmaintainedVerdict.fallbackChannel).toBe('manual_file_upload');

    // Valid signer ONLY signs official numeric SII seed challenges — rejects free text / payment XML!
    const freeMsgRes = validSigner.signOfficialSeed({
      kind: 'arbitrary_payment_transfer',
      message: 'Transfer 5000000 CLP to account 123',
    });
    expect(freeMsgRes.ok).toBe(false);
    if (!freeMsgRes.ok) {
      expect(freeMsgRes.code).toBe('ARBITRARY_SIGNING_FORBIDDEN');
      expect(freeMsgRes.fallbackChannel).toBe('manual_file_upload');
    }

    const nonNumericSeed = validSigner.signOfficialSeed({
      kind: 'sii_rpetc_seed_challenge',
      signerPurpose: LOCAL_SIGNER_PURPOSE,
      environment: 'certification',
      seed: '<DTE>arbitrary-xml</DTE>',
      grantId: 'grant-conn-001',
      actorRut: '11111111-1',
      debtorRut: '76000001-9',
      certificateSerialHash: SYNTHETIC_CERT_HASH,
      issuedAt: '2026-12-01T12:00:00.000Z',
    });
    expect(nonNumericSeed.ok).toBe(false);
    if (!nonNumericSeed.ok) {
      expect(nonNumericSeed.code).toBe('ARBITRARY_SIGNING_FORBIDDEN');
    }

    // Exportable signer refused even on a valid seed challenge and offers manual_file_upload!
    const validChallenge = {
      kind: 'sii_rpetc_seed_challenge',
      signerPurpose: LOCAL_SIGNER_PURPOSE,
      environment: 'certification',
      seed: '20261201987654321',
      grantId: 'grant-conn-001',
      actorRut: '11111111-1',
      debtorRut: '76000001-9',
      certificateSerialHash: SYNTHETIC_CERT_HASH,
      issuedAt: '2026-12-01T12:00:00.000Z',
    };
    const expSign = exportableSigner.signOfficialSeed(validChallenge);
    expect(expSign.ok).toBe(false);
    if (!expSign.ok) {
      expect(expSign.code).toBe('EXPORTABLE_KEY_REJECTED');
      expect(expSign.fallbackChannel).toBe('manual_file_upload');
    }

    const okSign = validSigner.signOfficialSeed(validChallenge);
    expect(okSign.ok).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 3. 3-Domain key separation, contextual AEAD, key rotation & device retirement
// ---------------------------------------------------------------------------

describe('3-Domain cryptographic separation, contextual AEAD, key rotation and device retirement', () => {
  it('enforces domain separation, binds ciphertext to AAD context + keyVersion, supports rotation, and blocks retired devices', () => {
    const clock = createFakeClock();
    const keyRing = createLocalConnectorKeyRing({ deviceId: 'device-local-01' });

    // Cross-domain misuse is strictly rejected.
    const wrongAttest = keyRing.signDeviceAttestation('auth_signing', {
      deviceId: 'device-local-01',
      grantId: 'grant-conn-001',
      issuedAt: clock.now().toISOString(),
    });
    expect(wrongAttest).toEqual({ ok: false, code: 'KEY_DOMAIN_VIOLATION' });

    const goodAttest = keyRing.signDeviceAttestation('device_identity', {
      deviceId: 'device-local-01',
      grantId: 'grant-conn-001',
      issuedAt: clock.now().toISOString(),
    });
    expect(goodAttest.ok).toBe(true);
    if (goodAttest.ok) {
      expect(
        keyRing.verifyDeviceAttestation(
          {
            deviceId: 'device-local-01',
            grantId: 'grant-conn-001',
            issuedAt: clock.now().toISOString(),
          },
          goodAttest.signatureBase64,
        ),
      ).toBe(true);
    }

    // Sealing with wrong domain or containing a secret field is rejected.
    const baseCtx = {
      protectionMode: 'contextual_aead_v1' as const,
      deviceId: 'device-local-01',
      legalEntityId: 'entity-debtor-01',
      actorRut: '11111111-1',
      environment: 'certification' as const,
      recordKind: 'connector_binding' as const,
    };
    expect(() =>
      keyRing.sealPersistentRecord('device_identity', baseCtx, { grantId: 'g1' }, clock.now()),
    ).toThrow(/KEY_DOMAIN_VIOLATION/);
    expect(() =>
      keyRing.sealPersistentRecord(
        'local_storage_encryption',
        baseCtx,
        { grantId: 'g1', sessionToken: CANARY_SESSION_TOKEN },
        clock.now(),
      ),
    ).toThrow(/FORBIDDEN_PERSISTENT_SECRET/);

    // Contextual AEAD round-trip under v1.
    const sealedV1 = keyRing.sealPersistentRecord(
      'local_storage_encryption',
      baseCtx,
      { grantId: 'grant-conn-001', debtorRut: '76000001-9' },
      clock.now(),
    );
    expect(sealedV1.keyVersion).toBe('v1');

    const unsealedOk = keyRing.unsealPersistentRecord('local_storage_encryption', baseCtx, sealedV1);
    expect(unsealedOk.ok).toBe(true);

    // Moving the sealed blob to another legal entity / device / environment MUST fail AEAD auth!
    const wrongEntity = keyRing.unsealPersistentRecord(
      'local_storage_encryption',
      { ...baseCtx, legalEntityId: 'entity-other-99' },
      sealedV1,
    );
    expect(wrongEntity).toEqual({ ok: false, code: 'CONTEXTUAL_AEAD_AUTH_FAILED' });

    // Tampering ciphertext fails AEAD auth!
    const tampered = {
      ...sealedV1,
      ciphertextBase64: Buffer.from('tampered-ciphertext').toString('base64'),
    };
    expect(keyRing.unsealPersistentRecord('local_storage_encryption', baseCtx, tampered)).toEqual({
      ok: false,
      code: 'CONTEXTUAL_AEAD_AUTH_FAILED',
    });

    // Key rotation v1 -> v2 (keeping v1 readable until re-wrapped, then retiring v1).
    const v2 = keyRing.rotateStorageKey();
    expect(v2).toBe('v2');
    expect(keyRing.unsealPersistentRecord('local_storage_encryption', baseCtx, sealedV1).ok).toBe(
      true,
    );
    const sealedV2 = keyRing.sealPersistentRecord(
      'local_storage_encryption',
      baseCtx,
      { grantId: 'grant-conn-001', debtorRut: '76000001-9' },
      clock.now(),
    );
    expect(sealedV2.keyVersion).toBe('v2');

    // Rotate to v3 retiring previous keys -> v1 and v2 are zeroized and no longer readable.
    const v3 = keyRing.rotateStorageKey({ retirePreviousKeys: true });
    expect(v3).toBe('v3');
    expect(keyRing.unsealPersistentRecord('local_storage_encryption', baseCtx, sealedV2)).toEqual({
      ok: false,
      code: 'UNKNOWN_KEY_VERSION',
    });

    // Device retirement permanently blocks attestation and unsealing.
    keyRing.retireDevice();
    expect(keyRing.retired).toBe(true);
    expect(
      keyRing.signDeviceAttestation('device_identity', {
        deviceId: 'device-local-01',
        grantId: 'grant-conn-001',
        issuedAt: clock.now().toISOString(),
      }),
    ).toEqual({ ok: false, code: 'DEVICE_RETIRED' });
  });
});

// ---------------------------------------------------------------------------
// 4. Full egress boundary matrix: actor, RUT, environment, issuer, operation,
//    expiry, widening, redirects, untrusted caller input, mid-run revocation,
//    and zero secrets across results & restarts
// ---------------------------------------------------------------------------

describe('Local connector egress boundary, mid-execution revocation and zero-secret guarantees', () => {
  it('blocks mismatched actor, debtor RUT, environment, issuer, operation, interval, widening, redirects, and untrusted URLs/headers/code', () => {
    const clock = createFakeClock();
    const keyRing = createLocalConnectorKeyRing({ deviceId: 'device-local-01' });
    const signer = createSimulatedRestrictedSigner(makeSignerPosture());
    const originalGrant = makeGrant();
    let currentGrant = makeGrant();
    const transport = createSimulatedTransport();
    const connector = createLocalRpetcConnector({
      keyRing,
      signer,
      policyStore: makePolicyStore(originalGrant, () => currentGrant),
      transport,
      clock: clock.now,
      rpetcAccessResolver: () => makeRpetcAccess(),
    });

    const baseCreate = {
      operation: 'create_debtor_report' as const,
      grantId: 'grant-conn-001',
      environment: 'certification' as const,
      debtorRut: '76000001-9',
      actorRut: '11111111-1',
      periodFrom: '2026-11-01',
      periodTo: '2026-11-15',
      idempotencyKey: 'conn-idem-001',
    };

    // Untrusted caller injecting raw URL, headers, code, or free signing payload MUST be rejected!
    expect(
      connector.executeCommand({ ...baseCreate, url: 'https://evil.example/exfil' }).ok,
    ).toBe(false);
    expect(
      connector.executeCommand({ ...baseCreate, headers: { Authorization: 'Bearer steal' } }).ok,
    ).toBe(false);
    expect(
      connector.executeCommand({ ...baseCreate, code: 'process.exit(1)' }).ok,
    ).toBe(false);
    expect(
      connector.executeCommand({ operation: 'sign_bank_transfer', amount: 1000 }).ok,
    ).toBe(false);

    // Mismatched actor, debtor RUT, environment, and out-of-interval period.
    const wrongActor = connector.executeCommand({ ...baseCreate, actorRut: '22222222-2' });
    expect(wrongActor.ok).toBe(false);
    if (!wrongActor.ok) expect(wrongActor.code).toBe('ACTOR_MISMATCH');

    const wrongDebtor = connector.executeCommand({ ...baseCreate, debtorRut: '76000002-7' });
    expect(wrongDebtor.ok).toBe(false);
    if (!wrongDebtor.ok) expect(wrongDebtor.code).toBe('DEBTOR_MISMATCH');

    const wrongEnv = connector.executeCommand({ ...baseCreate, environment: 'production' });
    expect(wrongEnv.ok).toBe(false);
    if (!wrongEnv.ok) expect(wrongEnv.code).toBe('ENVIRONMENT_MISMATCH');

    const outOfRange = connector.executeCommand({
      ...baseCreate,
      periodFrom: '2026-10-01',
      periodTo: '2026-10-15',
    });
    expect(outOfRange.ok).toBe(false);
    if (!outOfRange.ok) expect(outOfRange.code).toBe('PERIOD_OUT_OF_AUTHORIZED_INTERVAL');

    // Permission widening relative to original grant MUST be blocked!
    currentGrant = makeGrant({ validUntil: '2027-06-01T00:00:00.000Z' });
    expect(detectPermissionWidening(originalGrant, currentGrant)).toContain('validUntil');
    const widened = connector.executeCommand(baseCreate);
    expect(widened.ok).toBe(false);
    if (!widened.ok) expect(widened.code).toBe('PERMISSION_WIDENING_BLOCKED');

    // Restore currentGrant, remove create_debtor_report (narrowing is allowed, op is blocked).
    currentGrant = makeGrant({
      operations: ['rpetc_auth_seed', 'rpetc_auth_exchange_token', 'get_report_status'],
    });
    const opNotAllowed = connector.executeCommand(baseCreate);
    expect(opNotAllowed.ok).toBe(false);
    if (!opNotAllowed.ok) expect(opNotAllowed.code).toBe('OPERATION_NOT_ALLOWED');
    expect(transport.requests).toHaveLength(0);

    // Mismatched certificate issuer / serial hash on signer double.
    const wrongIssuerSigner = createSimulatedRestrictedSigner(
      makeSignerPosture({
        issuer: 'Otra CA No Autorizada',
        certificateSerialHash: OTHER_CERT_HASH,
      }),
    );
    const wrongIssuerConnector = createLocalRpetcConnector({
      keyRing,
      signer: wrongIssuerSigner,
      policyStore: makePolicyStore(originalGrant, () => originalGrant),
      transport,
      clock: clock.now,
      rpetcAccessResolver: () => makeRpetcAccess(),
    });
    const badIssuer = wrongIssuerConnector.executeCommand(baseCreate);
    expect(badIssuer.ok).toBe(false);
    if (!badIssuer.ok) expect(badIssuer.code).toBe('ISSUER_MISMATCH');

    // Redirect (302) at transport boundary MUST be rejected and never followed!
    const redirectTransport = createSimulatedTransport({
      redirectOnOperation: 'create_debtor_report',
    });
    const redirectConnector = createLocalRpetcConnector({
      keyRing,
      signer,
      policyStore: makePolicyStore(originalGrant, () => originalGrant),
      transport: redirectTransport,
      clock: clock.now,
      rpetcAccessResolver: () => makeRpetcAccess(),
    });
    const redirRes = redirectConnector.executeCommand(baseCreate);
    expect(redirRes.ok).toBe(false);
    if (!redirRes.ok) expect(redirRes.code).toBe('REDIRECT_REJECTED');
  });

  it('proves mid-execution revocation, expiry, zero refresh tokens, and zero secrets in outputs, disk, and after restart', () => {
    const clock = createFakeClock('2026-12-01T12:00:00.000Z');
    const diskPath = makeTempFile('connector-binding.sealed.json');
    const persistentStore = createFilePersistentBindingStore(diskPath);
    const protectedKeyStore = createSimulatedProtectedKeyStore();
    const keyRing = createLocalConnectorKeyRing({
      deviceId: 'device-local-01',
      protectedKeyStore,
    });
    const signer = createSimulatedRestrictedSigner(makeSignerPosture());

    const originalGrant = makeGrant({ validUntil: '2026-12-01T12:10:00.000Z' });
    let currentGrant = makeGrant({ validUntil: '2026-12-01T12:10:00.000Z' });
    const transport = createSimulatedTransport();

    const connector = createLocalRpetcConnector({
      keyRing,
      signer,
      policyStore: makePolicyStore(originalGrant, () => currentGrant),
      transport,
      clock: clock.now,
      rpetcAccessResolver: () =>
        makeRpetcAccess({
          permission: {
            ...makeRpetcAccess().permission,
            validUntil: currentGrant.validUntil,
            status: currentGrant.status,
            revokedAt: currentGrant.revokedAt,
          },
        }),
      persistentStore,
    });

    // Persist sealed non-secret activation metadata to disk.
    const sealed = connector.persistSealedActivationBinding(originalGrant);
    expect(sealed.keyVersion).toBe('v1');

    // Step 1: create_debtor_report succeeds (authenticates via seed + restricted signer).
    const createRes = connector.executeCommand({
      operation: 'create_debtor_report',
      grantId: 'grant-conn-001',
      environment: 'certification',
      debtorRut: '76000001-9',
      actorRut: '11111111-1',
      periodFrom: '2026-11-01',
      periodTo: '2026-11-15',
      idempotencyKey: 'conn-idem-002',
    });
    expect(createRes.ok).toBe(true);
    expect(connector.getEphemeralCacheStats()).toEqual({
      sessionCount: 1,
      downloadTokenCount: 0,
      refreshTokenCount: 0,
    });

    // Step 2: get_report_status succeeds and keeps downloadToken strictly inside connector memory!
    const statusRes = connector.executeCommand({
      operation: 'get_report_status',
      grantId: 'grant-conn-001',
      environment: 'certification',
      debtorRut: '76000001-9',
      actorRut: '11111111-1',
      taskId: 'rpetc-task-sim-0001',
    });
    expect(statusRes.ok).toBe(true);
    expect(connector.getEphemeralCacheStats()).toEqual({
      sessionCount: 1,
      downloadTokenCount: 1,
      refreshTokenCount: 0,
    });

    // Verify ZERO canary tokens appear in ANY result, audit log, or persistent file on disk!
    const allOutputsJson = JSON.stringify([createRes, statusRes, connector.getAuditEvents()]);
    const rawDisk = persistentStore.dumpRawDiskContent();
    for (const canary of [CANARY_SESSION_TOKEN, CANARY_DOWNLOAD_TOKEN, CANARY_REFRESH_TOKEN]) {
      expect(allOutputsJson).not.toContain(canary);
      expect(rawDisk).not.toContain(canary);
    }
    assertNoForbiddenSecretFields(createRes);
    assertNoForbiddenSecretFields(statusRes);

    // MID-EXECUTION REVOCATION: revoke grant before download_report -> next step IMMEDIATELY blocked
    // and in-memory session & download tokens wiped!
    const requestsBeforeRevoke = transport.requests.length;
    currentGrant = makeGrant({
      validUntil: '2026-12-01T12:10:00.000Z',
      status: 'revoked',
      revokedAt: clock.now().toISOString(),
    });
    const blockedAfterRevoke = connector.executeCommand({
      operation: 'download_report',
      grantId: 'grant-conn-001',
      environment: 'certification',
      debtorRut: '76000001-9',
      actorRut: '11111111-1',
      taskId: 'rpetc-task-sim-0001',
    });
    expect(blockedAfterRevoke.ok).toBe(false);
    if (!blockedAfterRevoke.ok) {
      expect(blockedAfterRevoke.code).toBe('PERMISSION_REVOKED');
    }
    expect(transport.requests.length).toBe(requestsBeforeRevoke);
    expect(connector.getEphemeralCacheStats()).toEqual({
      sessionCount: 0,
      downloadTokenCount: 0,
      refreshTokenCount: 0,
    });

    // Simulated real process restart: construct a BRAND-NEW keyRing instance backed by the same
    // protectedKeyStore, verify it restores v1 storage key to unseal the persisted disk binding,
    // has ZERO cached ephemeral tokens, and enforces expiry on the fake clock!
    const restartedKeyRing = createLocalConnectorKeyRing({
      deviceId: 'device-local-01',
      protectedKeyStore,
    });
    expect(restartedKeyRing.devicePublicKeyPem).toBe(keyRing.devicePublicKeyPem);
    expect(restartedKeyRing.activeStorageKeyVersion).toBe('v1');
    const loadedSealed = persistentStore.loadSealedBinding();
    expect(loadedSealed?.keyVersion).toBe('v1');
    const unsealedAfterRestart = restartedKeyRing.unsealPersistentRecord(
      'local_storage_encryption',
      {
        protectionMode: 'contextual_aead_v1',
        deviceId: 'device-local-01',
        legalEntityId: originalGrant.legalEntityId,
        actorRut: originalGrant.actorRut,
        environment: originalGrant.environment,
        recordKind: 'connector_binding',
      },
      loadedSealed!,
    );
    expect(unsealedAfterRestart.ok).toBe(true);
    if (unsealedAfterRestart.ok) {
      expect(unsealedAfterRestart.data.grantId).toBe(originalGrant.grantId);
      expect(unsealedAfterRestart.data.debtorRut).toBe(originalGrant.debtorRut);
    }

    const activeGrantForRestart = makeGrant({ validUntil: '2026-12-01T12:10:00.000Z' });
    const restartedConnector = createLocalRpetcConnector({
      keyRing: restartedKeyRing,
      signer,
      policyStore: makePolicyStore(activeGrantForRestart, () => activeGrantForRestart),
      transport,
      clock: clock.now,
      rpetcAccessResolver: () => makeRpetcAccess(),
      persistentStore,
    });
    expect(restartedConnector.getEphemeralCacheStats()).toEqual({
      sessionCount: 0,
      downloadTokenCount: 0,
      refreshTokenCount: 0,
    });

    // Advance clock past validUntil -> PERMISSION_EXPIRED blocks next use!
    clock.advanceSeconds(601);
    const expiredRes = restartedConnector.executeCommand({
      operation: 'get_report_status',
      grantId: 'grant-conn-001',
      environment: 'certification',
      debtorRut: '76000001-9',
      actorRut: '11111111-1',
      taskId: 'rpetc-task-sim-0001',
    });
    expect(expiredRes.ok).toBe(false);
    if (!expiredRes.ok) {
      expect(expiredRes.code).toBe('PERMISSION_EXPIRED');
    }

    // Device retirement persists in protectedKeyStore so even a newly reopened keyRing stays retired!
    restartedConnector.retireDevice();
    const postRetireReopenedKeyRing = createLocalConnectorKeyRing({
      deviceId: 'device-local-01',
      protectedKeyStore,
    });
    expect(postRetireReopenedKeyRing.retired).toBe(true);
    const postRetireConnector = createLocalRpetcConnector({
      keyRing: postRetireReopenedKeyRing,
      signer,
      policyStore: makePolicyStore(activeGrantForRestart, () => activeGrantForRestart),
      transport,
      clock: clock.now,
      rpetcAccessResolver: () => makeRpetcAccess(),
      persistentStore,
    });
    clock.setIso('2026-12-01T12:01:00.000Z');
    const retiredRes = postRetireConnector.executeCommand({
      operation: 'get_report_status',
      grantId: 'grant-conn-001',
      environment: 'certification',
      debtorRut: '76000001-9',
      actorRut: '11111111-1',
      taskId: 'rpetc-task-sim-0001',
    });
    expect(retiredRes.ok).toBe(false);
    if (!retiredRes.ok) {
      expect(retiredRes.code).toBe('DEVICE_RETIRED');
      expect(retiredRes.fallbackChannel).toBe('manual_file_upload');
    }
  });

  it('blocks status and download if policy period is narrowed after task creation or task scope is unknown', () => {
    const clock = createFakeClock('2026-12-01T12:00:00.000Z');
    const keyRing = createLocalConnectorKeyRing({ deviceId: 'device-local-01' });
    const signer = createSimulatedRestrictedSigner(makeSignerPosture());
    const originalGrant = makeGrant({
      allowedPeriodFrom: '2026-11-01',
      allowedPeriodTo: '2026-11-30',
    });
    let currentGrant = makeGrant({
      allowedPeriodFrom: '2026-11-01',
      allowedPeriodTo: '2026-11-30',
    });
    const transport = createSimulatedTransport();
    const connector = createLocalRpetcConnector({
      keyRing,
      signer,
      policyStore: makePolicyStore(originalGrant, () => currentGrant),
      transport,
      clock: clock.now,
      rpetcAccessResolver: () => makeRpetcAccess(),
    });

    // Polling an unknown task without an established period binding MUST be rejected fail-closed!
    const unknownTask = connector.executeCommand({
      operation: 'get_report_status',
      grantId: 'grant-conn-001',
      environment: 'certification',
      debtorRut: '76000001-9',
      actorRut: '11111111-1',
      taskId: 'rpetc-task-untracked-9999',
    });
    expect(unknownTask.ok).toBe(false);
    if (!unknownTask.ok) {
      expect(unknownTask.code).toBe('TASK_SCOPE_UNKNOWN');
    }
    expect(transport.requests).toHaveLength(0);

    // Create task for Nov 1-15 and poll status once while allowed.
    expect(
      connector.executeCommand({
        operation: 'create_debtor_report',
        grantId: 'grant-conn-001',
        environment: 'certification',
        debtorRut: '76000001-9',
        actorRut: '11111111-1',
        periodFrom: '2026-11-01',
        periodTo: '2026-11-15',
        idempotencyKey: 'conn-period-bind-01',
      }).ok,
    ).toBe(true);
    expect(
      connector.executeCommand({
        operation: 'get_report_status',
        grantId: 'grant-conn-001',
        environment: 'certification',
        debtorRut: '76000001-9',
        actorRut: '11111111-1',
        taskId: 'rpetc-task-sim-0001',
      }).ok,
    ).toBe(true);
    expect(connector.getEphemeralCacheStats().downloadTokenCount).toBe(1);

    // Narrow current policy to Nov 16-30 -> BOTH status and download for the Nov 1-15 task MUST fail
    // closed with PERIOD_OUT_OF_AUTHORIZED_INTERVAL and evict its download token!
    const reqsBeforeNarrow = transport.requests.length;
    currentGrant = makeGrant({
      allowedPeriodFrom: '2026-11-16',
      allowedPeriodTo: '2026-11-30',
    });

    const narrowedStatus = connector.executeCommand({
      operation: 'get_report_status',
      grantId: 'grant-conn-001',
      environment: 'certification',
      debtorRut: '76000001-9',
      actorRut: '11111111-1',
      taskId: 'rpetc-task-sim-0001',
    });
    expect(narrowedStatus.ok).toBe(false);
    if (!narrowedStatus.ok) {
      expect(narrowedStatus.code).toBe('PERIOD_OUT_OF_AUTHORIZED_INTERVAL');
    }

    const narrowedDownload = connector.executeCommand({
      operation: 'download_report',
      grantId: 'grant-conn-001',
      environment: 'certification',
      debtorRut: '76000001-9',
      actorRut: '11111111-1',
      taskId: 'rpetc-task-sim-0001',
    });
    expect(narrowedDownload.ok).toBe(false);
    if (!narrowedDownload.ok) {
      expect(narrowedDownload.code).toBe('PERIOD_OUT_OF_AUTHORIZED_INTERVAL');
    }
    expect(transport.requests.length).toBe(reqsBeforeNarrow);
    expect(connector.getEphemeralCacheStats().downloadTokenCount).toBe(0);
  });

  it('rejects a resolved RPETC access context belonging to a different debtor, actor, grant, or certificate', () => {
    const clock = createFakeClock('2026-12-01T12:00:00.000Z');
    const keyRing = createLocalConnectorKeyRing({ deviceId: 'device-local-01' });
    const signer = createSimulatedRestrictedSigner(makeSignerPosture());
    const grant = makeGrant();
    const transport = createSimulatedTransport();

    // Resolver returns an internally valid RPETC context, but for a DIFFERENT debtor & grant!
    const mismatchedAccess = makeRpetcAccess({
      debtorEntity: {
        legalEntityId: 'entity-debtor-other-99',
        debtorRut: '76000002-7',
      },
      permission: {
        ...makeRpetcAccess().permission,
        grantId: 'grant-other-999',
        debtorRut: '76000002-7',
      },
    });

    const connector = createLocalRpetcConnector({
      keyRing,
      signer,
      policyStore: makePolicyStore(grant, () => grant),
      transport,
      clock: clock.now,
      rpetcAccessResolver: () => mismatchedAccess,
    });

    const res = connector.executeCommand({
      operation: 'create_debtor_report',
      grantId: 'grant-conn-001',
      environment: 'certification',
      debtorRut: '76000001-9',
      actorRut: '11111111-1',
      periodFrom: '2026-11-01',
      periodTo: '2026-11-15',
      idempotencyKey: 'conn-wrong-ctx-01',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('RPETC_ACCESS_BLOCKED');
    }
    expect(transport.requests).toHaveLength(0);
  });

  it('prevents colon-delimited composite key collisions across grants and tasks', () => {
    const clock = createFakeClock('2026-12-01T12:00:00.000Z');
    const keyRing = createLocalConnectorKeyRing({ deviceId: 'device-local-01' });
    const signer = createSimulatedRestrictedSigner(makeSignerPosture());
    const grantColonA = makeGrant({ grantId: 'grant:a' });
    const grantPlain = makeGrant({ grantId: 'grant' });
    const grants = new Map<string, LocalConnectorAuthorization>([
      [grantColonA.grantId, grantColonA],
      [grantPlain.grantId, grantPlain],
    ]);
    const transport = createSimulatedTransport();

    const connector = createLocalRpetcConnector({
      keyRing,
      signer,
      policyStore: {
        getOriginalGrant: (id) => grants.get(id) ?? null,
        getCurrentPolicy: (id) => grants.get(id) ?? null,
      },
      transport,
      clock: clock.now,
      rpetcAccessResolver: (id) =>
        makeRpetcAccess({
          permission: { ...makeRpetcAccess().permission, grantId: id },
        }),
      initialTaskBindings: [
        {
          grantId: 'grant:a',
          taskId: 'b',
          environment: 'certification',
          actorRut: '11111111-1',
          debtorRut: '76000001-9',
          periodFrom: '2026-11-01',
          periodTo: '2026-11-15',
        },
      ],
    });

    // Under naive `${grantId}:${taskId}`, (`grant`, `a:b`) would collide with (`grant:a`, `b`)!
    const collided = connector.executeCommand({
      operation: 'get_report_status',
      grantId: 'grant',
      environment: 'certification',
      debtorRut: '76000001-9',
      actorRut: '11111111-1',
      taskId: 'a:b',
    });
    expect(collided.ok).toBe(false);
    if (!collided.ok) {
      expect(collided.code).toBe('TASK_SCOPE_UNKNOWN');
    }
    expect(transport.requests).toHaveLength(0);
  });

  it('revalidates authorization after signing and blocks token exchange if revoked or expired mid-sign', () => {
    const clock = createFakeClock('2026-12-01T12:00:00.000Z');
    const keyRing = createLocalConnectorKeyRing({ deviceId: 'device-local-01' });
    const innerSigner = createSimulatedRestrictedSigner(makeSignerPosture());
    const originalGrant = makeGrant({ validUntil: '2026-12-01T12:05:00.000Z' });
    let currentGrant = makeGrant({ validUntil: '2026-12-01T12:05:00.000Z' });
    const transport = createSimulatedTransport();

    // Signer wrapper simulating revocation occurring while hardware signing is executing.
    const slowRevokingSigner = {
      posture: innerSigner.posture,
      signOfficialSeed(rawChallenge: unknown) {
        const res = innerSigner.signOfficialSeed(rawChallenge);
        currentGrant = makeGrant({
          validUntil: '2026-12-01T12:05:00.000Z',
          status: 'revoked',
          revokedAt: clock.now().toISOString(),
        });
        return res;
      },
    };

    const connector = createLocalRpetcConnector({
      keyRing,
      signer: slowRevokingSigner,
      policyStore: makePolicyStore(originalGrant, () => currentGrant),
      transport,
      clock: clock.now,
      rpetcAccessResolver: () => makeRpetcAccess(),
    });

    const res = connector.executeCommand({
      operation: 'create_debtor_report',
      grantId: 'grant-conn-001',
      environment: 'certification',
      debtorRut: '76000001-9',
      actorRut: '11111111-1',
      periodFrom: '2026-11-01',
      periodTo: '2026-11-15',
      idempotencyKey: 'conn-mid-sign-revoke-01',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('PERMISSION_REVOKED');
    }
    // Only rpetc_auth_seed ran; rpetc_auth_exchange_token MUST NOT cross the egress boundary!
    expect(transport.requests.map((r) => r.operation)).toEqual(['rpetc_auth_seed']);
  });
});
