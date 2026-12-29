import crypto from 'node:crypto';
import type pg from 'pg';
import type { TenantScope } from './client.js';

export const MCP_ALLOWED_SCOPES = ['mcp:read', 'mcp:draft'] as const;
export type McpApiKeyScope = (typeof MCP_ALLOWED_SCOPES)[number];

export const MEMBERSHIP_ROLES = [
  'owner',
  'admin',
  'cfo',
  'controller',
  'analyst',
  'document_contributor',
  'viewer',
] as const;
export type MembershipRole = (typeof MEMBERSHIP_ROLES)[number];

export const MCP_API_KEY_PREFIX = 'ctk_';

export interface UserMembership {
  id: string;
  userId: string;
  tenantId: string;
  tenantName: string;
  legalEntityId: string;
  legalName: string;
  rut: string | null;
  role: MembershipRole;
  createdAt: Date;
}

export interface UpsertTenantMembershipInput {
  id?: string;
  userId: string;
  tenantId: string;
  legalEntityId: string;
  role: MembershipRole;
}

export interface McpApiKeySummary {
  id: string;
  keyPrefix: string;
  label: string;
  tenantId: string;
  legalEntityId: string;
  createdByUserId: string;
  scopes: McpApiKeyScope[];
  expiresAt: Date | null;
  revokedAt: Date | null;
  createdAt: Date;
}

export interface CreatedMcpApiKey extends McpApiKeySummary {
  rawKey: string;
}

export interface VerifiedMcpApiKey {
  keyId: string;
  keyPrefix: string;
  label: string;
  tenantId: string;
  legalEntityId: string;
  createdByUserId: string;
  scopes: McpApiKeyScope[];
  expiresAt: Date | null;
}

export interface CreateMcpApiKeyInput {
  id?: string;
  tenantId: string;
  legalEntityId: string;
  createdByUserId: string;
  label: string;
  scopes?: readonly McpApiKeyScope[];
  expiresAt?: Date | null;
  rawKeyOverride?: string;
}

export interface UpsertDeterministicMcpApiKeyInput {
  id: string;
  rawKey: string;
  label: string;
  tenantId: string;
  legalEntityId: string;
  createdByUserId: string;
  scopes?: readonly McpApiKeyScope[];
  expiresAt?: Date | null;
}

interface RawMembershipRow {
  id: string;
  user_id: string;
  tenant_id: string;
  tenant_name: string;
  legal_entity_id: string;
  legal_name: string;
  rut: string | null;
  role: MembershipRole;
  created_at: Date;
}

interface RawApiKeyRow {
  id: string;
  key_prefix: string;
  label: string;
  tenant_id: string;
  legal_entity_id: string;
  created_by_user_id: string;
  scopes: string[];
  expires_at: Date | null;
  revoked_at: Date | null;
  created_at: Date;
}

const ALLOWED_SCOPE_SET = new Set<string>(MCP_ALLOWED_SCOPES);

function validateScopes(scopes?: readonly string[]): McpApiKeyScope[] {
  const input = scopes && scopes.length > 0 ? scopes : MCP_ALLOWED_SCOPES;
  const deduped: McpApiKeyScope[] = [];
  for (const scope of input) {
    if (!ALLOWED_SCOPE_SET.has(scope)) {
      throw new Error(
        `INVALID_MCP_API_KEY_SCOPE: '${scope}' is forbidden; MCP keys are strictly read-only + draft-proposal (${MCP_ALLOWED_SCOPES.join(', ')})`,
      );
    }
    const typed = scope as McpApiKeyScope;
    if (!deduped.includes(typed)) {
      deduped.push(typed);
    }
  }
  if (deduped.length === 0) {
    throw new Error('INVALID_MCP_API_KEY_SCOPE: at least one scope is required');
  }
  return deduped;
}

function mapMembershipRow(row: RawMembershipRow): UserMembership {
  return {
    id: row.id,
    userId: row.user_id,
    tenantId: row.tenant_id,
    tenantName: row.tenant_name,
    legalEntityId: row.legal_entity_id,
    legalName: row.legal_name,
    rut: row.rut,
    role: row.role,
    createdAt: row.created_at,
  };
}

function mapApiKeyRow(row: RawApiKeyRow): McpApiKeySummary {
  return {
    id: row.id,
    keyPrefix: row.key_prefix,
    label: row.label,
    tenantId: row.tenant_id,
    legalEntityId: row.legal_entity_id,
    createdByUserId: row.created_by_user_id,
    scopes: validateScopes(row.scopes),
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
  };
}

