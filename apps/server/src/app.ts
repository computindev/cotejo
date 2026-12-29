import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { secureHeaders } from 'hono/secure-headers';
import type pg from 'pg';
import { z } from 'zod';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import {
  parseBankStatement,
  parseBankStatementCsv,
  parseBankStatementOfx,
  parseSiiRcvCsv,
  normalizeRut,
  parseSiiRpetcCsv,
  parseSiiRpetcXml,
} from '@cotejo/adapters';
import {
  ControlResultSchema,
  normalizeCanonicalRutForComparison,
  PORTABLE_EXPORT_MAX_BYTES,
  RuleDefinitionSchema,
  RuleModeSchema,
  type EntityAccessCapability,
  type EntityInvitationRole,
} from '@cotejo/core';
import {
  assignUnmatchedBankOutflow,
  buildSignedAuditBundle,
  createMcpApiKey,
  createRuleVersion,
  evaluateAndPersistClaimWindows,
  evaluateAndPersistDuplicates,
  evaluateUserEntityInvitation,
  getObligationAuditPack,
  linkCreditNoteToObligation,
  getEntityProfile,
  listClaimWindowStatus,
  listDuplicateStatus,
  listMcpApiKeys,
  listObligationsQueue,
  listPendingBankOutflows,
  listReconciliationStatus,
  listRuleVersions,
  MCP_ALLOWED_SCOPES,
  recordDecision,
  recordShadowOutcome,
  revokeMcpApiKey,
  transitionRuleMode,
  verifySignedAuditBundle,
  verifyUserMembership,
  type McpApiKeyScope,
} from '@cotejo/db';
import {
  createCotejoMcpServer,
} from '@cotejo/mcp';
import {
  createBetterAuthStepUpVerifier,
  formatSessionApiResponse,
  resolveHumanSession,
  resolveMcpAuth,
  serializeActiveEntityCookie,
  serializeClearActiveEntityCookie,
  type CotejoAuth,
  type StepUpAuthVerifier,
} from './auth.js';
import type { AssistantLlmConfig } from './copilot-routes.js';
import { jsonCsrfGuard } from './csrf.js';
import {
  decisionFailure,
  DOCUMENT_CONTRIBUTION_ROLES,
  FINANCIAL_MUTATION_ROLES,
  parseJsonBody,
  requireRoles,
  REVIEW_PROPOSAL_ROLES,
  type SessionContext,
} from './http.js';
import {
  commitBankStatement,
  commitRcv,
  commitRpetc,
  resolveRpetcDownloadTime,
  resolveSourceDownloadTime,
  SNAPSHOT_TTL_MS,
  WrongEntityUploadError,
} from './ingest-service.js';
import type { ReceiptKeyringResolver } from './review-receipt-routes.js';
import { registerFeatureRoutes, type FeatureRouteDeps } from './route-registry.js';
import { httpTelemetryMiddleware, type TelemetrySink } from './telemetry.js';
import type { VaultServicePort } from './vault-routes.js';

export { FINANCIAL_MUTATION_ROLES, requireRoles, type SessionContext };

export const API_KEY_ADMIN_ROLES = ['owner', 'admin', 'cfo'] as const;

async function parseOptionalJsonBody(
  c: { req: { text: () => Promise<string> } },
): Promise<{ ok: true; data: unknown } | { ok: false }> {
  const rawText = await c.req.text();
  if (rawText.trim().length === 0) {
    return { ok: true, data: {} };
  }
  try {
    return { ok: true, data: JSON.parse(rawText) };
  } catch {
    return { ok: false };
  }
}

export interface CreateServerOptions {
  pool: pg.Pool;
  allowedOrigins: string[];
  webBaseUrl: string;
  /** Signs audit bundles. Shared with whoever verifies them through the CLI. */
  draftSigningSecret: string;
  /** Signs approval links. Must not be known to audit-bundle verifiers. */
  draftLinkSecret?: string;
  /** Lets the sign-in screen offer the seeded demo account. Never enable in production. */
  demoMode?: boolean;
  /** Optional intent-only classifier for Ayuda (off by default). */
  assistantLlm?: AssistantLlmConfig;
  /**
   * Local PG17 Better-auth instance + least-privilege `auth_runtime` pool.
   * When provided, mounts `/api/auth/*`, `/api/session`, `/api/session/active-entity`,
   * `/api/auth/api-keys*`, and resolves real httpOnly cookie sessions for `/api/*`
   * plus scoped `Bearer ctk_...` API keys for `/mcp`.
   */
  auth?: CotejoAuth;
  authPool?: pg.Pool;
  /**
   * Injectable session resolver (used by tests for deterministic multi-tenant
   * verification). When omitted, `auth` + `authPool` must be provided.
   */
  resolveSession?: (req: Request) => Promise<SessionContext | null>;
  /**
   * Optional custom resolver for `/mcp`. Defaults to `resolveMcpAuth` when
   * `auth` + `authPool` are provided, otherwise falls back to `resolveSession`.
   */
  resolveMcpSession?: (req: Request) => Promise<SessionContext | null>;
  /**
   * Optional zero-OTel redacted telemetry callback (`http.request`, `sync.run`,
   * `credential.access`). Route templates only; sync throws & async rejections
   * are isolated so telemetry never crashes requests.
   */
  onEvent?: TelemetrySink;
  /**
   * Optional decoupled Credential Vault port (`VaultServicePort`). When omitted,
   * `/api/vault/*` routes fail closed with `503 VAULT_NOT_CONFIGURED`.
   */
  vault?: VaultServicePort;
  /**
   * Optional Ed25519 signing keyring for portable verifiable review receipts
   * (`cotejo.review_receipt.v1`). When omitted, `/api/obligations/:id/review-receipt`
   * and `/api/receipt-keys` fail closed with `503 RECEIPT_SIGNING_NOT_CONFIGURED`.
   */
  receiptKeyring?: ReceiptKeyringResolver;
  /**
   * Optional step-up authentication verifier for `POST /api/approvals/step-up`.
   * Defaults to `createBetterAuthStepUpVerifier(authPool)` when Better-auth is configured;
   * fails closed when neither is provided.
   */
  verifyStepUpAuth?: StepUpAuthVerifier;
}

const IngestRcvBodySchema = z.object({
  csv: z.string().min(1),
  source: z.string().min(1).default('sii_rcv_csv'),
  filename: z.string().trim().min(1).max(255).optional(),
  downloadedAt: z.string().datetime({ offset: true }).optional(),
  attestFreshDownload: z.boolean().default(false),
});

const IngestRpetcBodySchema = z.object({
  format: z.enum(['csv', 'xml']),
  content: z.string().min(1),
  status: z.enum(['complete', 'partial', 'failed']).default('complete'),
  validForHours: z.number().positive().max(168).default(24),
  downloadedAt: z.string().datetime({ offset: true }).optional(),
  attestFreshDownload: z.boolean().default(false),
});

