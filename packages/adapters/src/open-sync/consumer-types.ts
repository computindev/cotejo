import crypto from 'node:crypto';

// ---------------------------------------------------------------------------
// Standalone Open Sync v1 Consumer Contract — Types, Versions & Strict Schemas
//
// Verification-only surface: zero signer/private-key APIs, zero financial engine,
// zero vault/credentials, zero remote controls, zero approval/payment paths,
// zero network/fs I/O, zero wall-clock calls.
// ---------------------------------------------------------------------------

declare const __COTEJO_OPEN_SYNC_PACKAGE_VERSION__: string | undefined;

export const OPEN_SYNC_CONTRACT_PACKAGE_NAME = '@cotejo/open-sync-v1-contract' as const;
export const OPEN_SYNC_CONTRACT_PACKAGE_VERSION: string =
  typeof __COTEJO_OPEN_SYNC_PACKAGE_VERSION__ === 'string'
    ? __COTEJO_OPEN_SYNC_PACKAGE_VERSION__
    : '1.0.0';
export const OPEN_SYNC_CONTRACT_MAJOR_VERSION = 1 as const;
export const OPEN_SYNC_CONTRACT_ARTIFACT_SCHEMA_VERSION =
  'cotejo.open_sync_contract_artifact.v1' as const;
export const OPEN_SYNC_CONTRACT_PROVENANCE_SCHEMA_VERSION =
  'cotejo.open_sync_contract_provenance.v1' as const;
export const OPEN_SYNC_CONTRACT_REVOCATIONS_SCHEMA_VERSION =
  'cotejo.open_sync_contract_revocations.v1' as const;
export const OPEN_SYNC_VECTOR_SEQUENCE_SCHEMA_VERSION =
  'cotejo.open_sync_vector_sequence.v1' as const;
export const OPEN_SYNC_PINNED_REPOSITORY = 'computindev/cotejo' as const;

export const OPEN_SYNC_PROTOCOL_VERSION = 'cotejo.open_sync.v1' as const;
export const OPEN_SYNC_DISCLOSURE_VERSION = 'cotejo.open_sync_disclosure.v1' as const;
export const OPEN_SYNC_SYNC_STATUS_SCHEMA_VERSION = 1 as const;
export const OPEN_SYNC_MAX_MESSAGE_BYTES = 4096 as const;
export const OPEN_SYNC_MAX_MESSAGE_TTL_MS = 15 * 60 * 1000; // 15 minutes
export const OPEN_SYNC_MAX_CLOCK_SKEW_MS = 60 * 1000; // 60 seconds
export const OPEN_SYNC_MAX_CONFIRMATION_AGE_MS = 10 * 60 * 1000; // 10 minutes
export const OPEN_SYNC_MAX_SUPPORT_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours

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

export const OPEN_SYNC_CONFORMANCE_DISCLAIMER = Object.freeze({
  protocolVersion: OPEN_SYNC_PROTOCOL_VERSION,
  conformanceAuthorizesLiveServiceWithRealData: false as const,
  bindingApprovalRemainsLocal: true as const,
  cloudCanChooseDestination: false as const,
  cloudCanSignForUser: false as const,
  cloudCanOrderArbitraryExecution: false as const,
});

export const OPEN_SYNC_CONSUMER_CAPABILITIES = Object.freeze({
  packageName: OPEN_SYNC_CONTRACT_PACKAGE_NAME,
  packageVersion: OPEN_SYNC_CONTRACT_PACKAGE_VERSION,
  protocolVersion: OPEN_SYNC_PROTOCOL_VERSION,
  verifyOnly: true as const,
  requiresServerInstall: false as const,
  requiresCredentials: false as const,
  requiresNetwork: false as const,
  includesFinancialEngine: false as const,
  includesRemoteControls: false as const,
  includesSignerAccess: false as const,
  includesCredentialVault: false as const,
  includesApprovalOrPaymentPath: false as const,
});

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

// ---------------------------------------------------------------------------
// Self-contained runtime validation wrapper (zero third-party types in .d.ts)
// ---------------------------------------------------------------------------

export interface OpenSyncValidationIssue {
  readonly path: readonly (string | number)[];
  readonly message: string;
}

export type OpenSyncSafeParseResult<T> =
  | { readonly success: true; readonly data: T }
  | { readonly success: false; readonly issues: readonly OpenSyncValidationIssue[] };

