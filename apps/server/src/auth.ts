import { betterAuth } from 'better-auth';
import { verifyPassword } from 'better-auth/crypto';
import type pg from 'pg';
import { z } from 'zod';
import type { StepUpAuthMethod } from '@cotejo/core';
import {
  listUserMemberships,
  verifyMcpApiKey,
  type McpApiKeyScope,
  type TenantScope,
  type UserMembership,
} from '@cotejo/db';
import { REVIEW_PROPOSAL_ROLES } from './http.js';

export const ACTIVE_ENTITY_COOKIE_NAME = 'cotejo_active_entity';

const UuidSchema = z.string().uuid();

export interface CreateCotejoAuthOptions {
  authPool: pg.Pool;
  secret: string;
  baseURL: string;
  trustedOrigins: readonly string[];
}

export interface AuthenticatedHuman {
  id: string;
  email: string;
  name: string;
}

export interface ResolvedHumanSession {
  user: AuthenticatedHuman;
  memberships: UserMembership[];
  activeMembership: UserMembership | null;
  /**
   * Set when the client explicitly sent a `cotejo_active_entity` cookie that is
   * malformed or points to a `(tenantId, legalEntityId)` outside the user's
   * memberships. Callers MUST reject domain requests with `403 FORBIDDEN_ENTITY_SCOPE`
   * instead of silently falling back to another legal entity.
   */
  activeEntityError?: 'FORBIDDEN_ENTITY_SCOPE';
}

export interface SessionApiResponse {
  authenticated: true;
  user: AuthenticatedHuman;
  activeScope: {
    tenantId: string;
    legalEntityId: string;
    legalName: string;
    rut: string | null;
  } | null;
  memberships: Array<{
    tenantId: string;
    tenantName: string;
    legalEntityId: string;
    legalName: string;
    rut: string | null;
    role: string;
  }>;
}

/**
 * Configures Better-auth v1 backed 100% by local PostgreSQL 17 (`auth_runtime` pool).
 * Zero external SaaS dependencies.
 */
export function createCotejoAuth(options: CreateCotejoAuthOptions) {
  const isSecure = options.baseURL.startsWith('https://');
  const normalizedOrigins = Array.from(
    new Set(options.trustedOrigins.map((o) => o.replace(/\/$/, ''))),
  );

  return betterAuth({
    database: options.authPool,
    secret: options.secret,
    baseURL: options.baseURL.replace(/\/$/, ''),
    basePath: '/api/auth',
    trustedOrigins: normalizedOrigins,
    emailAndPassword: {
      enabled: true,
    },
    advanced: {
      useSecureCookies: isSecure,
      defaultCookieAttributes: {
        httpOnly: true,
        sameSite: 'lax',
        path: '/',
      },
    },
  });
}

export type CotejoAuth = ReturnType<typeof createCotejoAuth>;

export function parseCookieHeader(cookieHeader: string | null): Map<string, string> {
  const cookies = new Map<string, string>();
  if (!cookieHeader) return cookies;

  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const rawValue = part.slice(idx + 1).trim();
    if (!key) continue;
    try {
      cookies.set(key, decodeURIComponent(rawValue));
    } catch {
      cookies.set(key, rawValue);
    }
  }
  return cookies;
}

export type ActiveEntityCookieInspection =
  | { present: false }
  | { present: true; valid: false }
  | { present: true; valid: true; scope: TenantScope };

export function inspectActiveEntityCookie(
  req: Request,
): ActiveEntityCookieInspection {
  const cookies = parseCookieHeader(req.headers.get('cookie'));
  const raw = cookies.get(ACTIVE_ENTITY_COOKIE_NAME);
  if (raw === undefined || raw.trim() === '') {
    return { present: false };
  }

  const parts = raw.trim().split(':');
  if (parts.length !== 2) {
    return { present: true, valid: false };
  }

  const tenantParsed = UuidSchema.safeParse(parts[0]);
  const entityParsed = UuidSchema.safeParse(parts[1]);
  if (!tenantParsed.success || !entityParsed.success) {
    return { present: true, valid: false };
  }

  return {
    present: true,
    valid: true,
    scope: {
      tenantId: tenantParsed.data,
      legalEntityId: entityParsed.data,
    },
  };
}

export function parseActiveEntityCookie(req: Request): TenantScope | null {
  const inspected = inspectActiveEntityCookie(req);
  return inspected.present && inspected.valid ? inspected.scope : null;
}

export function serializeActiveEntityCookie(
  scope: TenantScope,
  secure: boolean,
): string {
  const value = `${scope.tenantId}:${scope.legalEntityId}`;
  return `${ACTIVE_ENTITY_COOKIE_NAME}=${value}; Path=/; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

export function serializeClearActiveEntityCookie(secure: boolean): string {
  return `${ACTIVE_ENTITY_COOKIE_NAME}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;
}

/**
 * Resolves a human browser/API session from the Better-auth httpOnly session
 * cookie and validates active `(tenantId, legalEntityId)` membership in PG17.
 */
