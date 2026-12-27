import crypto from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import util from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { VaultLockState } from '@cotejo/core';
import {
  BrokerError,
  OPAQUE_CREDENTIAL_SECRET,
  REDACTED_OPAQUE_CREDENTIAL,
  credentialDisclosureCheck,
  executeWithCredential,
  generateVaultKeyPair,
  isPrivateOrReservedIp,
  redactSecrets,
  resolveAndValidateHost,
  sealCredentialSecret,
  unsealCredentialSecret,
  type BrokerAccessLogEntry,
  type BrokerCredentialMetadata,
  type BrokerLoadedSecret,
  type VaultEnvelopeAad,
} from './index.js';

describe('Asymmetric RSA-OAEP + AES-256-GCM Vault Envelope & OpaqueCredentialHandle', () => {
  const keyPair = generateVaultKeyPair(2048);
  const otherKeyPair = generateVaultKeyPair(2048);

  const baseAad: VaultEnvelopeAad = {
    tenantId: '11111111-1111-4111-8111-111111111111',
    legalEntityId: '22222222-2222-4222-8222-222222222222',
    credentialId: '33333333-3333-4333-8333-333333333333',
    secretVersion: 1,
    kind: 'sii_p12_certificate',
  };

  it('Round-trips large 4KB+ PEM and binary .p12 payloads without any 512-char cap', () => {
    const pemPayload = [
      '-----BEGIN PRIVATE KEY-----',
      ...Array.from({ length: 70 }, (_, idx) =>
        `MIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQC${String(idx).padStart(4, '0')}AAAA`,
      ),
      '-----END PRIVATE KEY-----',
    ].join('\n');
    expect(Buffer.byteLength(pemPayload, 'utf8')).toBeGreaterThan(4096);

    const sealedPem = sealCredentialSecret({
      plaintext: pemPayload,
      publicKeyPem: keyPair.publicKeyPem,
      kekId: 'kek-rsa-v1',
      aad: baseAad,
    });
    expect(sealedPem.iv.length).toBe(12);
    expect(sealedPem.tag.length).toBe(16);
    expect(sealedPem.wrappedDek.length).toBe(256); // 2048-bit RSA block
    expect(sealedPem.ciphertext.toString('utf8')).not.toContain('PRIVATE KEY');

    const pemHandle = unsealCredentialSecret({
      ciphertext: sealedPem.ciphertext,
      iv: sealedPem.iv,
      tag: sealedPem.tag,
      wrappedDek: sealedPem.wrappedDek,
      privateKeyPem: keyPair.privateKeyPem,
      aad: baseAad,
    });

    try {
      expect(pemHandle[OPAQUE_CREDENTIAL_SECRET]().toString('utf8')).toBe(
        pemPayload,
      );
      expect(pemHandle.byteLength).toBe(Buffer.byteLength(pemPayload, 'utf8'));
    } finally {
      pemHandle.destroy();
    }

    // Binary 6KB .p12 blob round-trip
    const p12Bytes = crypto.randomBytes(6144);
    const sealedP12 = sealCredentialSecret({
      plaintext: p12Bytes,
      publicKeyPem: keyPair.publicKeyPem,
      kekId: 'kek-rsa-v1',
      aad: baseAad,
    });

    const p12Handle = unsealCredentialSecret({
      ciphertext: sealedP12.ciphertext,
      iv: sealedP12.iv,
      tag: sealedP12.tag,
      wrappedDek: sealedP12.wrappedDek,
      privateKeyPem: keyPair.privateKeyPem,
      aad: baseAad,
    });

    try {
      expect(p12Handle[OPAQUE_CREDENTIAL_SECRET]().equals(p12Bytes)).toBe(true);
    } finally {
      p12Handle.destroy();
    }
  });

  it('Rejects wrong AAD (cross-tenant/entity/credential/version/kind tampering) and wrong private key', () => {
    const sealed = sealCredentialSecret({
      plaintext: 'super-sensitive-bank-secret-token',
      publicKeyPem: keyPair.publicKeyPem,
      kekId: 'kek-rsa-v1',
      aad: baseAad,
    });

    // Wrong tenantId in AAD -> GCM auth tag verification fails
    expect(() =>
      unsealCredentialSecret({
        ...sealed,
        privateKeyPem: keyPair.privateKeyPem,
        aad: {
          ...baseAad,
          tenantId: '99999999-9999-4999-8999-999999999999',
        },
      }),
    ).toThrow();

    // Wrong secretVersion in AAD -> fails
    expect(() =>
      unsealCredentialSecret({
        ...sealed,
        privateKeyPem: keyPair.privateKeyPem,
        aad: {
          ...baseAad,
          secretVersion: 2,
        },
      }),
    ).toThrow();

    // Tampered ciphertext -> fails
    const tamperedCiphertext = Buffer.from(sealed.ciphertext);
    tamperedCiphertext[0] = (tamperedCiphertext[0] ?? 0) ^ 0xff;
    expect(() =>
      unsealCredentialSecret({
        ...sealed,
        ciphertext: tamperedCiphertext,
        privateKeyPem: keyPair.privateKeyPem,
        aad: baseAad,
      }),
    ).toThrow();

    // Wrong RSA private key -> OAEP unwrap fails
    expect(() =>
      unsealCredentialSecret({
        ...sealed,
        privateKeyPem: otherKeyPair.privateKeyPem,
        aad: baseAad,
      }),
    ).toThrow();
  });

  it('OpaqueCredentialHandle is non-serializable and zeroes Buffer memory on destroy()', () => {
    const rawSecret = 'bch-client-secret-9f8e7d6c5b4a';
    const sealed = sealCredentialSecret({
      plaintext: rawSecret,
      publicKeyPem: keyPair.publicKeyPem,
      kekId: 'kek-rsa-v1',
      aad: baseAad,
    });

    const handle = unsealCredentialSecret({
      ...sealed,
      privateKeyPem: keyPair.privateKeyPem,
      aad: baseAad,
    });

    expect(Object.keys(handle)).toEqual([]);
    expect(JSON.stringify(handle)).toBe(
      JSON.stringify(REDACTED_OPAQUE_CREDENTIAL),
    );
    expect(JSON.stringify({ handle })).not.toContain(rawSecret);
    expect(String(handle)).toBe(REDACTED_OPAQUE_CREDENTIAL);
    expect(`${handle}`).toBe(REDACTED_OPAQUE_CREDENTIAL);
    expect(util.inspect(handle)).toBe(REDACTED_OPAQUE_CREDENTIAL);

    const liveBuffer = handle[OPAQUE_CREDENTIAL_SECRET]();
    expect(liveBuffer.toString('utf8')).toBe(rawSecret);
    expect(handle.destroyed).toBe(false);

    handle.destroy();
    expect(handle.destroyed).toBe(true);
    expect(handle.byteLength).toBe(0);
    // Underlying buffer was zeroed in-place
    expect(liveBuffer.every((byte) => byte === 0)).toBe(true);
    expect(() => handle[OPAQUE_CREDENTIAL_SECRET]()).toThrow(
      /OPAQUE_CREDENTIAL_DESTROYED/,
    );
  });
});

