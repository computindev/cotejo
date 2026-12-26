import { betterAuth } from 'better-auth';
import type pg from 'pg';
import { z } from 'zod';
import {
  listUserMemberships,
  verifyMcpApiKey,
  type TenantScope,
  type UserMembership,
} from '@cotejo/db';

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

export function parseActiveEntityCookie(req: Request): TenantScope | null {
  const cookies = parseCookieHeader(req.headers.get('cookie'));
  const raw = cookies.get(ACTIVE_ENTITY_COOKIE_NAME);
  if (!raw) return null;

  const parts = raw.split(':');
  if (parts.length !== 2) return null;

  const tenantParsed = UuidSchema.safeParse(parts[0]);
  const entityParsed = UuidSchema.safeParse(parts[1]);
  if (!tenantParsed.success || !entityParsed.success) {
    return null;
  }

  return {
    tenantId: tenantParsed.data,
    legalEntityId: entityParsed.data,
  };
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
  const requestedScope = parseActiveEntityCookie(req);

  let activeMembership: UserMembership | null = null;
  if (requestedScope) {
    activeMembership =
      memberships.find(
        (m) =>
          m.tenantId === requestedScope.tenantId &&
          m.legalEntityId === requestedScope.legalEntityId,
      ) ?? null;
  }

  if (!activeMembership && memberships.length > 0) {
    activeMembership = memberships[0]!;
  }

  return {
    user,
    memberships,
    activeMembership,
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
): Promise<{ actorId: string; userId?: string; role?: string; scope: TenantScope } | null> {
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
      scope: {
        tenantId: verified.tenantId,
        legalEntityId: verified.legalEntityId,
      },
    };
  }

  const human = await resolveHumanSession(auth, authPool, req);
  if (!human?.activeMembership) {
    return null;
  }

  return {
    actorId: human.user.email,
    userId: human.user.id,
    role: human.activeMembership.role,
    scope: {
      tenantId: human.activeMembership.tenantId,
      legalEntityId: human.activeMembership.legalEntityId,
    },
  };
}
