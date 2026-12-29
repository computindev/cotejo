import { createHash } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import { CopilotDecisionActionSchema, formatApprovalDigest } from '@cotejo/core';
import {
  evaluateUserEntityInvitation,
  findDecisionByIdempotencyKey,
  getEntityProfile,
  loadSemaforo,
  recordDecision,
  verifyUserMembership,
} from '@cotejo/db';
import {
  createDecisionDraft,
  loadDraftSubject,
  verifyDecisionDraftToken,
  type DecisionDraftPayload,
} from '@cotejo/mcp';
import {
  decisionFailure,
  FINANCIAL_MUTATION_ROLES,
  parseJsonBody,
  requireRoles,
  REVIEW_PROPOSAL_ROLES,
  sessionSatisfiesRoleAndCapability,
  type CotejoHono,
  type SessionContext,
} from './http.js';

const RationaleSchema = z.string().trim().min(3).max(1000);
const TokenSchema = z.string().min(1).max(8192);

const CreateDraftBodySchema = z.object({
  obligationId: z.string().uuid(),
  expectedAssessmentId: z.string().uuid(),
  proposedAction: CopilotDecisionActionSchema,
  rationale: RationaleSchema,
});

const VerifyDraftBodySchema = z.object({ token: TokenSchema });

/** Everything else (invoice, action, assessment) comes from the signed token. */
const DecideDraftBodySchema = z.discriminatedUnion('outcome', [
  z.object({
    token: TokenSchema,
    outcome: z.literal('accept'),
    rationale: RationaleSchema.optional(),
  }),
  z.object({ token: TokenSchema, outcome: z.literal('reject'), rationale: RationaleSchema }),
]);

export interface ReviewRoutesOptions {
  pool: pg.Pool;
  webBaseUrl: string;
  draftSigningSecret: string;
  authPool?: pg.Pool;
}

/** One outcome per link, enforced by the unique `(tenant, entity, idempotency_key)` index. */
function draftIdempotencyKey(token: string): string {
  return `draft:${createHash('sha256').update(token).digest('hex')}`;
}

function draftErrorCode(err: unknown): string {
  const message = err instanceof Error ? err.message : '';
  return /^(INVALID_DRAFT_TOKEN_(FORMAT|SIGNATURE)|DRAFT_TOKEN_EXPIRED)$/.test(message)
    ? message
    : 'INVALID_DRAFT';
}

