import type { Hono, MiddlewareHandler } from 'hono';
import { z } from 'zod';
import {
  VaultLockPolicySchema,
  VaultLockStateSchema,
  type VaultLockPolicy,
  type VaultLockState,
} from '@cotejo/core';
import type { TenantScope } from '@cotejo/db';

export const VAULT_MANAGE_ROLES = ['owner', 'admin', 'cfo'] as const;
export const VAULT_NARROW_ROLES = [
  'owner',
  'admin',
  'cfo',
  'controller',
] as const;
export const VAULT_WIDEN_CONFIRM_ROLES = ['owner', 'admin'] as const;

export const VaultCredentialStatusSchema = z.enum(['active', 'revoked']);
export type VaultCredentialStatus = z.infer<typeof VaultCredentialStatusSchema>;

/**
 * Strictly metadata-only projection of a vaulted credential.
 * Structurally excludes ciphertext, wrapped DEKs, IVs, auth tags, and plaintext secrets.
 */
export const VaultCredentialMetadataSchema = z.object({
  id: z.string().uuid(),
  provider: z.string().min(1).max(64),
  label: z.string().min(1).max(160),
  status: VaultCredentialStatusSchema,
  createdBy: z.string().min(1).max(200),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
  lock: VaultLockStateSchema,
});
export type VaultCredentialMetadata = z.infer<typeof VaultCredentialMetadataSchema>;

export type VaultPortErrorCode =
  | 'VAULT_CREDENTIAL_NOT_FOUND'
  | 'VAULT_STALE_WIDEN_CAS'
  | 'VAULT_CREDENTIAL_REVOKED'
  | 'VAULT_INVALID_NARROW_POLICY'
  | 'VAULT_HOST_EXCEEDS_MANIFEST'
  | 'VAULT_NO_PENDING_WIDEN'
  | 'VAULT_CONFLICT'
  | 'VAULT_INVALID_INPUT';

export class VaultPortError extends Error {
  readonly code: VaultPortErrorCode;
  readonly httpStatus: 400 | 404 | 409;

  constructor(code: VaultPortErrorCode, message: string) {
    super(message);
    this.name = 'VaultPortError';
    this.code = code;
    this.httpStatus = mapVaultErrorCodeToStatus(code);
  }
}

function mapVaultErrorCodeToStatus(code: VaultPortErrorCode): 400 | 404 | 409 {
  switch (code) {
    case 'VAULT_CREDENTIAL_NOT_FOUND':
      return 404;
    case 'VAULT_INVALID_NARROW_POLICY':
    case 'VAULT_HOST_EXCEEDS_MANIFEST':
    case 'VAULT_INVALID_INPUT':
      return 400;
    case 'VAULT_STALE_WIDEN_CAS':
    case 'VAULT_CREDENTIAL_REVOKED':
    case 'VAULT_NO_PENDING_WIDEN':
    case 'VAULT_CONFLICT':
      return 409;
  }
}

export interface CreateVaultCredentialInput {
  provider: string;
  label: string;
  /**
   * Plaintext credential payload accepted over TLS for public-key RSA-OAEP + AES-256-GCM
   * envelope wrapping. Supports large PEM/.p12 payloads without a 512-char cap.
   * The HTTP server NEVER decrypts or returns this payload.
   */
  secretPayload: string | Record<string, string>;
  policy: VaultLockPolicy;
  actorId: string;
}

export interface NarrowVaultCredentialInput {
  credentialId: string;
  policy: VaultLockPolicy;
  actorId: string;
  reason?: string;
}

export interface RequestVaultWidenInput {
  credentialId: string;
  proposedPolicy: VaultLockPolicy;
  actorId: string;
  reason: string;
}

export interface ConfirmVaultWidenInput {
  credentialId: string;
  baseSeq: number;
  actorId: string;
  reason?: string;
}

export interface RevokeVaultCredentialInput {
  credentialId: string;
  actorId: string;
  reason: string;
}

