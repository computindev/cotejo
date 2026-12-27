import type pg from 'pg';
import type { TenantScope } from '@cotejo/db';
import {
  confirmVaultCredentialWiden,
  createVaultCredential,
  listVaultCredentials,
  narrowVaultCredentialLock,
  requestVaultCredentialWiden,
  revokeVaultCredential,
  type VaultCredentialSummary,
} from '@cotejo/db/vault';
import {
  VaultPortError,
  type VaultCredentialMetadata,
  type VaultServicePort,
} from './vault-routes.js';

export interface CreatePgVaultServicePortOptions {
  /**
   * Least-privilege `auth_runtime` pool (ZERO SELECT on `vault.credential_secrets`).
   */
  authPool: pg.Pool;
  /**
   * Asymmetric RSA-OAEP public key PEM used to wrap newly created DEKs.
   * The HTTP server NEVER holds the private key and NEVER reads ciphertext.
   */
  publicKeyPem: string;
  /**
   * Key-encryption-key identifier stamped alongside each wrapped DEK.
   */
  kekId?: string;
}

function normalizePem(rawPem: string): string {
  return rawPem.replace(/\\n/g, '\n').trim();
}

function toVaultCredentialMetadata(
  summary: VaultCredentialSummary,
): VaultCredentialMetadata {
  const recordedIso = summary.recordedAt.toISOString();
  return {
    id: summary.id,
    provider: summary.provider,
    label: summary.label,
    status: summary.lockState.revoked ? 'revoked' : 'active',
    createdBy: summary.createdBy,
    createdAt: recordedIso,
    updatedAt: recordedIso,
    lock: summary.lockState,
  };
}

async function loadCredentialOrThrow(
  authPool: pg.Pool,
  scope: TenantScope,
  credentialId: string,
): Promise<VaultCredentialSummary> {
  const all = await listVaultCredentials(authPool, scope);
  const found = all.find((item) => item.id === credentialId);
  if (!found) {
    throw new VaultPortError(
      'VAULT_CREDENTIAL_NOT_FOUND',
      `Vault credential '${credentialId}' not found in active scope`,
    );
  }
  return found;
}

/**
 * Live PostgreSQL 17 `VaultServicePort` adapter backed by `@cotejo/db/vault`
 * under the least-privilege `auth_runtime` role (asymmetric public-key envelope
 * wrapping only; zero ciphertext reads).
 */
export function createPgVaultServicePort(
  options: CreatePgVaultServicePortOptions,
): VaultServicePort {
  const publicKeyPem = normalizePem(options.publicKeyPem);
  if (!publicKeyPem) {
    throw new Error('VAULT_PUBLIC_KEY_PEM must be non-empty when configuring PG vault');
  }
  const kekId = (options.kekId ?? 'kek-v1').trim() || 'kek-v1';
  const { authPool } = options;

  return {
    async listCredentials(scope) {
      const summaries = await listVaultCredentials(authPool, scope);
      return summaries.map(toVaultCredentialMetadata);
    },

    async createCredential(scope, input) {
      const plaintext =
        typeof input.secretPayload === 'string'
          ? input.secretPayload
          : JSON.stringify(input.secretPayload);
      const kind =
        typeof input.secretPayload === 'string'
          ? 'opaque_secret'
          : 'json_credentials';

      const created = await createVaultCredential(authPool, scope, {
        provider: input.provider,
        kind,
        label: input.label,
        createdBy: input.actorId,
        plaintext,
        publicKeyPem,
        kekId,
        hosts: input.policy.hosts,
        operations: input.policy.operations,
        expiresAt: input.policy.expiresAt ? new Date(input.policy.expiresAt) : null,
      });

      return toVaultCredentialMetadata(created);
    },

    async narrowCredential(scope, input) {
      await narrowVaultCredentialLock(authPool, scope, {
        credentialId: input.credentialId,
        hosts: input.policy.hosts,
        operations: input.policy.operations,
        expiresAt: input.policy.expiresAt ? new Date(input.policy.expiresAt) : null,
        actorId: input.actorId,
      });

      const updated = await loadCredentialOrThrow(authPool, scope, input.credentialId);
      return toVaultCredentialMetadata(updated);
    },

    async requestWiden(scope, input) {
      await requestVaultCredentialWiden(authPool, scope, {
        credentialId: input.credentialId,
        hosts: input.proposedPolicy.hosts,
        operations: input.proposedPolicy.operations,
        expiresAt: input.proposedPolicy.expiresAt
          ? new Date(input.proposedPolicy.expiresAt)
          : null,
        actorId: input.actorId,
      });

      const updated = await loadCredentialOrThrow(authPool, scope, input.credentialId);
      return toVaultCredentialMetadata(updated);
    },

    async confirmWiden(scope, input) {
      const current = await loadCredentialOrThrow(authPool, scope, input.credentialId);
      if (current.lockState.revoked) {
        throw new VaultPortError(
          'VAULT_CREDENTIAL_REVOKED',
          `Credential '${input.credentialId}' is permanently revoked`,
        );
      }
      if (
        !current.pendingWidenPolicy ||
        current.lockState.pendingWidenSeq !== input.baseSeq
      ) {
        throw new VaultPortError(
          'VAULT_STALE_WIDEN_CAS',
          `Stale widen CAS: expected pendingWidenSeq=${current.lockState.pendingWidenSeq ?? 'none'}, received baseSeq=${input.baseSeq}`,
        );
      }

      await confirmVaultCredentialWiden(authPool, scope, {
        credentialId: input.credentialId,
        baseSeq: input.baseSeq,
        hosts: current.pendingWidenPolicy.hosts,
        operations: current.pendingWidenPolicy.operations,
        expiresAt: current.pendingWidenPolicy.expiresAt
          ? new Date(current.pendingWidenPolicy.expiresAt)
          : null,
        actorId: input.actorId,
      });

      const updated = await loadCredentialOrThrow(authPool, scope, input.credentialId);
      return toVaultCredentialMetadata(updated);
    },

    async revokeCredential(scope, input) {
      await revokeVaultCredential(authPool, scope, {
        credentialId: input.credentialId,
        actorId: input.actorId,
      });

      const updated = await loadCredentialOrThrow(authPool, scope, input.credentialId);
      return toVaultCredentialMetadata(updated);
    },
  };
}
