import crypto from 'node:crypto';
import type pg from 'pg';
import type {
  TelemetryCredentialReasonCode,
  VaultLockEventKind,
  VaultLockPolicy,
  VaultLockState,
} from '@cotejo/core';
import { assertRuntimeRole, withTenantTx, type TenantScope } from './client.js';

export interface VaultEnvelopeAad {
  tenantId: string;
  legalEntityId: string;
  credentialId: string;
  secretVersion: number;
  kind: string;
}

export interface VaultCredentialSummary {
  id: string;
  tenantId: string;
  legalEntityId: string;
  provider: string;
  kind: string;
  label: string;
  createdBy: string;
  recordedAt: Date;
  lockState: VaultLockState;
  pendingWidenPolicy: VaultLockPolicy | null;
}

export interface CreateVaultCredentialInput {
  id?: string;
  provider: string;
  kind: string;
  label: string;
  createdBy: string;
  plaintext: string | Buffer;
  publicKeyPem: string;
  kekId: string;
  hosts: readonly string[];
  operations: readonly string[];
  expiresAt?: Date | null;
}

export interface NarrowVaultCredentialLockInput {
  credentialId: string;
  hosts: readonly string[];
  operations: readonly string[];
  expiresAt: Date | null;
  actorId: string;
}

export interface RequestVaultCredentialWidenInput {
  credentialId: string;
  hosts: readonly string[];
  operations: readonly string[];
  expiresAt: Date | null;
  actorId: string;
}

export interface ConfirmVaultCredentialWidenInput {
  credentialId: string;
  baseSeq: number;
  hosts?: readonly string[] | undefined;
  operations?: readonly string[] | undefined;
  expiresAt?: Date | null | undefined;
  actorId: string;
  allowedManifestHosts?: readonly string[] | undefined;
}

export interface RevokeVaultCredentialInput {
  credentialId: string;
  actorId: string;
}

export interface WorkerVaultSecretRecord {
  credential: VaultCredentialSummary;
  lockState: VaultLockState;
  secret: {
    secretVersion: number;
    ciphertext: Buffer;
    iv: Buffer;
    tag: Buffer;
    wrappedDek: Buffer;
    kekId: string;
    aad: VaultEnvelopeAad;
  };
}

export interface RecordVaultAccessEventInput {
  id?: string;
  credentialId: string;
  runId?: string | null;
  lockSeq: number;
  phase: 'intent' | 'applied' | 'denied';
  operation: string;
  host: string;
  reasonCode: TelemetryCredentialReasonCode | string;
}

export interface VaultAccessEventRecord {
  id: string;
  tenantId: string;
  legalEntityId: string;
  credentialId: string;
  runId: string | null;
  lockSeq: number;
  phase: 'intent' | 'applied' | 'denied';
  operation: string;
  host: string;
  reasonCode: string;
  recordedAt: Date;
}

export interface DispatcherVaultCredential {
  tenantId: string;
  legalEntityId: string;
  id: string;
  provider: string;
}

interface RawCredentialRow {
  tenant_id: string;
  legal_entity_id: string;
  id: string;
  provider: string;
  kind: string;
  label: string;
  created_by: string;
  recorded_at: Date;
}

interface RawLockEventRow {
  credential_id: string;
  seq: number;
  kind: VaultLockEventKind;
  hosts: string[];
  operations: string[];
  expires_at: Date | null;
  base_seq: number | null;
  actor_id: string;
  recorded_at: Date;
}

interface RawSecretRow {
  secret_version: number;
  ciphertext: Buffer;
  iv: Buffer;
  tag: Buffer;
  wrapped_dek: Buffer;
  kek_id: string;
}

const verifiedPoolRoles = new WeakMap<pg.Pool, Set<string>>();

async function ensureVerifiedPoolRole(
  pool: pg.Pool,
  expectedRole: string,
): Promise<void> {
  const verified = verifiedPoolRoles.get(pool);
  if (verified?.has(expectedRole)) {
    return;
  }
  await assertRuntimeRole(pool, expectedRole);
  let set = verifiedPoolRoles.get(pool);
  if (!set) {
    set = new Set<string>();
    verifiedPoolRoles.set(pool, set);
  }
  set.add(expectedRole);
}

function normalizeHosts(hosts: readonly string[]): string[] {
  const out: string[] = [];
  for (const h of hosts) {
    const normalized = h.trim().toLowerCase().replace(/\.$/, '');
    if (normalized.length > 0 && !out.includes(normalized)) {
      out.push(normalized);
    }
  }
  return out;
}

