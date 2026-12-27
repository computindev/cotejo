import type { Hono, MiddlewareHandler } from 'hono';
import type { TenantScope } from '@cotejo/db';

export interface SessionContext {
  actorId: string;
  userId?: string;
  role?: string;
  scopes?: Array<'mcp:read' | 'mcp:draft'>;
  scope: TenantScope;
}

export type CotejoHono = Hono<{ Variables: { session: SessionContext } }>;

export const FINANCIAL_MUTATION_ROLES = ['owner', 'admin', 'cfo', 'controller'] as const;

export async function parseJsonBody(
  c: { req: { json: () => Promise<unknown> } },
): Promise<{ ok: true; data: unknown } | { ok: false }> {
  try {
    return { ok: true, data: await c.req.json() };
  } catch {
    return { ok: false };
  }
}

export function requireRoles(
  allowedRoles: readonly string[],
): MiddlewareHandler<{ Variables: { session: SessionContext } }> {
  const allowed = new Set(allowedRoles);
  return async (c, next) => {
    const session = c.get('session');
    const currentRole = session?.role ?? 'unknown';
    if (!allowed.has(currentRole)) {
      return c.json(
        { error: 'FORBIDDEN_ROLE', requiredRoles: [...allowedRoles], currentRole },
        403,
      );
    }
    await next();
  };
}