export function hashMcpApiKey(rawKey: string): string {
  return crypto.createHash('sha256').update(rawKey, 'utf8').digest('hex');
}

export function extractMcpApiKeyPrefix(rawKey: string): string {
  return rawKey.slice(0, Math.min(rawKey.length, 16));
}

export function generateMcpApiKey(): {
  rawKey: string;
  keyHash: string;
  keyPrefix: string;
} {
  const rawKey = `${MCP_API_KEY_PREFIX}${crypto.randomBytes(24).toString('hex')}`;
  return {
    rawKey,
    keyHash: hashMcpApiKey(rawKey),
    keyPrefix: extractMcpApiKeyPrefix(rawKey),
  };
}

/**
 * Lists all tenant/legal_entity memberships for a Better-auth user, enriched
 * with tenant name, legal entity name, and primary Chilean RUT (`CL_RUT`).
 * Ordered deterministically (`created_at ASC, tenant_id ASC, legal_entity_id ASC`)
 * so the user's primary seeded entity is selected first by default.
 */
export async function listUserMemberships(
  authPool: pg.Pool,
  userId: string,
): Promise<UserMembership[]> {
  const res = await authPool.query<RawMembershipRow>(
    `SELECT
       tm.id,
       tm.user_id,
       tm.tenant_id,
       t.name AS tenant_name,
       tm.legal_entity_id,
       le.legal_name,
       rut.value AS rut,
       tm.role,
       tm.created_at
     FROM tenant_memberships tm
     JOIN tenants t ON t.id = tm.tenant_id
     JOIN legal_entities le
       ON le.tenant_id = tm.tenant_id
      AND le.id = tm.legal_entity_id
     LEFT JOIN LATERAL (
       SELECT ti.value
         FROM tax_identifiers ti
        WHERE ti.tenant_id = tm.tenant_id
          AND ti.legal_entity_id = tm.legal_entity_id
          AND ti.scheme = 'CL_RUT'
        ORDER BY ti.recorded_at DESC
        LIMIT 1
     ) rut ON true
     WHERE tm.user_id = $1
     ORDER BY tm.created_at ASC, tm.tenant_id ASC, tm.legal_entity_id ASC`,
    [userId],
  );

  return res.rows.map(mapMembershipRow);
}

/**
 * Verifies that `userId` holds an explicit membership in `(scope.tenantId, scope.legalEntityId)`.
 * Returns the enriched membership or `null` if unauthorized.
 */
export async function verifyUserMembership(
  authPool: pg.Pool,
  userId: string,
  scope: TenantScope,
): Promise<UserMembership | null> {
  const res = await authPool.query<RawMembershipRow>(
    `SELECT
       tm.id,
       tm.user_id,
       tm.tenant_id,
       t.name AS tenant_name,
       tm.legal_entity_id,
       le.legal_name,
       rut.value AS rut,
       tm.role,
       tm.created_at
     FROM tenant_memberships tm
     JOIN tenants t ON t.id = tm.tenant_id
     JOIN legal_entities le
       ON le.tenant_id = tm.tenant_id
      AND le.id = tm.legal_entity_id
     LEFT JOIN LATERAL (
       SELECT ti.value
         FROM tax_identifiers ti
        WHERE ti.tenant_id = tm.tenant_id
          AND ti.legal_entity_id = tm.legal_entity_id
          AND ti.scheme = 'CL_RUT'
        ORDER BY ti.recorded_at DESC
        LIMIT 1
     ) rut ON true
     WHERE tm.user_id = $1
       AND tm.tenant_id = $2
       AND tm.legal_entity_id = $3
     LIMIT 1`,
    [userId, scope.tenantId, scope.legalEntityId],
  );

  const row = res.rows[0];
  return row ? mapMembershipRow(row) : null;
}

/**
 * Idempotently grants or updates a user's membership for a (tenant, legal_entity).
 */
export async function upsertTenantMembership(
  authPool: pg.Pool,
  input: UpsertTenantMembershipInput,
): Promise<{ id: string; created: boolean }> {
  const id = input.id ?? crypto.randomUUID();
  const res = await authPool.query<{ id: string; created: boolean }>(
    `INSERT INTO tenant_memberships (id, user_id, tenant_id, legal_entity_id, role)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (user_id, tenant_id, legal_entity_id)
     DO UPDATE SET role = EXCLUDED.role
     RETURNING id, (xmax = 0) AS created`,
    [id, input.userId, input.tenantId, input.legalEntityId, input.role],
  );
  return res.rows[0]!;
}