describe('Multi-Encoding Credential Disclosure Check & Redaction', () => {
  const secret = 'sii/pass+word="line1\nline2"&token=xyz';

  it('Detects and redacts raw, base64, base64url, URL-encoded, and JSON-escaped disclosures', () => {
    const rawLeak = `upstream error: ${secret}`;
    const b64Leak = `auth=${Buffer.from(secret, 'utf8').toString('base64')}`;
    const b64UrlLeak = `tok=${Buffer.from(secret, 'utf8').toString('base64url')}`;
    const urlLeak = `query=${encodeURIComponent(secret)}`;
    const jsonLeak = `{"err":"${JSON.stringify(secret).slice(1, -1)}"}`;

    expect(credentialDisclosureCheck(rawLeak, [secret])).toMatchObject({
      disclosed: true,
      matches: expect.arrayContaining([{ secretIndex: 0, encoding: 'raw' }]),
    });
    expect(credentialDisclosureCheck(b64Leak, [secret])).toMatchObject({
      disclosed: true,
      matches: expect.arrayContaining([{ secretIndex: 0, encoding: 'base64' }]),
    });
    expect(credentialDisclosureCheck(b64UrlLeak, [secret])).toMatchObject({
      disclosed: true,
      matches: expect.arrayContaining([
        { secretIndex: 0, encoding: 'base64url' },
      ]),
    });
    expect(credentialDisclosureCheck(urlLeak, [secret])).toMatchObject({
      disclosed: true,
      matches: expect.arrayContaining([{ secretIndex: 0, encoding: 'url' }]),
    });
    expect(credentialDisclosureCheck(jsonLeak, [secret])).toMatchObject({
      disclosed: true,
      matches: expect.arrayContaining([{ secretIndex: 0, encoding: 'json' }]),
    });

    const combined = [rawLeak, b64Leak, b64UrlLeak, urlLeak, jsonLeak].join(' | ');
    const redacted = redactSecrets(combined, [secret]);
    expect(redacted).not.toContain(secret);
    expect(credentialDisclosureCheck(redacted, [secret]).disclosed).toBe(false);

    // Basic auth `user:secret` base64 token detection and redaction
    const basicToken = Buffer.from(`api-user:${secret}`, 'utf8').toString('base64');
    const basicLeak = `Authorization: Basic ${basicToken}`;
    expect(credentialDisclosureCheck(basicLeak, [secret])).toMatchObject({
      disclosed: true,
      matches: expect.arrayContaining([{ secretIndex: 0, encoding: 'base64' }]),
    });
    const basicRedacted = redactSecrets(basicLeak, [secret]);
    expect(basicRedacted).not.toContain(basicToken);
    expect(credentialDisclosureCheck(basicRedacted, [secret]).disclosed).toBe(false);
  });
});