function normalizeOperations(operations: readonly string[]): string[] {
  const out: string[] = [];
  for (const op of operations) {
    const normalized = op.trim();
    if (normalized.length > 0 && !out.includes(normalized)) {
      out.push(normalized);
    }
  }
  return out;
}

function canonicalizeEnvelopeAad(aad: VaultEnvelopeAad): Buffer {
  return Buffer.from(
    JSON.stringify({
      credentialId: aad.credentialId,
      kind: aad.kind,
      legalEntityId: aad.legalEntityId,
      secretVersion: aad.secretVersion,
      tenantId: aad.tenantId,
    }),
    'utf8',
  );
}

function sealSecretWithPublicKey(input: {
  plaintext: string | Buffer;
  publicKeyPem: string;
  kekId: string;
  aad: VaultEnvelopeAad;
}): {
  ciphertext: Buffer;
  iv: Buffer;
  tag: Buffer;
  wrappedDek: Buffer;
  kekId: string;
} {
  const plaintextBuf = Buffer.isBuffer(input.plaintext)
    ? Buffer.from(input.plaintext)
    : Buffer.from(input.plaintext, 'utf8');
  if (plaintextBuf.length === 0) {
    throw new Error('VAULT_EMPTY_SECRET');
  }
  if (!input.kekId || input.kekId.trim().length === 0) {
    throw new Error('VAULT_INVALID_KEK_ID');
  }

  const dek = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  try {
    const cipher = crypto.createCipheriv('aes-256-gcm', dek, iv, {
      authTagLength: 16,
    });
    cipher.setAAD(canonicalizeEnvelopeAad(input.aad));
    const ciphertext = Buffer.concat([cipher.update(plaintextBuf), cipher.final()]);
    const tag = cipher.getAuthTag();
    const wrappedDek = crypto.publicEncrypt(
      {
        key: input.publicKeyPem,
        padding: crypto.constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: 'sha256',
      },
      dek,
    );
    return {
      ciphertext,
      iv,
      tag,
      wrappedDek,
      kekId: input.kekId.trim(),
    };
  } finally {
    dek.fill(0);
    plaintextBuf.fill(0);
  }
}

function deriveLockState(
  credentialId: string,
  eventsAsc: readonly RawLockEventRow[],
): { lockState: VaultLockState; pendingWidenPolicy: VaultLockPolicy | null } {
  if (eventsAsc.length === 0) {
    throw new Error(
      `VAULT_LOCK_MISSING: credential '${credentialId}' has no lock events`,
    );
  }

  const latest = eventsAsc[eventsAsc.length - 1]!;
  const revoked = latest.kind === 'revoked';

  let activeEvent: RawLockEventRow | null = null;
  for (let i = eventsAsc.length - 1; i >= 0; i -= 1) {
    const ev = eventsAsc[i]!;
    if (
      ev.kind === 'created' ||
      ev.kind === 'narrowed' ||
      ev.kind === 'widen_confirmed'
    ) {
      activeEvent = ev;
      break;
    }
  }

  const policy: VaultLockPolicy = revoked
    ? { hosts: [], operations: [], expiresAt: null }
    : {
        hosts: activeEvent ? [...activeEvent.hosts] : [],
        operations: activeEvent ? [...activeEvent.operations] : [],
        expiresAt: activeEvent?.expires_at
          ? activeEvent.expires_at.toISOString()
          : null,
      };

  const pendingWidenSeq = latest.kind === 'widen_requested' ? latest.seq : null;
  const pendingWidenPolicy: VaultLockPolicy | null =
    latest.kind === 'widen_requested'
      ? {
          hosts: [...latest.hosts],
          operations: [...latest.operations],
          expiresAt: latest.expires_at ? latest.expires_at.toISOString() : null,
        }
      : null;

  return {
    lockState: {
      credentialId,
      seq: latest.seq,
      lastEventKind: latest.kind,
      policy,
      revoked,
      pendingWidenSeq,
    },
    pendingWidenPolicy,
  };
}