/**
 * Removes a user's membership for a single `(tenantId, legalEntityId)` in `auth_runtime`.
 * Does NOT touch any other entity's memberships or the entity's immutable audit ledger.
 */
export async function deleteTenantMembership(
  authPool: pg.Pool,
  userId: string,
  scope: TenantScope,
): Promise<{ removed: boolean }> {
  const res = await authPool.query<{ id: string }>(
    `DELETE FROM tenant_memberships
      WHERE user_id = $1
        AND tenant_id = $2
        AND legal_entity_id = $3
      RETURNING id`,
    [userId, scope.tenantId, scope.legalEntityId],
  );
  return { removed: (res.rowCount ?? 0) > 0 };
}

/**
 * Creates a new SHA-256 hashed scoped `/mcp` API key (`ctk_...`).
 * The plaintext `rawKey` is returned ONCE and never persisted.
 */
export async function createMcpApiKey(
  authPool: pg.Pool,
  input: CreateMcpApiKeyInput,
): Promise<CreatedMcpApiKey> {
  const scopes = validateScopes(input.scopes);
  const id = input.id ?? crypto.randomUUID();

  let rawKey: string;
  let keyHash: string;
  let keyPrefix: string;

  if (input.rawKeyOverride !== undefined) {
    if (!input.rawKeyOverride.startsWith(MCP_API_KEY_PREFIX)) {
      throw new Error(
        `INVALID_MCP_API_KEY_PREFIX: API keys must start with '${MCP_API_KEY_PREFIX}'`,
      );
    }
    rawKey = input.rawKeyOverride;
    keyHash = hashMcpApiKey(rawKey);
    keyPrefix = extractMcpApiKeyPrefix(rawKey);
  } else {
    const generated = generateMcpApiKey();
    rawKey = generated.rawKey;
    keyHash = generated.keyHash;
    keyPrefix = generated.keyPrefix;
  }

  const res = await authPool.query<RawApiKeyRow>(
    `INSERT INTO mcp_api_keys
       (id, key_hash, key_prefix, label, tenant_id, legal_entity_id, created_by_user_id, scopes, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text[], $9)
     RETURNING
       id,
       key_prefix,
       label,
       tenant_id,
       legal_entity_id,
       created_by_user_id,
       scopes,
       expires_at,
       revoked_at,
       created_at`,
    [
      id,
      keyHash,
      keyPrefix,
      input.label.trim(),
      input.tenantId,
      input.legalEntityId,
      input.createdByUserId,
      scopes,
      input.expiresAt ?? null,
    ],
  );

  return {
    ...mapApiKeyRow(res.rows[0]!),
    rawKey,
  };
}

/**
 * Idempotently seeds a deterministic `/mcp` API key (hashed with SHA-256).
 * Safe to invoke repeatedly in local development seeding scripts.
 */
export async function upsertDeterministicMcpApiKey(
  authPool: pg.Pool,
  input: UpsertDeterministicMcpApiKeyInput,
): Promise<{ id: string; created: boolean }> {
  if (!input.rawKey.startsWith(MCP_API_KEY_PREFIX)) {
    throw new Error(
      `INVALID_MCP_API_KEY_PREFIX: API keys must start with '${MCP_API_KEY_PREFIX}'`,
    );
  }
  const scopes = validateScopes(input.scopes);
  const keyHash = hashMcpApiKey(input.rawKey);
  const keyPrefix = extractMcpApiKeyPrefix(input.rawKey);

  const inserted = await authPool.query<{ id: string }>(
    `INSERT INTO mcp_api_keys
       (id, key_hash, key_prefix, label, tenant_id, legal_entity_id, created_by_user_id, scopes, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text[], $9)
     ON CONFLICT (key_hash) DO NOTHING
     RETURNING id`,
    [
      input.id,
      keyHash,
      keyPrefix,
      input.label.trim(),
      input.tenantId,
      input.legalEntityId,
      input.createdByUserId,
      scopes,
      input.expiresAt ?? null,
    ],
  );

  if (inserted.rows[0]) {
    return { id: inserted.rows[0].id, created: true };
  }

  const existing = await authPool.query<{ id: string }>(
    `SELECT id FROM mcp_api_keys WHERE key_hash = $1 LIMIT 1`,
    [keyHash],
  );
  return { id: existing.rows[0]?.id ?? input.id, created: false };
}