export function registerReviewRoutes(app: CotejoHono, options: ReviewRoutesOptions): void {
  const { pool, webBaseUrl, draftSigningSecret, authPool } = options;

  /** Verifies signature, expiry and scope. Names the other company only to its real members. */
  async function openDraft(
    session: SessionContext,
    token: string,
  ): Promise<
    | { ok: true; draft: DecisionDraftPayload }
    | { ok: false; status: 400 | 403; body: Record<string, unknown> }
  > {
    let draft: DecisionDraftPayload;
    try {
      draft = verifyDecisionDraftToken(token, draftSigningSecret);
    } catch (err) {
      return { ok: false, status: 400, body: { error: draftErrorCode(err) } };
    }
    const scope = { tenantId: draft.tenantId, legalEntityId: draft.legalEntityId };
    if (
      scope.tenantId === session.scope.tenantId &&
      scope.legalEntityId === session.scope.legalEntityId
    ) {
      return { ok: true, draft };
    }
    let switchTo: { tenantId: string; legalEntityId: string; legalName: string } | null = null;
    if (authPool && session.userId) {
      const membership = await verifyUserMembership(authPool, session.userId, scope);
      if (membership) {
        const invCheck = await evaluateUserEntityInvitation(pool, scope, {
          userId: session.userId,
          requiredCapability: 'read',
        });
        if (!invCheck || invCheck.evaluation.allowed) {
          switchTo = { ...scope, legalName: membership.legalName };
        }
      }
    }
    return {
      ok: false,
      status: 403,
      body: {
        error: 'DRAFT_SCOPE_MISMATCH',
        ...(switchTo ? { switchTo } : {}),
      },
    };
  }

  app.post('/api/drafts', requireRoles(REVIEW_PROPOSAL_ROLES), async (c) => {
    const session = c.get('session');
    const rawJson = await parseJsonBody(c);
    if (!rawJson.ok) return c.json({ error: 'INVALID_JSON' }, 400);
    const body = CreateDraftBodySchema.safeParse(rawJson.data);
    if (!body.success) return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);

    const draft = await createDecisionDraft(
      { pool, scope: session.scope, webBaseUrl, draftSigningSecret },
      { ...body.data, agentLabel: 'Cotejo', requestedByUser: session.actorId },
    );
    if (!draft.ok) {
      const { ok: _ok, ...error } = draft;
      return c.json(error, draft.error === 'OBLIGATION_NOT_FOUND' ? 404 : 409);
    }
    return c.json({ binding: false, reviewUrl: draft.reviewUrl, expiresAt: draft.expiresAt }, 201);
  });

  app.post('/api/drafts/verify', async (c) => {
    const session = c.get('session');
    const rawJson = await parseJsonBody(c);
    if (!rawJson.ok) return c.json({ error: 'INVALID_JSON' }, 400);
    const body = VerifyDraftBodySchema.safeParse(rawJson.data);
    if (!body.success) return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);

    const opened = await openDraft(session, body.data.token);
    if (!opened.ok) return c.json(opened.body, opened.status);
    const { draft } = opened;
    const [subject, answered, entity] = await Promise.all([
      loadDraftSubject(pool, session.scope, draft.obligationId),
      findDecisionByIdempotencyKey(pool, session.scope, draftIdempotencyKey(body.data.token)),
      getEntityProfile(pool, session.scope),
    ]);
    if (!subject) return c.json({ error: 'OBLIGATION_NOT_FOUND' }, 404);

    return c.json({
      valid: true,
      draft,
      entity,
      item: subject.item,
      cleanValidUntil: subject.cleanValidUntil,
      approvable: subject.approvable,
      stale: subject.item.cessionAssessmentId !== draft.expectedAssessmentId,
      answered,
      preparedByYou: draft.requestedByUser === session.actorId,
      canDecide: sessionSatisfiesRoleAndCapability(session, FINANCIAL_MUTATION_ROLES, 'approve'),
    });
  });

  app.post('/api/drafts/decide', requireRoles(FINANCIAL_MUTATION_ROLES), async (c) => {
    const session = c.get('session');
    const rawJson = await parseJsonBody(c);
    if (!rawJson.ok) return c.json({ error: 'INVALID_JSON' }, 400);
    const body = DecideDraftBodySchema.safeParse(rawJson.data);
    if (!body.success) return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);
    const { token, outcome, rationale } = body.data;

    const opened = await openDraft(session, token);
    if (!opened.ok) return c.json(opened.body, opened.status);
    const { draft } = opened;
    const isApproval = draft.proposedAction === 'approve_for_payment';
    if (outcome === 'reject' && !isApproval) {
      // Declining any other proposal changes nothing, so there is nothing to record.
      return c.json({ error: 'DRAFT_REJECT_NOT_APPLICABLE' }, 400);
    }

    const idempotencyKey = draftIdempotencyKey(token);
    if (await findDecisionByIdempotencyKey(pool, session.scope, idempotencyKey)) {
      return c.json({ error: 'DRAFT_ALREADY_USED' }, 409);
    }
    if (outcome === 'accept' && isApproval) {
      // `recordDecision` guards Control #1; this also covers duplicates, payments and credit notes.
      const subject = await loadDraftSubject(pool, session.scope, draft.obligationId);
      if (!subject?.approvable) {
        return c.json(
          { error: 'DRAFT_NOT_APPROVABLE', state: subject?.item.readiness.state ?? null },
          409,
        );
      }
    }

    const action = outcome === 'accept' ? draft.proposedAction : 'hold_payment';
    try {
      const decision = await recordDecision(pool, session.scope, {
        obligationId: draft.obligationId,
        expectedAssessmentId: draft.expectedAssessmentId,
        actorId: session.actorId,
        action,
        idempotencyKey,
        rationale: rationale ?? draft.rationale,
      });
      return c.json({ ...decision, action }, 201);
    } catch (err) {
      const failure = decisionFailure(err);
      return failure.body.error === 'DUPLICATE_IDEMPOTENCY_KEY'
        ? c.json({ error: 'DRAFT_ALREADY_USED' }, 409)
        : c.json(failure.body, failure.status);
    }
  });

  app.get('/api/digest/summary', async (c) => {
    const { scope } = c.get('session');
    const [semaforo, entity] = await Promise.all([
      loadSemaforo(pool, scope, { limit: 1 }),
      getEntityProfile(pool, scope),
    ]);
    return c.json({
      evaluatedAt: semaforo.evaluatedAt,
      reviewRevision: semaforo.reviewRevision,
      ...formatApprovalDigest(
        semaforo.summary,
        { legalName: entity?.legalName ?? '', rut: entity?.rut ?? null, appUrl: webBaseUrl },
        semaforo.evaluatedAt,
      ),
    });
  });
}
