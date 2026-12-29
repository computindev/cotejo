import {
  buildDeviceBindingConfirmationScopeRef,
  computeOpenSyncEd25519JwkThumbprint,
  containsSecretMaterial,
  hasDuplicateJsonKeys,
  verifyConfirmationProof,
  verifyOpenSyncEnvelopeSignature,
} from './consumer-crypto.js';
import {
  DeviceBindingSchema,
  OPEN_SYNC_INTERNAL_ID_SCHEMAS,
  OpenSyncEnvelopeSchema,
} from './consumer-schemas.js';
import {
  OPEN_SYNC_ALLOWED_PAYLOAD_FIELDS,
  OPEN_SYNC_CONFORMANCE_DISCLAIMER,
  OPEN_SYNC_DISCLOSURE_CONTRACT,
  OPEN_SYNC_MAX_CLOCK_SKEW_MS,
  OPEN_SYNC_MAX_MESSAGE_BYTES,
  OPEN_SYNC_MAX_MESSAGE_TTL_MS,
  type DeviceBindRejectCode,
  type DeviceBinding,
  type OpenSyncConsumerAuditEvent,
  type OpenSyncRejectCode,
  type OpenSyncRuntimeSchema,
  type PauseState,
  type RevocationTombstone,
  type SyncedStatusProjection,
} from './consumer-types.js';

// ---------------------------------------------------------------------------
// Standalone Open Sync v1 Consumer Validator (Verification-Only)
//
// Zero signer/private-key APIs, zero network, zero fs, zero wall-clock calls.
// Preserves exact signed envelope bytes without mutation.
// ---------------------------------------------------------------------------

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
const PROJECTION_RETENTION_MS =
  OPEN_SYNC_DISCLOSURE_CONTRACT.retention.syncedStatusProjectionMaxDays * 24 * 60 * 60 * 1000;
const AUDIT_RETENTION_MS =
  OPEN_SYNC_DISCLOSURE_CONTRACT.retention.technicalAuditMetadataMaxDays * 24 * 60 * 60 * 1000;

function entityKey(tenantId: string, legalEntityId: string): string {
  return `${tenantId}:${legalEntityId}`;
}

function deviceKey(tenantId: string, legalEntityId: string, deviceId: string): string {
  return `${tenantId}:${legalEntityId}:${deviceId}`;
}

function caseKey(tenantId: string, legalEntityId: string, caseId: string): string {
  return `${tenantId}:${legalEntityId}:${caseId}`;
}

export interface OpenSyncConsumerValidatorOptions {
  readonly clock: () => Date;
  readonly canaries?: readonly string[] | undefined;
  readonly maxMessageBytes?: number | undefined;
}

export interface OpenSyncConsumerValidator {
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
  revokeDevice(input: {
    readonly tenantId: string;
    readonly legalEntityId: string;
    readonly deviceId: string;
    readonly actorId: string;
    readonly reason: string;
  }): { readonly ok: boolean; readonly tombstone: RevocationTombstone | null };
  pauseProtocol(
    input:
      | { readonly scope: 'global'; readonly actorId: string; readonly reason: string }
      | {
          readonly scope: 'entity';
          readonly tenantId: string;
          readonly legalEntityId: string;
          readonly actorId: string;
          readonly reason: string;
        },
  ): PauseState;
  pruneExpiredRetention(): {
    readonly purgedProjectionCount: number;
    readonly purgedAuditEventCount: number;
    readonly tombstonesPreserved: true;
    readonly watermarksPreserved: true;
  };
  listProjections(tenantId: string, legalEntityId: string): readonly SyncedStatusProjection[];
  getDeviceBinding(tenantId: string, legalEntityId: string, deviceId: string): DeviceBinding | null;
  getTombstones(): readonly RevocationTombstone[];
  getAuditEvents(): readonly OpenSyncConsumerAuditEvent[];
  getPauseState(tenantId?: string, legalEntityId?: string): PauseState;
}

/**
 * Deterministic, network-free, verification-only Open Sync v1 consumer validator.
 * Uses injected clock, never touches private keys, and never mutates signed bytes.
 */