/**
 * Lists `/mcp` API keys scoped to `(scope.tenantId, scope.legalEntityId)`.
 * Never exposes `key_hash`.
 */
export async function listMcpApiKeys(
  authPool: pg.Pool,
  scope: TenantScope,
): Promise<McpApiKeySummary[]> {
  const res = await authPool.query<RawApiKeyRow>(
    `SELECT
       id,
       key_prefix,
       label,
       tenant_id,
       legal_entity_id,
       created_by_user_id,
       scopes,
       expires_at,
       revoked_at,
       created_at
     FROM mcp_api_keys
     WHERE tenant_id = $1
       AND legal_entity_id = $2
     ORDER BY created_at DESC`,
    [scope.tenantId, scope.legalEntityId],
  );

  return res.rows.map(mapApiKeyRow);
}

/**
 * Revokes an `/mcp` API key belonging strictly to `(scope.tenantId, scope.legalEntityId)`.
 */
export async function revokeMcpApiKey(
  authPool: pg.Pool,
  scope: TenantScope,
  keyId: string,
): Promise<McpApiKeySummary | null> {
  const res = await authPool.query<RawApiKeyRow>(
    `UPDATE mcp_api_keys
        SET revoked_at = COALESCE(revoked_at, clock_timestamp())
      WHERE id = $1
        AND tenant_id = $2
        AND legal_entity_id = $3
      RETURNING
        id,
        key_prefix,
        label,
        tenant_id,
        legal_entity_id,
        created_by_user_id,
        scopes,
        expires_at,
        revoked_at,
        created_at`,
    [keyId, scope.tenantId, scope.legalEntityId],
  );

  const row = res.rows[0];
  return row ? mapApiKeyRow(row) : null;
}

/**
 * Revokes all active `/mcp` API keys created by `userId` for a single
 * `(scope.tenantId, scope.legalEntityId)` without affecting any other entity.
 */
export async function revokeUserMcpApiKeysForScope(
  authPool: pg.Pool,
  scope: TenantScope,
  userId: string,
): Promise<{ revokedCount: number }> {
  const res = await authPool.query<{ id: string }>(
    `UPDATE mcp_api_keys
        SET revoked_at = COALESCE(revoked_at, clock_timestamp())
      WHERE tenant_id = $1
        AND legal_entity_id = $2
        AND created_by_user_id = $3
        AND revoked_at IS NULL
      RETURNING id`,
    [scope.tenantId, scope.legalEntityId, userId],
  );
  return { revokedCount: res.rowCount ?? 0 };
}

/**
 * Verifies a plaintext `ctk_...` MCP API key by SHA-256 hash lookup,
 * enforcing non-revoked, non-expired, and read-only/draft scope invariants.
 */
export async function verifyMcpApiKey(
  authPool: pg.Pool,
  rawKey: string,
): Promise<VerifiedMcpApiKey | null> {
  const trimmed = rawKey.trim();
  if (!trimmed.startsWith(MCP_API_KEY_PREFIX) || trimmed.length < 16) {
    return null;
  }

  const keyHash = hashMcpApiKey(trimmed);
  const res = await authPool.query<{
    id: string;
    key_prefix: string;
    label: string;
    tenant_id: string;
    legal_entity_id: string;
    created_by_user_id: string;
    scopes: string[];
    expires_at: Date | null;
  }>(
    `SELECT
       id,
       key_prefix,
       label,
       tenant_id,
       legal_entity_id,
       created_by_user_id,
       scopes,
       expires_at
     FROM mcp_api_keys
     WHERE key_hash = $1
       AND revoked_at IS NULL
       AND (expires_at IS NULL OR expires_at > clock_timestamp())
     LIMIT 1`,
    [keyHash],
  );

  const row = res.rows[0];
  if (!row) return null;

  const scopes = validateScopes(row.scopes);
  return {
    keyId: row.id,
    keyPrefix: row.key_prefix,
    label: row.label,
    tenantId: row.tenant_id,
    legalEntityId: row.legal_entity_id,
    createdByUserId: row.created_by_user_id,
    scopes,
    expiresAt: row.expires_at,
  };
}