/**
 * Decoupled port implemented by `@cotejo/db/vault` (`vault-repo.ts`) and injected
 * into `createCotejoApp({ vault })`.
 *
 * All returned values are metadata + `VaultLockState` only — never ciphertext!
 */
export interface VaultServicePort {
  listCredentials(scope: TenantScope): Promise<VaultCredentialMetadata[]>;
  createCredential(
    scope: TenantScope,
    input: CreateVaultCredentialInput,
  ): Promise<VaultCredentialMetadata>;
  narrowCredential(
    scope: TenantScope,
    input: NarrowVaultCredentialInput,
  ): Promise<VaultCredentialMetadata>;
  requestWiden(
    scope: TenantScope,
    input: RequestVaultWidenInput,
  ): Promise<VaultCredentialMetadata>;
  confirmWiden(
    scope: TenantScope,
    input: ConfirmVaultWidenInput,
  ): Promise<VaultCredentialMetadata>;
  revokeCredential(
    scope: TenantScope,
    input: RevokeVaultCredentialInput,
  ): Promise<VaultCredentialMetadata>;
}

const UuidParamSchema = z.string().uuid();

const CreateVaultCredentialBodySchema = z.object({
  provider: z
    .string()
    .trim()
    .min(2)
    .max(64)
    .regex(/^[a-z0-9_.-]+$/),
  label: z.string().trim().min(2).max(160),
  secretPayload: z.union([
    z.string().min(1).max(262_144),
    z
      .record(z.string().min(1).max(128), z.string().min(1).max(262_144))
      .refine((obj) => Object.keys(obj).length > 0, {
        message: 'secretPayload object must contain at least one key',
      }),
  ]),
  policy: VaultLockPolicySchema,
});

const NarrowVaultCredentialBodySchema = z.object({
  policy: VaultLockPolicySchema,
  reason: z.string().trim().min(3).max(500).optional(),
});

const RequestVaultWidenBodySchema = z.object({
  proposedPolicy: VaultLockPolicySchema,
  reason: z.string().trim().min(3).max(500),
});

const ConfirmVaultWidenBodySchema = z.object({
  baseSeq: z.number().int().positive(),
  reason: z.string().trim().min(3).max(500).optional(),
});

const RevokeVaultCredentialBodySchema = z.object({
  reason: z.string().trim().min(3).max(500).default('Revoked by authorized human'),
});

/**
 * Strips any unexpected fields (defense-in-depth guarantee that ciphertext or
 * secret fields can NEVER be serialized over HTTP).
 */
function sanitizeCredentialMetadata(
  item: VaultCredentialMetadata,
): VaultCredentialMetadata {
  return VaultCredentialMetadataSchema.parse({
    id: item.id,
    provider: item.provider,
    label: item.label,
    status: item.status,
    createdBy: item.createdBy,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
    lock: {
      credentialId: item.lock.credentialId,
      seq: item.lock.seq,
      lastEventKind: item.lock.lastEventKind,
      policy: {
        hosts: [...item.lock.policy.hosts],
        operations: [...item.lock.policy.operations],
        expiresAt: item.lock.policy.expiresAt,
      },
      revoked: item.lock.revoked,
      ...(item.lock.pendingWidenSeq !== undefined
        ? { pendingWidenSeq: item.lock.pendingWidenSeq }
        : {}),
    } satisfies VaultLockState,
  });
}

