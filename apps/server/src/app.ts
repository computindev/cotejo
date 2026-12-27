import { createHash } from 'node:crypto';
import { Hono, type MiddlewareHandler } from 'hono';
import type pg from 'pg';
import { z } from 'zod';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import {
  buildPaymentBatchCsv,
  parseBankStatement,
  parseBankStatementCsv,
  parseBankStatementOfx,
  parseSiiRcvCsv,
  parseSiiRpetcCsv,
  parseSiiRpetcXml,
  toBankTransactionInputs,
} from '@cotejo/adapters';
import {
  ControlResultSchema,
  RuleDefinitionSchema,
  RuleModeSchema,
  type ControlResult,
  type DocumentType,
} from '@cotejo/core';
import {
  buildSignedAuditBundle,
  createMcpApiKey,
  createRuleVersion,
  evaluateAndPersistCession,
  evaluateAndPersistClaimWindows,
  evaluateAndPersistDuplicates,
  findAlreadyExportedObligations,
  findPaymentBatchByIdempotencyKey,
  getObligationAuditPack,
  ingestBankStatementAndReconcile,
  ingestObligationsBatchAtomic,
  linkCreditNoteToObligation,
  listAllEntityObligationIds,
  listClaimWindowStatus,
  listDuplicateStatus,
  listMcpApiKeys,
  listObligationsQueue,
  listPaymentBatches,
  listReconciliationStatus,
  listRuleVersions,
  MCP_ALLOWED_SCOPES,
  recordDecision,
  recordPaymentBatch,
  recordRpetcBatchAtomic,
  recordShadowOutcome,
  recordSourceSnapshot,
  revokeMcpApiKey,
  transitionRuleMode,
  verifySignedAuditBundle,
  verifyUserMembership,
  withTenantTx,
  type McpApiKeyScope,
  type PaymentBatchItemInput,
  type TenantScope,
} from '@cotejo/db';
import {
  createCotejoMcpServer,
  verifyDecisionDraftToken,
} from '@cotejo/mcp';
import {
  formatSessionApiResponse,
  resolveHumanSession,
  resolveMcpAuth,
  serializeActiveEntityCookie,
  serializeClearActiveEntityCookie,
  type CotejoAuth,
} from './auth.js';
import { jsonCsrfGuard } from './csrf.js';
import { httpTelemetryMiddleware, type TelemetrySink } from './telemetry.js';
import { registerVaultRoutes, type VaultServicePort } from './vault-routes.js';

export interface SessionContext {
  actorId: string;
  userId?: string;
  role?: string;
  scopes?: Array<'mcp:read' | 'mcp:draft'>;
  scope: TenantScope;
}

export const FINANCIAL_MUTATION_ROLES = [
  'owner',
  'admin',
  'cfo',
  'controller',
] as const;

export const API_KEY_ADMIN_ROLES = ['owner', 'admin', 'cfo'] as const;

async function parseJsonBody(
  c: { req: { json: () => Promise<unknown> } },
): Promise<{ ok: true; data: unknown } | { ok: false }> {
  try {
    return { ok: true, data: await c.req.json() };
  } catch {
    return { ok: false };
  }
}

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

export function requireRoles(
  allowedRoles: readonly string[],
): MiddlewareHandler<{ Variables: { session: SessionContext } }> {
  const allowed = new Set(allowedRoles);
  return async (c, next) => {
    const session = c.get('session');
    const currentRole = session?.role ?? 'unknown';
    if (!allowed.has(currentRole)) {
      return c.json(
        {
          error: 'FORBIDDEN_ROLE',
          requiredRoles: [...allowedRoles],
          currentRole,
        },
        403,
      );
    }
    await next();
  };
}

export interface CreateServerOptions {
  pool: pg.Pool;
  allowedOrigins: string[];
  webBaseUrl: string;
  draftSigningSecret: string;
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
}

const IngestRcvBodySchema = z.object({
  csv: z.string().min(1),
  source: z.string().min(1).default('sii_rcv_csv'),
});