async function loadLockEventsForCredential(
  client: pg.PoolClient,
  scope: TenantScope,
  credentialId: string,
): Promise<RawLockEventRow[]> {
  const res = await client.query<RawLockEventRow>(
    `SELECT
       credential_id,
       seq,
       kind,
       hosts,
       operations,
       expires_at,
       base_seq,
       actor_id,
       recorded_at
     FROM vault.credential_lock_events
     WHERE tenant_id = $1
       AND legal_entity_id = $2
       AND credential_id = $3
     ORDER BY seq ASC`,
    [scope.tenantId, scope.legalEntityId, credentialId],
  );
  return res.rows;
}

/**
 * Creates a vaulted credential under `auth_runtime`, sealing the secret exclusively
 * with the asymmetric RSA-OAEP public key so the HTTP process never holds a decryption key
 * and never reads ciphertext.
 */
export async function createVaultCredential(
  authPool: pg.Pool,
  scope: TenantScope,
  input: CreateVaultCredentialInput,
): Promise<VaultCredentialSummary> {
  await ensureVerifiedPoolRole(authPool, 'auth_runtime');

  const id = input.id ?? crypto.randomUUID();
  const hosts = normalizeHosts(input.hosts);
  const operations = normalizeOperations(input.operations);
  if (hosts.length === 0) {
    throw new Error('VAULT_INVALID_HOSTS: at least one allowed host is required');
  }
  if (operations.length === 0) {
    throw new Error(
      'VAULT_INVALID_OPERATIONS: at least one allowed operation is required',
    );
  }

  const secretVersion = 1;
  const aad: VaultEnvelopeAad = {
    tenantId: scope.tenantId,
    legalEntityId: scope.legalEntityId,
    credentialId: id,
    secretVersion,
    kind: input.kind.trim(),
  };

  const sealed = sealSecretWithPublicKey({
    plaintext: input.plaintext,
    publicKeyPem: input.publicKeyPem,
    kekId: input.kekId,
    aad,
  });

  return withTenantTx(
    authPool,
    scope,
    async (client) => {
      const credRes = await client.query<RawCredentialRow>(
        `INSERT INTO vault.credentials
           (tenant_id, legal_entity_id, id, provider, kind, label, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING
           tenant_id,
           legal_entity_id,
           id,
           provider,
           kind,
           label,
           created_by,
           recorded_at`,
        [
          scope.tenantId,
          scope.legalEntityId,
          id,
          input.provider.trim(),
          input.kind.trim(),
          input.label.trim(),
          input.createdBy.trim(),
        ],
      );

      // NOTE: No RETURNING clause — `auth_runtime` intentionally has ZERO SELECT on vault.credential_secrets.
      await client.query(
        `INSERT INTO vault.credential_secrets
           (tenant_id, legal_entity_id, credential_id, secret_version, ciphertext, iv, tag, wrapped_dek, kek_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          scope.tenantId,
          scope.legalEntityId,
          id,
          secretVersion,
          sealed.ciphertext,
          sealed.iv,
          sealed.tag,
          sealed.wrappedDek,
          sealed.kekId,
        ],
      );

      const lockRes = await client.query<RawLockEventRow>(
        `INSERT INTO vault.credential_lock_events
           (tenant_id, legal_entity_id, credential_id, seq, kind, hosts, operations, expires_at, base_seq, actor_id)
         VALUES ($1, $2, $3, 1, 'created', $4::text[], $5::text[], $6, NULL, $7)
         RETURNING
           credential_id,
           seq,
           kind,
           hosts,
           operations,
           expires_at,
           base_seq,
           actor_id,
           recorded_at`,
        [
          scope.tenantId,
          scope.legalEntityId,
          id,
          hosts,
          operations,
          input.expiresAt ?? null,
          input.createdBy.trim(),
        ],
      );

      const cred = credRes.rows[0]!;
      const { lockState, pendingWidenPolicy } = deriveLockState(id, lockRes.rows);

      return {
        id: cred.id,
        tenantId: cred.tenant_id,
        legalEntityId: cred.legal_entity_id,
        provider: cred.provider,
        kind: cred.kind,
        label: cred.label,
        createdBy: cred.created_by,
        recordedAt: cred.recorded_at,
        lockState,
        pendingWidenPolicy,
      };
    },
    { serializeEntityWrites: true },
  );
}

/**
 * Lists vaulted credential metadata and derived lock state for `(scope.tenantId, scope.legalEntityId)`.
 * Never touches `vault.credential_secrets` (zero ciphertext).
 */
export async function listVaultCredentials(
  pool: pg.Pool,
  scope: TenantScope,
): Promise<VaultCredentialSummary[]> {
  return withTenantTx(pool, scope, async (client) => {
    const credsRes = await client.query<RawCredentialRow>(
      `SELECT
         tenant_id,
         legal_entity_id,
         id,
         provider,
         kind,
         label,
         created_by,
         recorded_at
       FROM vault.credentials
       WHERE tenant_id = $1
         AND legal_entity_id = $2
       ORDER BY recorded_at DESC, id ASC`,
      [scope.tenantId, scope.legalEntityId],
    );

    if (credsRes.rows.length === 0) {
      return [];
    }

    const eventsRes = await client.query<RawLockEventRow>(
      `SELECT
         credential_id,
         seq,
         kind,
         hosts,
         operations,
         expires_at,
         base_seq,
         actor_id,
         recorded_at
       FROM vault.credential_lock_events
       WHERE tenant_id = $1
         AND legal_entity_id = $2
       ORDER BY credential_id ASC, seq ASC`,
      [scope.tenantId, scope.legalEntityId],
    );

    const eventsByCredential = new Map<string, RawLockEventRow[]>();
    for (const row of eventsRes.rows) {
      const list = eventsByCredential.get(row.credential_id) ?? [];
      list.push(row);
      eventsByCredential.set(row.credential_id, list);
    }

    return credsRes.rows.map((cred) => {
      const events = eventsByCredential.get(cred.id) ?? [];
      const { lockState, pendingWidenPolicy } = deriveLockState(cred.id, events);
      return {
        id: cred.id,
        tenantId: cred.tenant_id,
        legalEntityId: cred.legal_entity_id,
        provider: cred.provider,
        kind: cred.kind,
        label: cred.label,
        createdBy: cred.created_by,
        recordedAt: cred.recorded_at,
        lockState,
        pendingWidenPolicy,
      };
    });
  });
}

/**
 * Monotonically narrows a credential's active lock policy. Enforced by PG17 trigger
 * to be a strict subset of active `(hosts, operations, expires_at)` and immediately
 * voids any pending `widen_requested`.
 */
export async function narrowVaultCredentialLock(
  pool: pg.Pool,
  scope: TenantScope,
  input: NarrowVaultCredentialLockInput,
): Promise<VaultLockState> {
  const hosts = normalizeHosts(input.hosts);
  const operations = normalizeOperations(input.operations);

  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const existing = await loadLockEventsForCredential(
        client,
        scope,
        input.credentialId,
      );
      if (existing.length === 0) {
        throw new Error(
          `VAULT_CREDENTIAL_NOT_FOUND: credential '${input.credentialId}' not found`,
        );
      }
      const latest = existing[existing.length - 1]!;
      const nextSeq = latest.seq + 1;

      const inserted = await client.query<RawLockEventRow>(
        `INSERT INTO vault.credential_lock_events
           (tenant_id, legal_entity_id, credential_id, seq, kind, hosts, operations, expires_at, base_seq, actor_id)
         VALUES ($1, $2, $3, $4, 'narrowed', $5::text[], $6::text[], $7, $8, $9)
         RETURNING
           credential_id,
           seq,
           kind,
           hosts,
           operations,
           expires_at,
           base_seq,
           actor_id,
           recorded_at`,
        [
          scope.tenantId,
          scope.legalEntityId,
          input.credentialId,
          nextSeq,
          hosts,
          operations,
          input.expiresAt,
          latest.seq,
          input.actorId.trim(),
        ],
      );

      const allEvents = [...existing, inserted.rows[0]!];
      return deriveLockState(input.credentialId, allEvents).lockState;
    },
    { serializeEntityWrites: true },
  );
}

/**
 * Records a pending `widen_requested` lock event without altering the active lock policy.
 * Must be explicitly confirmed by an authenticated human (`auth_runtime`) with exact CAS
 * on the returned `pendingWidenSeq`.
 */
export async function requestVaultCredentialWiden(
  pool: pg.Pool,
  scope: TenantScope,
  input: RequestVaultCredentialWidenInput,
): Promise<VaultLockState> {
  const hosts = normalizeHosts(input.hosts);
  const operations = normalizeOperations(input.operations);

  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const existing = await loadLockEventsForCredential(
        client,
        scope,
        input.credentialId,
      );
      if (existing.length === 0) {
        throw new Error(
          `VAULT_CREDENTIAL_NOT_FOUND: credential '${input.credentialId}' not found`,
        );
      }
      const latest = existing[existing.length - 1]!;
      const nextSeq = latest.seq + 1;

      const inserted = await client.query<RawLockEventRow>(
        `INSERT INTO vault.credential_lock_events
           (tenant_id, legal_entity_id, credential_id, seq, kind, hosts, operations, expires_at, base_seq, actor_id)
         VALUES ($1, $2, $3, $4, 'widen_requested', $5::text[], $6::text[], $7, $8, $9)
         RETURNING
           credential_id,
           seq,
           kind,
           hosts,
           operations,
           expires_at,
           base_seq,
           actor_id,
           recorded_at`,
        [
          scope.tenantId,
          scope.legalEntityId,
          input.credentialId,
          nextSeq,
          hosts,
          operations,
          input.expiresAt,
          latest.seq,
          input.actorId.trim(),
        ],
      );

      const allEvents = [...existing, inserted.rows[0]!];
      return deriveLockState(input.credentialId, allEvents).lockState;
    },
    { serializeEntityWrites: true },
  );
}

/**
 * Confirms a pending `widen_requested` event under `auth_runtime` with exact CAS on `baseSeq`.
 * When `hosts`, `operations`, or `expiresAt` are omitted, inherits them from the pending
 * `widen_requested` event at `baseSeq`. Any intervening `narrowed` or `revoked` event causes
 * the PG17 trigger to reject fail-closed.
 */
export async function confirmVaultCredentialWiden(
  authPool: pg.Pool,
  scope: TenantScope,
  input: ConfirmVaultCredentialWidenInput,
): Promise<VaultLockState> {
  await ensureVerifiedPoolRole(authPool, 'auth_runtime');

  return withTenantTx(
    authPool,
    scope,
    async (client) => {
      const existing = await loadLockEventsForCredential(
        client,
        scope,
        input.credentialId,
      );
      if (existing.length === 0) {
        throw new Error(
          `VAULT_CREDENTIAL_NOT_FOUND: credential '${input.credentialId}' not found`,
        );
      }

      const latest = existing[existing.length - 1]!;
      const pendingWidenRow = existing.find(
        (ev) => ev.seq === input.baseSeq && ev.kind === 'widen_requested',
      );

      if (
        (input.hosts === undefined || input.operations === undefined) &&
        !pendingWidenRow
      ) {
        if (latest.kind === 'revoked') {
          throw new Error(
            `VAULT_CREDENTIAL_REVOKED: credential '${input.credentialId}' is permanently revoked`,
          );
        }
        throw new Error(
          `VAULT_LOCK_STALE_WIDEN_CONFIRM: base_seq ${input.baseSeq} does not match a pending widen_requested event (latest seq=${latest.seq}, kind=${latest.kind})`,
        );
      }

      const hosts = normalizeHosts(input.hosts ?? pendingWidenRow!.hosts);
      const operations = normalizeOperations(
        input.operations ?? pendingWidenRow!.operations,
      );
      const expiresAt =
        input.expiresAt !== undefined
          ? input.expiresAt
          : (pendingWidenRow?.expires_at ?? null);

      if (input.allowedManifestHosts) {
        const manifestSet = new Set(normalizeHosts(input.allowedManifestHosts));
        for (const host of hosts) {
          if (!manifestSet.has(host)) {
            throw new Error(
              `VAULT_HOST_EXCEEDS_MANIFEST: host '${host}' is not permitted by provider manifest`,
            );
          }
        }
      }

      const nextSeq = input.baseSeq + 1;

      const inserted = await client.query<RawLockEventRow>(
        `INSERT INTO vault.credential_lock_events
           (tenant_id, legal_entity_id, credential_id, seq, kind, hosts, operations, expires_at, base_seq, actor_id)
         VALUES ($1, $2, $3, $4, 'widen_confirmed', $5::text[], $6::text[], $7, $8, $9)
         RETURNING
           credential_id,
           seq,
           kind,
           hosts,
           operations,
           expires_at,
           base_seq,
           actor_id,
           recorded_at`,
        [
          scope.tenantId,
          scope.legalEntityId,
          input.credentialId,
          nextSeq,
          hosts,
          operations,
          expiresAt,
          input.baseSeq,
          input.actorId.trim(),
        ],
      );

      const allEvents = [...existing, inserted.rows[0]!];
      return deriveLockState(input.credentialId, allEvents).lockState;
    },
    { serializeEntityWrites: true },
  );
}

/**
 * Permanently revokes a credential. The PG17 AFTER INSERT trigger atomically
 * purges all ciphertext rows in `vault.credential_secrets` for this credential
 * and blocks all subsequent lock transitions.
 */
export async function revokeVaultCredential(
  pool: pg.Pool,
  scope: TenantScope,
  input: RevokeVaultCredentialInput,
): Promise<VaultLockState> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const existing = await loadLockEventsForCredential(
        client,
        scope,
        input.credentialId,
      );
      if (existing.length === 0) {
        throw new Error(
          `VAULT_CREDENTIAL_NOT_FOUND: credential '${input.credentialId}' not found`,
        );
      }
      const latest = existing[existing.length - 1]!;
      const nextSeq = latest.seq + 1;

      const inserted = await client.query<RawLockEventRow>(
        `INSERT INTO vault.credential_lock_events
           (tenant_id, legal_entity_id, credential_id, seq, kind, hosts, operations, expires_at, base_seq, actor_id)
         VALUES ($1, $2, $3, $4, 'revoked', ARRAY[]::text[], ARRAY[]::text[], clock_timestamp(), $5, $6)
         RETURNING
           credential_id,
           seq,
           kind,
           hosts,
           operations,
           expires_at,
           base_seq,
           actor_id,
           recorded_at`,
        [
          scope.tenantId,
          scope.legalEntityId,
          input.credentialId,
          nextSeq,
          latest.seq,
          input.actorId.trim(),
        ],
      );

      const allEvents = [...existing, inserted.rows[0]!];
      return deriveLockState(input.credentialId, allEvents).lockState;
    },
    { serializeEntityWrites: true },
  );
}

/**
 * Worker-only ciphertext retrieval strictly gated on `vault_runtime` (non-superuser,
 * non-BYPASSRLS). Enforces FORCE RLS tenant/entity isolation and refuses revoked credentials.
 */
export async function readVaultSecretForWorker(
  vaultPool: pg.Pool,
  scope: TenantScope,
  credentialId: string,
  options?: { expectedLockSeq?: number },
): Promise<WorkerVaultSecretRecord | null> {
  await ensureVerifiedPoolRole(vaultPool, 'vault_runtime');

  return withTenantTx(vaultPool, scope, async (client) => {
    const credRes = await client.query<RawCredentialRow>(
      `SELECT
         tenant_id,
         legal_entity_id,
         id,
         provider,
         kind,
         label,
         created_by,
         recorded_at
       FROM vault.credentials
       WHERE tenant_id = $1
         AND legal_entity_id = $2
         AND id = $3
       LIMIT 1`,
      [scope.tenantId, scope.legalEntityId, credentialId],
    );

    const cred = credRes.rows[0];
    if (!cred) return null;

    const events = await loadLockEventsForCredential(client, scope, credentialId);
    const { lockState, pendingWidenPolicy } = deriveLockState(credentialId, events);

    if (lockState.revoked) {
      throw new Error(
        `VAULT_CREDENTIAL_REVOKED: credential '${credentialId}' is permanently revoked`,
      );
    }

    if (
      options?.expectedLockSeq !== undefined &&
      lockState.seq !== options.expectedLockSeq
    ) {
      throw new Error(
        `VAULT_LOCK_SEQ_MISMATCH: expected lock seq ${options.expectedLockSeq}, got ${lockState.seq} for credential '${credentialId}'`,
      );
    }

    const secretRes = await client.query<RawSecretRow>(
      `SELECT
         secret_version,
         ciphertext,
         iv,
         tag,
         wrapped_dek,
         kek_id
       FROM vault.credential_secrets
       WHERE tenant_id = $1
         AND legal_entity_id = $2
         AND credential_id = $3
       ORDER BY secret_version DESC
       LIMIT 1`,
      [scope.tenantId, scope.legalEntityId, credentialId],
    );

    const secretRow = secretRes.rows[0];
    if (!secretRow) {
      throw new Error(
        `VAULT_SECRET_MISSING: ciphertext missing for credential '${credentialId}'`,
      );
    }

    const summary: VaultCredentialSummary = {
      id: cred.id,
      tenantId: cred.tenant_id,
      legalEntityId: cred.legal_entity_id,
      provider: cred.provider,
      kind: cred.kind,
      label: cred.label,
      createdBy: cred.created_by,
      recordedAt: cred.recorded_at,
      lockState,
      pendingWidenPolicy,
    };

    return {
      credential: summary,
      lockState,
      secret: {
        secretVersion: secretRow.secret_version,
        ciphertext: secretRow.ciphertext,
        iv: secretRow.iv,
        tag: secretRow.tag,
        wrappedDek: secretRow.wrapped_dek,
        kekId: secretRow.kek_id,
        aad: {
          tenantId: cred.tenant_id,
          legalEntityId: cred.legal_entity_id,
          credentialId: cred.id,
          secretVersion: secretRow.secret_version,
          kind: cred.kind,
        },
      },
    };
  });
}

/**
 * Appends a credential access audit event (`intent` / `applied` / `denied`) strictly
 * under `vault_runtime`.
 */
export async function recordVaultAccessEvent(
  vaultPool: pg.Pool,
  scope: TenantScope,
  input: RecordVaultAccessEventInput,
): Promise<{ id: string; recordedAt: Date }> {
  await ensureVerifiedPoolRole(vaultPool, 'vault_runtime');

  const id = input.id ?? crypto.randomUUID();
  return withTenantTx(
    vaultPool,
    scope,
    async (client) => {
      const res = await client.query<{ id: string; recorded_at: Date }>(
        `INSERT INTO vault.credential_access_log
           (tenant_id, legal_entity_id, id, credential_id, run_id, lock_seq, phase, operation, host, reason_code)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         RETURNING id, recorded_at`,
        [
          scope.tenantId,
          scope.legalEntityId,
          id,
          input.credentialId,
          input.runId ?? null,
          input.lockSeq,
          input.phase,
          input.operation.trim(),
          input.host.trim().toLowerCase(),
          input.reasonCode,
        ],
      );
      const row = res.rows[0]!;
      return {
        id: row.id,
        recordedAt: row.recorded_at,
      };
    },
    { serializeEntityWrites: true },
  );
}

/**
 * Lists recent credential access audit events for `(scope.tenantId, scope.legalEntityId)`.
 */
export async function listVaultAccessEvents(
  pool: pg.Pool,
  scope: TenantScope,
  credentialId?: string,
  limit = 50,
): Promise<VaultAccessEventRecord[]> {
  return withTenantTx(pool, scope, async (client) => {
    const res = await client.query<{
      id: string;
      tenant_id: string;
      legal_entity_id: string;
      credential_id: string;
      run_id: string | null;
      lock_seq: number;
      phase: 'intent' | 'applied' | 'denied';
      operation: string;
      host: string;
      reason_code: string;
      recorded_at: Date;
    }>(
      `SELECT
         id,
         tenant_id,
         legal_entity_id,
         credential_id,
         run_id,
         lock_seq,
         phase,
         operation,
         host,
         reason_code,
         recorded_at
       FROM vault.credential_access_log
       WHERE tenant_id = $1
         AND legal_entity_id = $2
         AND ($3::uuid IS NULL OR credential_id = $3::uuid)
       ORDER BY recorded_at DESC
       LIMIT $4`,
      [scope.tenantId, scope.legalEntityId, credentialId ?? null, limit],
    );

    return res.rows.map((row) => ({
      id: row.id,
      tenantId: row.tenant_id,
      legalEntityId: row.legal_entity_id,
      credentialId: row.credential_id,
      runId: row.run_id,
      lockSeq: row.lock_seq,
      phase: row.phase,
      operation: row.operation,
      host: row.host,
      reasonCode: row.reason_code,
      recordedAt: row.recorded_at,
    }));
  });
}

/**
 * Cross-tenant discovery query strictly under `dispatcher_role` returning ONLY the
 * 4 permitted discovery columns `(tenant_id, legal_entity_id, id, provider)`.
 * Enables `SyncDispatcher` to schedule never-synced entities without touching secrets.
 */
export async function listVaultCredentialsForDispatcher(
  dispatcherPool: pg.Pool,
): Promise<DispatcherVaultCredential[]> {
  await ensureVerifiedPoolRole(dispatcherPool, 'dispatcher_role');

  const res = await dispatcherPool.query<{
    tenant_id: string;
    legal_entity_id: string;
    id: string;
    provider: string;
  }>(
    `SELECT tenant_id, legal_entity_id, id, provider
       FROM vault.credentials
      ORDER BY tenant_id ASC, legal_entity_id ASC, provider ASC, id ASC`,
  );

  return res.rows.map((row) => ({
    tenantId: row.tenant_id,
    legalEntityId: row.legal_entity_id,
    id: row.id,
    provider: row.provider,
  }));
}