export function createOpenSyncConsumerValidator(
  options: OpenSyncConsumerValidatorOptions,
): OpenSyncConsumerValidator {
  const { clock, canaries = [], maxMessageBytes = OPEN_SYNC_MAX_MESSAGE_BYTES } = options;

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
  const auditEvents: OpenSyncConsumerAuditEvent[] = [];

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
      if (nowMs - Date.parse(proj.acceptedAt) >= PROJECTION_RETENTION_MS) {
        projectionsByCase.delete(ck);
        purgedProjectionCount += 1;
      }
    }

    let purgedAuditEventCount = 0;
    if (auditEvents.length > 0) {
      let writeIdx = 0;
      for (let readIdx = 0; readIdx < auditEvents.length; readIdx += 1) {
        const ev = auditEvents[readIdx]!;
        if (nowMs - Date.parse(ev.at) >= AUDIT_RETENTION_MS) {
          purgedAuditEventCount += 1;
        } else {
          auditEvents[writeIdx] = ev;
          writeIdx += 1;
        }
      }
      auditEvents.length = writeIdx;
    }

    // Revocation tombstones and replay/sequence/revision watermarks are NEVER purged by retention.
    return {
      purgedProjectionCount,
      purgedAuditEventCount,
      tombstonesPreserved: true,
      watermarksPreserved: true,
    };
  };

  const recordAudit = (
    kind: OpenSyncConsumerAuditEvent['kind'],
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
    return { paused: false, pauseId: null, pausedAt: null, pausedByActorId: null, reason: null };
  };

  const sanitizeAuditId = (val: unknown, schema: OpenSyncRuntimeSchema<string>): string | null => {
    const parsedId = schema.safeParse(val);
    if (!parsedId.success) return null;
    if (containsSecretMaterial(parsedId.data, canaries)) return null;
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
    const auditCtx = {
      tenantId: sanitizeAuditId(recordObj['tenantId'], OPEN_SYNC_INTERNAL_ID_SCHEMAS.uuid),
      legalEntityId: sanitizeAuditId(
        recordObj['legalEntityId'],
        OPEN_SYNC_INTERNAL_ID_SCHEMAS.uuid,
      ),
      deviceId: sanitizeAuditId(
        recordObj['deviceId'],
        OPEN_SYNC_INTERNAL_ID_SCHEMAS.opaqueDeviceId,
      ),
    };

    if (
      typeof recordObj['directive'] === 'string' ||
      typeof recordObj['command'] === 'string' ||
      typeof recordObj['execute'] === 'string' ||
      typeof recordObj['action'] === 'string'
    ) {
      recordAudit('cloud_directive_rejected', 'CLOUD_COMMAND_FORBIDDEN', auditCtx);
      return reject(
        'CLOUD_COMMAND_FORBIDDEN',
        'Remote cloud directives are forbidden by protocol',
        auditCtx,
      );
    }

    if (containsSecretMaterial(rawObj, canaries)) {
      return reject(
        'SECRET_OR_SENSITIVE_MATERIAL_REJECTED',
        'Secret or sensitive material detected in sync envelope',
        {},
      );
    }

    for (const key of Object.keys(recordObj)) {
      if (!ALLOWED_ENVELOPE_KEYS.has(key)) {
        return reject('UNDECLARED_FIELD_REJECTED', 'Undeclared envelope field rejected', auditCtx);
      }
    }
    const rawPayload = recordObj['payload'];
    if (rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)) {
      for (const pk of Object.keys(rawPayload as Record<string, unknown>)) {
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

    if (getEffectivePause(env.tenantId, env.legalEntityId).paused) {
      return reject('PROTOCOL_PAUSED', 'Sync protocol is currently paused', ctx);
    }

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

    if (
      binding.disclosureAcknowledgement.contractDigestSha256 !==
      OPEN_SYNC_DISCLOSURE_CONTRACT.contractDigestSha256
    ) {
      return reject(
        'DISCLOSURE_NOT_ACKNOWLEDGED',
        'Device binding lacks valid disclosure acknowledgement',
        ctx,
      );
    }

    const nowMs = clock().getTime();
    if (nowMs < Date.parse(binding.visibleScope.validFrom)) {
      return reject('BINDING_NOT_YET_VALID', 'Device binding is not yet valid', ctx);
    }
    if (nowMs >= Date.parse(binding.visibleScope.validUntil)) {
      return reject('BINDING_EXPIRED', 'Device binding has expired', ctx);
    }

    if (!verifyOpenSyncEnvelopeSignature(env, binding.publicKeyJwk)) {
      return reject('INVALID_SIGNATURE', 'Ed25519 signature verification failed', ctx);
    }

    const sentMs = Date.parse(env.sentAt);
    const expiresMs = Date.parse(env.expiresAt);
    if (sentMs > nowMs + OPEN_SYNC_MAX_CLOCK_SKEW_MS) {
      return reject(
        'FUTURE_MESSAGE_TIMESTAMP',
        'Envelope sentAt is in the future beyond allowed skew',
        ctx,
      );
    }
    if (expiresMs <= sentMs || expiresMs - sentMs > OPEN_SYNC_MAX_MESSAGE_TTL_MS) {
      return reject(
        'MESSAGE_TTL_EXCEEDED',
        'Envelope TTL is invalid or exceeds protocol maximum',
        ctx,
      );
    }
    if (nowMs >= expiresMs) {
      return reject('MESSAGE_EXPIRED', 'Sync envelope has expired', ctx);
    }
    if (env.payload.state === 'ready' && Date.parse(env.payload.validUntil) <= nowMs) {
      return reject('STATUS_ALREADY_EXPIRED', 'Projected ready status is already expired', ctx);
    }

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

    const ck = caseKey(env.tenantId, env.legalEntityId, env.payload.caseId);
    const lastRev = lastRevisionByCase.get(ck) ?? 0;
    if (env.payload.revision <= lastRev) {
      return reject(
        'STALE_REVISION_REJECTED',
        `Revision ${env.payload.revision} is not strictly greater than last accepted revision ${lastRev}`,
        ctx,
      );
    }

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

      if (computeOpenSyncEd25519JwkThumbprint(binding.publicKeyJwk) !== binding.keyThumbprint) {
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
          message: `Device or key has a terminal ${existingTombstone.terminalStatus} tombstone`,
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

      const stored = structuredClone(binding);
      bindingsByKey.set(dk, stored);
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
      return { ok: true, binding: structuredClone(stored) };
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
        return {
          ok: false,
          code: 'DUPLICATE_JSON_KEY',
          message: 'Duplicate JSON object keys are forbidden',
        };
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

    revokeDevice(input) {
      const dk = deviceKey(input.tenantId, input.legalEntityId, input.deviceId);
      const existing = bindingsByKey.get(dk);
      if (!existing) {
        return { ok: false, tombstone: null };
      }
      const at = nowIso();
      bindingsByKey.set(dk, {
        ...existing,
        status: 'revoked',
        statusChangedAt: at,
        statusReason: input.reason,
      });
      const tombstone: RevocationTombstone = {
        tenantId: existing.tenantId,
        legalEntityId: existing.legalEntityId,
        deviceId: existing.deviceId,
        keyThumbprint: existing.keyThumbprint,
        terminalStatus: 'revoked',
        recordedAt: at,
        actorId: input.actorId,
        reason: input.reason,
      };
      tombstonesByDeviceKey.set(dk, tombstone);
      tombstonesByThumbprint.set(existing.keyThumbprint, tombstone);
      recordAudit('device_revoked', 'DEVICE_REVOKED', {
        tenantId: existing.tenantId,
        legalEntityId: existing.legalEntityId,
        deviceId: existing.deviceId,
      });
      return { ok: true, tombstone: structuredClone(tombstone) };
    },

    pauseProtocol(input) {
      pauseCounter += 1;
      const state: PauseState = {
        paused: true,
        pauseId: `pause-${String(pauseCounter).padStart(4, '0')}`,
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