export interface OpenSyncRuntimeSchema<T> {
  readonly name: string;
  parse(input: unknown): T;
  safeParse(input: unknown): OpenSyncSafeParseResult<T>;
}

// ---------------------------------------------------------------------------
// Strict Domain Types
// ---------------------------------------------------------------------------

export type OpenSyncEnvironment = 'local_simulator' | 'certification' | 'production';
export type StrongConfirmationMethod =
  | 'passkey_webauthn'
  | 'hardware_key'
  | 'local_step_up_challenge';
export type DeviceBindingStatus = 'active' | 'disconnected' | 'revoked' | 'retired' | 'wiped';

export interface OpenSyncStatus {
  readonly version: 1;
  readonly caseId: string;
  readonly state: 'held' | 'ready';
  readonly revision: number;
  readonly validUntil: string;
}

export interface OpenSyncEd25519PublicJwk {
  readonly kty: 'OKP';
  readonly crv: 'Ed25519';
  readonly x: string;
}

export interface StrongConfirmationProof {
  readonly method: StrongConfirmationMethod;
  readonly challengeHash: string;
  readonly confirmedByActorId: string;
  readonly confirmedAt: string;
  readonly confirmationDigest: string;
}

export interface DisclosureAcknowledgement {
  readonly schemaVersion: typeof OPEN_SYNC_DISCLOSURE_VERSION;
  readonly contractDigestSha256: string;
  readonly acknowledgedByActorId: string;
  readonly acknowledgedAt: string;
}

export interface DeviceVisibleScope {
  readonly allowedFields: readonly ['version', 'caseId', 'state', 'revision', 'validUntil'];
  readonly operations: readonly ['sync_status_publish'];
  readonly bindingApprovalRemainsLocal: true;
  readonly cloudCanChooseDestination: false;
  readonly cloudCanSignForUser: false;
  readonly cloudCanOrderExecution: false;
  readonly validFrom: string;
  readonly validUntil: string;
}

export interface DeviceBinding {
  readonly protocolVersion: typeof OPEN_SYNC_PROTOCOL_VERSION;
  readonly bindingId: string;
  readonly tenantId: string;
  readonly legalEntityId: string;
  readonly deviceId: string;
  readonly deviceLabel: string;
  readonly actorId: string;
  readonly environment: OpenSyncEnvironment;
  readonly publicKeyJwk: OpenSyncEd25519PublicJwk;
  readonly keyThumbprint: string;
  readonly visibleScope: DeviceVisibleScope;
  readonly strongConfirmation: StrongConfirmationProof;
  readonly disclosureAcknowledgement: DisclosureAcknowledgement;
  readonly boundAt: string;
  readonly status: DeviceBindingStatus;
  readonly statusChangedAt: string;
  readonly statusReason: string | null;
}

export interface OpenSyncEnvelopeUnsigned {
  readonly protocolVersion: typeof OPEN_SYNC_PROTOCOL_VERSION;
  readonly messageId: string;
  readonly tenantId: string;
  readonly legalEntityId: string;
  readonly deviceId: string;
  readonly keyThumbprint: string;
  readonly sequence: number;
  readonly sentAt: string;
  readonly expiresAt: string;
  readonly payload: OpenSyncStatus;
}

export interface OpenSyncEnvelope extends OpenSyncEnvelopeUnsigned {
  readonly signature: string;
}

export interface ConformanceVectorPreconditions {
  readonly seedEvaluatedAt?: string | undefined;
  readonly seedEnvelopes?: readonly unknown[] | undefined;
  readonly revokeDeviceIds?:
    | readonly {
        readonly tenantId: string;
        readonly legalEntityId: string;
        readonly deviceId: string;
      }[]
    | undefined;
  readonly pauseGlobal?: boolean | undefined;
}

export interface ConformanceVectorFile {
  readonly vectorId: string;
  readonly description: string;
  readonly evaluatedAt: string;
  readonly preconditions?: ConformanceVectorPreconditions | undefined;
  readonly envelope?: unknown;
  readonly rawEnvelope?: string | undefined;
  readonly expected: {
    readonly accepted: boolean;
    readonly code?: string | undefined;
  };
}

export interface ConformanceTrustBindingsFile {
  readonly schemaVersion: 'cotejo.open_sync_conformance_bindings.v1';
  readonly syntheticOnly: true;
  readonly disclosureContractDigestSha256: string;
  readonly bindings: readonly DeviceBinding[];
}