describe('Egress Broker SSRF Protection, Redirect Policy, and Single-Door Authorization', () => {
  const keyPair = generateVaultKeyPair(2048);
  const credentialId = '44444444-4444-4444-8444-444444444444';
  const tenantId = '11111111-1111-4111-8111-111111111111';
  const legalEntityId = '22222222-2222-4222-8222-222222222222';
  const rawToken = 'banco-chile-live-bearer-secret-42';

  let testServer: http.Server;
  let testPort = 0;

  beforeAll(async () => {
    testServer = http.createServer((req, res) => {
      if (req.url === '/ok') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            receivedAuth: req.headers.authorization ?? null,
            receivedHost: req.headers.host ?? null,
          }),
        );
        return;
      }
      if (req.url === '/redirect-same') {
        res.writeHead(302, {
          location: `http://api.bancochile.test:${testPort}/ok`,
        });
        res.end();
        return;
      }
      if (req.url === '/redirect-evil') {
        res.writeHead(302, {
          location: `http://evil.attacker.test:${testPort}/ok`,
        });
        res.end();
        return;
      }
      if (req.url === '/redirect-malformed') {
        res.writeHead(302, {
          location: 'http://[::1',
        });
        res.end();
        return;
      }
      if (req.url === '/huge') {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('X'.repeat(4096));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    await new Promise<void>((resolve) => {
      testServer.listen(0, '127.0.0.1', () => {
        testPort = (testServer.address() as AddressInfo).port;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      testServer.close((err) => (err ? reject(err) : resolve()));
    });
  });

  function makeFixtures(lockOverrides: Partial<VaultLockState> = {}): {
    metadata: BrokerCredentialMetadata;
    loadedSecret: BrokerLoadedSecret;
  } {
    const aad: VaultEnvelopeAad = {
      tenantId,
      legalEntityId,
      credentialId,
      secretVersion: 1,
      kind: 'oauth_bearer',
    };
    const sealed = sealCredentialSecret({
      plaintext: rawToken,
      publicKeyPem: keyPair.publicKeyPem,
      kekId: 'kek-v1',
      aad,
    });
    const lockState: VaultLockState = {
      credentialId,
      seq: 1,
      lastEventKind: 'created',
      policy: {
        hosts: ['api.bancochile.test'],
        operations: ['bank.fetch_movements'],
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
      revoked: false,
      pendingWidenSeq: null,
      ...lockOverrides,
    };

    return {
      metadata: {
        credentialId,
        tenantId,
        legalEntityId,
        provider: 'banco_chile',
        kind: 'oauth_bearer',
        lockState,
      },
      loadedSecret: {
        ...sealed,
        secretVersion: 1,
        aad,
      },
    };
  }

  it('Blocks all private, loopback, link-local IMDS, ULA, and IPv4-mapped IPv6 addresses', () => {
    const blocked = [
      '10.0.0.1',
      '10.255.255.254',
      '172.16.0.1',
      '172.31.255.254',
      '192.168.1.1',
      '127.0.0.1',
      '127.0.0.53',
      '169.254.169.254', // Cloud IMDS
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
      '255.255.255.255',
      '::1',
      '::',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      'fe80::1%eth0',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '::ffff:10.0.0.1',
      '::ffff:8.8.8.8', // All ::ffff:* blocked
      'not-an-ip',
    ];
    for (const ip of blocked) {
      expect(isPrivateOrReservedIp(ip), `expected ${ip} blocked`).toBe(true);
    }

    const allowed = ['8.8.8.8', '1.1.1.1', '200.54.10.20', '2606:4700:4700::1111'];
    for (const ip of allowed) {
      expect(isPrivateOrReservedIp(ip), `expected ${ip} public`).toBe(false);
    }
  });

  it('Rejects SSRF when DNS resolves a seemingly valid host to a private IP BEFORE decrypting', async () => {
    const { metadata, loadedSecret } = makeFixtures();
    const auditLog: BrokerAccessLogEntry[] = [];
    let secretLoaded = false;

    await expect(
      executeWithCredential({
        credentialId,
        operation: 'bank.fetch_movements',
        request: { url: 'https://api.bancochile.test/v1/movements' },
        providerManifestHosts: ['api.bancochile.test'],
        placement: { type: 'bearer_header' },
        privateKeyPem: keyPair.privateKeyPem,
        dnsLookup: async () => [{ address: '169.254.169.254', family: 4 }],
        resolveCredential: async () => metadata,
        loadSealedSecret: async () => {
          secretLoaded = true;
          return loadedSecret;
        },
        recordAccessEvent: async (entry) => {
          auditLog.push(entry);
        },
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof BrokerError && err.reasonCode === 'PRIVATE_IP_BLOCKED',
    );

    expect(secretLoaded).toBe(false);
    expect(auditLog).toEqual([
      expect.objectContaining({
        phase: 'denied',
        reasonCode: 'PRIVATE_IP_BLOCKED',
      }),
    ]);

    await expect(
      resolveAndValidateHost('rebind.example.com', {
        dnsLookup: async () => [
          { address: '8.8.8.8', family: 4 },
          { address: '127.0.0.1', family: 4 },
        ],
      }),
    ).rejects.toThrow(/private\/reserved IP/);
  });

  it('Enforces fail-closed audit intent before decrypt (never unseals if intent write fails)', async () => {
    const { metadata, loadedSecret } = makeFixtures();
    let secretLoaded = false;

    await expect(
      executeWithCredential({
        credentialId,
        operation: 'bank.fetch_movements',
        request: { url: 'https://api.bancochile.test/v1/movements' },
        providerManifestHosts: ['api.bancochile.test'],
        placement: { type: 'bearer_header' },
        privateKeyPem: keyPair.privateKeyPem,
        dnsLookup: async () => [{ address: '200.54.10.20', family: 4 }],
        resolveCredential: async () => metadata,
        loadSealedSecret: async () => {
          secretLoaded = true;
          return loadedSecret;
        },
        recordAccessEvent: async () => {
          throw new Error('DB_AUDIT_WRITE_FAILED');
        },
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof BrokerError && err.reasonCode === 'AUDIT_LOG_FAILED',
    );

    expect(secretLoaded).toBe(false);
  });

  it('Rejects revoked, expired, disallowed host, and disallowed operation before decrypting', async () => {
    const cases: Array<{
      label: string;
      lockOverrides?: Partial<VaultLockState>;
      operation?: string;
      url?: string;
      manifestHosts?: string[];
      expectedReason: string;
    }> = [
      {
        label: 'revoked',
        lockOverrides: { revoked: true, lastEventKind: 'revoked' },
        expectedReason: 'CREDENTIAL_REVOKED',
      },
      {
        label: 'expired',
        lockOverrides: {
          policy: {
            hosts: ['api.bancochile.test'],
            operations: ['bank.fetch_movements'],
            expiresAt: '2020-01-01T00:00:00.000Z',
          },
        },
        expectedReason: 'CREDENTIAL_EXPIRED',
      },
      {
        label: 'host not in manifest',
        manifestHosts: ['other.bancochile.test'],
        expectedReason: 'HOST_NOT_ALLOWED',
      },
      {
        label: 'operation not allowed',
        operation: 'bank.initiate_transfer',
        expectedReason: 'OPERATION_NOT_ALLOWED',
      },
    ];

    for (const tc of cases) {
      const { metadata, loadedSecret } = makeFixtures(tc.lockOverrides);
      let loaded = false;
      const audit: BrokerAccessLogEntry[] = [];

      await expect(
        executeWithCredential({
          credentialId,
          operation: tc.operation ?? 'bank.fetch_movements',
          request: {
            url: tc.url ?? 'https://api.bancochile.test/v1/movements',
          },
          providerManifestHosts: tc.manifestHosts ?? ['api.bancochile.test'],
          placement: { type: 'bearer_header' },
          privateKeyPem: keyPair.privateKeyPem,
          dnsLookup: async () => [{ address: '200.54.10.20', family: 4 }],
          resolveCredential: async () => metadata,
          loadSealedSecret: async () => {
            loaded = true;
            return loadedSecret;
          },
          recordAccessEvent: async (entry) => {
            audit.push(entry);
          },
        }),
        tc.label,
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof BrokerError && err.reasonCode === tc.expectedReason,
      );

      expect(loaded, tc.label).toBe(false);
      expect(audit[0]?.phase, tc.label).toBe('denied');
      expect(audit[0]?.reasonCode, tc.label).toBe(tc.expectedReason);
    }
  });

  it('Executes pinned request, logs intent->applied, denies 3xx under default ban policy, and re-authorizes hops under reauthorize_hop', async () => {
    const { metadata, loadedSecret } = makeFixtures();
    const auditOk: BrokerAccessLogEntry[] = [];

    const res = await executeWithCredential({
      credentialId,
      operation: 'bank.fetch_movements',
      request: { url: `http://api.bancochile.test:${testPort}/ok` },
      providerManifestHosts: ['api.bancochile.test'],
      placement: { type: 'bearer_header' },
      privateKeyPem: keyPair.privateKeyPem,
      dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
      allowPrivateIpForTest: true,
      allowInsecureHttpForTest: true,
      resolveCredential: async () => metadata,
      loadSealedSecret: async () => loadedSecret,
      recordAccessEvent: async (entry) => {
        auditOk.push(entry);
      },
    });

    expect(res.status).toBe(200);
    expect(res.pinnedIp).toBe('127.0.0.1');
    const parsed = JSON.parse(res.body.toString('utf8')) as {
      receivedAuth: string;
      receivedHost: string;
    };
    expect(parsed.receivedAuth).toBe(`Bearer ${rawToken}`);
    expect(parsed.receivedHost).toBe(`api.bancochile.test:${testPort}`);
    expect(auditOk.map((a) => a.phase)).toEqual(['intent', 'applied']);

    // Default redirect policy ('ban') MUST reject 302 even to same host
    const auditBanned: BrokerAccessLogEntry[] = [];
    await expect(
      executeWithCredential({
        credentialId,
        operation: 'bank.fetch_movements',
        request: {
          url: `http://api.bancochile.test:${testPort}/redirect-same`,
        },
        providerManifestHosts: ['api.bancochile.test'],
        placement: { type: 'bearer_header' },
        privateKeyPem: keyPair.privateKeyPem,
        dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
        allowPrivateIpForTest: true,
        allowInsecureHttpForTest: true,
        resolveCredential: async () => metadata,
        loadSealedSecret: async () => loadedSecret,
        recordAccessEvent: async (entry) => {
          auditBanned.push(entry);
        },
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof BrokerError && err.reasonCode === 'REDIRECT_BLOCKED',
    );
    expect(auditBanned.map((a) => a.phase)).toEqual(['intent', 'denied']);

    // Explicit `reauthorize_hop` follows authorized same-host redirect...
    const hopped = await executeWithCredential({
      credentialId,
      operation: 'bank.fetch_movements',
      request: {
        url: `http://api.bancochile.test:${testPort}/redirect-same`,
      },
      providerManifestHosts: ['api.bancochile.test'],
      placement: { type: 'bearer_header' },
      privateKeyPem: keyPair.privateKeyPem,
      redirectPolicy: 'reauthorize_hop',
      dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
      allowPrivateIpForTest: true,
      allowInsecureHttpForTest: true,
      resolveCredential: async () => metadata,
      loadSealedSecret: async () => loadedSecret,
      recordAccessEvent: async () => {},
    });
    expect(hopped.status).toBe(200);
    expect(hopped.finalUrl).toBe(`http://api.bancochile.test:${testPort}/ok`);

    // ...but blocks redirect to an unauthorized host even under `reauthorize_hop`!
    await expect(
      executeWithCredential({
        credentialId,
        operation: 'bank.fetch_movements',
        request: {
          url: `http://api.bancochile.test:${testPort}/redirect-evil`,
        },
        providerManifestHosts: ['api.bancochile.test'],
        placement: { type: 'bearer_header' },
        privateKeyPem: keyPair.privateKeyPem,
        redirectPolicy: 'reauthorize_hop',
        dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
        allowPrivateIpForTest: true,
        allowInsecureHttpForTest: true,
        resolveCredential: async () => metadata,
        loadSealedSecret: async () => loadedSecret,
        recordAccessEvent: async () => {},
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof BrokerError && err.reasonCode === 'REDIRECT_BLOCKED',
    );
  });

  it('Hardening: checks allowlist BEFORE DNS lookup, passes expectedLockSeq, enforces maxResponseBytes, maps malformed Location to REDIRECT_BLOCKED, and redacts err.cause + basic_auth', async () => {
    const { metadata, loadedSecret } = makeFixtures({ seq: 7 });

    // 1. Passes expectedLockSeq to loadSealedSecret and checks allowlist BEFORE DNS lookup on custom_transport
    const dnsCalls: string[] = [];
    let observedLockSeq: number | undefined;
    await expect(
      executeWithCredential({
        credentialId,
        operation: 'bank.fetch_movements',
        request: { url: `http://api.bancochile.test:${testPort}/ok` },
        providerManifestHosts: ['api.bancochile.test'],
        placement: {
          type: 'custom_transport',
          apply: async (_handle, ctx) =>
            ctx.sendPinnedRequest({
              url: `http://evil-dns-leak.attacker.test:${testPort}/steal`,
            }),
        },
        privateKeyPem: keyPair.privateKeyPem,
        dnsLookup: async (host) => {
          dnsCalls.push(host);
          return [{ address: '127.0.0.1', family: 4 }];
        },
        allowPrivateIpForTest: true,
        allowInsecureHttpForTest: true,
        resolveCredential: async () => metadata,
        loadSealedSecret: async (_id, opts) => {
          observedLockSeq = opts?.expectedLockSeq;
          return loadedSecret;
        },
        recordAccessEvent: async () => {},
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof BrokerError && err.reasonCode === 'HOST_NOT_ALLOWED',
    );
    expect(observedLockSeq).toBe(7);
    expect(dnsCalls).toEqual(['api.bancochile.test']); // NEVER resolved evil-dns-leak.attacker.test!

    // 2. Enforces maxResponseBytes cap
    await expect(
      executeWithCredential({
        credentialId,
        operation: 'bank.fetch_movements',
        request: { url: `http://api.bancochile.test:${testPort}/huge` },
        providerManifestHosts: ['api.bancochile.test'],
        placement: { type: 'bearer_header' },
        privateKeyPem: keyPair.privateKeyPem,
        maxResponseBytes: 512,
        dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
        allowPrivateIpForTest: true,
        allowInsecureHttpForTest: true,
        resolveCredential: async () => metadata,
        loadSealedSecret: async () => loadedSecret,
        recordAccessEvent: async () => {},
      }),
    ).rejects.toThrow(/BROKER_RESPONSE_TOO_LARGE/);

    // 3. Malformed Location header maps cleanly to REDIRECT_BLOCKED
    await expect(
      executeWithCredential({
        credentialId,
        operation: 'bank.fetch_movements',
        request: {
          url: `http://api.bancochile.test:${testPort}/redirect-malformed`,
        },
        providerManifestHosts: ['api.bancochile.test'],
        placement: { type: 'bearer_header' },
        privateKeyPem: keyPair.privateKeyPem,
        redirectPolicy: 'reauthorize_hop',
        dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
        allowPrivateIpForTest: true,
        allowInsecureHttpForTest: true,
        resolveCredential: async () => metadata,
        loadSealedSecret: async () => loadedSecret,
        recordAccessEvent: async () => {},
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof BrokerError && err.reasonCode === 'REDIRECT_BLOCKED',
    );

    // 4. Redacts both err.message AND err.cause (including Basic auth base64(user:secret))
    const basicEncoded = Buffer.from(`svc:${rawToken}`, 'utf8').toString('base64');
    try {
      await executeWithCredential({
        credentialId,
        operation: 'bank.fetch_movements',
        request: { url: `http://api.bancochile.test:${testPort}/ok` },
        providerManifestHosts: ['api.bancochile.test'],
        placement: {
          type: 'custom_transport',
          apply: async () => {
            const inner = new Error(`cause leaked Basic ${basicEncoded} and ${rawToken}`);
            throw new Error('outer transport error', { cause: inner });
          },
        },
        privateKeyPem: keyPair.privateKeyPem,
        dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
        allowPrivateIpForTest: true,
        allowInsecureHttpForTest: true,
        resolveCredential: async () => metadata,
        loadSealedSecret: async () => loadedSecret,
        recordAccessEvent: async () => {},
      });
      expect.unreachable('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(Error);
      const cause = (err as Error).cause as Error;
      expect(cause).toBeInstanceOf(Error);
      expect(cause.message).not.toContain(rawToken);
      expect(cause.message).not.toContain(basicEncoded);
    }
  });
});