export async function resolveHumanSession(
  auth: CotejoAuth,
  authPool: pg.Pool,
  req: Request,
): Promise<ResolvedHumanSession | null> {
  const baSession = await auth.api.getSession({
    headers: req.headers,
  });

  if (!baSession?.user) {
    return null;
  }

  const user: AuthenticatedHuman = {
    id: baSession.user.id,
    email: baSession.user.email,
    name: baSession.user.name,
  };

  const memberships = await listUserMemberships(authPool, user.id);
  const cookieState = inspectActiveEntityCookie(req);

  let activeMembership: UserMembership | null = null;
  let activeEntityError: 'FORBIDDEN_ENTITY_SCOPE' | undefined;

  if (cookieState.present) {
    if (!cookieState.valid) {
      activeEntityError = 'FORBIDDEN_ENTITY_SCOPE';
    } else {
      activeMembership =
        memberships.find(
          (m) =>
            m.tenantId === cookieState.scope.tenantId &&
            m.legalEntityId === cookieState.scope.legalEntityId,
        ) ?? null;
      if (!activeMembership) {
        activeEntityError = 'FORBIDDEN_ENTITY_SCOPE';
      }
    }
  } else if (memberships.length > 0) {
    activeMembership = memberships[0]!;
  }

  return {
    user,
    memberships,
    activeMembership,
    ...(activeEntityError ? { activeEntityError } : {}),
  };
}

export function formatSessionApiResponse(
  resolved: ResolvedHumanSession,
): SessionApiResponse {
  return {
    authenticated: true,
    user: resolved.user,
    activeScope: resolved.activeMembership
      ? {
          tenantId: resolved.activeMembership.tenantId,
          legalEntityId: resolved.activeMembership.legalEntityId,
          legalName: resolved.activeMembership.legalName,
          rut: resolved.activeMembership.rut,
        }
      : null,
    memberships: resolved.memberships.map((m) => ({
      tenantId: m.tenantId,
      tenantName: m.tenantName,
      legalEntityId: m.legalEntityId,
      legalName: m.legalName,
      rut: m.rut,
      role: m.role,
    })),
  };
}

/**
 * Resolves `/mcp` authentication:
 * 1. If an `Authorization: Bearer ...` header is supplied, validates it as a
 *    SHA-256 hashed scoped `ctk_...` MCP API key (fails closed if invalid/revoked).
 * 2. Otherwise, falls back to an authenticated Better-auth human cookie session.
 */
export async function resolveMcpAuth(
  auth: CotejoAuth,
  authPool: pg.Pool,
  req: Request,
): Promise<{
  actorId: string;
  userId?: string;
  role?: string;
  scopes: McpApiKeyScope[];
  scope: TenantScope;
} | null> {
  const authHeader = req.headers.get('authorization');
  if (authHeader !== null) {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (!match?.[1]) {
      return null;
    }
    const verified = await verifyMcpApiKey(authPool, match[1]);
    if (!verified) {
      return null;
    }
    return {
      actorId: `mcp-key:${verified.keyId}`,
      userId: verified.createdByUserId,
      role: 'viewer',
      scopes: [...verified.scopes],
      scope: {
        tenantId: verified.tenantId,
        legalEntityId: verified.legalEntityId,
      },
    };
  }

  const human = await resolveHumanSession(auth, authPool, req);
  if (!human || human.activeEntityError || !human.activeMembership) {
    return null;
  }

  const canProposeDrafts = (REVIEW_PROPOSAL_ROLES as readonly string[]).includes(
    human.activeMembership.role,
  );
  return {
    actorId: human.user.email,
    userId: human.user.id,
    role: human.activeMembership.role,
    scopes: canProposeDrafts ? ['mcp:read', 'mcp:draft'] : ['mcp:read'],
    scope: {
      tenantId: human.activeMembership.tenantId,
      legalEntityId: human.activeMembership.legalEntityId,
    },
  };
}

export type StepUpAuthVerifier = (input: {
  req: Request;
  session: {
    actorId: string;
    userId?: string;
    role?: string;
    scope: TenantScope;
  };
  revisionId: string;
  authMethod: StepUpAuthMethod;
  reauthProof: string;
}) => Promise<{ verified: true } | { verified: false; reason: string }>;

/**
 * Default fail-closed step-up verifier backed by Better-auth's local PG17 `account` table.
 * - `reauth_password`: verifies the user's real stored scrypt hash via `better-auth/crypto`'s
 *   `verifyPassword` (constant-time; never accepts an arbitrary string or unverified session).
 * - Other methods (`passkey_webauthn`, `totp_mfa`, `hardware_token`) fail closed unless an
 *   explicit cryptographic verifier is provided via `CreateServerOptions.verifyStepUpAuth`.
 */
export function createBetterAuthStepUpVerifier(authPool: pg.Pool): StepUpAuthVerifier {
  return async ({ session, authMethod, reauthProof }) => {
    if (authMethod !== 'reauth_password') {
      return {
        verified: false,
        reason: `STEP_UP_METHOD_NOT_CONFIGURED:${authMethod}`,
      };
    }
    if (!session.userId) {
      return { verified: false, reason: 'STEP_UP_USER_REQUIRED' };
    }
    const res = await authPool.query<{ password: string | null }>(
      `SELECT "password"
         FROM "account"
        WHERE "userId" = $1
          AND "providerId" = 'credential'
          AND "password" IS NOT NULL
        ORDER BY "updatedAt" DESC
        LIMIT 1`,
      [session.userId],
    );
    const hash = res.rows[0]?.password;
    if (!hash) {
      return { verified: false, reason: 'STEP_UP_CREDENTIAL_NOT_FOUND' };
    }
    const ok = await verifyPassword({ hash, password: reauthProof });
    return ok ? { verified: true } : { verified: false, reason: 'STEP_UP_INVALID_PASSWORD' };
  };
}
