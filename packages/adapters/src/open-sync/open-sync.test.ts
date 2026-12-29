import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  OPEN_SYNC_ALLOWED_OPERATIONS,
  OPEN_SYNC_ALLOWED_PAYLOAD_FIELDS,
  OPEN_SYNC_CONFORMANCE_DISCLAIMER,
  OPEN_SYNC_DISCLOSURE_CONTRACT,
  OPEN_SYNC_DISCLOSURE_VERSION,
  OPEN_SYNC_FORBIDDEN_CLOUD_DIRECTIVES,
  OPEN_SYNC_MAX_MESSAGE_BYTES,
  OPEN_SYNC_MAX_SUPPORT_TTL_MS,
  OPEN_SYNC_PROTOCOL_VERSION,
  ConformanceTrustBindingsFileSchema,
  ConformanceVectorFileSchema,
  buildDeviceBindingConfirmationScopeRef,
  buildPreSyncDisclosureView,
  buildSupportConfirmationScopeRef,
  createDeviceSyncOutbox,
  createDisclosureAcknowledgement,
  createOpenSyncSimulatedReceiver,
  createStrongConfirmationProof,
  generateDeviceEd25519KeyPair,
  hasDuplicateJsonKeys,
  runConformanceVector,
  serializeCanonicalOpenSyncEnvelope,
  signOpenSyncEnvelope,
  verifyOpenSyncEnvelopeSignature,
  type DeviceBinding,
  type OpenSyncEnvelope,
  type SupportAccessGrant,
} from './protocol.js';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../../../..');
const PROTOCOL_SOURCE_PATH = path.join(THIS_DIR, 'protocol.ts');
const VECTORS_DIR = path.join(REPO_ROOT, 'docs/vectors/open-sync-v1');

const TENANT_ALPHA = '11111111-1111-4111-8111-111111111111';
const ENTITY_ALPHA = '22222222-2222-4222-8222-222222222222';
const TENANT_BETA = '33333333-3333-4333-8333-333333333333';
const ENTITY_BETA = '44444444-4444-4444-8444-444444444444';