export function classifyVaultError(err: unknown): {
  status: 400 | 404 | 409;
  error: VaultPortErrorCode;
  detail: string;
} {
  if (err instanceof VaultPortError) {
    return { status: err.httpStatus, error: err.code, detail: err.message };
  }

  const msg = err instanceof Error ? err.message : String(err);
  const errorPatterns: Array<[string, VaultPortErrorCode]> = [
    ['VAULT_STALE_WIDEN_CAS', 'VAULT_STALE_WIDEN_CAS'],
    ['VAULT_LOCK_STALE_WIDEN_CONFIRM', 'VAULT_STALE_WIDEN_CAS'],
    ['VAULT_LOCK_STALE_BASE_SEQ', 'VAULT_STALE_WIDEN_CAS'],
    ['VAULT_CREDENTIAL_NOT_FOUND', 'VAULT_CREDENTIAL_NOT_FOUND'],
    ['VAULT_CREDENTIAL_REVOKED', 'VAULT_CREDENTIAL_REVOKED'],
    ['VAULT_INVALID_NARROW_POLICY', 'VAULT_INVALID_NARROW_POLICY'],
    ['VAULT_LOCK_NARROW_VIOLATION', 'VAULT_INVALID_NARROW_POLICY'],
    ['VAULT_HOST_EXCEEDS_MANIFEST', 'VAULT_HOST_EXCEEDS_MANIFEST'],
    ['VAULT_NO_PENDING_WIDEN', 'VAULT_NO_PENDING_WIDEN'],
    ['VAULT_LOCK_SEQ_MISMATCH', 'VAULT_CONFLICT'],
    ['VAULT_CONFLICT', 'VAULT_CONFLICT'],
    ['VAULT_INVALID_INPUT', 'VAULT_INVALID_INPUT'],
  ];

  for (const [pattern, code] of errorPatterns) {
    if (msg.includes(pattern)) {
      return {
        status: mapVaultErrorCodeToStatus(code),
        error: code,
        detail: msg,
      };
    }
  }

  return {
    status: 400,
    error: 'VAULT_INVALID_INPUT',
    detail: msg,
  };
}

export interface VaultRouteSession {
  actorId: string;
  role?: string;
  scope: TenantScope;
}