export interface OpenSyncVectorSequenceStep {
  readonly step: number;
  readonly file: string;
  readonly vectorId: string;
  readonly category: 'valid' | 'rejected';
  readonly sha256: string;
  readonly evaluatedAt: string;
  readonly initialState: {
    readonly trustBindingsCount: number;
    readonly seedEnvelopesCount: number;
    readonly revokedDeviceIds: readonly string[];
    readonly pauseGlobal: boolean;
  };
  readonly expected: {
    readonly accepted: boolean;
    readonly code: string;
  };
}

export interface OpenSyncVectorSequenceManifest {
  readonly schemaVersion: typeof OPEN_SYNC_VECTOR_SEQUENCE_SCHEMA_VERSION;
  readonly protocolVersion: typeof OPEN_SYNC_PROTOCOL_VERSION;
  readonly syntheticOnly: true;
  readonly trustBindingsFile: 'trust-bindings.synthetic.json';
  readonly trustBindingsSha256: string;
  readonly steps: readonly OpenSyncVectorSequenceStep[];
}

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

export interface PauseState {
  readonly paused: boolean;
  readonly pauseId: string | null;
  readonly pausedAt: string | null;
  readonly pausedByActorId: string | null;
  readonly reason: string | null;
}

export interface OpenSyncConsumerAuditEvent {
  readonly at: string;
  readonly kind:
    | 'device_bound'
    | 'device_revoked'
    | 'sync_accepted'
    | 'sync_rejected'
    | 'cloud_directive_rejected'
    | 'protocol_paused';
  readonly tenantId: string | null;
  readonly legalEntityId: string | null;
  readonly deviceId: string | null;
  readonly code: string;
}

// ---------------------------------------------------------------------------
// Provenance & Contract Pin Types
// ---------------------------------------------------------------------------

export interface OpenSyncArtifactFileDigest {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface OpenSyncContractProvenance {
  readonly schemaVersion: typeof OPEN_SYNC_CONTRACT_PROVENANCE_SCHEMA_VERSION;
  readonly artifactSchemaVersion: typeof OPEN_SYNC_CONTRACT_ARTIFACT_SCHEMA_VERSION;
  readonly packageName: string;
  readonly packageVersion: string;
  readonly protocolVersion: string;
  readonly disclosureVersion: string;
  readonly syncStatusSchemaVersion: number;
  readonly origin: {
    readonly repository: string;
    readonly commitSha: string;
    readonly sourceEntrypoint: string;
    readonly builder: string;
    readonly registryPublished: false;
  };
  readonly ossContractManifest: {
    readonly schemaVersion: string;
    readonly manifestVersion: string;
    readonly manifestSha256: string;
    readonly fileSha256: string;
    readonly openSyncDigestSha256: string;
    readonly syncStatusDigestSha256: string;
    readonly disclosureContractDigestSha256: string;
  };
  readonly minimalInventory: {
    readonly verifyOnly: true;
    readonly includesFinancialEngine: false;
    readonly includesRemoteControls: false;
    readonly includesSignerAccess: false;
    readonly includesCredentialVault: false;
    readonly includesApprovalOrPaymentPath: false;
    readonly localSourceInputs: readonly string[];
    readonly externalBuiltins: readonly string[];
    readonly bundledDependencies: readonly string[];
  };
  readonly fileCount: number;
  readonly checksumsSha256: string;
  readonly artifactSha256: string;
  readonly files: readonly OpenSyncArtifactFileDigest[];
  readonly signingKeyId: string | null;
}

export interface OpenSyncContractRevocations {
  readonly schemaVersion: typeof OPEN_SYNC_CONTRACT_REVOCATIONS_SCHEMA_VERSION;
  readonly keyId: string;
  readonly updatedAt: string;
  readonly revokedVersions: readonly string[];
  readonly revokedArtifactDigests: readonly string[];
}

export interface OpenSyncContractPin {
  readonly expectedRepository: string;
  readonly expectedPackageName: string;
  readonly expectedProtocolVersion: typeof OPEN_SYNC_PROTOCOL_VERSION;
  readonly expectedDisclosureVersion: typeof OPEN_SYNC_DISCLOSURE_VERSION;
  readonly supportedContractMajorVersion: number;
  readonly expectedCommitSha?: string | undefined;
  readonly expectedBuilder?: string | undefined;
  readonly trustedPublisherPublicKeys?: Readonly<Record<string, string>> | undefined;
  readonly requireSignedProvenance?: boolean | undefined;
}

