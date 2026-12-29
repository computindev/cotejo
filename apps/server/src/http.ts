import type { Hono, MiddlewareHandler } from 'hono';
import type { EntityAccessCapability, EntityInvitationRole } from '@cotejo/core';
import type { TenantScope } from '@cotejo/db';

export interface SessionContext {
  actorId: string;
  userId?: string;
  role?: string;
  /**
   * When present (caller is operating under one or more currently valid entity invitations),
   * preserves the exact set of valid roles (including incomparable roles like
   * `document_contributor` + `analyst`) computed live against DB `clock_timestamp()`.
   */
  effectiveRoles?: readonly EntityInvitationRole[];
  /**
   * When present (caller is operating under one or more currently valid entity invitations),
   * preserves each valid invitation's exact role-to-capabilities binding computed live
   * against DB `clock_timestamp()` so a role from a read-only grant can NEVER combine with
   * a capability from a separate grant.
   */
  effectiveGrants?: readonly {
    invitationId?: string;
    role: EntityInvitationRole;
    capabilities: readonly EntityAccessCapability[];
  }[];
  /**
   * When present (caller is operating under an entity invitation), restricts
   * operations to the invitation's effective capabilities even if the underlying
   * membership role has broader permissions.
   */
  capabilities?: readonly EntityAccessCapability[];
  scopes?: Array<'mcp:read' | 'mcp:draft'>;
  scope: TenantScope;
}

export function sessionHasCapability(
  session: SessionContext | undefined,
  capability: EntityAccessCapability,
): boolean {
  if (session?.effectiveGrants) {
    return session.effectiveGrants.some((g) => g.capabilities.includes(capability));
  }
  if (!session?.capabilities) return true;
  return session.capabilities.includes(capability);
}

/**
 * Checks that the session is authorized for an operation requiring both one of `allowedRoles`
 * AND `requiredCapability`. When invitation grants are active, requires a SINGLE valid grant
 * to satisfy both constraints together (never mixing a role from one grant with a capability
 * from another).
 */
export function sessionSatisfiesRoleAndCapability(
  session: SessionContext | undefined,
  allowedRoles: readonly string[],
  requiredCapability: EntityAccessCapability,
): boolean {
  const allowed = new Set(allowedRoles);
  if (session?.effectiveGrants) {
    return session.effectiveGrants.some(
      (g) => allowed.has(g.role) && g.capabilities.includes(requiredCapability),
    );
  }
  const roleOk = session?.effectiveRoles
    ? session.effectiveRoles.some((r) => allowed.has(r))
    : allowed.has(session?.role ?? '');
  if (!roleOk) return false;
  return sessionHasCapability(session, requiredCapability);
}

export type CotejoHono = Hono<{ Variables: { session: SessionContext } }>;

export const FINANCIAL_MUTATION_ROLES = ['owner', 'admin', 'cfo', 'controller'] as const;
export const DOCUMENT_CONTRIBUTION_ROLES = [
  'owner',
  'admin',
  'cfo',
  'controller',
  'document_contributor',
] as const;
export const REVIEW_PROPOSAL_ROLES = [
  'owner',
  'admin',
  'cfo',
  'controller',
  'analyst',
] as const;

export async function parseJsonBody(
  c: { req: { json: () => Promise<unknown> } },
): Promise<{ ok: true; data: unknown } | { ok: false }> {
  try {
    return { ok: true, data: await c.req.json() };
  } catch {
    return { ok: false };
  }
}

/** Maps a `recordDecision` failure to its HTTP status and stable error code. */
export function decisionFailure(err: unknown): {
  status: 400 | 409;
  body: { error: string; detail?: string };
} {
  const detail = err instanceof Error ? err.message : String(err);
  for (const error of [
    'STALE_ASSESSMENT_CAS',
    'APPROVAL_REQUIRES_FRESH_CLEAN',
    'APPROVAL_REQUIRES_BANK_STATEMENT',
    'APPROVAL_REQUIRES_PURCHASES',
    'AMBIGUOUS_BANK_PAYMENT',
    'BANK_PAYMENT_ALLOCATED',
    'UNLINKED_CREDIT_NOTE',
    'PURCHASES_INCOMPLETE',
    'APPROVAL_BLOCKED',
  ]) {
    if (detail.includes(error)) return { status: 409, body: { error, detail } };
  }
  if (detail.includes('duplicate key') || detail.includes('idempotency_key')) {
    return { status: 409, body: { error: 'DUPLICATE_IDEMPOTENCY_KEY' } };
  }
  return { status: 400, body: { error: 'DECISION_FAILED', detail } };
}

function requiredCapabilityForRoles(
  allowed: ReadonlySet<string>,
): EntityAccessCapability {
  if (allowed.has('document_contributor')) return 'contribute_documents';
  if (allowed.has('analyst')) return 'review';
  return 'approve';
}

export function requireRoles(
  allowedRoles: readonly string[],
): MiddlewareHandler<{ Variables: { session: SessionContext } }> {
  const allowed = new Set(allowedRoles);
  const requiredCapability = requiredCapabilityForRoles(allowed);
  return async (c, next) => {
    const session = c.get('session');
    const currentRole = session?.role ?? 'unknown';
    if (session?.effectiveGrants) {
      // Require at least ONE currently valid invitation grant to satisfy BOTH the required
      // role AND the required capability together (never combine a role from a read-only
      // grant with a capability from a separate lower-privilege grant).
      const matchingRoleGrants = session.effectiveGrants.filter((g) => allowed.has(g.role));
      if (matchingRoleGrants.length === 0) {
        return c.json(
          { error: 'FORBIDDEN_ROLE', requiredRoles: [...allowedRoles], currentRole },
          403,
        );
      }
      const authorized = matchingRoleGrants.some((g) =>
        g.capabilities.includes(requiredCapability),
      );
      if (!authorized) {
        return c.json(
          {
            error: 'CAPABILITY_NOT_GRANTED',
            requiredCapability,
            grantedCapabilities: Array.from(
              new Set(matchingRoleGrants.flatMap((g) => g.capabilities)),
            ),
          },
          403,
        );
      }
      await next();
      return;
    }
    const roleAuthorized = session?.effectiveRoles
      ? session.effectiveRoles.some((r) => allowed.has(r))
      : allowed.has(currentRole);
    if (!roleAuthorized) {
      return c.json(
        { error: 'FORBIDDEN_ROLE', requiredRoles: [...allowedRoles], currentRole },
        403,
      );
    }
    if (session?.capabilities && !session.capabilities.includes(requiredCapability)) {
      return c.json(
        {
          error: 'CAPABILITY_NOT_GRANTED',
          requiredCapability,
          grantedCapabilities: [...session.capabilities],
        },
        403,
      );
    }
    await next();
  };
}