const IngestBankStatementBodySchema = z.object({
  format: z.enum(['auto', 'csv', 'ofx']).default('auto'),
  content: z.string().min(1),
  filename: z.string().trim().min(1).max(255).optional(),
  status: z.enum(['complete', 'partial', 'failed']).default('complete'),
  validForHours: z.number().positive().max(168).default(24),
  downloadedAt: z.string().datetime({ offset: true }).optional(),
  attestFreshDownload: z.boolean().default(false),
});

const LinkCreditNoteBodySchema = z.object({
  creditNoteObligationId: z.string().uuid(),
});

const AssignPendingOutflowBodySchema = z.object({
  obligationId: z.string().uuid(),
});

const ScanDuplicatesBodySchema = z.object({
  windowDays: z.number().int().min(0).max(365).default(7),
});

const ScanClaimWindowBodySchema = z.object({
  urgentThresholdDays: z.number().int().min(0).max(30).default(2),
});

const RecordDecisionBodySchema = z.object({
  obligationId: z.string().uuid(),
  expectedAssessmentId: z.string().uuid(),
  action: z.enum([
    'approve_for_payment',
    'hold_payment',
    'redirect_to_cessionaire',
    'mark_duplicate',
    'escalate',
  ]),
  idempotencyKey: z.string().min(4).max(200),
  rationale: z.string().min(3).max(1000),
});

const CreatePolicyBodySchema = z.object({
  ruleKey: z
    .string()
    .min(2)
    .max(120)
    .regex(/^[a-zA-Z0-9._:-]+$/),
  definition: RuleDefinitionSchema,
});

const RecordShadowOutcomeBodySchema = z.object({
  matched: z.boolean(),
});

const TransitionPolicyBodySchema = z.object({
  targetMode: RuleModeSchema,
});

const ActiveEntityBodySchema = z.object({
  tenantId: z.string().uuid(),
  legalEntityId: z.string().uuid(),
});

const CreateApiKeyBodySchema = z.object({
  label: z.string().trim().min(2).max(120),
  scopes: z
    .array(z.enum(MCP_ALLOWED_SCOPES))
    .min(1)
    .default([...MCP_ALLOWED_SCOPES]),
  expiresInDays: z.number().int().min(1).max(365).optional(),
});

const UuidParamSchema = z.string().uuid();