export function registerVaultRoutes<TSession extends VaultRouteSession>(
  app: Hono<{ Variables: { session: TSession } }>,
  options: {
    vault?: VaultServicePort;
    requireRoles: (
      allowedRoles: readonly string[],
    ) => MiddlewareHandler<{ Variables: { session: TSession } }>;
  },
): void {
  const { vault, requireRoles } = options;

  app.get('/api/vault/credentials', async (c) => {
    if (!vault) {
      return c.json({ error: 'VAULT_NOT_CONFIGURED' }, 503);
    }

    const session = c.get('session');
    const items = await vault.listCredentials(session.scope);
    const sanitized = items.map(sanitizeCredentialMetadata);
    return c.json({ count: sanitized.length, credentials: sanitized });
  });

  app.post(
    '/api/vault/credentials',
    requireRoles(VAULT_MANAGE_ROLES),
    async (c) => {
      if (!vault) {
        return c.json({ error: 'VAULT_NOT_CONFIGURED' }, 503);
      }

      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch {
        return c.json({ error: 'INVALID_JSON' }, 400);
      }

      const body = CreateVaultCredentialBodySchema.safeParse(rawBody);
      if (!body.success) {
        return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);
      }

      const session = c.get('session');
      try {
        const created = await vault.createCredential(session.scope, {
          provider: body.data.provider,
          label: body.data.label,
          secretPayload: body.data.secretPayload,
          policy: body.data.policy,
          actorId: session.actorId,
        });
        return c.json(sanitizeCredentialMetadata(created), 201);
      } catch (err) {
        const mapped = classifyVaultError(err);
        return c.json({ error: mapped.error, detail: mapped.detail }, mapped.status);
      }
    },
  );

  app.post(
    '/api/vault/credentials/:id/narrow',
    requireRoles(VAULT_NARROW_ROLES),
    async (c) => {
      if (!vault) {
        return c.json({ error: 'VAULT_NOT_CONFIGURED' }, 503);
      }

      const parsedId = UuidParamSchema.safeParse(c.req.param('id'));
      if (!parsedId.success) {
        return c.json({ error: 'INVALID_CREDENTIAL_ID' }, 400);
      }

      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch {
        return c.json({ error: 'INVALID_JSON' }, 400);
      }

      const body = NarrowVaultCredentialBodySchema.safeParse(rawBody);
      if (!body.success) {
        return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);
      }

      const session = c.get('session');
      try {
        const updated = await vault.narrowCredential(session.scope, {
          credentialId: parsedId.data,
          policy: body.data.policy,
          actorId: session.actorId,
          ...(body.data.reason ? { reason: body.data.reason } : {}),
        });
        return c.json(sanitizeCredentialMetadata(updated), 200);
      } catch (err) {
        const mapped = classifyVaultError(err);
        return c.json({ error: mapped.error, detail: mapped.detail }, mapped.status);
      }
    },
  );

  app.post(
    '/api/vault/credentials/:id/widen-request',
    requireRoles(VAULT_MANAGE_ROLES),
    async (c) => {
      if (!vault) {
        return c.json({ error: 'VAULT_NOT_CONFIGURED' }, 503);
      }

      const parsedId = UuidParamSchema.safeParse(c.req.param('id'));
      if (!parsedId.success) {
        return c.json({ error: 'INVALID_CREDENTIAL_ID' }, 400);
      }

      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch {
        return c.json({ error: 'INVALID_JSON' }, 400);
      }

      const body = RequestVaultWidenBodySchema.safeParse(rawBody);
      if (!body.success) {
        return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);
      }

      const session = c.get('session');
      try {
        const updated = await vault.requestWiden(session.scope, {
          credentialId: parsedId.data,
          proposedPolicy: body.data.proposedPolicy,
          actorId: session.actorId,
          reason: body.data.reason,
        });
        return c.json(sanitizeCredentialMetadata(updated), 200);
      } catch (err) {
        const mapped = classifyVaultError(err);
        return c.json({ error: mapped.error, detail: mapped.detail }, mapped.status);
      }
    },
  );

  app.post(
    '/api/vault/credentials/:id/widen-confirm',
    requireRoles(VAULT_WIDEN_CONFIRM_ROLES),
    async (c) => {
      if (!vault) {
        return c.json({ error: 'VAULT_NOT_CONFIGURED' }, 503);
      }

      const parsedId = UuidParamSchema.safeParse(c.req.param('id'));
      if (!parsedId.success) {
        return c.json({ error: 'INVALID_CREDENTIAL_ID' }, 400);
      }

      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch {
        return c.json({ error: 'INVALID_JSON' }, 400);
      }

      const body = ConfirmVaultWidenBodySchema.safeParse(rawBody);
      if (!body.success) {
        return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);
      }

      const session = c.get('session');
      try {
        const updated = await vault.confirmWiden(session.scope, {
          credentialId: parsedId.data,
          baseSeq: body.data.baseSeq,
          actorId: session.actorId,
          ...(body.data.reason ? { reason: body.data.reason } : {}),
        });
        return c.json(sanitizeCredentialMetadata(updated), 200);
      } catch (err) {
        const mapped = classifyVaultError(err);
        return c.json({ error: mapped.error, detail: mapped.detail }, mapped.status);
      }
    },
  );

  app.post(
    '/api/vault/credentials/:id/revoke',
    requireRoles(VAULT_MANAGE_ROLES),
    async (c) => {
      if (!vault) {
        return c.json({ error: 'VAULT_NOT_CONFIGURED' }, 503);
      }

      const parsedId = UuidParamSchema.safeParse(c.req.param('id'));
      if (!parsedId.success) {
        return c.json({ error: 'INVALID_CREDENTIAL_ID' }, 400);
      }

      let rawBody: unknown = {};
      const rawText = await c.req.text();
      if (rawText.trim().length > 0) {
        try {
          rawBody = JSON.parse(rawText);
        } catch {
          return c.json({ error: 'INVALID_JSON' }, 400);
        }
      }

      const body = RevokeVaultCredentialBodySchema.safeParse(rawBody);
      if (!body.success) {
        return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);
      }

      const session = c.get('session');
      try {
        const updated = await vault.revokeCredential(session.scope, {
          credentialId: parsedId.data,
          actorId: session.actorId,
          reason: body.data.reason,
        });
        return c.json(sanitizeCredentialMetadata(updated), 200);
      } catch (err) {
        const mapped = classifyVaultError(err);
        return c.json({ error: mapped.error, detail: mapped.detail }, mapped.status);
      }
    },
  );
}