const IngestRpetcBodySchema = z.object({
  format: z.enum(['csv', 'xml']),
  content: z.string().min(1),
  status: z.enum(['complete', 'partial', 'failed']).default('complete'),
  validForHours: z.number().positive().max(168).default(24),
});

const IngestBankStatementBodySchema = z.object({
  format: z.enum(['auto', 'csv', 'ofx']).default('auto'),
  content: z.string().min(1),
  status: z.enum(['complete', 'partial', 'failed']).default('complete'),
  validForHours: z.number().positive().max(168).default(24),
});

const LinkCreditNoteBodySchema = z.object({
  creditNoteObligationId: z.string().uuid(),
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

const ExportBatchBodySchema = z.object({
  obligationIds: z.array(z.string().uuid()).min(1).max(500),
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
  allowReexport: z.boolean().default(false),
  bankFormat: z.string().trim().min(1).max(64).default('cl_standard_csv_v1'),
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
    auth,
    authPool,
    resolveSession,
    resolveMcpSession,
    onEvent,
    vault,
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
    }),
  );

  // Explicit CSRF protection on all mutating /api/* routes (including JSON & Better-auth mutations)
  app.use('/api/*', jsonCsrfGuard(allowedOrigins));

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

    if (resolveSession) {
      const session = await resolveSession(c.req.raw);
      if (!session) {
        return c.json({ error: 'UNAUTHENTICATED' }, 401);
      }
      c.set('session', {
        ...session,
        role: session.role ?? 'owner',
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

    c.set('session', {
      actorId: resolved.user.email,
      userId: resolved.user.id,
      role: resolved.activeMembership.role,
      scopes: ['mcp:read', 'mcp:draft'],
      scope: {
        tenantId: resolved.activeMembership.tenantId,
        legalEntityId: resolved.activeMembership.legalEntityId,
      },
    });
    await next();
  });

  // -------------------------------------------------------------------------
  // Better-auth local PG17 sessions, multi-RUT switching & scoped MCP API keys
  // -------------------------------------------------------------------------
  if (auth && authPool) {
    app.get('/api/session', async (c) => {
      const resolved = await resolveHumanSession(auth, authPool, c.req.raw);
      if (!resolved) {
        return c.json({ error: 'UNAUTHENTICATED' }, 401);
      }
      return c.json(formatSessionApiResponse(resolved));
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

      c.header(
        'Set-Cookie',
        serializeActiveEntityCookie(
          { tenantId: verified.tenantId, legalEntityId: verified.legalEntityId },
          secureCookies,
        ),
      );

      return c.json(
        formatSessionApiResponse({
          user: resolved.user,
          memberships: resolved.memberships,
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

  app.post('/api/ingest/rcv', requireRoles(FINANCIAL_MUTATION_ROLES), async (c) => {
    const session = c.get('session');
    const rawJson = await parseJsonBody(c);
    if (!rawJson.ok) {
      return c.json({ error: 'INVALID_JSON' }, 400);
    }
    const body = IngestRcvBodySchema.safeParse(rawJson.data);
    if (!body.success) {
      return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);
    }

    const parsed = parseSiiRcvCsv(body.data.csv);

    const batch = await ingestObligationsBatchAtomic(pool, session.scope, {
      source: body.data.source,
      items: parsed.rows.map((row) => ({
        issuerRut: row.issuerRut,
        folio: row.folio,
        documentType: row.documentType,
        amountClp: row.amountClp,
        issuedAt: row.issuedAt,
        effectiveAt: row.effectiveAt,
        siiReceivedAt: row.siiReceivedAt,
        source: body.data.source,
        rawHash: row.rawHash,
      })),
    });

    const results = batch.results.map((item) => ({
      obligationId: item.obligationId,
      folio: item.folio,
      isDuplicate: item.isDuplicate,
      assessmentResult: item.assessmentResult,
      assessmentId: item.assessmentId,
    }));

    const rcvNow = new Date();
    const rcvValidUntil = new Date(rcvNow.getTime() + 24 * 60 * 60 * 1000);
    const rcvSnapshotStatus: 'complete' | 'partial' =
      parsed.warnings.length > 0 ? 'partial' : 'complete';
    await recordSourceSnapshot(pool, session.scope, {
      source: 'sii_rcv',
      status: rcvSnapshotStatus,
      effectiveAt: rcvNow,
      validUntil: rcvValidUntil,
      payloadSha256: parsed.payloadSha256,
    });
    await evaluateAndPersistDuplicates(pool, session.scope);
    await evaluateAndPersistClaimWindows(pool, session.scope);

    return c.json({
      ingestedCount: results.length,
      snapshotStatus: rcvSnapshotStatus,
      warnings: parsed.warnings,
      payloadSha256: parsed.payloadSha256,
      results,
    });
  });

  app.post('/api/ingest/rpetc', requireRoles(FINANCIAL_MUTATION_ROLES), async (c) => {
    const session = c.get('session');
    const rawJson = await parseJsonBody(c);
    if (!rawJson.ok) {
      return c.json({ error: 'INVALID_JSON' }, 400);
    }
    const body = IngestRpetcBodySchema.safeParse(rawJson.data);
    if (!body.success) {
      return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);
    }

    const parsed =
      body.data.format === 'xml'
        ? parseSiiRpetcXml(body.data.content)
        : parseSiiRpetcCsv(body.data.content);

    const effectiveStatus: 'complete' | 'partial' | 'failed' =
      body.data.status === 'complete' && parsed.warnings.length > 0
        ? 'partial'
        : body.data.status;

    const now = new Date();
    const validUntil = new Date(
      now.getTime() + body.data.validForHours * 60 * 60 * 1000,
    );

    const batch = await recordRpetcBatchAtomic(pool, session.scope, {
      status: effectiveStatus,
      effectiveAt: now,
      validUntil,
      payloadSha256: parsed.payloadSha256,
      cessions: parsed.cessions.map((ces) => ({
        issuerRut: ces.issuerRut,
        documentType: ces.documentType,
        folio: ces.folio,
        cessionaireRut: ces.cessionaireRut,
        cessionaireName: ces.cessionaireName,
        effectiveAt: ces.effectiveAt,
      })),
    });

    // Re-evaluate remaining obligations in entity scope via keyset pagination (no 500-row cap),
    // preserving the atomic in-tx re-evaluation results (and supersededDecisionIds) for matched cessions.
    const matchedReevaluated = batch.reevaluatedMatched ?? [];
    const alreadyReevaluated = new Set(matchedReevaluated.map((r) => r.obligationId));
    const reevaluated: Array<{
      obligationId: string;
      result: string;
      supersededDecisionIds: string[];
    }> = matchedReevaluated.map((r) => ({
      obligationId: r.obligationId,
      result: r.result,
      supersededDecisionIds: r.supersededDecisionIds,
    }));

    const allObligationIds = await listAllEntityObligationIds(pool, session.scope);
    for (const obligationId of allObligationIds) {
      if (alreadyReevaluated.has(obligationId)) {
        continue;
      }
      const ass = await evaluateAndPersistCession(pool, session.scope, obligationId);
      reevaluated.push({
        obligationId,
        result: ass.assessment.result,
        supersededDecisionIds: ass.supersededDecisionIds,
      });
    }

    return c.json({
      snapshotId: batch.snapshotId,
      status: effectiveStatus,
      validUntil: validUntil.toISOString(),
      parsedCessions: parsed.cessions.length,
      matchedCessions: batch.matchedCount,
      unmatchedCessions: batch.unmatchedCount,
      warnings: parsed.warnings,
      reevaluated,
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

  app.post('/api/ingest/bank-statement', requireRoles(FINANCIAL_MUTATION_ROLES), async (c) => {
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

    const nonDedupWarnings = parsed.warnings.filter(
      (w) => !/duplicate (?:bank operation ID|FITID) .+ deduplicated$/i.test(w),
    );
    const effectiveStatus: 'complete' | 'partial' | 'failed' =
      body.data.status === 'complete' &&
      (nonDedupWarnings.length > 0 ||
        (parsed.transactions.length === 0 && parsed.warnings.length > 0))
        ? 'partial'
        : body.data.status;

    const now = new Date();
    const validUntil = new Date(
      now.getTime() + body.data.validForHours * 60 * 60 * 1000,
    );

    const txInputs = toBankTransactionInputs(parsed.transactions, {
      sourceSnapshotId: 'pending',
      recordedAt: now,
    });
    const rawHashById = new Map(parsed.transactions.map((tx) => [tx.id, tx.rawHash]));
    const transactionsWithHashes = txInputs.map((tx) => {
      const rawHash = rawHashById.get(tx.id);
      return rawHash ? { ...tx, rawHash } : tx;
    });

    const reconciled = await ingestBankStatementAndReconcile(pool, session.scope, {
      transactions: transactionsWithHashes,
      status: effectiveStatus,
      validUntil,
      payloadSha256: parsed.payloadSha256,
      effectiveAt: now,
    });

    return c.json({
      snapshotId: reconciled.snapshotId,
      detectedFormat: parsed.format,
      status: reconciled.status,
      validUntil: reconciled.validUntil.toISOString(),
      payloadSha256: parsed.payloadSha256,
      totalTransactions: reconciled.totalTransactions,
      matchedCount: reconciled.matchedCount,
      unmatchedTransactions: reconciled.unmatchedTransactions,
      ambiguousTransactions: reconciled.ambiguousTransactions,
      warnings: parsed.warnings,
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

  app.get('/api/drafts/verify', (c) => {
    const session = c.get('session');
    const token = c.req.query('token');
    if (!token) {
      return c.json({ error: 'MISSING_TOKEN' }, 400);
    }
    try {
      const draft = verifyDecisionDraftToken(token, draftSigningSecret);
      if (
        draft.tenantId !== session.scope.tenantId ||
        draft.legalEntityId !== session.scope.legalEntityId
      ) {
        return c.json({ error: 'DRAFT_SCOPE_MISMATCH' }, 403);
      }
      return c.json({ valid: true, draft });
    } catch (err) {
      return c.json(
        { error: err instanceof Error ? err.message : 'INVALID_DRAFT' },
        400,
      );
    }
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
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('STALE_ASSESSMENT_CAS')) {
        return c.json({ error: 'STALE_ASSESSMENT_CAS', detail: msg }, 409);
      }
      if (msg.includes('APPROVAL_REQUIRES_FRESH_CLEAN')) {
        return c.json({ error: 'APPROVAL_REQUIRES_FRESH_CLEAN', detail: msg }, 409);
      }
      if (msg.includes('duplicate key') || msg.includes('idempotency_key')) {
        return c.json({ error: 'DUPLICATE_IDEMPOTENCY_KEY' }, 409);
      }
      return c.json({ error: 'DECISION_FAILED', detail: msg }, 400);
    }
  });

  app.get('/api/export/payment-batches', async (c) => {
    const session = c.get('session');
    const rawLimit = c.req.query('limit');
    const parsedLimit = rawLimit !== undefined ? Number.parseInt(rawLimit, 10) : undefined;
    const limit =
      parsedLimit !== undefined && Number.isFinite(parsedLimit)
        ? Math.min(Math.max(parsedLimit, 1), 200)
        : 50;

    const batches = await listPaymentBatches(pool, session.scope, { limit });
    return c.json({ count: batches.length, batches });
  });

  app.post('/api/export/payment-batch', requireRoles(FINANCIAL_MUTATION_ROLES), async (c) => {
    const session = c.get('session');
    const rawJson = await parseJsonBody(c);
    if (!rawJson.ok) {
      return c.json({ error: 'INVALID_JSON' }, 400);
    }
    const body = ExportBatchBodySchema.safeParse(rawJson.data);
    if (!body.success) {
      return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);
    }

    const uniqueIds = new Set(body.data.obligationIds);
    if (uniqueIds.size !== body.data.obligationIds.length) {
      return c.json({ error: 'DUPLICATE_OBLIGATION_IDS' }, 400);
    }

    const sortedRequestedIds = [...body.data.obligationIds].sort();
    const exportedByEmail = session.actorId;
    const exportedByUserId = session.userId ?? session.actorId;

    const exportOutcome = await withTenantTx(
      pool,
      session.scope,
      async (client) => {
        // 1. Idempotency check FIRST inside the serialized entity-locked transaction
        if (body.data.idempotencyKey !== undefined) {
          const existing = await findPaymentBatchByIdempotencyKey(
            client,
            session.scope,
            body.data.idempotencyKey,
          );
          if (existing) {
            const existingSortedIds = existing.items.map((item) => item.obligationId).sort();
            const sameObligations =
              existingSortedIds.length === sortedRequestedIds.length &&
              existingSortedIds.every((id, idx) => id === sortedRequestedIds[idx]);
            const sameBankFormat = existing.bankFormat === body.data.bankFormat;

            if (!sameObligations || !sameBankFormat) {
              return {
                kind: 'idempotency_conflict' as const,
                batchId: existing.id,
              };
            }

            // Reconstruct the exact CSV from immutable ledger rows recorded in this batch
            const itemByOblId = new Map(existing.items.map((item) => [item.obligationId, item]));
            const replayOblRes = await client.query<{
              id: string;
              issuer_rut: string;
              document_type: DocumentType;
              folio: string;
            }>(
              `SELECT id, issuer_rut, document_type, folio
                 FROM obligations
                WHERE id = ANY($1::uuid[])`,
              [existingSortedIds],
            );
            const replayAssRes = await client.query<{
              id: string;
              result: ControlResult;
              reason_code: string;
              clean_valid_until: Date | null;
            }>(
              `SELECT id, result, reason_code, clean_valid_until
                 FROM assessments
                WHERE id = ANY($1::uuid[])`,
              [existing.items.map((item) => item.assessmentId)],
            );

            const replayOblById = new Map(replayOblRes.rows.map((r) => [r.id, r]));
            const replayAssById = new Map(replayAssRes.rows.map((r) => [r.id, r]));

            const replayCandidates = body.data.obligationIds.map((id) => {
              const recordedItem = itemByOblId.get(id)!;
              const obl = replayOblById.get(id)!;
              const ass = replayAssById.get(recordedItem.assessmentId)!;
              return {
                obligationId: obl.id,
                issuerRut: obl.issuer_rut,
                documentType: obl.document_type,
                folio: obl.folio,
                amountClp: recordedItem.netAmountClp,
                latestAssessment: {
                  id: ass.id,
                  result: ass.result,
                  reasonCode: ass.reason_code,
                  cleanValidUntil: ass.clean_valid_until,
                },
                latestDecision: {
                  id: recordedItem.decisionId,
                  action: 'approve_for_payment',
                  status: 'active',
                },
              };
            });

            // Use the earliest cleanValidUntil from the recorded assessments so replay
            // reconstructs the originally validated batch deterministically even after TTL expiry.
            const earliestValidUntilMs = replayCandidates.reduce(
              (minMs, cand) =>
                cand.latestAssessment.cleanValidUntil
                  ? Math.min(minMs, cand.latestAssessment.cleanValidUntil.getTime())
                  : minMs,
              new Date(existing.recordedAt).getTime(),
            );
            const replayedExport = buildPaymentBatchCsv(
              replayCandidates,
              new Date(earliestValidUntilMs),
            );
            if (!replayedExport.ok) {
              throw new Error(
                `PAYMENT_BATCH_REPLAY_INTEGRITY_ERROR: failed to reconstruct recorded batch ${existing.id}`,
              );
            }

            return {
              kind: 'replayed' as const,
              batch: existing,
              csv: replayedExport.csv,
            };
          }
        }

        // 2. Existing fail-closed control checks (M8 + Hard Invariant #6)
        const nowRes = await client.query<{ ts: Date }>('SELECT clock_timestamp() AS ts');
        const exportedAt = nowRes.rows[0]!.ts;

        const oblRes = await client.query<{
          id: string;
          issuer_rut: string;
          document_type: DocumentType;
          folio: string;
          amount_clp: string;
        }>(
          `SELECT id, issuer_rut, document_type, folio, amount_clp
             FROM obligations
            WHERE id = ANY($1::uuid[])`,
          [body.data.obligationIds],
        );

        const cnRes = await client.query<{
          obligation_id: string;
          credit_notes_total_clp: string;
        }>(
          `WITH distinct_cn AS (
             SELECT DISTINCT
               ol.to_obligation_id AS obligation_id,
               cn.id AS credit_note_id,
               cn.amount_clp
             FROM obligation_links ol
             JOIN obligations cn
               ON cn.tenant_id = ol.tenant_id
              AND cn.legal_entity_id = ol.legal_entity_id
              AND cn.id = ol.from_obligation_id
             WHERE ol.link_type = 'credit_note'
               AND cn.document_type = 'dte_61'
               AND ol.to_obligation_id = ANY($1::uuid[])
           )
           SELECT obligation_id,
                  COALESCE(SUM(amount_clp), 0)::text AS credit_notes_total_clp
             FROM distinct_cn
            GROUP BY obligation_id`,
          [body.data.obligationIds],
        );

        const assessRes = await client.query<{
          id: string;
          obligation_id: string;
          control_key: string;
          result: ControlResult;
          reason_code: string;
          clean_valid_until: Date | null;
          recorded_at: Date;
        }>(
          `SELECT DISTINCT ON (obligation_id, control_key)
             id,
             obligation_id,
             control_key,
             result,
             reason_code,
             clean_valid_until,
             recorded_at
           FROM assessments
           WHERE obligation_id = ANY($1::uuid[])
             AND control_key IN (
               'cl.sii.rpetc_cession',
               'cl.bank.reconciliation',
               'cl.duplicate_obligation',
               'cl.sii_8day_claim_window'
             )
           ORDER BY obligation_id, control_key, recorded_at DESC`,
          [body.data.obligationIds],
        );

        const cessionEvRes = await client.query<{
          obligation_id: string;
          latest_cession_recorded_at: Date;
        }>(
          `SELECT obligation_id,
                  MAX(recorded_at) AS latest_cession_recorded_at
             FROM evidence
            WHERE obligation_id = ANY($1::uuid[])
              AND kind = 'sii_rpetc_cession'
            GROUP BY obligation_id`,
          [body.data.obligationIds],
        );

        const decRes = await client.query<{
          id: string;
          obligation_id: string;
          action: string;
          status: string;
        }>(
          `SELECT DISTINCT ON (d.obligation_id)
             d.id,
             d.obligation_id,
             d.action,
             de.status
           FROM decisions d
           JOIN decision_events de
             ON de.tenant_id = d.tenant_id
            AND de.legal_entity_id = d.legal_entity_id
            AND de.decision_id = d.id
           WHERE d.obligation_id = ANY($1::uuid[])
           ORDER BY d.obligation_id, d.recorded_at DESC, de.recorded_at DESC`,
          [body.data.obligationIds],
        );

        const oblById = new Map(oblRes.rows.map((r) => [r.id, r]));
        const creditNotesByObl = new Map(
          cnRes.rows.map((r) => [r.obligation_id, Number(r.credit_notes_total_clp)]),
        );
        const latestCessionEvByObl = new Map(
          cessionEvRes.rows.map((r) => [r.obligation_id, r.latest_cession_recorded_at]),
        );
        const latestDecisionByObl = new Map(
          decRes.rows.map((r) => [r.obligation_id, r]),
        );
        const assessByOblAndControl = new Map<
          string,
          Map<
            string,
            {
              id: string;
              result: ControlResult;
              reasonCode: string;
              cleanValidUntil: Date | null;
              recordedAt: Date;
            }
          >
        >();
        for (const row of assessRes.rows) {
          let byControl = assessByOblAndControl.get(row.obligation_id);
          if (!byControl) {
            byControl = new Map();
            assessByOblAndControl.set(row.obligation_id, byControl);
          }
          byControl.set(row.control_key, {
            id: row.id,
            result: row.result,
            reasonCode: row.reason_code,
            cleanValidUntil: row.clean_valid_until,
            recordedAt: row.recorded_at,
          });
        }

        const extraBlockedItems: Array<{
          obligationId: string;
          folio: string;
          reason: string;
        }> = [];
        const amountsByOblId = new Map<
          string,
          { grossAmountClp: number; creditNoteDeductionClp: number; netAmountClp: number }
        >();

        const candidates = body.data.obligationIds.map((id) => {
          const obl = oblById.get(id);
          if (!obl) {
            return {
              obligationId: id,
              issuerRut: 'unknown',
              documentType: 'other' as const,
              folio: 'unknown',
              amountClp: 0,
              latestAssessment: null,
              latestDecision: null,
            };
          }

          const controls = assessByOblAndControl.get(id);
          const c1 = controls?.get('cl.sii.rpetc_cession') ?? null;
          const c2 = controls?.get('cl.bank.reconciliation') ?? null;
          const c3 = controls?.get('cl.duplicate_obligation') ?? null;
          const c4 = controls?.get('cl.sii_8day_claim_window') ?? null;
          const latestDec = latestDecisionByObl.get(id) ?? null;

          const grossClp = Number(obl.amount_clp);
          const creditNotesClp = creditNotesByObl.get(id) ?? 0;
          const netPayableClp = Math.max(0, grossClp - creditNotesClp);
          amountsByOblId.set(id, {
            grossAmountClp: grossClp,
            creditNoteDeductionClp: creditNotesClp,
            netAmountClp: netPayableClp,
          });

          if (netPayableClp <= 0) {
            extraBlockedItems.push({
              obligationId: id,
              folio: obl.folio,
              reason: 'NET_PAYABLE_ZERO_OR_FULLY_CREDITED',
            });
          }

          const latestCessionEvAt = latestCessionEvByObl.get(id);
          if (latestCessionEvAt && c1 && c1.result === 'clean') {
            extraBlockedItems.push({
              obligationId: id,
              folio: obl.folio,
              reason: 'UNASSESSED_RPETC_CESSION_EVIDENCE',
            });
          }

          if (
            c3 &&
            c3.result === 'exception' &&
            (c3.reasonCode === 'ECONOMIC_DUPLICATE_CANDIDATE' ||
              c3.reasonCode === 'DOCUMENTARY_AMOUNT_MISMATCH')
          ) {
            extraBlockedItems.push({
              obligationId: id,
              folio: obl.folio,
              reason: `DUPLICATE_OBLIGATION_BLOCKED:${c3.reasonCode}`,
            });
          }

          if (
            c4 &&
            c4.result === 'exception' &&
            c4.reasonCode === 'CREDIT_NOTE_INOPONIBLE_LEY_19983'
          ) {
            extraBlockedItems.push({
              obligationId: id,
              folio: obl.folio,
              reason: `CLAIM_WINDOW_BLOCKED:${c4.reasonCode}`,
            });
          }

          if (
            c2 &&
            c2.result === 'exception' &&
            (c2.reasonCode === 'DUPLICATE_PAYMENT_DETECTED' ||
              c2.reasonCode === 'OVERPAYMENT_IGNORING_CREDIT_NOTE')
          ) {
            extraBlockedItems.push({
              obligationId: id,
              folio: obl.folio,
              reason: `RECONCILIATION_BLOCKED:${c2.reasonCode}`,
            });
          }

          return {
            obligationId: obl.id,
            issuerRut: obl.issuer_rut,
            documentType: obl.document_type,
            folio: obl.folio,
            amountClp: netPayableClp,
            latestAssessment: c1
              ? {
                  id: c1.id,
                  result: c1.result,
                  reasonCode: c1.reasonCode,
                  cleanValidUntil: c1.cleanValidUntil,
                }
              : null,
            latestDecision: latestDec
              ? {
                  id: latestDec.id,
                  action: latestDec.action,
                  status: latestDec.status,
                }
              : null,
          };
        });

        const exported = buildPaymentBatchCsv(candidates, exportedAt);
        if (!exported.ok || extraBlockedItems.length > 0) {
          const blockedItems = [
            ...(exported.ok ? [] : exported.blockedItems),
            ...extraBlockedItems,
          ];
          return {
            kind: 'blocked' as const,
            blockedItems,
          };
        }

        // 3. Fail-closed re-export protection (unless allowReexport: true is explicitly passed)
        if (!body.data.allowReexport) {
          const alreadyExported = await findAlreadyExportedObligations(
            client,
            session.scope,
            body.data.obligationIds,
          );
          if (alreadyExported.length > 0) {
            return {
              kind: 'already_exported' as const,
              alreadyExported,
            };
          }
        }

        // 4. Record immutable payment batch inside the SAME serialized transaction
        const csvSha256 = createHash('sha256').update(exported.csv, 'utf8').digest('hex');
        const batchItems: PaymentBatchItemInput[] = candidates.map((cand) => {
          const amounts = amountsByOblId.get(cand.obligationId)!;
          return {
            obligationId: cand.obligationId,
            decisionId: cand.latestDecision!.id,
            assessmentId: cand.latestAssessment!.id,
            grossAmountClp: amounts.grossAmountClp,
            creditNoteDeductionClp: amounts.creditNoteDeductionClp,
            netAmountClp: amounts.netAmountClp,
          };
        });

        const batch = await recordPaymentBatch(client, session.scope, {
          idempotencyKey: body.data.idempotencyKey ?? null,
          bankFormat: body.data.bankFormat,
          rowCount: exported.exportedCount,
          totalAmountClp: exported.totalAmountClp,
          csvSha256,
          exportedByUserId,
          exportedByEmail,
          items: batchItems,
        });

        return {
          kind: 'exported' as const,
          batch,
          csv: exported.csv,
        };
      },
      { serializeEntityWrites: true },
    );

    if (exportOutcome.kind === 'idempotency_conflict') {
      return c.json(
        {
          error: 'IDEMPOTENCY_CONFLICT',
          message:
            'Idempotency key was already used with a different set of obligations or bank format.',
          batchId: exportOutcome.batchId,
        },
        409,
      );
    }

    if (exportOutcome.kind === 'already_exported') {
      return c.json(
        {
          error: 'ALREADY_EXPORTED_OBLIGATIONS',
          message:
            'One or more obligations have already been exported in a prior payment batch. Pass allowReexport: true to explicitly record a new payment batch.',
          alreadyExported: exportOutcome.alreadyExported,
        },
        409,
      );
    }

    if (exportOutcome.kind === 'blocked') {
      return c.json(
        {
          error: 'PAYMENT_BATCH_BLOCKED',
          blockedItems: exportOutcome.blockedItems,
        },
        409,
      );
    }

    return new Response(exportOutcome.csv, {
      status: 200,
      headers: {
        'content-type': 'text/csv; charset=utf-8',
        'x-cotejo-exported-count': String(exportOutcome.batch.rowCount),
        'x-cotejo-total-clp': String(exportOutcome.batch.totalAmountClp),
        'x-cotejo-batch-id': exportOutcome.batch.id,
        'x-cotejo-batch-sha256': exportOutcome.batch.csvSha256,
        'x-cotejo-batch-replayed': exportOutcome.kind === 'replayed' ? 'true' : 'false',
      },
    });
  });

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

  // Credential Vault metadata & Kody Lock routes (fail-closed 503 if vault unconfigured)
  registerVaultRoutes(app, {
    ...(vault ? { vault } : {}),
    requireRoles,
  });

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

    const mcpScopes: McpApiKeyScope[] = session.scopes ?? ['mcp:read', 'mcp:draft'];

    const mcpServer = createCotejoMcpServer({
      pool,
      scope: session.scope,
      webBaseUrl,
      draftSigningSecret,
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