function sha256(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function makeDeviceFixture(spec: {
  bindingId: string;
  tenantId: string;
  legalEntityId: string;
  deviceId: string;
  deviceLabel: string;
  actorId: string;
  boundAt?: string;
  confirmedAt?: string;
  acknowledgedAt?: string;
  validFrom?: string;
  validUntil?: string;
}) {
  const boundAt = spec.boundAt ?? '2026-04-01T10:00:00.000Z';
  const confirmedAt = spec.confirmedAt ?? '2026-04-01T09:58:00.000Z';
  const acknowledgedAt = spec.acknowledgedAt ?? '2026-04-01T09:57:00.000Z';
  const validFrom = spec.validFrom ?? '2026-04-01T09:00:00.000Z';
  const validUntil = spec.validUntil ?? '2027-04-01T09:00:00.000Z';
  const kp = generateDeviceEd25519KeyPair();

  const strongConfirmation = createStrongConfirmationProof({
    action: 'bind_device',
    tenantId: spec.tenantId,
    legalEntityId: spec.legalEntityId,
    targetId: spec.deviceId,
    keyOrScopeRef: buildDeviceBindingConfirmationScopeRef({
      keyThumbprint: kp.keyThumbprint,
      validFrom,
      validUntil,
    }),
    method: 'passkey_webauthn',
    challengeHash: sha256(`challenge:${spec.bindingId}`),
    confirmedByActorId: spec.actorId,
    confirmedAt,
  });

  const disclosureAcknowledgement = createDisclosureAcknowledgement({
    acknowledgedByActorId: spec.actorId,
    acknowledgedAt,
  });

  const binding: DeviceBinding = {
    protocolVersion: OPEN_SYNC_PROTOCOL_VERSION,
    bindingId: spec.bindingId,
    tenantId: spec.tenantId,
    legalEntityId: spec.legalEntityId,
    deviceId: spec.deviceId,
    deviceLabel: spec.deviceLabel,
    actorId: spec.actorId,
    environment: 'local_simulator',
    publicKeyJwk: kp.publicKeyJwk,
    keyThumbprint: kp.keyThumbprint,
    visibleScope: {
      allowedFields: [...OPEN_SYNC_ALLOWED_PAYLOAD_FIELDS] as [
        'version',
        'caseId',
        'state',
        'revision',
        'validUntil',
      ],
      operations: [...OPEN_SYNC_ALLOWED_OPERATIONS] as ['sync_status_publish'],
      bindingApprovalRemainsLocal: true,
      cloudCanChooseDestination: false,
      cloudCanSignForUser: false,
      cloudCanOrderExecution: false,
      validFrom,
      validUntil,
    },
    strongConfirmation,
    disclosureAcknowledgement,
    boundAt,
    status: 'active',
    statusChangedAt: boundAt,
    statusReason: null,
  };

  return { binding, privateKeyPem: kp.privateKeyPem };
}

function makeSignedEnvelope(
  device: ReturnType<typeof makeDeviceFixture>,
  overrides: {
    messageId: string;
    sequence: number;
    caseId: string;
    state: 'held' | 'ready';
    revision: number;
    sentAt?: string;
    expiresAt?: string;
    validUntil?: string;
    tenantId?: string;
    legalEntityId?: string;
    deviceId?: string;
  },
): OpenSyncEnvelope {
  return signOpenSyncEnvelope(
    {
      protocolVersion: OPEN_SYNC_PROTOCOL_VERSION,
      messageId: overrides.messageId,
      tenantId: overrides.tenantId ?? device.binding.tenantId,
      legalEntityId: overrides.legalEntityId ?? device.binding.legalEntityId,
      deviceId: overrides.deviceId ?? device.binding.deviceId,
      keyThumbprint: device.binding.keyThumbprint,
      sequence: overrides.sequence,
      sentAt: overrides.sentAt ?? '2026-04-01T12:00:00.000Z',
      expiresAt: overrides.expiresAt ?? '2026-04-01T12:10:00.000Z',
      payload: {
        version: 1,
        caseId: overrides.caseId,
        state: overrides.state,
        revision: overrides.revision,
        validUntil: overrides.validUntil ?? '2026-04-01T18:00:00.000Z',
      },
    },
    device.privateKeyPem,
  );
}

describe('open-sync protocol hygiene & boundary guarantees', () => {
  it('protocol.ts is 100% network-free, fs-free, and wall-clock-free', () => {
    const src = fs.readFileSync(PROTOCOL_SOURCE_PATH, 'utf8');
    expect(src).not.toMatch(/from\s+['"](?:node:)?(?:http|https|http2|net|tls|dgram|dns|fs)['"]/);
    expect(src).not.toMatch(/\bfetch\s*\(/);
    expect(src).not.toMatch(/\bDate\.now\s*\(/);
    expect(src).not.toMatch(/\bnew\s+Date\s*\(\s*\)/);
  });

  it('publishes explicit non-authorization disclaimer and trust boundaries', () => {
    expect(OPEN_SYNC_CONFORMANCE_DISCLAIMER.conformanceAuthorizesLiveServiceWithRealData).toBe(false);
    expect(OPEN_SYNC_CONFORMANCE_DISCLAIMER.bindingApprovalRemainsLocal).toBe(true);
    expect(OPEN_SYNC_CONFORMANCE_DISCLAIMER.cloudCanChooseDestination).toBe(false);
    expect(OPEN_SYNC_CONFORMANCE_DISCLAIMER.cloudCanSignForUser).toBe(false);
    expect(OPEN_SYNC_CONFORMANCE_DISCLAIMER.cloudCanOrderArbitraryExecution).toBe(false);
  });

  it('builds pre-sync disclosure view covering fields, excluded data, purposes, retention, and digest', () => {
    const view = buildPreSyncDisclosureView({
      legalEntityLabel: 'Comercial Sintetica Alpha SpA',
      deviceLabel: 'Telefono Oficina 1',
    });
    expect(view.contractDigestSha256).toBe(OPEN_SYNC_DISCLOSURE_CONTRACT.contractDigestSha256);
    expect(view.requiresExplicitAcknowledgement).toBe(true);
    expect(view.requiresStrongConfirmation).toBe(true);
    expect(view.sharedFields.map((f) => f.field)).toContain('caseId');
    expect(view.sharedFields.map((f) => f.field)).toContain('state');
    expect(view.sharedFields.map((f) => f.field)).toContain('revision');
    expect(view.sharedFields.map((f) => f.field)).toContain('validUntil');
    expect(view.neverShared.some((line) => line.includes('RUT'))).toBe(true);
    expect(view.neverShared.some((line) => line.includes('aprobaciones vinculantes'))).toBe(true);
    expect(view.purposes.length).toBeGreaterThanOrEqual(2);
    expect(view.retentionSummary).toContain('7 días');
    expect(view.retentionSummary).toContain('revocación');
    expect(OPEN_SYNC_DISCLOSURE_CONTRACT.schemaVersion).toBe(OPEN_SYNC_DISCLOSURE_VERSION);
  });
});

describe('device binding: strong confirmation, visible scope, disclosure & isolation', () => {
  it('binds a valid device and rejects missing/mismatched confirmation, stale confirmation, bad disclosure, or duplicate binding', () => {
    const now = new Date('2026-04-01T10:01:00.000Z');
    const receiver = createOpenSyncSimulatedReceiver({ clock: () => now });
    const dev1 = makeDeviceFixture({
      bindingId: 'aaaa0001-0000-4000-8000-000000000001',
      tenantId: TENANT_ALPHA,
      legalEntityId: ENTITY_ALPHA,
      deviceId: 'dev-alpha-01',
      deviceLabel: 'Synthetic Phone 1',
      actorId: 'owner-alpha@synthetic.example',
    });

    // Reject wrong disclosure digest
    const badDisclosure = receiver.bindDevice({
      ...dev1.binding,
      disclosureAcknowledgement: {
        ...dev1.binding.disclosureAcknowledgement,
        contractDigestSha256: '0'.repeat(64),
      },
    });
    expect(badDisclosure).toMatchObject({ ok: false, code: 'DISCLOSURE_NOT_ACKNOWLEDGED' });

    // Reject tampered strong confirmation digest
    const badConfirm = receiver.bindDevice({
      ...dev1.binding,
      strongConfirmation: {
        ...dev1.binding.strongConfirmation,
        confirmationDigest: 'f'.repeat(64),
      },
    });
    expect(badConfirm).toMatchObject({ ok: false, code: 'CONFIRMATION_MISMATCH' });

    // Reject stale confirmation (>10 minutes before boundAt)
    const staleDev = makeDeviceFixture({
      bindingId: 'aaaa0002-0000-4000-8000-000000000002',
      tenantId: TENANT_ALPHA,
      legalEntityId: ENTITY_ALPHA,
      deviceId: 'dev-alpha-stale',
      deviceLabel: 'Stale Confirm Device',
      actorId: 'owner-alpha@synthetic.example',
      boundAt: '2026-04-01T10:00:00.000Z',
      confirmedAt: '2026-04-01T09:40:00.000Z',
    });
    expect(receiver.bindDevice(staleDev.binding)).toMatchObject({
      ok: false,
      code: 'CONFIRMATION_STALE_OR_FUTURE',
    });

    // Reject key thumbprint mismatch
    const badThumb = receiver.bindDevice({
      ...dev1.binding,
      keyThumbprint: 'A'.repeat(43),
    });
    expect(badThumb).toMatchObject({ ok: false, code: 'KEY_THUMBPRINT_MISMATCH' });

    // Reject widened visibleScope (undeclared field or cloud control = true)
    const widenedScope = receiver.bindDevice({
      ...dev1.binding,
      visibleScope: {
        ...dev1.binding.visibleScope,
        cloudCanChooseDestination: true,
      },
    });
    expect(widenedScope).toMatchObject({ ok: false, code: 'INVALID_BINDING' });

    // Valid binding succeeds
    const ok = receiver.bindDevice(dev1.binding);
    expect(ok.ok).toBe(true);

    // Duplicate binding on same device fails closed
    expect(receiver.bindDevice(dev1.binding)).toMatchObject({
      ok: false,
      code: 'DEVICE_ALREADY_BOUND',
    });

    // Reusing same deviceId in another company fails closed
    const devOtherEntitySameId = makeDeviceFixture({
      bindingId: 'bbbb0001-0000-4000-8000-000000000001',
      tenantId: TENANT_BETA,
      legalEntityId: ENTITY_BETA,
      deviceId: 'dev-alpha-01',
      deviceLabel: 'Impostor Device',
      actorId: 'owner-beta@synthetic.example',
    });
    expect(receiver.bindDevice(devOtherEntitySameId.binding)).toMatchObject({
      ok: false,
      code: 'DEVICE_ALREADY_BOUND_ELSEWHERE',
    });

    // Reusing same public key in another device/company fails closed
    const reusedKeyConfirm = createStrongConfirmationProof({
      action: 'bind_device',
      tenantId: TENANT_BETA,
      legalEntityId: ENTITY_BETA,
      targetId: 'dev-beta-reused-key',
      keyOrScopeRef: buildDeviceBindingConfirmationScopeRef({
        keyThumbprint: dev1.binding.keyThumbprint,
        validFrom: dev1.binding.visibleScope.validFrom,
        validUntil: dev1.binding.visibleScope.validUntil,
      }),
      method: 'passkey_webauthn',
      challengeHash: sha256('challenge:reused-key'),
      confirmedByActorId: 'owner-beta@synthetic.example',
      confirmedAt: '2026-04-01T09:58:00.000Z',
    });
    const reusedKeyRes = receiver.bindDevice({
      ...dev1.binding,
      bindingId: 'bbbb0002-0000-4000-8000-000000000002',
      tenantId: TENANT_BETA,
      legalEntityId: ENTITY_BETA,
      deviceId: 'dev-beta-reused-key',
      actorId: 'owner-beta@synthetic.example',
      strongConfirmation: reusedKeyConfirm,
      disclosureAcknowledgement: createDisclosureAcknowledgement({
        acknowledgedByActorId: 'owner-beta@synthetic.example',
        acknowledgedAt: '2026-04-01T09:57:00.000Z',
      }),
    });
    expect(reusedKeyRes).toMatchObject({ ok: false, code: 'KEY_ALREADY_BOUND_ELSEWHERE' });
  });
});

describe('strict sync ingestion: Ed25519 authenticity, monotonic sequence/revision, expiry, secrets & cloud limits', () => {
  it('enforces wire hygiene, Ed25519 authenticity, monotonic sequence, expiry, and zero canary leakage', () => {
    let now = new Date('2026-04-01T12:02:00.000Z');
    const CANARY_SECRET = 'CANARY-SYNTHETIC-RUT-76999888-1-SECRET';
    const receiver = createOpenSyncSimulatedReceiver({
      clock: () => now,
      canaries: [CANARY_SECRET],
    });

    const devA1 = makeDeviceFixture({
      bindingId: 'aaaa0001-0000-4000-8000-000000000001',
      tenantId: TENANT_ALPHA,
      legalEntityId: ENTITY_ALPHA,
      deviceId: 'dev-alpha-01',
      deviceLabel: 'Alpha Phone',
      actorId: 'owner-alpha@synthetic.example',
    });
    expect(receiver.bindDevice(devA1.binding).ok).toBe(true);

    const caseId = '99990001-0000-4000-8000-000000000001';
    const validEnv = makeSignedEnvelope(devA1, {
      messageId: 'c0000001-0000-4000-8000-000000000001',
      sequence: 1,
      caseId,
      state: 'held',
      revision: 1,
    });
    expect(verifyOpenSyncEnvelopeSignature(validEnv, devA1.binding.publicKeyJwk)).toBe(true);

    // Oversized message rejected
    expect(receiver.ingestRawEnvelope('x'.repeat(OPEN_SYNC_MAX_MESSAGE_BYTES + 1))).toMatchObject({
      ok: false,
      code: 'MESSAGE_TOO_LARGE',
    });

    // UTF-8 BOM and NUL byte rejected
    const rawValid = serializeCanonicalOpenSyncEnvelope(validEnv);
    expect(
      receiver.ingestRawEnvelope(
        Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(rawValid, 'utf8')]),
      ),
    ).toMatchObject({ ok: false, code: 'BOM_OR_NUL_REJECTED' });
    expect(receiver.ingestRawEnvelope(`${rawValid}\u0000`)).toMatchObject({
      ok: false,
      code: 'BOM_OR_NUL_REJECTED',
    });

    // Duplicate JSON keys rejected
    const dupRaw = rawValid.replace('"state":"held"', '"state":"held","state":"ready"');
    expect(hasDuplicateJsonKeys(dupRaw)).toBe(true);
    expect(receiver.ingestRawEnvelope(dupRaw)).toMatchObject({
      ok: false,
      code: 'DUPLICATE_JSON_KEY',
    });

    // Secret / canary material rejected with ZERO leakage into error message or audit log
    const withCanary = {
      ...validEnv,
      note: CANARY_SECRET,
    };
    const canaryRes = receiver.ingestRawEnvelope(JSON.stringify(withCanary));
    expect(canaryRes).toMatchObject({
      ok: false,
      code: 'SECRET_OR_SENSITIVE_MATERIAL_REJECTED',
    });
    expect(JSON.stringify(canaryRes)).not.toContain(CANARY_SECRET);
    expect(JSON.stringify(receiver.getAuditEvents())).not.toContain(CANARY_SECRET);

    // Secret / canary material in schema-valid identifiers (deviceId, tenantId, legalEntityId)
    // and alongside cloud directives must NEVER leak into error responses or audit events
    const CANARY_DEVICE_ID = 'canary-secret-device-123';
    const CANARY_UUID_TENANT = '99999999-9999-4999-8999-999999999999';
    const receiverWithIdCanaries = createOpenSyncSimulatedReceiver({
      clock: () => now,
      canaries: [CANARY_DEVICE_ID, CANARY_UUID_TENANT],
    });

    const idCanarySecretRes = receiverWithIdCanaries.ingestRawEnvelope(
      JSON.stringify({
        ...validEnv,
        tenantId: CANARY_UUID_TENANT,
        deviceId: CANARY_DEVICE_ID,
      }),
    );
    expect(idCanarySecretRes).toMatchObject({
      ok: false,
      code: 'SECRET_OR_SENSITIVE_MATERIAL_REJECTED',
    });

    const idCanaryDirectiveRes = receiverWithIdCanaries.ingestRawEnvelope(
      JSON.stringify({
        ...validEnv,
        tenantId: CANARY_UUID_TENANT,
        deviceId: CANARY_DEVICE_ID,
        directive: 'approve_for_payment',
      }),
    );
    expect(idCanaryDirectiveRes).toMatchObject({
      ok: false,
      code: 'CLOUD_COMMAND_FORBIDDEN',
    });

    const serializedIdAudit = JSON.stringify(receiverWithIdCanaries.getAuditEvents());
    expect(serializedIdAudit).not.toContain(CANARY_DEVICE_ID);
    expect(serializedIdAudit).not.toContain(CANARY_UUID_TENANT);
    expect(JSON.stringify(idCanarySecretRes)).not.toContain(CANARY_DEVICE_ID);
    expect(JSON.stringify(idCanaryDirectiveRes)).not.toContain(CANARY_DEVICE_ID);

    // Undeclared financial/destination fields rejected without reflecting untrusted keys
    const withUndeclared = {
      ...validEnv,
      payload: { ...validEnv.payload, destinationBankAccount: '000-111-222', folio: 99991 },
    };
    const undeclaredRes = receiver.ingestRawEnvelope(JSON.stringify(withUndeclared));
    expect(undeclaredRes).toMatchObject({ ok: false, code: 'UNDECLARED_FIELD_REJECTED' });
    expect(JSON.stringify(undeclaredRes)).not.toContain('destinationBankAccount');

    // Cloud directives explicitly forbidden
    for (const directive of OPEN_SYNC_FORBIDDEN_CLOUD_DIRECTIVES) {
      const denied = receiver.rejectCloudDirective({
        directive,
        tenantId: TENANT_ALPHA,
        legalEntityId: ENTITY_ALPHA,
      });
      expect(denied).toEqual({
        ok: false,
        code: 'CLOUD_COMMAND_FORBIDDEN',
        bindingApprovalRemainsLocal: true,
        executed: false,
      });
    }
    expect(
      receiver.ingestRawEnvelope(JSON.stringify({ ...validEnv, directive: 'choose_destination' })),
    ).toMatchObject({ ok: false, code: 'CLOUD_COMMAND_FORBIDDEN' });

    // Future message timestamp rejected
    const futureEnv = makeSignedEnvelope(devA1, {
      messageId: 'c0000002-0000-4000-8000-000000000002',
      sequence: 1,
      caseId,
      state: 'held',
      revision: 1,
      sentAt: '2026-04-01T12:10:00.000Z',
      expiresAt: '2026-04-01T12:20:00.000Z',
    });
    expect(receiver.ingestRawEnvelope(serializeCanonicalOpenSyncEnvelope(futureEnv))).toMatchObject({
      ok: false,
      code: 'FUTURE_MESSAGE_TIMESTAMP',
    });

    // Message TTL > 15m rejected
    const longTtlEnv = makeSignedEnvelope(devA1, {
      messageId: 'c0000003-0000-4000-8000-000000000003',
      sequence: 1,
      caseId,
      state: 'held',
      revision: 1,
      sentAt: '2026-04-01T12:00:00.000Z',
      expiresAt: '2026-04-01T12:30:00.000Z',
    });
    expect(receiver.ingestRawEnvelope(serializeCanonicalOpenSyncEnvelope(longTtlEnv))).toMatchObject({
      ok: false,
      code: 'MESSAGE_TTL_EXCEEDED',
    });

    // Valid ingestion succeeds and marks local-only approval guarantees
    const accepted = receiver.ingestRawEnvelope(rawValid);
    expect(accepted.ok).toBe(true);
    if (accepted.ok) {
      expect(accepted.projection.bindingApprovalRemainsLocal).toBe(true);
      expect(accepted.projection.authorizesPayment).toBe(false);
      expect(accepted.projection.cloudControlGranted).toBe(false);
    }

    // Exact replay rejected
    expect(receiver.ingestRawEnvelope(rawValid)).toMatchObject({
      ok: false,
      code: 'REPLAY_MESSAGE_ID',
    });

    // Advance clock past message expiry: new signed expired message rejected
    now = new Date('2026-04-01T12:15:00.000Z');
    const expiredEnv = makeSignedEnvelope(devA1, {
      messageId: 'c0000004-0000-4000-8000-000000000004',
      sequence: 2,
      caseId,
      state: 'ready',
      revision: 2,
      sentAt: '2026-04-01T12:00:00.000Z',
      expiresAt: '2026-04-01T12:10:00.000Z',
    });
    expect(receiver.ingestRawEnvelope(serializeCanonicalOpenSyncEnvelope(expiredEnv))).toMatchObject({
      ok: false,
      code: 'MESSAGE_EXPIRED',
    });
  });
});

describe('device lifecycle, queued revocation, disconnect, retire, wipe, deletion & non-revival recovery', () => {
  it('handles queued revocation, disconnect/reconnect, retirement, deletion, and backup recovery without reviving revoked permissions', () => {
    let now = new Date('2026-04-01T12:00:00.000Z');
    const receiver = createOpenSyncSimulatedReceiver({ clock: () => now });

    const devA1 = makeDeviceFixture({
      bindingId: 'aaaa0001-0000-4000-8000-000000000001',
      tenantId: TENANT_ALPHA,
      legalEntityId: ENTITY_ALPHA,
      deviceId: 'dev-alpha-01',
      deviceLabel: 'Alpha Phone',
      actorId: 'owner-alpha@synthetic.example',
    });
    const devA2 = makeDeviceFixture({
      bindingId: 'aaaa0002-0000-4000-8000-000000000002',
      tenantId: TENANT_ALPHA,
      legalEntityId: ENTITY_ALPHA,
      deviceId: 'dev-alpha-02',
      deviceLabel: 'Alpha Laptop',
      actorId: 'owner-alpha@synthetic.example',
    });
    expect(receiver.bindDevice(devA1.binding).ok).toBe(true);
    expect(receiver.bindDevice(devA2.binding).ok).toBe(true);

    // Export a pre-revocation backup snapshot while BOTH devices are still active
    const localDossiers = ['dossier-local-001', 'dossier-local-002'];
    const preRevocationBackup = receiver.exportBackupSnapshot(localDossiers);

    const caseId = '99990001-0000-4000-8000-000000000001';
    const env1 = makeSignedEnvelope(devA1, {
      messageId: 'd0000001-0000-4000-8000-000000000001',
      sequence: 1,
      caseId,
      state: 'held',
      revision: 1,
    });
    expect(receiver.ingestRawEnvelope(serializeCanonicalOpenSyncEnvelope(env1)).ok).toBe(true);

    // 1. Disconnection preserves local dossiers and blocks sync until explicitly reconnected
    const disc = receiver.disconnectDevice({
      tenantId: TENANT_ALPHA,
      legalEntityId: ENTITY_ALPHA,
      deviceId: 'dev-alpha-02',
      actorId: 'owner-alpha@synthetic.example',
      reason: 'temporary_offline_mode',
    });
    expect(disc).toEqual({ ok: true, localDossiersIntact: true });

    const envWhileDisconnected = makeSignedEnvelope(devA2, {
      messageId: 'd0000002-0000-4000-8000-000000000002',
      sequence: 1,
      caseId,
      state: 'ready',
      revision: 2,
    });
    expect(
      receiver.ingestRawEnvelope(serializeCanonicalOpenSyncEnvelope(envWhileDisconnected)),
    ).toMatchObject({ ok: false, code: 'DEVICE_DISCONNECTED' });

    // Reconnection restores active status for disconnected device
    expect(
      receiver.reconnectDevice({
        tenantId: TENANT_ALPHA,
        legalEntityId: ENTITY_ALPHA,
        deviceId: 'dev-alpha-02',
        actorId: 'owner-alpha@synthetic.example',
      }),
    ).toEqual({ ok: true, code: 'DEVICE_RECONNECTED' });
    expect(
      receiver.ingestRawEnvelope(serializeCanonicalOpenSyncEnvelope(envWhileDisconnected)).ok,
    ).toBe(true);

    // 2. Revocation during queued outbox: local queue cancels pending items AND in-flight copy is rejected
    const outboxA1 = createDeviceSyncOutbox('dev-alpha-01');
    const queuedEnvA = makeSignedEnvelope(devA1, {
      messageId: 'd0000003-0000-4000-8000-000000000003',
      sequence: 2,
      caseId,
      state: 'ready',
      revision: 3,
    });
    const queuedEnvB = makeSignedEnvelope(devA1, {
      messageId: 'd0000004-0000-4000-8000-000000000004',
      sequence: 3,
      caseId,
      state: 'held',
      revision: 4,
    });
    outboxA1.enqueue(queuedEnvA);
    outboxA1.enqueue(queuedEnvB);

    const revRes = receiver.revokeDevice({
      tenantId: TENANT_ALPHA,
      legalEntityId: ENTITY_ALPHA,
      deviceId: 'dev-alpha-01',
      actorId: 'owner-alpha@synthetic.example',
      reason: 'device_lost',
    });
    expect(revRes.ok).toBe(true);
    expect(revRes.tombstone?.terminalStatus).toBe('revoked');

    // Local outbox cancels queued items
    expect(outboxA1.cancelAllOnRevocation()).toBe(2);
    expect(outboxA1.deliverNext(receiver)).toBeNull();
    // Even if an attacker or stale network retry sends an already-signed in-flight copy, receiver rejects it
    expect(
      receiver.ingestRawEnvelope(serializeCanonicalOpenSyncEnvelope(queuedEnvA)),
    ).toMatchObject({ ok: false, code: 'DEVICE_REVOKED' });
    // Cannot reconnect or rebind revoked device/key
    expect(
      receiver.reconnectDevice({
        tenantId: TENANT_ALPHA,
        legalEntityId: ENTITY_ALPHA,
        deviceId: 'dev-alpha-01',
        actorId: 'owner-alpha@synthetic.example',
      }),
    ).toMatchObject({ ok: false, code: 'REVOKED_PERMISSION_CANNOT_BE_REVIVED' });
    expect(receiver.bindDevice(devA1.binding)).toMatchObject({
      ok: false,
      code: 'REVOKED_PERMISSION_CANNOT_BE_REVIVED',
    });

    // 3. Permitted deletion of synced projections preserves tombstones & case revision watermarks
    const delRes = receiver.deleteSyncedProjections({
      tenantId: TENANT_ALPHA,
      legalEntityId: ENTITY_ALPHA,
      actorId: 'owner-alpha@synthetic.example',
    });
    expect(delRes).toEqual({
      deletedCount: 1,
      tombstonesPreserved: true,
      revokedPermissionsRestored: false,
      localDossiersAffected: false,
    });
    expect(receiver.listProjections(TENANT_ALPHA, ENTITY_ALPHA)).toHaveLength(0);

    // Deleting projections does NOT allow replaying a stale revision (rev 2 was already seen)
    const staleAfterDelete = makeSignedEnvelope(devA2, {
      messageId: 'd0000005-0000-4000-8000-000000000005',
      sequence: 2,
      caseId,
      state: 'held',
      revision: 2,
    });
    expect(
      receiver.ingestRawEnvelope(serializeCanonicalOpenSyncEnvelope(staleAfterDelete)),
    ).toMatchObject({ ok: false, code: 'STALE_REVISION_REJECTED' });

    // 4. Recovery from pre-revocation backup NEVER revives revoked device dev-alpha-01
    now = new Date('2026-04-01T12:05:00.000Z');
    const recovery = receiver.recoverFromBackupSnapshot(preRevocationBackup);
    expect(recovery.revokedPermissionsRestored).toBe(0);
    expect(recovery.localDossiersPreserved).toEqual(localDossiers);
    expect(recovery.blockedRevivalDeviceIds).toContain('dev-alpha-01');
    expect(recovery.activeBindingsRestored).toContain('dev-alpha-02');
    expect(receiver.getDeviceBinding(TENANT_ALPHA, ENTITY_ALPHA, 'dev-alpha-01')?.status).toBe(
      'revoked',
    );
    expect(
      receiver.ingestRawEnvelope(serializeCanonicalOpenSyncEnvelope(queuedEnvB)),
    ).toMatchObject({ ok: false, code: 'DEVICE_REVOKED' });

    // 5. Device retirement for autonomous return is terminal and cannot be revived
    const retireRes = receiver.retireDevice({
      tenantId: TENANT_ALPHA,
      legalEntityId: ENTITY_ALPHA,
      deviceId: 'dev-alpha-02',
      actorId: 'owner-alpha@synthetic.example',
      reason: 'return_to_autonomous_local_only',
    });
    expect(retireRes.ok).toBe(true);
    expect(retireRes.autonomousReturnReady).toBe(true);
    expect(retireRes.tombstone?.terminalStatus).toBe('retired');
    expect(receiver.bindDevice(devA2.binding)).toMatchObject({
      ok: false,
      code: 'RETIRED_DEVICE_CANNOT_BE_REVIVED',
    });

    const postRetireEnv = makeSignedEnvelope(devA2, {
      messageId: 'd0000006-0000-4000-8000-000000000006',
      sequence: 3,
      caseId,
      state: 'ready',
      revision: 5,
    });
    expect(
      receiver.ingestRawEnvelope(serializeCanonicalOpenSyncEnvelope(postRetireEnv)),
    ).toMatchObject({ ok: false, code: 'DEVICE_RETIRED' });
  });

  it('wipes a device, deletes its projections, revokes active entity support grants, and leaves a wipe tombstone', () => {
    const now = new Date('2026-04-01T12:00:00.000Z');
    const receiver = createOpenSyncSimulatedReceiver({ clock: () => now });

    const devB1 = makeDeviceFixture({
      bindingId: 'bbbb0001-0000-4000-8000-000000000001',
      tenantId: TENANT_BETA,
      legalEntityId: ENTITY_BETA,
      deviceId: 'dev-beta-01',
      deviceLabel: 'Beta Phone',
      actorId: 'owner-beta@synthetic.example',
    });
    expect(receiver.bindDevice(devB1.binding).ok).toBe(true);

    const env = makeSignedEnvelope(devB1, {
      messageId: 'e0000001-0000-4000-8000-000000000001',
      sequence: 1,
      caseId: '99990009-0000-4000-8000-000000000009',
      state: 'held',
      revision: 1,
    });
    expect(receiver.ingestRawEnvelope(serializeCanonicalOpenSyncEnvelope(env)).ok).toBe(true);

    const grantId = 'f0000001-0000-4000-8000-000000000001';
    const supportGrant: SupportAccessGrant = {
      grantId,
      tenantId: TENANT_BETA,
      legalEntityId: ENTITY_BETA,
      supportActorId: 'support-tech-01@synthetic.example',
      grantedByActorId: 'owner-beta@synthetic.example',
      ticketRef: 'SUP-2026-0001',
      scopes: ['read_device_health'],
      validFrom: '2026-04-01T12:00:00.000Z',
      validUntil: '2026-04-01T14:00:00.000Z',
      strongConfirmation: createStrongConfirmationProof({
        action: 'grant_support',
        tenantId: TENANT_BETA,
        legalEntityId: ENTITY_BETA,
        targetId: 'support-tech-01@synthetic.example',
        keyOrScopeRef: buildSupportConfirmationScopeRef({
          grantId,
          scopes: ['read_device_health'],
          validFrom: '2026-04-01T12:00:00.000Z',
          validUntil: '2026-04-01T14:00:00.000Z',
        }),
        method: 'hardware_key',
        challengeHash: sha256('support:wipe-test'),
        confirmedByActorId: 'owner-beta@synthetic.example',
        confirmedAt: '2026-04-01T11:59:00.000Z',
      }),
      status: 'active',
      revokedAt: null,
    };
    expect(receiver.grantSupportAccess(supportGrant).ok).toBe(true);

    const wipeRes = receiver.wipeDevice({
      tenantId: TENANT_BETA,
      legalEntityId: ENTITY_BETA,
      deviceId: 'dev-beta-01',
      actorId: 'owner-beta@synthetic.example',
      reason: 'device_compromised_wipe',
    });
    expect(wipeRes.ok).toBe(true);
    expect(wipeRes.deletedProjectionCount).toBe(1);
    expect(wipeRes.tombstone?.terminalStatus).toBe('wiped');
    expect(receiver.listProjections(TENANT_BETA, ENTITY_BETA)).toHaveLength(0);
    expect(
      receiver.evaluateSupportAccess({
        grantId,
        tenantId: TENANT_BETA,
        legalEntityId: ENTITY_BETA,
        supportActorId: 'support-tech-01@synthetic.example',
        requestedScope: 'read_device_health',
      }),
    ).toEqual({ allowed: false, code: 'SUPPORT_ACCESS_REVOKED' });
  });

  it('rejects tampered support grant confirmation and device/key ownership conflicts during backup recovery', () => {
    const now = new Date('2026-04-01T12:00:00.000Z');
    const receiver = createOpenSyncSimulatedReceiver({ clock: () => now });

    const devA1 = makeDeviceFixture({
      bindingId: 'aaaa0001-0000-4000-8000-000000000001',
      tenantId: TENANT_ALPHA,
      legalEntityId: ENTITY_ALPHA,
      deviceId: 'dev-alpha-01',
      deviceLabel: 'Alpha Phone',
      actorId: 'owner-alpha@synthetic.example',
    });
    expect(receiver.bindDevice(devA1.binding).ok).toBe(true);

    // 1. Conflicting backup binding reusing existing deviceId in another company
    const crossEntitySameDevice = makeDeviceFixture({
      bindingId: 'bbbb0001-0000-4000-8000-000000000001',
      tenantId: TENANT_BETA,
      legalEntityId: ENTITY_BETA,
      deviceId: 'dev-alpha-01',
      deviceLabel: 'Beta Impostor Same DeviceId',
      actorId: 'owner-beta@synthetic.example',
    });

    // 2. Conflicting backup binding reusing devA1's Ed25519 key in another company/device
    const reusedKeyConfirm = createStrongConfirmationProof({
      action: 'bind_device',
      tenantId: TENANT_BETA,
      legalEntityId: ENTITY_BETA,
      targetId: 'dev-beta-reused-key',
      keyOrScopeRef: buildDeviceBindingConfirmationScopeRef({
        keyThumbprint: devA1.binding.keyThumbprint,
        validFrom: devA1.binding.visibleScope.validFrom,
        validUntil: devA1.binding.visibleScope.validUntil,
      }),
      method: 'passkey_webauthn',
      challengeHash: sha256('challenge:backup-reused-key'),
      confirmedByActorId: 'owner-beta@synthetic.example',
      confirmedAt: '2026-04-01T09:58:00.000Z',
    });
    const crossEntityReusedKey: DeviceBinding = {
      ...devA1.binding,
      bindingId: 'bbbb0002-0000-4000-8000-000000000002',
      tenantId: TENANT_BETA,
      legalEntityId: ENTITY_BETA,
      deviceId: 'dev-beta-reused-key',
      actorId: 'owner-beta@synthetic.example',
      strongConfirmation: reusedKeyConfirm,
      disclosureAcknowledgement: createDisclosureAcknowledgement({
        acknowledgedByActorId: 'owner-beta@synthetic.example',
        acknowledgedAt: '2026-04-01T09:57:00.000Z',
      }),
    };

    // 3. Tampered support grant with mismatched owner confirmation digest
    const tamperedGrantId = 'f9000001-0000-4000-8000-000000000001';
    const tamperedSupportGrant: SupportAccessGrant = {
      grantId: tamperedGrantId,
      tenantId: TENANT_ALPHA,
      legalEntityId: ENTITY_ALPHA,
      supportActorId: 'support-tampered@synthetic.example',
      grantedByActorId: 'owner-alpha@synthetic.example',
      ticketRef: 'INC-TAMPERED-01',
      scopes: ['read_sync_audit_metadata'],
      validFrom: '2026-04-01T12:00:00.000Z',
      validUntil: '2026-04-01T13:00:00.000Z',
      strongConfirmation: {
        method: 'passkey_webauthn',
        challengeHash: sha256('tampered'),
        confirmedByActorId: 'owner-alpha@synthetic.example',
        confirmedAt: '2026-04-01T11:59:00.000Z',
        confirmationDigest: 'a'.repeat(64),
      },
      status: 'active',
      revokedAt: null,
    };

    const recovery = receiver.recoverFromBackupSnapshot({
      snapshotAt: '2026-04-01T12:00:00.000Z',
      localDossierIds: ['dossier-local-01'],
      bindings: [crossEntitySameDevice.binding, crossEntityReusedKey],
      supportGrants: [tamperedSupportGrant],
    });

    expect(recovery.activeBindingsRestored).toEqual([]);
    expect(recovery.blockedRevivalDeviceIds).toEqual(
      expect.arrayContaining(['dev-alpha-01', 'dev-beta-reused-key']),
    );
    expect(recovery.blockedRevivalSupportGrantIds).toContain(tamperedGrantId);

    // Original entity-alpha binding remains intact; neither conflicting beta binding exists
    expect(receiver.getDeviceBinding(TENANT_ALPHA, ENTITY_ALPHA, 'dev-alpha-01')).not.toBeNull();
    expect(receiver.getDeviceBinding(TENANT_BETA, ENTITY_BETA, 'dev-alpha-01')).toBeNull();
    expect(receiver.getDeviceBinding(TENANT_BETA, ENTITY_BETA, 'dev-beta-reused-key')).toBeNull();

    // Tampered support grant was NOT restored
    expect(
      receiver.evaluateSupportAccess({
        grantId: tamperedGrantId,
        tenantId: TENANT_ALPHA,
        legalEntityId: ENTITY_ALPHA,
        supportActorId: 'support-tampered@synthetic.example',
        requestedScope: 'read_sync_audit_metadata',
      }),
    ).toEqual({ allowed: false, code: 'SUPPORT_GRANT_NOT_FOUND' });
  });

  it('enforces disclosed 7-day projection and 30-day audit retention while permanently preserving tombstones and watermarks', () => {
    let now = new Date('2026-04-01T12:00:00.000Z');
    const receiver = createOpenSyncSimulatedReceiver({ clock: () => now });

    const devA1 = makeDeviceFixture({
      bindingId: 'aaaa0001-0000-4000-8000-000000000001',
      tenantId: TENANT_ALPHA,
      legalEntityId: ENTITY_ALPHA,
      deviceId: 'dev-alpha-01',
      deviceLabel: 'Alpha Phone 1',
      actorId: 'owner-alpha@synthetic.example',
    });
    const devA2 = makeDeviceFixture({
      bindingId: 'aaaa0002-0000-4000-8000-000000000002',
      tenantId: TENANT_ALPHA,
      legalEntityId: ENTITY_ALPHA,
      deviceId: 'dev-alpha-02',
      deviceLabel: 'Alpha Phone 2',
      actorId: 'owner-alpha@synthetic.example',
    });
    expect(receiver.bindDevice(devA1.binding).ok).toBe(true);
    expect(receiver.bindDevice(devA2.binding).ok).toBe(true);

    const caseId = '99990001-0000-4000-8000-000000000001';
    const env1 = makeSignedEnvelope(devA1, {
      messageId: 'a1000001-0000-4000-8000-000000000001',
      sequence: 1,
      caseId,
      state: 'held',
      revision: 3,
    });
    expect(receiver.ingestRawEnvelope(serializeCanonicalOpenSyncEnvelope(env1)).ok).toBe(true);
    expect(
      receiver.revokeDevice({
        tenantId: TENANT_ALPHA,
        legalEntityId: ENTITY_ALPHA,
        deviceId: 'dev-alpha-01',
        actorId: 'owner-alpha@synthetic.example',
        reason: 'retention_test_revocation',
      }).ok,
    ).toBe(true);

    // At +6d 23h: projection and audit events still present
    now = new Date('2026-04-08T11:00:00.000Z');
    expect(receiver.listProjections(TENANT_ALPHA, ENTITY_ALPHA)).toHaveLength(1);
    expect(receiver.getAuditEvents().length).toBeGreaterThan(0);

    // At +7 days: projection automatically purged, audit events & tombstones retained
    now = new Date('2026-04-08T12:00:00.000Z');
    expect(receiver.listProjections(TENANT_ALPHA, ENTITY_ALPHA)).toHaveLength(0);
    expect(receiver.getAuditEvents().length).toBeGreaterThan(0);
    expect(receiver.getTombstones()).toHaveLength(1);

    // At +30 days: old audit events automatically purged, tombstones & revision watermarks preserved permanently!
    now = new Date('2026-05-01T12:00:00.000Z');
    expect(receiver.getAuditEvents()).toHaveLength(0);
    expect(receiver.getTombstones()).toHaveLength(1);

    // Revoked device dev-alpha-01 STILL cannot be revived after 30-day audit purge
    expect(receiver.bindDevice(devA1.binding)).toMatchObject({
      ok: false,
      code: 'REVOKED_PERMISSION_CANNOT_BE_REVIVED',
    });

    // Active device dev-alpha-02 STILL cannot replay stale revision 2 after 7-day projection purge
    const staleAfterRetention = makeSignedEnvelope(devA2, {
      messageId: 'a1000002-0000-4000-8000-000000000002',
      sequence: 1,
      caseId,
      state: 'held',
      revision: 2,
      sentAt: '2026-05-01T11:59:00.000Z',
      expiresAt: '2026-05-01T12:09:00.000Z',
      validUntil: '2026-05-01T18:00:00.000Z',
    });
    expect(
      receiver.ingestRawEnvelope(serializeCanonicalOpenSyncEnvelope(staleAfterRetention)),
    ).toMatchObject({ ok: false, code: 'STALE_REVISION_REJECTED' });
  });

  it('preserves replay, sequence, and revision watermarks when restoring into a fresh receiver without rolling back newer live watermarks', () => {
    const now = new Date('2026-04-01T12:02:00.000Z');
    const sourceReceiver = createOpenSyncSimulatedReceiver({ clock: () => now });

    const devA1 = makeDeviceFixture({
      bindingId: 'aaaa0001-0000-4000-8000-000000000001',
      tenantId: TENANT_ALPHA,
      legalEntityId: ENTITY_ALPHA,
      deviceId: 'dev-alpha-01',
      deviceLabel: 'Alpha Phone 1',
      actorId: 'owner-alpha@synthetic.example',
    });
    const devA2 = makeDeviceFixture({
      bindingId: 'aaaa0002-0000-4000-8000-000000000002',
      tenantId: TENANT_ALPHA,
      legalEntityId: ENTITY_ALPHA,
      deviceId: 'dev-alpha-02',
      deviceLabel: 'Alpha Phone 2',
      actorId: 'owner-alpha@synthetic.example',
    });
    expect(sourceReceiver.bindDevice(devA1.binding).ok).toBe(true);
    expect(sourceReceiver.bindDevice(devA2.binding).ok).toBe(true);

    const caseId = '99990001-0000-4000-8000-000000000001';
    const acceptedEnv = makeSignedEnvelope(devA1, {
      messageId: 'a2000001-0000-4000-8000-000000000001',
      sequence: 5,
      caseId,
      state: 'ready',
      revision: 4,
    });
    expect(sourceReceiver.ingestRawEnvelope(serializeCanonicalOpenSyncEnvelope(acceptedEnv)).ok).toBe(true);

    const snapshot = sourceReceiver.exportBackupSnapshot(['dossier-01']);

    // Restore snapshot into a brand-new receiver instance
    const freshReceiver = createOpenSyncSimulatedReceiver({ clock: () => now });
    const recovery = freshReceiver.recoverFromBackupSnapshot(snapshot);
    expect(recovery.activeBindingsRestored).toEqual(expect.arrayContaining(['dev-alpha-01', 'dev-alpha-02']));

    // 1. Exact replay of still-within-TTL accepted envelope is rejected
    expect(
      freshReceiver.ingestRawEnvelope(serializeCanonicalOpenSyncEnvelope(acceptedEnv)),
    ).toMatchObject({ ok: false, code: 'REPLAY_MESSAGE_ID' });

    // 2. Non-monotonic sequence <= 5 from devA1 is rejected
    const lowerSeqEnv = makeSignedEnvelope(devA1, {
      messageId: 'a2000002-0000-4000-8000-000000000002',
      sequence: 4,
      caseId,
      state: 'held',
      revision: 5,
    });
    expect(
      freshReceiver.ingestRawEnvelope(serializeCanonicalOpenSyncEnvelope(lowerSeqEnv)),
    ).toMatchObject({ ok: false, code: 'NON_MONOTONIC_SEQUENCE' });

    // 3. Stale revision <= 4 from devA2 is rejected
    const staleRevEnv = makeSignedEnvelope(devA2, {
      messageId: 'a2000003-0000-4000-8000-000000000003',
      sequence: 1,
      caseId,
      state: 'held',
      revision: 3,
    });
    expect(
      freshReceiver.ingestRawEnvelope(serializeCanonicalOpenSyncEnvelope(staleRevEnv)),
    ).toMatchObject({ ok: false, code: 'STALE_REVISION_REJECTED' });

    // 4. Advance live state to seq 6 / rev 6, then restore the OLDER snapshot -> newer watermarks must NOT roll back
    const newerEnv = makeSignedEnvelope(devA1, {
      messageId: 'a2000004-0000-4000-8000-000000000004',
      sequence: 6,
      caseId,
      state: 'held',
      revision: 6,
    });
    expect(freshReceiver.ingestRawEnvelope(serializeCanonicalOpenSyncEnvelope(newerEnv)).ok).toBe(true);

    freshReceiver.recoverFromBackupSnapshot(snapshot);
    const rolledBackAttempt = makeSignedEnvelope(devA2, {
      messageId: 'a2000005-0000-4000-8000-000000000005',
      sequence: 2,
      caseId,
      state: 'ready',
      revision: 5,
    });
    expect(
      freshReceiver.ingestRawEnvelope(serializeCanonicalOpenSyncEnvelope(rolledBackAttempt)),
    ).toMatchObject({ ok: false, code: 'STALE_REVISION_REJECTED' });
  });

  it('deep-clones exported backup snapshots so mutating nested fields never alters live permissions', () => {
    let now = new Date('2026-04-01T12:00:00.000Z');
    const receiver = createOpenSyncSimulatedReceiver({ clock: () => now });

    const devA1 = makeDeviceFixture({
      bindingId: 'aaaa0001-0000-4000-8000-000000000001',
      tenantId: TENANT_ALPHA,
      legalEntityId: ENTITY_ALPHA,
      deviceId: 'dev-alpha-01',
      deviceLabel: 'Alpha Phone',
      actorId: 'owner-alpha@synthetic.example',
      validUntil: '2026-04-01T13:00:00.000Z',
    });
    expect(receiver.bindDevice(devA1.binding).ok).toBe(true);

    const grantId = 'f8000001-0000-4000-8000-000000000001';
    const supportGrant: SupportAccessGrant = {
      grantId,
      tenantId: TENANT_ALPHA,
      legalEntityId: ENTITY_ALPHA,
      supportActorId: 'support-clone@synthetic.example',
      grantedByActorId: 'owner-alpha@synthetic.example',
      ticketRef: 'INC-CLONE-01',
      scopes: ['read_sync_audit_metadata'],
      validFrom: '2026-04-01T12:00:00.000Z',
      validUntil: '2026-04-01T14:00:00.000Z',
      strongConfirmation: createStrongConfirmationProof({
        action: 'grant_support',
        tenantId: TENANT_ALPHA,
        legalEntityId: ENTITY_ALPHA,
        targetId: 'support-clone@synthetic.example',
        keyOrScopeRef: buildSupportConfirmationScopeRef({
          grantId,
          scopes: ['read_sync_audit_metadata'],
          validFrom: '2026-04-01T12:00:00.000Z',
          validUntil: '2026-04-01T14:00:00.000Z',
        }),
        method: 'passkey_webauthn',
        challengeHash: sha256('clone-test'),
        confirmedByActorId: 'owner-alpha@synthetic.example',
        confirmedAt: '2026-04-01T11:59:00.000Z',
      }),
      status: 'active',
      revokedAt: null,
    };
    expect(receiver.grantSupportAccess(supportGrant).ok).toBe(true);

    // Mutate nested fields on the exported backup snapshot
    const snapshot = receiver.exportBackupSnapshot(['dossier-01']);
    (snapshot.bindings[0]!.visibleScope as { validUntil: string }).validUntil =
      '2029-04-01T13:00:00.000Z';
    (snapshot.supportGrants[0]!.scopes as string[]).push('read_device_health');

    // Live support grant must NOT gain the mutated scope
    expect(
      receiver.evaluateSupportAccess({
        grantId,
        tenantId: TENANT_ALPHA,
        legalEntityId: ENTITY_ALPHA,
        supportActorId: 'support-clone@synthetic.example',
        requestedScope: 'read_device_health',
      }),
    ).toEqual({ allowed: false, code: 'FORBIDDEN_SUPPORT_SCOPE' });

    // Live device binding must STILL expire at its original 13:00:00.000Z deadline
    now = new Date('2026-04-01T13:05:00.000Z');
    const envAfterOriginalExpiry = makeSignedEnvelope(devA1, {
      messageId: 'a3000001-0000-4000-8000-000000000001',
      sequence: 1,
      caseId: '99990001-0000-4000-8000-000000000001',
      state: 'held',
      revision: 1,
      sentAt: '2026-04-01T13:04:00.000Z',
      expiresAt: '2026-04-01T13:14:00.000Z',
      validUntil: '2026-04-01T18:00:00.000Z',
    });
    expect(
      receiver.ingestRawEnvelope(serializeCanonicalOpenSyncEnvelope(envAfterOriginalExpiry)),
    ).toMatchObject({ ok: false, code: 'BINDING_EXPIRED' });
  });

  it('blocks all outbox retries after local revocation even for items previously rejected while paused', () => {
    const now = new Date('2026-04-01T12:00:00.000Z');
    const receiver = createOpenSyncSimulatedReceiver({ clock: () => now });

    const devA1 = makeDeviceFixture({
      bindingId: 'aaaa0001-0000-4000-8000-000000000001',
      tenantId: TENANT_ALPHA,
      legalEntityId: ENTITY_ALPHA,
      deviceId: 'dev-alpha-01',
      deviceLabel: 'Alpha Phone',
      actorId: 'owner-alpha@synthetic.example',
    });
    expect(receiver.bindDevice(devA1.binding).ok).toBe(true);

    // Pause protocol so initial outbox delivery gets transiently rejected with PROTOCOL_PAUSED
    const pause = receiver.pauseProtocol({
      scope: 'global',
      actorId: 'owner-alpha@synthetic.example',
      reason: 'transient_pause_outbox_test',
    });
    const outbox = createDeviceSyncOutbox('dev-alpha-01');
    const env = makeSignedEnvelope(devA1, {
      messageId: 'a4000001-0000-4000-8000-000000000001',
      sequence: 1,
      caseId: '99990001-0000-4000-8000-000000000001',
      state: 'held',
      revision: 1,
    });
    outbox.enqueue(env);

    const firstAttempt = outbox.deliverNext(receiver, 0);
    expect(firstAttempt?.status).toBe('rejected');
    expect(firstAttempt?.rejectCode).toBe('PROTOCOL_PAUSED');

    // Resume receiver (receiver has NOT yet received device revocation!), then locally revoke outbox
    expect(
      receiver.resumeProtocol({
        scope: 'global',
        actorId: 'owner-alpha@synthetic.example',
        strongConfirmation: createStrongConfirmationProof({
          action: 'resume_protocol',
          tenantId: '00000000-0000-4000-8000-000000000000',
          legalEntityId: '00000000-0000-4000-8000-000000000000',
          targetId: pause.pauseId!,
          keyOrScopeRef: 'global',
          method: 'local_step_up_challenge',
          challengeHash: sha256('resume-outbox-test'),
          confirmedByActorId: 'owner-alpha@synthetic.example',
          confirmedAt: '2026-04-01T11:59:30.000Z',
        }),
      }).ok,
    ).toBe(true);

    expect(outbox.cancelAllOnRevocation()).toBe(1);
    expect(outbox.getItems()[0]?.status).toBe('cancelled_on_revocation');
    expect(outbox.retryItem(receiver, 0)).toBeNull();
    expect(outbox.deliverNext(receiver, 0)).toBeNull();
    expect(receiver.listProjections(TENANT_ALPHA, ENTITY_ALPHA)).toHaveLength(0);
  });
});

describe('temporary authorized support access & emergency pause mechanism', () => {
  it('enforces bounded TTL <= 4h, read-only diagnostic scopes, entity isolation, revocation, and non-revival on backup recovery', () => {
    let now = new Date('2026-04-01T12:00:00.000Z');
    const receiver = createOpenSyncSimulatedReceiver({ clock: () => now });

    const makeGrant = (spec: {
      grantId: string;
      scopes: string[];
      validFrom: string;
      validUntil: string;
    }) => ({
      grantId: spec.grantId,
      tenantId: TENANT_ALPHA,
      legalEntityId: ENTITY_ALPHA,
      supportActorId: 'support-01@synthetic.example',
      grantedByActorId: 'owner-alpha@synthetic.example',
      ticketRef: 'INC-2026-0042',
      scopes: spec.scopes,
      validFrom: spec.validFrom,
      validUntil: spec.validUntil,
      strongConfirmation: createStrongConfirmationProof({
        action: 'grant_support',
        tenantId: TENANT_ALPHA,
        legalEntityId: ENTITY_ALPHA,
        targetId: 'support-01@synthetic.example',
        keyOrScopeRef: buildSupportConfirmationScopeRef({
          grantId: spec.grantId,
          scopes: spec.scopes,
          validFrom: spec.validFrom,
          validUntil: spec.validUntil,
        }),
        method: 'passkey_webauthn',
        challengeHash: sha256(`grant:${spec.grantId}`),
        confirmedByActorId: 'owner-alpha@synthetic.example',
        confirmedAt: '2026-04-01T11:58:00.000Z',
      }),
      status: 'active' as const,
      revokedAt: null,
    });

    // Reject non-diagnostic scopes (dossier read, payment approval, key access)
    expect(
      receiver.grantSupportAccess(
        makeGrant({
          grantId: 'f1000001-0000-4000-8000-000000000001',
          scopes: ['read_case_dossier'],
          validFrom: '2026-04-01T12:00:00.000Z',
          validUntil: '2026-04-01T13:00:00.000Z',
        }),
      ),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN_SUPPORT_SCOPE' });

    // Reject TTL > 4 hours
    const overLimitEnd = new Date(
      Date.parse('2026-04-01T12:00:00.000Z') + OPEN_SYNC_MAX_SUPPORT_TTL_MS + 1000,
    ).toISOString();
    expect(
      receiver.grantSupportAccess(
        makeGrant({
          grantId: 'f1000002-0000-4000-8000-000000000002',
          scopes: ['read_sync_audit_metadata'],
          validFrom: '2026-04-01T12:00:00.000Z',
          validUntil: overLimitEnd,
        }),
      ),
    ).toMatchObject({ ok: false, code: 'SUPPORT_TTL_EXCEEDS_LIMIT' });

    // Grant valid 2-hour read-only diagnostic access
    const grantId = 'f1000003-0000-4000-8000-000000000003';
    const validGrant = makeGrant({
      grantId,
      scopes: ['read_sync_audit_metadata'],
      validFrom: '2026-04-01T12:00:00.000Z',
      validUntil: '2026-04-01T14:00:00.000Z',
    });
    expect(receiver.grantSupportAccess(validGrant).ok).toBe(true);
    const snapshotWithActiveGrant = receiver.exportBackupSnapshot(['dossier-01']);

    // Allowed for granted scope in bound entity
    expect(
      receiver.evaluateSupportAccess({
        grantId,
        tenantId: TENANT_ALPHA,
        legalEntityId: ENTITY_ALPHA,
        supportActorId: 'support-01@synthetic.example',
        requestedScope: 'read_sync_audit_metadata',
      }),
    ).toEqual({ allowed: true, code: 'SUPPORT_ACCESS_ALLOWED' });

    // Denied for ungranted scope, forbidden scope, and cross-entity access
    expect(
      receiver.evaluateSupportAccess({
        grantId,
        tenantId: TENANT_ALPHA,
        legalEntityId: ENTITY_ALPHA,
        supportActorId: 'support-01@synthetic.example',
        requestedScope: 'read_device_health',
      }),
    ).toEqual({ allowed: false, code: 'FORBIDDEN_SUPPORT_SCOPE' });
    expect(
      receiver.evaluateSupportAccess({
        grantId,
        tenantId: TENANT_ALPHA,
        legalEntityId: ENTITY_ALPHA,
        supportActorId: 'support-01@synthetic.example',
        requestedScope: 'approve_for_payment',
      }),
    ).toEqual({ allowed: false, code: 'FORBIDDEN_SUPPORT_SCOPE' });
    expect(
      receiver.evaluateSupportAccess({
        grantId,
        tenantId: TENANT_BETA,
        legalEntityId: ENTITY_BETA,
        supportActorId: 'support-01@synthetic.example',
        requestedScope: 'read_sync_audit_metadata',
      }),
    ).toEqual({ allowed: false, code: 'CROSS_ENTITY_SUPPORT_MISMATCH' });

    // Expired access is automatically rejected
    now = new Date('2026-04-01T14:00:00.000Z');
    expect(
      receiver.evaluateSupportAccess({
        grantId,
        tenantId: TENANT_ALPHA,
        legalEntityId: ENTITY_ALPHA,
        supportActorId: 'support-01@synthetic.example',
        requestedScope: 'read_sync_audit_metadata',
      }),
    ).toEqual({ allowed: false, code: 'SUPPORT_ACCESS_EXPIRED' });

    // Revoke before expiry and verify backup recovery does NOT revive it
    now = new Date('2026-04-01T12:30:00.000Z');
    expect(
      receiver.revokeSupportAccess({
        grantId,
        actorId: 'owner-alpha@synthetic.example',
        reason: 'diagnostic_complete',
      }),
    ).toEqual({ ok: true });

    const recovery = receiver.recoverFromBackupSnapshot(snapshotWithActiveGrant);
    expect(recovery.blockedRevivalSupportGrantIds).toContain(grantId);
    expect(
      receiver.evaluateSupportAccess({
        grantId,
        tenantId: TENANT_ALPHA,
        legalEntityId: ENTITY_ALPHA,
        supportActorId: 'support-01@synthetic.example',
        requestedScope: 'read_sync_audit_metadata',
      }),
    ).toEqual({ allowed: false, code: 'SUPPORT_ACCESS_REVOKED' });
  });

  it('pauses globally or per-entity immediately and requires strong confirmation to resume', () => {
    const now = new Date('2026-04-01T12:00:00.000Z');
    const receiver = createOpenSyncSimulatedReceiver({ clock: () => now });

    const devA1 = makeDeviceFixture({
      bindingId: 'aaaa0001-0000-4000-8000-000000000001',
      tenantId: TENANT_ALPHA,
      legalEntityId: ENTITY_ALPHA,
      deviceId: 'dev-alpha-01',
      deviceLabel: 'Alpha Phone',
      actorId: 'owner-alpha@synthetic.example',
    });
    const devB1 = makeDeviceFixture({
      bindingId: 'bbbb0001-0000-4000-8000-000000000001',
      tenantId: TENANT_BETA,
      legalEntityId: ENTITY_BETA,
      deviceId: 'dev-beta-01',
      deviceLabel: 'Beta Phone',
      actorId: 'owner-beta@synthetic.example',
    });
    expect(receiver.bindDevice(devA1.binding).ok).toBe(true);
    expect(receiver.bindDevice(devB1.binding).ok).toBe(true);

    // Pause ONLY entity alpha
    const entityPause = receiver.pauseProtocol({
      scope: 'entity',
      tenantId: TENANT_ALPHA,
      legalEntityId: ENTITY_ALPHA,
      actorId: 'owner-alpha@synthetic.example',
      reason: 'suspicious_sync_activity',
    });
    expect(entityPause.paused).toBe(true);
    expect(entityPause.pauseId).toBeTruthy();

    const envA = makeSignedEnvelope(devA1, {
      messageId: 'a0000001-0000-4000-8000-000000000001',
      sequence: 1,
      caseId: '99990001-0000-4000-8000-000000000001',
      state: 'held',
      revision: 1,
    });
    const envB = makeSignedEnvelope(devB1, {
      messageId: 'b0000001-0000-4000-8000-000000000001',
      sequence: 1,
      caseId: '99990002-0000-4000-8000-000000000002',
      state: 'held',
      revision: 1,
    });
    // Alpha blocked, Beta unaffected
    expect(receiver.ingestRawEnvelope(serializeCanonicalOpenSyncEnvelope(envA))).toMatchObject({
      ok: false,
      code: 'PROTOCOL_PAUSED',
    });
    expect(receiver.ingestRawEnvelope(serializeCanonicalOpenSyncEnvelope(envB)).ok).toBe(true);

    // Resume fails with bad confirmation
    const badResume = receiver.resumeProtocol({
      scope: 'entity',
      tenantId: TENANT_ALPHA,
      legalEntityId: ENTITY_ALPHA,
      actorId: 'owner-alpha@synthetic.example',
      strongConfirmation: createStrongConfirmationProof({
        action: 'resume_protocol',
        tenantId: TENANT_ALPHA,
        legalEntityId: ENTITY_ALPHA,
        targetId: 'wrong-pause-id',
        keyOrScopeRef: 'entity',
        method: 'local_step_up_challenge',
        challengeHash: sha256('resume-bad'),
        confirmedByActorId: 'owner-alpha@synthetic.example',
        confirmedAt: '2026-04-01T11:59:00.000Z',
      }),
    });
    expect(badResume.ok).toBe(false);
    expect(receiver.getPauseState(TENANT_ALPHA, ENTITY_ALPHA).paused).toBe(true);

    // Resume succeeds with matching pauseId & strong confirmation
    const goodResume = receiver.resumeProtocol({
      scope: 'entity',
      tenantId: TENANT_ALPHA,
      legalEntityId: ENTITY_ALPHA,
      actorId: 'owner-alpha@synthetic.example',
      strongConfirmation: createStrongConfirmationProof({
        action: 'resume_protocol',
        tenantId: TENANT_ALPHA,
        legalEntityId: ENTITY_ALPHA,
        targetId: entityPause.pauseId!,
        keyOrScopeRef: 'entity',
        method: 'local_step_up_challenge',
        challengeHash: sha256('resume-good'),
        confirmedByActorId: 'owner-alpha@synthetic.example',
        confirmedAt: '2026-04-01T11:59:30.000Z',
      }),
    });
    expect(goodResume.ok).toBe(true);
    expect(receiver.getPauseState(TENANT_ALPHA, ENTITY_ALPHA).paused).toBe(false);
    expect(receiver.ingestRawEnvelope(serializeCanonicalOpenSyncEnvelope(envA)).ok).toBe(true);
  });

  it('returns detached pause states from pauseProtocol, getPauseState, and resumeProtocol so callers cannot bypass emergency pause', () => {
    const now = new Date('2026-04-01T12:00:00.000Z');
    const receiver = createOpenSyncSimulatedReceiver({ clock: () => now });

    const devA1 = makeDeviceFixture({
      bindingId: 'aaaa0001-0000-4000-8000-000000000001',
      tenantId: TENANT_ALPHA,
      legalEntityId: ENTITY_ALPHA,
      deviceId: 'dev-alpha-01',
      deviceLabel: 'Alpha Phone',
      actorId: 'owner-alpha@synthetic.example',
    });
    expect(receiver.bindDevice(devA1.binding).ok).toBe(true);

    const globalPaused = receiver.pauseProtocol({
      scope: 'global',
      actorId: 'owner-alpha@synthetic.example',
      reason: 'detached_global_pause_test',
    });
    // Mutate returned objects from pauseProtocol, getPauseState, and failed resumeProtocol
    Object.assign(globalPaused as { paused: boolean }, { paused: false });
    Object.assign(receiver.getPauseState() as { paused: boolean }, { paused: false });

    const failedGlobalResume = receiver.resumeProtocol({
      scope: 'global',
      actorId: 'owner-alpha@synthetic.example',
      strongConfirmation: createStrongConfirmationProof({
        action: 'resume_protocol',
        tenantId: '00000000-0000-4000-8000-000000000000',
        legalEntityId: '00000000-0000-4000-8000-000000000000',
        targetId: 'wrong-id',
        keyOrScopeRef: 'global',
        method: 'local_step_up_challenge',
        challengeHash: sha256('detached-global-bad'),
        confirmedByActorId: 'owner-alpha@synthetic.example',
        confirmedAt: '2026-04-01T11:59:00.000Z',
      }),
    });
    expect(failedGlobalResume.ok).toBe(false);
    Object.assign(failedGlobalResume.pauseState as { paused: boolean }, { paused: false });

    // Global pause MUST still hold
    expect(receiver.getPauseState().paused).toBe(true);
    const envBlocked = makeSignedEnvelope(devA1, {
      messageId: 'a5000001-0000-4000-8000-000000000001',
      sequence: 1,
      caseId: '99990001-0000-4000-8000-000000000001',
      state: 'held',
      revision: 1,
    });
    expect(receiver.ingestRawEnvelope(serializeCanonicalOpenSyncEnvelope(envBlocked))).toMatchObject({
      ok: false,
      code: 'PROTOCOL_PAUSED',
    });

    // Repeat for entity-scoped pause after resuming global pause
    expect(
      receiver.resumeProtocol({
        scope: 'global',
        actorId: 'owner-alpha@synthetic.example',
        strongConfirmation: createStrongConfirmationProof({
          action: 'resume_protocol',
          tenantId: '00000000-0000-4000-8000-000000000000',
          legalEntityId: '00000000-0000-4000-8000-000000000000',
          targetId: globalPaused.pauseId!,
          keyOrScopeRef: 'global',
          method: 'local_step_up_challenge',
          challengeHash: sha256('detached-global-ok'),
          confirmedByActorId: 'owner-alpha@synthetic.example',
          confirmedAt: '2026-04-01T11:59:30.000Z',
        }),
      }).ok,
    ).toBe(true);

    const entityPaused = receiver.pauseProtocol({
      scope: 'entity',
      tenantId: TENANT_ALPHA,
      legalEntityId: ENTITY_ALPHA,
      actorId: 'owner-alpha@synthetic.example',
      reason: 'detached_entity_pause_test',
    });
    Object.assign(entityPaused as { paused: boolean }, { paused: false });
    Object.assign(receiver.getPauseState(TENANT_ALPHA, ENTITY_ALPHA) as { paused: boolean }, {
      paused: false,
    });
    expect(receiver.getPauseState(TENANT_ALPHA, ENTITY_ALPHA).paused).toBe(true);
    expect(receiver.ingestRawEnvelope(serializeCanonicalOpenSyncEnvelope(envBlocked))).toMatchObject({
      ok: false,
      code: 'PROTOCOL_PAUSED',
    });
  });

  it('preserves global and entity emergency pauses across backup recovery without clearing newer live pauses', () => {
    const now = new Date('2026-04-01T12:00:00.000Z');
    const source = createOpenSyncSimulatedReceiver({ clock: () => now });

    const devA1 = makeDeviceFixture({
      bindingId: 'aaaa0001-0000-4000-8000-000000000001',
      tenantId: TENANT_ALPHA,
      legalEntityId: ENTITY_ALPHA,
      deviceId: 'dev-alpha-01',
      deviceLabel: 'Alpha Phone',
      actorId: 'owner-alpha@synthetic.example',
    });
    expect(source.bindDevice(devA1.binding).ok).toBe(true);

    // Export an unpaused snapshot first
    const unpausedSnapshot = source.exportBackupSnapshot(['dossier-01']);

    // Activate entity pause and export a paused snapshot
    source.pauseProtocol({
      scope: 'entity',
      tenantId: TENANT_ALPHA,
      legalEntityId: ENTITY_ALPHA,
      actorId: 'owner-alpha@synthetic.example',
      reason: 'entity_incident_before_backup',
    });
    const entityPausedSnapshot = source.exportBackupSnapshot(['dossier-01']);

    // Activate global pause and export a globally paused snapshot
    source.pauseProtocol({
      scope: 'global',
      actorId: 'owner-alpha@synthetic.example',
      reason: 'global_incident_before_backup',
    });
    const globalPausedSnapshot = source.exportBackupSnapshot(['dossier-01']);

    const env = makeSignedEnvelope(devA1, {
      messageId: 'a6000001-0000-4000-8000-000000000001',
      sequence: 1,
      caseId: '99990001-0000-4000-8000-000000000001',
      state: 'held',
      revision: 1,
    });

    // 1. Fresh receiver restoring entityPausedSnapshot stays paused for Entity Alpha
    const freshEntity = createOpenSyncSimulatedReceiver({ clock: () => now });
    freshEntity.recoverFromBackupSnapshot(entityPausedSnapshot);
    expect(freshEntity.getPauseState(TENANT_ALPHA, ENTITY_ALPHA).paused).toBe(true);
    expect(freshEntity.ingestRawEnvelope(serializeCanonicalOpenSyncEnvelope(env))).toMatchObject({
      ok: false,
      code: 'PROTOCOL_PAUSED',
    });

    // 2. Fresh receiver restoring globalPausedSnapshot stays globally paused
    const freshGlobal = createOpenSyncSimulatedReceiver({ clock: () => now });
    freshGlobal.recoverFromBackupSnapshot(globalPausedSnapshot);
    expect(freshGlobal.getPauseState().paused).toBe(true);
    expect(freshGlobal.ingestRawEnvelope(serializeCanonicalOpenSyncEnvelope(env))).toMatchObject({
      ok: false,
      code: 'PROTOCOL_PAUSED',
    });

    // 3. Restoring an OLDER unpaused snapshot onto a paused live receiver NEVER clears the live pause
    freshGlobal.recoverFromBackupSnapshot(unpausedSnapshot);
    expect(freshGlobal.getPauseState().paused).toBe(true);
    expect(freshGlobal.ingestRawEnvelope(serializeCanonicalOpenSyncEnvelope(env))).toMatchObject({
      ok: false,
      code: 'PROTOCOL_PAUSED',
    });

    // 4. Resuming a pause, exporting an unpaused snapshot, recovering into a fresh receiver, and
    // triggering a NEW pause must produce a unique pauseId so the prior resume confirmation cannot replay
    const firstPause = source.getPauseState();
    const firstResumeConfirmation = createStrongConfirmationProof({
      action: 'resume_protocol',
      tenantId: '00000000-0000-4000-8000-000000000000',
      legalEntityId: '00000000-0000-4000-8000-000000000000',
      targetId: firstPause.pauseId!,
      keyOrScopeRef: 'global',
      method: 'local_step_up_challenge',
      challengeHash: sha256('resume-first-pause'),
      confirmedByActorId: 'owner-alpha@synthetic.example',
      confirmedAt: '2026-04-01T11:59:30.000Z',
    });
    expect(
      source.resumeProtocol({
        scope: 'global',
        actorId: 'owner-alpha@synthetic.example',
        strongConfirmation: firstResumeConfirmation,
      }).ok,
    ).toBe(true);

    const postResumeUnpausedSnapshot = source.exportBackupSnapshot(['dossier-01']);
    const recoveredFresh = createOpenSyncSimulatedReceiver({ clock: () => now });
    recoveredFresh.recoverFromBackupSnapshot(postResumeUnpausedSnapshot);

    const secondPause = recoveredFresh.pauseProtocol({
      scope: 'global',
      actorId: 'owner-alpha@synthetic.example',
      reason: 'second_incident_after_recovery',
    });
    expect(secondPause.pauseId).not.toBe(firstPause.pauseId);

    // Replaying the previous incident's confirmation MUST be rejected
    const replayResume = recoveredFresh.resumeProtocol({
      scope: 'global',
      actorId: 'owner-alpha@synthetic.example',
      strongConfirmation: firstResumeConfirmation,
    });
    expect(replayResume.ok).toBe(false);
    expect(replayResume.code).toBe('CONFIRMATION_MISMATCH');
    expect(recoveredFresh.getPauseState().paused).toBe(true);
  });

  it('rejects backup-tampered support and device validity window extensions during recovery', () => {
    let now = new Date('2026-04-01T12:00:00.000Z');
    const source = createOpenSyncSimulatedReceiver({ clock: () => now });

    const devA1 = makeDeviceFixture({
      bindingId: 'aaaa0001-0000-4000-8000-000000000001',
      tenantId: TENANT_ALPHA,
      legalEntityId: ENTITY_ALPHA,
      deviceId: 'dev-alpha-01',
      deviceLabel: 'Alpha Phone',
      actorId: 'owner-alpha@synthetic.example',
      validFrom: '2026-04-01T09:00:00.000Z',
      validUntil: '2026-04-01T13:00:00.000Z',
    });
    expect(source.bindDevice(devA1.binding).ok).toBe(true);

    const grantId = 'f7000001-0000-4000-8000-000000000001';
    const supportGrant: SupportAccessGrant = {
      grantId,
      tenantId: TENANT_ALPHA,
      legalEntityId: ENTITY_ALPHA,
      supportActorId: 'support-window@synthetic.example',
      grantedByActorId: 'owner-alpha@synthetic.example',
      ticketRef: 'INC-WINDOW-01',
      scopes: ['read_sync_audit_metadata'],
      validFrom: '2026-04-01T12:00:00.000Z',
      validUntil: '2026-04-01T14:00:00.000Z',
      strongConfirmation: createStrongConfirmationProof({
        action: 'grant_support',
        tenantId: TENANT_ALPHA,
        legalEntityId: ENTITY_ALPHA,
        targetId: 'support-window@synthetic.example',
        keyOrScopeRef: buildSupportConfirmationScopeRef({
          grantId,
          scopes: ['read_sync_audit_metadata'],
          validFrom: '2026-04-01T12:00:00.000Z',
          validUntil: '2026-04-01T14:00:00.000Z',
        }),
        method: 'passkey_webauthn',
        challengeHash: sha256('window-bind-test'),
        confirmedByActorId: 'owner-alpha@synthetic.example',
        confirmedAt: '2026-04-01T11:59:00.000Z',
      }),
      status: 'active',
      revokedAt: null,
    };
    expect(source.grantSupportAccess(supportGrant).ok).toBe(true);

    const backup = source.exportBackupSnapshot(['dossier-01']);

    // Days later, attacker edits the exported backup to shift support grant & device binding forward
    now = new Date('2026-04-05T12:00:00.000Z');
    const tamperedBackup = structuredClone(backup);
    (tamperedBackup.supportGrants[0] as { validFrom: string; validUntil: string }).validFrom =
      '2026-04-05T12:00:00.000Z';
    (tamperedBackup.supportGrants[0] as { validFrom: string; validUntil: string }).validUntil =
      '2026-04-05T16:00:00.000Z';
    (tamperedBackup.bindings[0]!.visibleScope as { validUntil: string }).validUntil =
      '2026-05-05T12:00:00.000Z';

    const fresh = createOpenSyncSimulatedReceiver({ clock: () => now });
    const report = fresh.recoverFromBackupSnapshot(tamperedBackup);

    expect(report.blockedRevivalSupportGrantIds).toContain(grantId);
    expect(report.blockedRevivalDeviceIds).toContain('dev-alpha-01');
    expect(report.activeBindingsRestored).toEqual([]);
    expect(
      fresh.evaluateSupportAccess({
        grantId,
        tenantId: TENANT_ALPHA,
        legalEntityId: ENTITY_ALPHA,
        supportActorId: 'support-window@synthetic.example',
        requestedScope: 'read_sync_audit_metadata',
      }),
    ).toEqual({ allowed: false, code: 'SUPPORT_GRANT_NOT_FOUND' });
    expect(fresh.getDeviceBinding(TENANT_ALPHA, ENTITY_ALPHA, 'dev-alpha-01')).toBeNull();
  });
});

describe('closing rehearsal: 2 devices x 2 companies with out-of-order retries and concurrent revocation', () => {
  it('completes multi-company rehearsal with strict isolation, out-of-order retry handling, and concurrent revocation', () => {
    let now = new Date('2026-04-01T12:00:00.000Z');
    const receiver = createOpenSyncSimulatedReceiver({ clock: () => now });

    // 2 companies × 2 devices = 4 distinct Ed25519 keys
    const devA1 = makeDeviceFixture({
      bindingId: 'aaaa0001-0000-4000-8000-000000000001',
      tenantId: TENANT_ALPHA,
      legalEntityId: ENTITY_ALPHA,
      deviceId: 'dev-alpha-01',
      deviceLabel: 'Alpha Phone',
      actorId: 'owner-alpha@synthetic.example',
    });
    const devA2 = makeDeviceFixture({
      bindingId: 'aaaa0002-0000-4000-8000-000000000002',
      tenantId: TENANT_ALPHA,
      legalEntityId: ENTITY_ALPHA,
      deviceId: 'dev-alpha-02',
      deviceLabel: 'Alpha Desktop',
      actorId: 'owner-alpha@synthetic.example',
    });
    const devB1 = makeDeviceFixture({
      bindingId: 'bbbb0001-0000-4000-8000-000000000001',
      tenantId: TENANT_BETA,
      legalEntityId: ENTITY_BETA,
      deviceId: 'dev-beta-01',
      deviceLabel: 'Beta Phone',
      actorId: 'owner-beta@synthetic.example',
    });
    const devB2 = makeDeviceFixture({
      bindingId: 'bbbb0002-0000-4000-8000-000000000002',
      tenantId: TENANT_BETA,
      legalEntityId: ENTITY_BETA,
      deviceId: 'dev-beta-02',
      deviceLabel: 'Beta Desktop',
      actorId: 'owner-beta@synthetic.example',
    });

    for (const dev of [devA1, devA2, devB1, devB2]) {
      expect(receiver.bindDevice(dev.binding).ok).toBe(true);
    }

    const outboxA1 = createDeviceSyncOutbox('dev-alpha-01');
    const outboxA2 = createDeviceSyncOutbox('dev-alpha-02');
    const outboxB1 = createDeviceSyncOutbox('dev-beta-01');
    const outboxB2 = createDeviceSyncOutbox('dev-beta-02');

    const caseAlpha = '99991111-0000-4000-8000-000000000001';
    const caseBeta = '99992222-0000-4000-8000-000000000002';

    // Entity Alpha: devA1 queues seq 1 (rev 1) and seq 2 (rev 2); network delivers seq 2 FIRST (out of order)
    outboxA1.enqueue(
      makeSignedEnvelope(devA1, {
        messageId: '10000001-0000-4000-8000-000000000001',
        sequence: 1,
        caseId: caseAlpha,
        state: 'held',
        revision: 1,
      }),
    );
    outboxA1.enqueue(
      makeSignedEnvelope(devA1, {
        messageId: '10000002-0000-4000-8000-000000000002',
        sequence: 2,
        caseId: caseAlpha,
        state: 'ready',
        revision: 2,
      }),
    );

    const a1DeliveredSecond = outboxA1.deliverNext(receiver, 1);
    expect(a1DeliveredSecond?.status).toBe('delivered');
    // Delayed retry of seq 1 / rev 1 arrives out-of-order and is rejected
    const a1DelayedFirst = outboxA1.deliverNext(receiver, 0);
    expect(a1DelayedFirst?.status).toBe('rejected');
    expect(a1DelayedFirst?.rejectCode).toBe('NON_MONOTONIC_SEQUENCE');

    // devA2 advances caseAlpha to rev 3, then a stale rev 2 from devA2 is rejected
    outboxA2.enqueue(
      makeSignedEnvelope(devA2, {
        messageId: '10000003-0000-4000-8000-000000000003',
        sequence: 1,
        caseId: caseAlpha,
        state: 'held',
        revision: 3,
      }),
    );
    outboxA2.enqueue(
      makeSignedEnvelope(devA2, {
        messageId: '10000004-0000-4000-8000-000000000004',
        sequence: 2,
        caseId: caseAlpha,
        state: 'ready',
        revision: 2,
      }),
    );
    expect(outboxA2.deliverNext(receiver, 0)?.status).toBe('delivered');
    const a2StaleRev = outboxA2.deliverNext(receiver, 1);
    expect(a2StaleRev?.status).toBe('rejected');
    expect(a2StaleRev?.rejectCode).toBe('STALE_REVISION_REJECTED');

    // Entity Beta: devB1 queues seq 1 (rev 1) and seq 2 (rev 2); seq 1 delivers, then devB1 is
    // CONCURRENTLY REVOKED while seq 2 is still in flight / queued!
    outboxB1.enqueue(
      makeSignedEnvelope(devB1, {
        messageId: '20000001-0000-4000-8000-000000000001',
        sequence: 1,
        caseId: caseBeta,
        state: 'held',
        revision: 1,
      }),
    );
    const b1InFlightEnv = makeSignedEnvelope(devB1, {
      messageId: '20000002-0000-4000-8000-000000000002',
      sequence: 2,
      caseId: caseBeta,
      state: 'ready',
      revision: 2,
    });
    outboxB1.enqueue(b1InFlightEnv);
    expect(outboxB1.deliverNext(receiver, 0)?.status).toBe('delivered');

    // Concurrent revocation of devB1 while seq 2 is in queue + in flight
    now = new Date('2026-04-01T12:01:00.000Z');
    const preRevBackup = receiver.exportBackupSnapshot(['alpha-dossier-1', 'beta-dossier-1']);
    expect(
      receiver.revokeDevice({
        tenantId: TENANT_BETA,
        legalEntityId: ENTITY_BETA,
        deviceId: 'dev-beta-01',
        actorId: 'owner-beta@synthetic.example',
        reason: 'concurrent_revocation_rehearsal',
      }).ok,
    ).toBe(true);

    // Local outbox cancels queued seq 2, AND receiver rejects in-flight seq 2 copy
    expect(outboxB1.cancelAllOnRevocation()).toBe(1);
    expect(
      receiver.ingestRawEnvelope(serializeCanonicalOpenSyncEnvelope(b1InFlightEnv)),
    ).toMatchObject({ ok: false, code: 'DEVICE_REVOKED' });

    // Meanwhile devB2 (still active in Entity Beta) continues smoothly and advances caseBeta to rev 2
    outboxB2.enqueue(
      makeSignedEnvelope(devB2, {
        messageId: '20000003-0000-4000-8000-000000000003',
        sequence: 1,
        caseId: caseBeta,
        state: 'ready',
        revision: 2,
      }),
    );
    expect(outboxB2.deliverNext(receiver, 0)?.status).toBe('delivered');

    // Cross-entity attack: devB2 tries to publish into Entity Alpha -> rejected
    const crossEntityAttack = makeSignedEnvelope(devB2, {
      messageId: '20000004-0000-4000-8000-000000000004',
      sequence: 2,
      tenantId: TENANT_ALPHA,
      legalEntityId: ENTITY_ALPHA,
      caseId: caseAlpha,
      state: 'ready',
      revision: 4,
    });
    expect(
      receiver.ingestRawEnvelope(serializeCanonicalOpenSyncEnvelope(crossEntityAttack)),
    ).toMatchObject({ ok: false, code: 'CROSS_ENTITY_DEVICE_MISMATCH' });

    // Verify clean separation of final projections across the two companies
    const alphaProjs = receiver.listProjections(TENANT_ALPHA, ENTITY_ALPHA);
    const betaProjs = receiver.listProjections(TENANT_BETA, ENTITY_BETA);
    expect(alphaProjs).toHaveLength(1);
    expect(alphaProjs[0]).toMatchObject({
      caseId: caseAlpha,
      state: 'held',
      revision: 3,
      sourceDeviceId: 'dev-alpha-02',
      authorizesPayment: false,
    });
    expect(betaProjs).toHaveLength(1);
    expect(betaProjs[0]).toMatchObject({
      caseId: caseBeta,
      state: 'ready',
      revision: 2,
      sourceDeviceId: 'dev-beta-02',
      authorizesPayment: false,
    });

    // Backup recovery from before devB1 revocation preserves local dossiers without reviving devB1
    const recovery = receiver.recoverFromBackupSnapshot(preRevBackup);
    expect(recovery.revokedPermissionsRestored).toBe(0);
    expect(recovery.blockedRevivalDeviceIds).toEqual(['dev-beta-01']);
    expect(recovery.activeBindingsRestored).toEqual(
      expect.arrayContaining(['dev-alpha-01', 'dev-alpha-02', 'dev-beta-02']),
    );
  });
});

describe('published synthetic conformance vectors (docs/vectors/open-sync-v1)', () => {
  it('contains zero private keys and passes every published conformance vector', () => {
    const files = fs
      .readdirSync(VECTORS_DIR)
      .filter((name) => name.endsWith('.synthetic.json'))
      .sort();

    expect(files).toContain('trust-bindings.synthetic.json');
    const vectorFiles = files.filter((f) => f !== 'trust-bindings.synthetic.json');
    expect(vectorFiles.length).toBeGreaterThanOrEqual(12);

    // Public-repo hygiene: zero private keys in any vector file
    for (const file of files) {
      const content = fs.readFileSync(path.join(VECTORS_DIR, file), 'utf8');
      expect(content).not.toMatch(/PRIVATE KEY/i);
      expect(content).not.toMatch(/"d"\s*:/);
    }

    const trustBindings = ConformanceTrustBindingsFileSchema.parse(
      JSON.parse(fs.readFileSync(path.join(VECTORS_DIR, 'trust-bindings.synthetic.json'), 'utf8')),
    );
    expect(trustBindings.disclosureContractDigestSha256).toBe(
      OPEN_SYNC_DISCLOSURE_CONTRACT.contractDigestSha256,
    );

    for (const file of vectorFiles) {
      const vector = ConformanceVectorFileSchema.parse(
        JSON.parse(fs.readFileSync(path.join(VECTORS_DIR, file), 'utf8')),
      );
      const result = runConformanceVector(trustBindings, vector);
      expect(
        result,
        `Vector ${file} (${vector.vectorId}) failed: ${JSON.stringify(result)}`,
      ).toMatchObject({
        passed: true,
        actualAccepted: vector.expected.accepted,
      });
      if (vector.expected.code) {
        expect(result.actualCode).toBe(vector.expected.code);
      }
    }
  });
});