export function createCotejoApp(options: CreateServerOptions) {
  const {
    pool,
    allowedOrigins,
    webBaseUrl,
    draftSigningSecret,
    draftLinkSecret = draftSigningSecret,
    demoMode = false,
    assistantLlm,
    auth,
    authPool,
    resolveSession,
    resolveMcpSession,
    onEvent,
    vault,
    receiptKeyring,
    verifyStepUpAuth,
  } = options;

  const hasBetterAuth = Boolean(auth && authPool);
  if ((auth && !authPool) || (!auth && authPool)) {
    throw new Error('Both auth and authPool must be provided together.');
  }
  if (!hasBetterAuth && !resolveSession) {
    throw new Error(
      'Either (auth + authPool) or resolveSession must be configured on createCotejoApp.',
    );
  }

  const secureCookies = webBaseUrl.startsWith('https://');
  const app = new Hono<{ Variables: { session: SessionContext } }>();

  /**
   * Protects API & MCP against active-company confusion across browser tabs or agents
   * (`X-Cotejo-Expected-Entity` / `X-Cotejo-Expected-Rut`) and fails closed immediately
   * if the caller's per-entity invitation was revoked, removed, or expired.
   */
  async function verifyActiveEntityGuard(
    session: SessionContext,
    req: Request,
  ): Promise<
    | {
        ok: true;
        effectiveCapabilities?: readonly EntityAccessCapability[];
        effectiveRole?: EntityInvitationRole;
        effectiveRoles?: readonly EntityInvitationRole[];
        effectiveGrants?: readonly {
          invitationId: string;
          role: EntityInvitationRole;
          capabilities: readonly EntityAccessCapability[];
        }[];
      }
    | { ok: false; status: 403 | 409; body: Record<string, unknown> }
  > {
    const expectedEntityHeader = req.headers.get('x-cotejo-expected-entity')?.trim();
    if (expectedEntityHeader) {
      const expectedActual = `${session.scope.tenantId}:${session.scope.legalEntityId}`;
      if (expectedEntityHeader !== expectedActual) {
        return {
          ok: false,
          status: 409,
          body: {
            error: 'ACTIVE_ENTITY_MISMATCH',
            reason: 'EXPECTED_ENTITY_HEADER_MISMATCH',
            activeScope: session.scope,
          },
        };
      }
    }

    const expectedRutHeader = req.headers.get('x-cotejo-expected-rut')?.trim();
    if (expectedRutHeader) {
      const entity = await getEntityProfile(pool, session.scope);
      const authRut = entity?.rut ? normalizeCanonicalRutForComparison(entity.rut) : null;
      const expectedRut = normalizeCanonicalRutForComparison(expectedRutHeader);
      if (!authRut || authRut !== expectedRut) {
        return {
          ok: false,
          status: 409,
          body: {
            error: 'ACTIVE_ENTITY_MISMATCH',
            reason: 'EXPECTED_RUT_HEADER_MISMATCH',
            activeScope: session.scope,
          },
        };
      }
    }

    if (session.userId) {
      const invCheck = await evaluateUserEntityInvitation(pool, session.scope, {
        userId: session.userId,
        requiredCapability: 'read',
      });
      if (invCheck) {
        if (!invCheck.evaluation.allowed) {
          const isNotYetValid =
            invCheck.evaluation.blockers.includes('INVITATION_NOT_YET_VALID') &&
            !invCheck.evaluation.blockers.includes('INVITATION_REVOKED') &&
            !invCheck.evaluation.blockers.includes('INVITATION_REMOVED');
          const isExpired =
            invCheck.evaluation.blockers.includes('INVITATION_EXPIRED') &&
            !invCheck.evaluation.blockers.includes('INVITATION_REVOKED') &&
            !invCheck.evaluation.blockers.includes('INVITATION_REMOVED');
          return {
            ok: false,
            status: 403,
            body: {
              error: isNotYetValid
                ? 'INVITATION_NOT_YET_VALID'
                : isExpired
                  ? 'INVITATION_EXPIRED'
                  : 'INVITATION_REVOKED',
              blockers: invCheck.evaluation.blockers,
            },
          };
        }
        return {
          ok: true,
          effectiveCapabilities: invCheck.evaluation.effectiveCapabilities,
          ...(invCheck.effectiveRole ? { effectiveRole: invCheck.effectiveRole } : {}),
          effectiveRoles: invCheck.effectiveRoles,
          effectiveGrants: invCheck.effectiveGrants,
        };
      }
    }

    return { ok: true };
  }

  app.use(
    '*',
    secureHeaders({
      referrerPolicy: 'no-referrer',
      xFrameOptions: 'DENY',
      contentSecurityPolicy: {
        defaultSrc: ["'self'"],
        // React `style` props render as inline style attributes.
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:'],
        objectSrc: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
      },
    }),
  );

  // Zero-OTel redacted HTTP request telemetry middleware (route templates only)
  if (onEvent) {
    app.use('*', httpTelemetryMiddleware(onEvent));
  }

  app.get('/api/health', (c) =>
    c.json({
      ok: true,
      service: 'cotejo-server',
      version: '0.0.1',
      vaultConfigured: Boolean(vault),
      demoMode,
    }),
  );

  // Explicit CSRF protection on all mutating /api/* routes (including JSON & Better-auth mutations)
  const csrfGuard = jsonCsrfGuard(allowedOrigins);
  app.use('/api/*', csrfGuard);

  // Explicit CSRF protection on mutating cookie-authenticated /mcp requests; non-browser
  // `Authorization: Bearer ...` MCP API key callers do not rely on ambient cookies/Origin.
  app.use('/mcp', async (c, next) => {
    if (/^Bearer\s+\S+/i.test(c.req.header('authorization')?.trim() ?? '')) {
      await next();
      return;
    }
    return csrfGuard(c, next);
  });

  // 5 MiB files travel as base64 JSON (~7 MB), aligned with PORTABLE_EXPORT_MAX_BYTES (8 MiB).
  const payloadBodyLimit = bodyLimit({
    maxSize: PORTABLE_EXPORT_MAX_BYTES,
    onError: (c) => c.json({ error: 'PAYLOAD_TOO_LARGE' }, 413),
  });
  app.use('/api/*', payloadBodyLimit);
  app.use('/mcp', payloadBodyLimit);

  // Authenticated session + tenant/entity scope resolution for domain /api/* routes
  app.use('/api/*', async (c, next) => {
    const reqPath = c.req.path;
    if (reqPath === '/api/health') {
      await next();
      return;
    }

    // Better-auth endpoints (/api/auth/* except /api/auth/api-keys*) and /api/session*
    // perform their own authentication/membership handling.
    if (
      hasBetterAuth &&
      (reqPath === '/api/session' ||
        reqPath === '/api/session/active-entity' ||
        (reqPath.startsWith('/api/auth/') && !reqPath.startsWith('/api/auth/api-keys')))
    ) {
      await next();
      return;
    }

    // Allow read-only receipt status & public key lookup via scoped `mcp:read` Bearer API key
    // in addition to normal human sessions (never grants write access or raw file access).
    const isBearerReadReceiptEndpoint =
      (reqPath === '/api/review-receipts/status' || reqPath === '/api/receipt-keys') &&
      Boolean(c.req.header('authorization')?.startsWith('Bearer '));
    if (isBearerReadReceiptEndpoint && (resolveMcpSession || hasBetterAuth)) {
      const bearerSession = resolveMcpSession
        ? await resolveMcpSession(c.req.raw)
        : await resolveMcpAuth(auth!, authPool!, c.req.raw);
      if (!bearerSession) {
        return c.json({ error: 'UNAUTHENTICATED' }, 401);
      }
      const scopes = bearerSession.scopes ?? [];
      if (!scopes.includes('mcp:read')) {
        return c.json({ error: 'INSUFFICIENT_SCOPE' }, 403);
      }
      const normalizedBearerSession: SessionContext = {
        ...bearerSession,
        role: bearerSession.role ?? 'viewer',
      };
      const bearerGuard = await verifyActiveEntityGuard(normalizedBearerSession, c.req.raw);
      if (!bearerGuard.ok) {
        return c.json(bearerGuard.body, bearerGuard.status);
      }
      c.set('session', {
        ...normalizedBearerSession,
        ...(bearerGuard.effectiveRole ? { role: bearerGuard.effectiveRole } : {}),
        ...(bearerGuard.effectiveRoles ? { effectiveRoles: bearerGuard.effectiveRoles } : {}),
        ...(bearerGuard.effectiveGrants ? { effectiveGrants: bearerGuard.effectiveGrants } : {}),
        ...(bearerGuard.effectiveCapabilities
          ? { capabilities: bearerGuard.effectiveCapabilities }
          : {}),
      });
      await next();
      return;
    }

    if (resolveSession) {
      const session = await resolveSession(c.req.raw);
      if (!session) {
        return c.json({ error: 'UNAUTHENTICATED' }, 401);
      }
      const normalizedSession: SessionContext = {
        ...session,
        role: session.role ?? 'owner',
      };
      const guard = await verifyActiveEntityGuard(normalizedSession, c.req.raw);
      if (!guard.ok) {
        return c.json(guard.body, guard.status);
      }
      c.set('session', {
        ...normalizedSession,
        ...(guard.effectiveRole ? { role: guard.effectiveRole } : {}),
        ...(guard.effectiveRoles ? { effectiveRoles: guard.effectiveRoles } : {}),
        ...(guard.effectiveGrants ? { effectiveGrants: guard.effectiveGrants } : {}),
        ...(guard.effectiveCapabilities ? { capabilities: guard.effectiveCapabilities } : {}),
      });
      await next();
      return;
    }

    const resolved = await resolveHumanSession(auth!, authPool!, c.req.raw);
    if (!resolved) {
      return c.json({ error: 'UNAUTHENTICATED' }, 401);
    }
    if (resolved.activeEntityError) {
      return c.json({ error: resolved.activeEntityError }, 403);
    }
    if (!resolved.activeMembership) {
      return c.json({ error: 'NO_ACTIVE_ENTITY_MEMBERSHIP' }, 403);
    }

    const humanSession: SessionContext = {
      actorId: resolved.user.email,
      userId: resolved.user.id,
      role: resolved.activeMembership.role,
      scopes: ['mcp:read', 'mcp:draft'],
      scope: {
        tenantId: resolved.activeMembership.tenantId,
        legalEntityId: resolved.activeMembership.legalEntityId,
      },
    };
    const guard = await verifyActiveEntityGuard(humanSession, c.req.raw);
    if (!guard.ok) {
      return c.json(guard.body, guard.status);
    }

    c.set('session', {
      ...humanSession,
      ...(guard.effectiveRole ? { role: guard.effectiveRole } : {}),
      ...(guard.effectiveRoles ? { effectiveRoles: guard.effectiveRoles } : {}),
      ...(guard.effectiveGrants ? { effectiveGrants: guard.effectiveGrants } : {}),
      ...(guard.effectiveCapabilities ? { capabilities: guard.effectiveCapabilities } : {}),
    });
    await next();
  });

  // -------------------------------------------------------------------------
  // Better-auth local PG17 sessions, multi-RUT switching & scoped MCP API keys
  // -------------------------------------------------------------------------
  if (auth && authPool) {
    const filterValidMemberships = async <
      T extends { tenantId: string; legalEntityId: string; role: EntityInvitationRole },
    >(
      userId: string,
      memberships: T[],
    ): Promise<T[]> => {
      const valid: T[] = [];
      for (const m of memberships) {
        const invCheck = await evaluateUserEntityInvitation(
          pool,
          { tenantId: m.tenantId, legalEntityId: m.legalEntityId },
          { userId, requiredCapability: 'read' },
        );
        if (!invCheck) {
          valid.push(m);
        } else if (invCheck.evaluation.allowed) {
          valid.push({
            ...m,
            role: invCheck.effectiveRole ?? m.role,
          });
        }
      }
      return valid;
    };

    app.get('/api/session', async (c) => {
      const resolved = await resolveHumanSession(auth, authPool, c.req.raw);
      if (!resolved) {
        return c.json({ error: 'UNAUTHENTICATED' }, 401);
      }
      const validMemberships = await filterValidMemberships(resolved.user.id, resolved.memberships);
      const activeValid =
        resolved.activeMembership &&
        validMemberships.some(
          (m) =>
            m.tenantId === resolved.activeMembership!.tenantId &&
            m.legalEntityId === resolved.activeMembership!.legalEntityId,
        )
          ? resolved.activeMembership
          : null;
      return c.json(
        formatSessionApiResponse({
          user: resolved.user,
          memberships: validMemberships,
          activeMembership: activeValid,
        }),
      );
    });

    app.post('/api/session/active-entity', async (c) => {
      const resolved = await resolveHumanSession(auth, authPool, c.req.raw);
      if (!resolved) {
        return c.json({ error: 'UNAUTHENTICATED' }, 401);
      }

      const rawJson = await parseJsonBody(c);
      if (!rawJson.ok) {
        return c.json({ error: 'INVALID_JSON' }, 400);
      }
      const body = ActiveEntityBodySchema.safeParse(rawJson.data);
      if (!body.success) {
        return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);
      }

      const verified = await verifyUserMembership(authPool, resolved.user.id, {
        tenantId: body.data.tenantId,
        legalEntityId: body.data.legalEntityId,
      });
      if (!verified) {
        return c.json({ error: 'FORBIDDEN_ENTITY_SCOPE' }, 403);
      }

      const invCheck = await evaluateUserEntityInvitation(
        pool,
        { tenantId: verified.tenantId, legalEntityId: verified.legalEntityId },
        { userId: resolved.user.id, requiredCapability: 'read' },
      );
      if (invCheck && !invCheck.evaluation.allowed) {
        return c.json(
          { error: 'INVITATION_REVOKED', blockers: invCheck.evaluation.blockers },
          403,
        );
      }

      c.header(
        'Set-Cookie',
        serializeActiveEntityCookie(
          { tenantId: verified.tenantId, legalEntityId: verified.legalEntityId },
          secureCookies,
        ),
      );

      const validMemberships = await filterValidMemberships(resolved.user.id, resolved.memberships);
      return c.json(
        formatSessionApiResponse({
          user: resolved.user,
          memberships: validMemberships,
          activeMembership: verified,
        }),
      );
    });

    app.get('/api/auth/api-keys', async (c) => {
      const session = c.get('session');
      const apiKeys = await listMcpApiKeys(authPool, session.scope);
      return c.json({ count: apiKeys.length, apiKeys });
    });

    app.post('/api/auth/api-keys', requireRoles(API_KEY_ADMIN_ROLES), async (c) => {
      const session = c.get('session');
      if (!session.userId) {
        return c.json({ error: 'UNAUTHENTICATED' }, 401);
      }

      const rawJson = await parseJsonBody(c);
      if (!rawJson.ok) {
        return c.json({ error: 'INVALID_JSON' }, 400);
      }
      const body = CreateApiKeyBodySchema.safeParse(rawJson.data);
      if (!body.success) {
        return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);
      }

      const expiresAt =
        body.data.expiresInDays !== undefined
          ? new Date(Date.now() + body.data.expiresInDays * 24 * 60 * 60 * 1000)
          : null;

      const created = await createMcpApiKey(authPool, {
        tenantId: session.scope.tenantId,
        legalEntityId: session.scope.legalEntityId,
        createdByUserId: session.userId,
        label: body.data.label,
        scopes: body.data.scopes,
        expiresAt,
      });

      return c.json(created, 201);
    });

    app.post('/api/auth/api-keys/:id/revoke', requireRoles(API_KEY_ADMIN_ROLES), async (c) => {
      const session = c.get('session');
      const parsedId = UuidParamSchema.safeParse(c.req.param('id'));
      if (!parsedId.success) {
        return c.json({ error: 'INVALID_API_KEY_ID' }, 400);
      }

      const revoked = await revokeMcpApiKey(authPool, session.scope, parsedId.data);
      if (!revoked) {
        return c.json({ error: 'API_KEY_NOT_FOUND' }, 404);
      }

      return c.json(revoked, 200);
    });

    app.all('/api/auth/*', async (c) => {
      const response = await auth.handler(c.req.raw);

      if (c.req.path === '/api/auth/sign-out') {
        const headers = new Headers(response.headers);
        headers.append(
          'Set-Cookie',
          serializeClearActiveEntityCookie(secureCookies),
        );
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      }

      return response;
    });
  }

  app.post('/api/ingest/rcv', requireRoles(DOCUMENT_CONTRIBUTION_ROLES), async (c) => {
    const session = c.get('session');
    const rawJson = await parseJsonBody(c);
    if (!rawJson.ok) {
      return c.json({ error: 'INVALID_JSON' }, 400);
    }
    const body = IngestRcvBodySchema.safeParse(rawJson.data);
    if (!body.success) {
      return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);
    }

    const now = new Date();
    const downloadTime = resolveSourceDownloadTime('sii_rcv', body.data.downloadedAt, now);
    if (!downloadTime.ok) {
      return c.json({ error: downloadTime.error }, 400);
    }

    const parsed = parseSiiRcvCsv(body.data.csv, { filename: body.data.filename });
    if (parsed.error) {
      return c.json(
        { error: parsed.error.code, detail: parsed.error.message, guidance: parsed.error.guidanceEs },
        400,
      );
    }

    try {
      const committed = await commitRcv(pool, session.scope, {
        parsed,
        source: body.data.source,
        recordedBy: session.actorId,
        ...(body.data.filename ? { filename: body.data.filename } : {}),
        ...(body.data.downloadedAt ? { downloadedAt: body.data.downloadedAt } : {}),
        effectiveAt: downloadTime.effectiveAt,
        validUntil: new Date(downloadTime.effectiveAt.getTime() + SNAPSHOT_TTL_MS),
        attestFreshDownload: body.data.attestFreshDownload,
        downloadTimestampOrigin: downloadTime.origin,
      });
      return c.json({
        snapshotId: committed.snapshotId,
        ingestedCount: committed.results.length,
        snapshotStatus: committed.snapshotStatus,
        effectiveAt: committed.effectiveAt.toISOString(),
        validUntil: committed.validUntil.toISOString(),
        coveredPeriod: committed.coveredPeriod,
        downloadTimestampOrigin: committed.downloadTimestampOrigin,
        warnings: committed.warnings,
        payloadSha256: parsed.payloadSha256,
        results: committed.results,
      });
    } catch (err) {
      if (err instanceof WrongEntityUploadError) {
        return c.json(
          {
            error: 'UPLOAD_WRONG_ENTITY',
            expectedRut: err.expectedRut,
            detectedRut: err.detectedRut,
          },
          422,
        );
      }
      throw err;
    }
  });

  app.post('/api/ingest/rpetc', requireRoles(DOCUMENT_CONTRIBUTION_ROLES), async (c) => {
    const session = c.get('session');
    const rawJson = await parseJsonBody(c);
    if (!rawJson.ok) {
      return c.json({ error: 'INVALID_JSON' }, 400);
    }
    const body = IngestRpetcBodySchema.safeParse(rawJson.data);
    if (!body.success) {
      return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);
    }

    const now = new Date();
    const downloadTime = resolveRpetcDownloadTime(body.data.downloadedAt, now);
    if (!downloadTime.ok) {
      return c.json({ error: downloadTime.error }, 400);
    }

    const parsed =
      body.data.format === 'xml'
        ? parseSiiRpetcXml(body.data.content)
        : parseSiiRpetcCsv(body.data.content);

    const entity = await getEntityProfile(pool, session.scope);
    if (parsed.query && entity?.rut && parsed.query.holderRut !== normalizeRut(entity.rut)) {
      return c.json(
        { error: 'UPLOAD_WRONG_ENTITY', expectedRut: entity.rut, detectedRut: parsed.query.holderRut },
        422,
      );
    }

    const effectiveHours = Math.min(body.data.validForHours, 24);
    const validUntil = new Date(
      downloadTime.downloadedAt.getTime() + effectiveHours * 60 * 60 * 1000,
    );
    const committed = await commitRpetc(pool, session.scope, {
      parsed,
      status: body.data.status,
      effectiveAt: downloadTime.downloadedAt,
      validUntil,
      recordedBy: session.actorId,
      attestFreshDownload: body.data.attestFreshDownload,
    });

    return c.json({
      snapshotId: committed.batch.snapshotId,
      status: committed.status,
      effectiveAt: committed.effectiveAt.toISOString(),
      validUntil: committed.validUntil.toISOString(),
      coveredPeriod: committed.coveredPeriod,
      downloadTimestampOrigin: committed.downloadTimestampOrigin,
      parsedCessions: parsed.cessions.length,
      matchedCessions: committed.batch.matchedCount,
      unmatchedCessions: committed.batch.unmatchedCount,
      warnings: committed.warnings,
      reevaluated: committed.reevaluated,
    });
  });

  app.get('/api/reconciliation', async (c) => {
    const session = c.get('session');
    const rawResults = c.req.query('results');
    const results = rawResults
      ? rawResults
          .split(',')
          .map((r) => r.trim())
          .filter(Boolean)
          .map((r) => ControlResultSchema.safeParse(r))
          .filter((p) => p.success)
          .map((p) => p.data)
      : undefined;

    const rawLimit = c.req.query('limit');
    const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : undefined;
    const limit =
      parsedLimit !== undefined && Number.isFinite(parsedLimit) && parsedLimit > 0
        ? parsedLimit
        : undefined;

    const status = await listReconciliationStatus(pool, session.scope, {
      ...(results && results.length > 0 ? { results } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });

    return c.json({
      count: status.items.length,
      latestBankSnapshot: status.latestBankSnapshot,
      items: status.items,
    });
  });

  app.get('/api/reconciliation/pending-outflows', async (c) => {
    const session = c.get('session');
    const items = await listPendingBankOutflows(pool, session.scope);
    return c.json({ count: items.length, items });
  });

  app.post(
    '/api/reconciliation/pending-outflows/:id/assign',
    requireRoles(FINANCIAL_MUTATION_ROLES),
    async (c) => {
      const session = c.get('session');
      const parsedOutflowId = UuidParamSchema.safeParse(c.req.param('id'));
      if (!parsedOutflowId.success) {
        return c.json({ error: 'INVALID_OUTFLOW_ID' }, 400);
      }
      const rawJson = await parseJsonBody(c);
      if (!rawJson.ok) {
        return c.json({ error: 'INVALID_JSON' }, 400);
      }
      const body = AssignPendingOutflowBodySchema.safeParse(rawJson.data);
      if (!body.success) {
        return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);
      }

      try {
        const assigned = await assignUnmatchedBankOutflow(pool, session.scope, {
          unmatchedOutflowId: parsedOutflowId.data,
          obligationId: body.data.obligationId,
        });
        return c.json(
          {
            evidenceId: assigned.evidenceId,
            unmatchedOutflowId: assigned.unmatchedOutflowId,
            obligationId: assigned.obligationId,
            assessment: {
              id: assigned.assessment.id,
              controlKey: assigned.assessment.assessment.controlKey,
              result: assigned.assessment.assessment.result,
              reasonCode: assigned.assessment.assessment.reasonCode,
              summary: assigned.assessment.assessment.summary,
              netPayableClp: assigned.assessment.assessment.netPayableClp,
              totalPaidClp: assigned.assessment.assessment.totalPaidClp,
              remainingBalanceClp: assigned.assessment.assessment.remainingBalanceClp,
              recordedAt: assigned.assessment.recordedAt,
            },
          },
          201,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.startsWith('OBLIGATION_NOT_FOUND:')) {
          return c.json({ error: 'OBLIGATION_NOT_FOUND', detail: msg }, 404);
        }
        if (msg.startsWith('UNMATCHED_OUTFLOW_NOT_FOUND:')) {
          return c.json({ error: 'UNMATCHED_OUTFLOW_NOT_FOUND', detail: msg }, 404);
        }
        if (msg.startsWith('INVALID_TARGET_OBLIGATION_TYPE:')) {
          return c.json({ error: 'INVALID_TARGET_OBLIGATION_TYPE', detail: msg }, 400);
        }
        return c.json({ error: 'OUTFLOW_ASSIGN_FAILED', detail: msg }, 400);
      }
    },
  );

  app.get('/api/duplicates', async (c) => {
    const session = c.get('session');
    const rawResults = c.req.query('results');
    const results = rawResults
      ? rawResults
          .split(',')
          .map((r) => r.trim())
          .filter(Boolean)
          .map((r) => ControlResultSchema.safeParse(r))
          .filter((p) => p.success)
          .map((p) => p.data)
      : undefined;

    const rawWindowDays = c.req.query('windowDays');
    const parsedWindowDays =
      rawWindowDays !== undefined ? Number.parseInt(rawWindowDays, 10) : undefined;
    const windowDays =
      parsedWindowDays !== undefined &&
      Number.isFinite(parsedWindowDays) &&
      parsedWindowDays >= 0 &&
      parsedWindowDays <= 365
        ? parsedWindowDays
        : undefined;

    const rawLimit = c.req.query('limit');
    const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : undefined;
    const limit =
      parsedLimit !== undefined && Number.isFinite(parsedLimit) && parsedLimit > 0
        ? parsedLimit
        : undefined;

    const status = await listDuplicateStatus(pool, session.scope, {
      ...(results && results.length > 0 ? { results } : {}),
      ...(windowDays !== undefined ? { windowDays } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });

    return c.json({
      count: status.items.length,
      windowDays: status.windowDays,
      latestRcvSnapshot: status.latestRcvSnapshot,
      items: status.items,
    });
  });

  app.post('/api/duplicates/scan', requireRoles(FINANCIAL_MUTATION_ROLES), async (c) => {
    const session = c.get('session');
    const rawJson = await parseOptionalJsonBody(c);
    if (!rawJson.ok) {
      return c.json({ error: 'INVALID_JSON' }, 400);
    }

    const body = ScanDuplicatesBodySchema.safeParse(rawJson.data);
    if (!body.success) {
      return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);
    }

    const scan = await evaluateAndPersistDuplicates(pool, session.scope, {
      windowDays: body.data.windowDays,
    });

    return c.json({
      scannedCount: scan.scannedCount,
      windowDays: scan.windowDays,
      exceptionCount: scan.exceptionCount,
      cleanCount: scan.cleanCount,
      missingEvidenceCount: scan.missingEvidenceCount,
      notApplicableCount: scan.notApplicableCount,
      results: scan.assessments.map((a) => ({
        obligationId: a.obligationId,
        folio: a.folio,
        result: a.assessment.result,
        reasonCode: a.assessment.reasonCode,
        cleanValidUntil: a.assessment.cleanValidUntil
          ? a.assessment.cleanValidUntil.toISOString()
          : null,
      })),
    });
  });

  app.get('/api/claim-window', async (c) => {
    const session = c.get('session');
    const rawResults = c.req.query('results');
    const results = rawResults
      ? rawResults
          .split(',')
          .map((r) => r.trim())
          .filter(Boolean)
          .map((r) => ControlResultSchema.safeParse(r))
          .filter((p) => p.success)
          .map((p) => p.data)
      : undefined;

    const rawLimit = c.req.query('limit');
    const parsedLimit = rawLimit ? Number.parseInt(rawLimit, 10) : undefined;
    const limit =
      parsedLimit !== undefined && Number.isFinite(parsedLimit) && parsedLimit > 0
        ? parsedLimit
        : undefined;

    const status = await listClaimWindowStatus(pool, session.scope, {
      ...(results && results.length > 0 ? { results } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });

    return c.json({
      count: status.items.length,
      latestRcvSnapshot: status.latestRcvSnapshot,
      items: status.items,
    });
  });

  app.post('/api/claim-window/scan', requireRoles(FINANCIAL_MUTATION_ROLES), async (c) => {
    const session = c.get('session');
    const rawJson = await parseOptionalJsonBody(c);
    if (!rawJson.ok) {
      return c.json({ error: 'INVALID_JSON' }, 400);
    }

    const body = ScanClaimWindowBodySchema.safeParse(rawJson.data);
    if (!body.success) {
      return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);
    }

    const scan = await evaluateAndPersistClaimWindows(pool, session.scope, {
      urgentThresholdDays: body.data.urgentThresholdDays,
    });

    return c.json({
      scannedCount: scan.scannedCount,
      exceptionCount: scan.exceptionCount,
      cleanCount: scan.cleanCount,
      missingEvidenceCount: scan.missingEvidenceCount,
      notApplicableCount: scan.notApplicableCount,
      results: scan.assessments.map((a) => ({
        obligationId: a.obligationId,
        folio: a.folio,
        result: a.assessment.result,
        reasonCode: a.assessment.reasonCode,
        daysRemaining: a.assessment.daysRemaining,
        irrevocablyAccepted: a.assessment.irrevocablyAccepted,
        cleanValidUntil: a.assessment.cleanValidUntil
          ? a.assessment.cleanValidUntil.toISOString()
          : null,
      })),
    });
  });

  app.post('/api/ingest/bank-statement', requireRoles(DOCUMENT_CONTRIBUTION_ROLES), async (c) => {
    const session = c.get('session');
    const rawJson = await parseJsonBody(c);
    if (!rawJson.ok) {
      return c.json({ error: 'INVALID_JSON' }, 400);
    }
    const body = IngestBankStatementBodySchema.safeParse(rawJson.data);
    if (!body.success) {
      return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);
    }

    let parsed;
    try {
      parsed =
        body.data.format === 'csv'
          ? parseBankStatementCsv(body.data.content)
          : body.data.format === 'ofx'
            ? parseBankStatementOfx(body.data.content)
            : parseBankStatement(body.data.content);
    } catch (err) {
      return c.json(
        {
          error: 'INVALID_BANK_STATEMENT',
          detail: err instanceof Error ? err.message : String(err),
        },
        400,
      );
    }

    const now = new Date();
    const downloadTime = resolveSourceDownloadTime('bank_feed', body.data.downloadedAt, now);
    if (!downloadTime.ok) {
      return c.json({ error: downloadTime.error }, 400);
    }
    const effectiveHours = Math.min(body.data.validForHours, 24);
    let reconciled;
    try {
      reconciled = await commitBankStatement(pool, session.scope, {
        parsed,
        rawContent: body.data.content,
        ...(body.data.filename ? { filename: body.data.filename } : {}),
        status: body.data.status,
        effectiveAt: downloadTime.effectiveAt,
        validUntil: new Date(
          downloadTime.effectiveAt.getTime() + effectiveHours * 60 * 60 * 1000,
        ),
        recordedBy: session.actorId,
        attestFreshDownload: body.data.attestFreshDownload,
        downloadTimestampOrigin: downloadTime.origin,
      });
    } catch (err) {
      if (err instanceof WrongEntityUploadError) {
        return c.json(
          {
            error: 'UPLOAD_WRONG_ENTITY',
            expectedRut: err.expectedRut,
            detectedRut: err.detectedRut,
          },
          422,
        );
      }
      throw err;
    }

    return c.json({
      snapshotId: reconciled.snapshotId,
      detectedFormat: parsed.format,
      status: reconciled.status,
      effectiveAt: reconciled.effectiveAt.toISOString(),
      validUntil: reconciled.validUntil.toISOString(),
      coveredPeriod: reconciled.coveredPeriod,
      downloadTimestampOrigin: reconciled.downloadTimestampOrigin,
      payloadSha256: parsed.payloadSha256,
      totalTransactions: reconciled.totalTransactions,
      matchedCount: reconciled.matchedCount,
      unmatchedTransactions: reconciled.unmatchedTransactions,
      ambiguousTransactions: reconciled.ambiguousTransactions,
      warnings: reconciled.warnings,
      reevaluated: reconciled.assessments.map((a) => ({
        obligationId: a.obligationId,
        folio: a.folio,
        result: a.assessment.result,
        reasonCode: a.assessment.reasonCode,
        cleanValidUntil: a.assessment.cleanValidUntil
          ? a.assessment.cleanValidUntil.toISOString()
          : null,
      })),
    });
  });

  app.post('/api/obligations/:id/credit-notes', requireRoles(FINANCIAL_MUTATION_ROLES), async (c) => {
    const session = c.get('session');
    const parsedTargetId = UuidParamSchema.safeParse(c.req.param('id'));
    if (!parsedTargetId.success) {
      return c.json({ error: 'INVALID_OBLIGATION_ID' }, 400);
    }

    const rawJson = await parseJsonBody(c);
    if (!rawJson.ok) {
      return c.json({ error: 'INVALID_JSON' }, 400);
    }
    const body = LinkCreditNoteBodySchema.safeParse(rawJson.data);
    if (!body.success) {
      return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);
    }

    try {
      const linked = await linkCreditNoteToObligation(pool, session.scope, {
        creditNoteObligationId: body.data.creditNoteObligationId,
        targetObligationId: parsedTargetId.data,
      });

      return c.json(
        {
          linkId: linked.linkId,
          alreadyLinked: linked.alreadyLinked,
          targetObligationId: linked.targetObligationId,
          creditNoteObligationId: linked.creditNoteObligationId,
          assessment: {
            id: linked.assessment.id,
            controlKey: linked.assessment.assessment.controlKey,
            result: linked.assessment.assessment.result,
            reasonCode: linked.assessment.assessment.reasonCode,
            summary: linked.assessment.assessment.summary,
            cleanValidUntil: linked.assessment.assessment.cleanValidUntil,
            grossAmountClp: linked.assessment.assessment.grossAmountClp,
            creditNotesTotalClp: linked.assessment.assessment.creditNotesTotalClp,
            netPayableClp: linked.assessment.assessment.netPayableClp,
            totalPaidClp: linked.assessment.assessment.totalPaidClp,
            remainingBalanceClp: linked.assessment.assessment.remainingBalanceClp,
            recordedAt: linked.assessment.recordedAt,
          },
        },
        201,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith('OBLIGATION_NOT_FOUND:')) {
        return c.json({ error: 'OBLIGATION_NOT_FOUND', detail: msg }, 404);
      }
      if (
        msg.startsWith('CREDIT_NOTE_ALREADY_ALLOCATED:') ||
        msg.includes('CREDIT_NOTE_ALREADY_ALLOCATED')
      ) {
        return c.json({ error: 'CREDIT_NOTE_ALREADY_ALLOCATED', detail: msg }, 409);
      }
      if (
        msg.startsWith('CREDIT_NOTE_ISSUER_MISMATCH:') ||
        msg.includes('CREDIT_NOTE_ISSUER_MISMATCH')
      ) {
        return c.json({ error: 'CREDIT_NOTE_ISSUER_MISMATCH', detail: msg }, 400);
      }
      if (
        msg.startsWith('INVALID_CREDIT_NOTE_TYPE:') ||
        msg.startsWith('INVALID_TARGET_OBLIGATION_TYPE:') ||
        msg.startsWith('INVALID_CREDIT_NOTE_LINK:')
      ) {
        return c.json(
          { error: msg.split(':', 1)[0] ?? 'INVALID_CREDIT_NOTE_LINK', detail: msg },
          400,
        );
      }
      return c.json({ error: 'CREDIT_NOTE_LINK_FAILED', detail: msg }, 400);
    }
  });

  app.get('/api/queue', async (c) => {
    const session = c.get('session');
    const rawResults = c.req.query('results');
    const results = rawResults
      ? rawResults
          .split(',')
          .map((r) => r.trim())
          .filter(Boolean)
          .map((r) => ControlResultSchema.safeParse(r))
          .filter((p) => p.success)
          .map((p) => p.data)
      : undefined;

    const rawLimit = c.req.query('limit');
    const parsedLimit = rawLimit !== undefined ? Number.parseInt(rawLimit, 10) : undefined;
    const limit =
      parsedLimit !== undefined && Number.isFinite(parsedLimit)
        ? Math.min(Math.max(parsedLimit, 1), 500)
        : 100;

    const items = await listObligationsQueue(pool, session.scope, {
      ...(results && results.length > 0 ? { results } : {}),
      limit,
    });

    return c.json({ count: items.length, items });
  });

  app.get('/api/obligations/:id/audit', async (c) => {
    const session = c.get('session');
    const parsedId = UuidParamSchema.safeParse(c.req.param('id'));
    if (!parsedId.success) {
      return c.json({ error: 'INVALID_OBLIGATION_ID' }, 400);
    }

    const asOfRaw = c.req.query('asOf');
    const asOf = asOfRaw ? new Date(asOfRaw) : undefined;
    if (asOf && Number.isNaN(asOf.getTime())) {
      return c.json({ error: 'INVALID_AS_OF_TIMESTAMP' }, 400);
    }

    const pack = await getObligationAuditPack(pool, session.scope, parsedId.data, asOf);
    if (!pack) {
      return c.json({ error: 'NOT_FOUND' }, 404);
    }
    return c.json(pack);
  });

  app.get('/api/obligations/:id/audit-bundle', async (c) => {
    const session = c.get('session');
    const parsedId = UuidParamSchema.safeParse(c.req.param('id'));
    if (!parsedId.success) {
      return c.json({ error: 'INVALID_OBLIGATION_ID' }, 400);
    }

    const asOfRaw = c.req.query('asOf');
    const asOf = asOfRaw ? new Date(asOfRaw) : undefined;
    if (asOf && Number.isNaN(asOf.getTime())) {
      return c.json({ error: 'INVALID_AS_OF_TIMESTAMP' }, 400);
    }

    const bundle = await buildSignedAuditBundle(pool, session.scope, parsedId.data, {
      ...(asOf ? { asOf } : {}),
      signingSecret: draftSigningSecret,
      issuerLabel: 'cotejo-server',
    });
    if (!bundle) {
      return c.json({ error: 'NOT_FOUND' }, 404);
    }

    const safeFolio = bundle.payload.obligation.folio.replace(/[^a-zA-Z0-9._-]/g, '_');
    return new Response(JSON.stringify(bundle), {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'content-disposition': `attachment; filename="cotejo-audit-${safeFolio}.json"`,
        'x-cotejo-bundle-sha256': bundle.integrity.payloadSha256,
        'x-cotejo-bundle-signature': bundle.integrity.signature,
      },
    });
  });

  app.post('/api/audit-bundles/verify', async (c) => {
    const rawJson = await parseJsonBody(c);
    if (!rawJson.ok) {
      return c.json({ error: 'INVALID_JSON' }, 400);
    }
    const rawBody = rawJson.data;

    if (
      !rawBody ||
      typeof rawBody !== 'object' ||
      Array.isArray(rawBody) ||
      !('bundle' in rawBody)
    ) {
      return c.json({ error: 'INVALID_BODY' }, 400);
    }

    const verification = verifySignedAuditBundle(
      (rawBody as { bundle: unknown }).bundle,
      draftSigningSecret,
    );

    if (verification.valid) {
      return c.json(verification, 200);
    }
    return c.json(verification, 422);
  });

  app.post('/api/decisions', requireRoles(FINANCIAL_MUTATION_ROLES), async (c) => {
    const session = c.get('session');
    const rawJson = await parseJsonBody(c);
    if (!rawJson.ok) {
      return c.json({ error: 'INVALID_JSON' }, 400);
    }
    const body = RecordDecisionBodySchema.safeParse(rawJson.data);
    if (!body.success) {
      return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);
    }

    try {
      const dec = await recordDecision(pool, session.scope, {
        obligationId: body.data.obligationId,
        expectedAssessmentId: body.data.expectedAssessmentId,
        actorId: session.actorId,
        action: body.data.action,
        idempotencyKey: body.data.idempotencyKey,
        rationale: body.data.rationale,
      });
      return c.json(dec, 201);
    } catch (err) {
      const failure = decisionFailure(err);
      return c.json(failure.body, failure.status);
    }
  });

  const resolvedStepUpVerifier =
    verifyStepUpAuth ?? (authPool ? createBetterAuthStepUpVerifier(authPool) : undefined);
  const featureRouteDeps: FeatureRouteDeps = {
    pool,
    webBaseUrl,
    draftSigningSecret,
    draftLinkSecret,
    ...(authPool ? { authPool } : {}),
    ...(assistantLlm ? { assistantLlm } : {}),
    ...(receiptKeyring ? { receiptKeyring } : {}),
    ...(resolvedStepUpVerifier ? { verifyStepUpAuth: resolvedStepUpVerifier } : {}),
    ...(vault ? { vault } : {}),
  };

  registerFeatureRoutes(app, featureRouteDeps, { group: 'core_domain' });

  app.get('/api/policies', async (c) => {
    const session = c.get('session');
    const includeArchived = c.req.query('includeArchived') !== 'false';
    const allPolicies = await listRuleVersions(pool, session.scope);
    const policies = includeArchived
      ? allPolicies
      : allPolicies.filter((p) => p.mode !== 'archived');

    return c.json({ count: policies.length, policies });
  });

  app.post('/api/policies', requireRoles(FINANCIAL_MUTATION_ROLES), async (c) => {
    const session = c.get('session');
    const rawJson = await parseJsonBody(c);
    if (!rawJson.ok) {
      return c.json({ error: 'INVALID_JSON' }, 400);
    }
    const body = CreatePolicyBodySchema.safeParse(rawJson.data);
    if (!body.success) {
      return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);
    }

    try {
      const created = await createRuleVersion(pool, session.scope, {
        ruleKey: body.data.ruleKey,
        definition: body.data.definition,
        actorId: session.actorId,
      });
      return c.json(created, 201);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith('POLICY_ALREADY_EXISTS:') || msg.includes('duplicate key')) {
        return c.json({ error: 'POLICY_ALREADY_EXISTS', detail: msg }, 409);
      }
      return c.json({ error: 'POLICY_CREATE_FAILED', detail: msg }, 400);
    }
  });

  app.post('/api/policies/:ruleKey/shadow-outcome', requireRoles(FINANCIAL_MUTATION_ROLES), async (c) => {
    const session = c.get('session');
    const ruleKey = c.req.param('ruleKey');
    const rawJson = await parseJsonBody(c);
    if (!rawJson.ok) {
      return c.json({ error: 'INVALID_JSON' }, 400);
    }
    const body = RecordShadowOutcomeBodySchema.safeParse(rawJson.data);
    if (!body.success) {
      return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);
    }

    try {
      const updated = await recordShadowOutcome(pool, session.scope, {
        ruleKey,
        matched: body.data.matched,
        actorId: session.actorId,
      });
      return c.json(updated, 200);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith('POLICY_NOT_FOUND:')) {
        return c.json({ error: 'POLICY_NOT_FOUND', detail: msg }, 404);
      }
      if (msg.startsWith('POLICY_TRANSITION_DENIED:')) {
        return c.json(
          {
            error: 'POLICY_TRANSITION_DENIED',
            reason: msg.slice('POLICY_TRANSITION_DENIED:'.length),
            detail: msg,
          },
          409,
        );
      }
      return c.json({ error: 'POLICY_SHADOW_OUTCOME_FAILED', detail: msg }, 400);
    }
  });

  app.post('/api/policies/:ruleKey/transition', requireRoles(FINANCIAL_MUTATION_ROLES), async (c) => {
    const session = c.get('session');
    const ruleKey = c.req.param('ruleKey');
    const rawJson = await parseJsonBody(c);
    if (!rawJson.ok) {
      return c.json({ error: 'INVALID_JSON' }, 400);
    }
    const body = TransitionPolicyBodySchema.safeParse(rawJson.data);
    if (!body.success) {
      return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);
    }

    try {
      const transitioned = await transitionRuleMode(pool, session.scope, {
        ruleKey,
        targetMode: body.data.targetMode,
        actorId: session.actorId,
      });
      return c.json(transitioned, 200);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith('POLICY_NOT_FOUND:')) {
        return c.json({ error: 'POLICY_NOT_FOUND', detail: msg }, 404);
      }
      if (msg.startsWith('POLICY_TRANSITION_DENIED:')) {
        return c.json(
          {
            error: 'POLICY_TRANSITION_DENIED',
            reason: msg.slice('POLICY_TRANSITION_DENIED:'.length),
            detail: msg,
          },
          409,
        );
      }
      return c.json({ error: 'POLICY_TRANSITION_FAILED', detail: msg }, 400);
    }
  });

  // Governance & exit routes (portability + fail-closed Credential Vault metadata routes)
  registerFeatureRoutes(app, featureRouteDeps, { group: 'governance_and_exit' });

  // Read-only + draft-proposal Streamable HTTP MCP surface
  app.all('/mcp', async (c) => {
    let session: SessionContext | null = null;
    if (resolveMcpSession) {
      session = await resolveMcpSession(c.req.raw);
    } else if (hasBetterAuth) {
      session = await resolveMcpAuth(auth!, authPool!, c.req.raw);
    } else if (resolveSession) {
      session = await resolveSession(c.req.raw);
    }

    if (!session) {
      return c.json({ error: 'UNAUTHENTICATED' }, 401);
    }

    const mcpGuard = await verifyActiveEntityGuard(session, c.req.raw);
    if (!mcpGuard.ok) {
      return c.json(mcpGuard.body, mcpGuard.status);
    }

    const baseMcpScopes: McpApiKeyScope[] = session.scopes ?? ['mcp:read', 'mcp:draft'];
    const isScopedMcpApiKey =
      hasBetterAuth &&
      !resolveMcpSession &&
      /^Bearer\s+\S+/i.test(c.req.header('authorization')?.trim() ?? '') &&
      session.actorId.startsWith('mcp-key:');
    // Enforce both invitation capability ceiling and direct-membership role boundary on MCP:
    // - When entity invitations are active, require a single valid grant with BOTH a
    //   review-capable role and the `review` capability to keep `mcp:draft`.
    // - For non-API-key sessions (cookie or custom resolver), fail closed unless a
    //   review-capable role (`REVIEW_PROPOSAL_ROLES`) is explicitly present.
    const roleAllowsDraft =
      isScopedMcpApiKey ||
      (session.role !== undefined &&
        (REVIEW_PROPOSAL_ROLES as readonly string[]).includes(session.role));
    const hasReviewGrant = mcpGuard.effectiveGrants
      ? mcpGuard.effectiveGrants.some(
          (g) =>
            (REVIEW_PROPOSAL_ROLES as readonly string[]).includes(g.role) &&
            g.capabilities.includes('review'),
        )
      : roleAllowsDraft &&
        (!mcpGuard.effectiveCapabilities || mcpGuard.effectiveCapabilities.includes('review'));
    const mcpScopes: McpApiKeyScope[] = hasReviewGrant
      ? baseMcpScopes
      : baseMcpScopes.filter((s) => s !== 'mcp:draft');

    const mcpServer = createCotejoMcpServer({
      pool,
      scope: session.scope,
      webBaseUrl,
      draftSigningSecret: draftLinkSecret,
      scopes: mcpScopes,
    });

    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse: true,
    });

    await mcpServer.connect(transport);
    try {
      return await transport.handleRequest(c.req.raw);
    } finally {
      await transport.close();
      await mcpServer.close();
    }
  });

  return app;
}
