import { createHash } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import {
  PayeeAccountTypeSchema,
  PayeeProvenanceSourceSchema,
  PayeeVerificationChannelSchema,
  StepUpAuthMethodSchema,
} from '@cotejo/core';
import {
  confirmBoundApproval,
  getApprovalBindingWithHistory,
  issueApprovalStepUpChallenge,
  listApprovalBindings,
  listPayeesWithAccounts,
  loadApprovalPreview,
  proposePayeeAccount,
  registerPayee,
  revalidateApprovalBinding,
  revokePayeeAccount,
  verifyPayeeAccount,
} from '@cotejo/db';
import { verifyDecisionDraftToken, type DecisionDraftPayload } from '@cotejo/mcp';
import {
  FINANCIAL_MUTATION_ROLES,
  parseJsonBody,
  requireRoles,
  sessionHasCapability,
  type CotejoHono,
  type SessionContext,
} from './http.js';
import type { StepUpAuthVerifier } from './auth.js';

const UuidSchema = z.string().uuid();
const IsoDateSchema = z
  .string()
  .datetime({ offset: true })
  .transform((v) => new Date(v));
const RevisionIdSchema = z.string().regex(/^rev_[0-9a-f]{64}$/);
const TokenSchema = z.string().min(1).max(8192);

const RegisterPayeeBodySchema = z
  .object({
    issuerRut: z.string().trim().min(3).max(20),
    legalName: z.string().trim().min(2).max(200),
    provenanceSource: PayeeProvenanceSourceSchema,
    provenanceRef: z.string().trim().min(2).max(200),
  })
  .strict();

const ProposePayeeAccountBodySchema = z
  .object({
    bankCode: z.string().trim().min(1).max(32),
    accountType: PayeeAccountTypeSchema,
    accountNumber: z.string().trim().min(4).max(64).optional(),
    accountLast4: z.string().regex(/^[0-9]{4}$/).optional(),
    accountFingerprintSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    provenanceSource: PayeeProvenanceSourceSchema,
    provenanceRef: z.string().trim().min(2).max(200),
    supersedesAccountId: UuidSchema.optional(),
  })
  .strict()
  .refine(
    (d) => d.accountNumber !== undefined || (d.accountLast4 !== undefined && d.accountFingerprintSha256 !== undefined),
    { message: 'Provide either accountNumber or both accountLast4 and accountFingerprintSha256' },
  );

const VerifyPayeeAccountBodySchema = z
  .object({
    verificationChannel: PayeeVerificationChannelSchema,
    verificationRef: z.string().trim().min(3).max(200),
    validUntil: IsoDateSchema,
  })
  .strict();

const RevokePayeeAccountBodySchema = z
  .object({
    reasonCode: z.string().trim().min(2).max(100).default('ACCOUNT_REVOKED'),
  })
  .strict();

const PreviewApprovalBodySchema = z
  .object({
    obligationId: UuidSchema.optional(),
    accountId: UuidSchema.optional(),
    permissionId: UuidSchema.optional(),
    draftToken: TokenSchema.optional(),
  })
  .strict()
  .refine((d) => d.obligationId !== undefined || d.draftToken !== undefined, {
    message: 'Provide obligationId or draftToken',
  });

const StepUpBodySchema = z
  .object({
    revisionId: RevisionIdSchema,
    authMethod: StepUpAuthMethodSchema,
    /** Explicit user confirmation factor proof (preserved verbatim without trimming). */
    reauthProof: z.string().min(6).max(256),
    ttlSeconds: z.number().int().min(10).max(300).optional(),
  })
  .strict();

const ConfirmApprovalBodySchema = z
  .object({
    obligationId: UuidSchema,
    expectedAssessmentId: UuidSchema,
    expectedRevisionId: RevisionIdSchema,
    accountId: UuidSchema.optional(),
    permissionId: UuidSchema.optional(),
    stepUpChallengeId: UuidSchema,
    idempotencyKey: z.string().trim().min(4).max(200),
    rationale: z.string().trim().min(3).max(1000),
    draftToken: TokenSchema.optional(),
  })
  .strict();

function draftErrorCode(err: unknown): string {
  const message = err instanceof Error ? err.message : '';
  return /^(INVALID_DRAFT_TOKEN_(FORMAT|SIGNATURE)|DRAFT_TOKEN_EXPIRED)$/.test(message)
    ? message
    : 'INVALID_DRAFT';
}

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex');
}

function mapApprovalError(err: unknown): {
  status: 400 | 403 | 404 | 409;
  body: { error: string; detail: string };
} {
  const detail = err instanceof Error ? err.message : String(err);
  const code = detail.split(':', 1)[0] ?? 'APPROVAL_ERROR';

  if (
    code === 'INDEPENDENT_VERIFIER_REQUIRED' ||
    code === 'VERIFIER_NOT_HUMAN' ||
    code === 'APPROVAL_NOT_HUMAN' ||
    code === 'FORBIDDEN_ROLE' ||
    code === 'STEP_UP_AUTH_REQUIRED' ||
    code === 'STEP_UP_AUTH_MISMATCH' ||
    code === 'STEP_UP_AUTH_EXPIRED' ||
    code === 'STEP_UP_AUTH_FUTURE' ||
    code === 'PERMISSION_REVOKED' ||
    code === 'PERMISSION_EXPIRED' ||
    code === 'PERMISSION_NOT_YET_VALID' ||
    code === 'PERMISSION_MISMATCH'
  ) {
    return { status: 403, body: { error: code, detail } };
  }

  if (code === 'PAYEE_NOT_FOUND' || code === 'ACCOUNT_NOT_FOUND' || code === 'OBLIGATION_NOT_FOUND') {
    return { status: 404, body: { error: code, detail } };
  }

  if (
    code === 'PAYEE_ALREADY_EXISTS' ||
    code === 'ACCOUNT_REVOKED' ||
    code === 'ACCOUNT_SUPERSEDED' ||
    code === 'ACCOUNT_UNVERIFIED' ||
    code === 'ACCOUNT_MISSING' ||
    code === 'PAYEE_MISSING' ||
    code === 'PAYEE_EXPIRED' ||
    code === 'ISSUER_MISMATCH' ||
    code === 'STALE_ASSESSMENT_CAS' ||
    code === 'STALE_REVISION_CONFLICT' ||
    code === 'REVISION_ALREADY_CONFIRMED' ||
    code === 'DUPLICATE_IDEMPOTENCY_KEY' ||
    code === 'STEP_UP_AUTH_REPLAYED' ||
    code === 'DRAFT_ALREADY_USED' ||
    code === 'DRAFT_TOKEN_EXPIRED' ||
    code === 'DRAFT_SCOPE_MISMATCH' ||
    code === 'DRAFT_SUBJECT_MISMATCH' ||
    code === 'DRAFT_NOT_APPROVAL' ||
    code === 'APPROVAL_REQUIRES_FRESH_CLEAN' ||
    code === 'CESSION_DETECTED' ||
    code === 'CESSION_EVIDENCE_UNASSESSED' ||
    code === 'DUPLICATE_OBLIGATION' ||
    code === 'CLAIM_WINDOW_BLOCKING' ||
    code === 'UNLINKED_CREDIT_NOTE' ||
    code === 'AMBIGUOUS_BANK_PAYMENT' ||
    code === 'BANK_STATEMENT_PARTIAL' ||
    code === 'RCV_SNAPSHOT_PARTIAL' ||
    code === 'ALREADY_PAID' ||
    code === 'PARTIAL_PAYMENT' ||
    code === 'NO_BALANCE' ||
    code === 'DOCUMENT_NOT_PAYABLE'
  ) {
    return { status: 409, body: { error: code, detail } };
  }

  return { status: 400, body: { error: 'INVALID_APPROVAL_REQUEST', detail } };
}

function verifyScopedDraft(
  session: SessionContext,
  token: string,
  secret: string,
):
  | { ok: true; draft: DecisionDraftPayload; tokenSha256: string }
  | { ok: false; status: 400 | 403; body: { error: string } } {
  let draft: DecisionDraftPayload;
  try {
    draft = verifyDecisionDraftToken(token, secret);
  } catch (err) {
    return { ok: false, status: 400, body: { error: draftErrorCode(err) } };
  }
  if (
    draft.tenantId !== session.scope.tenantId ||
    draft.legalEntityId !== session.scope.legalEntityId
  ) {
    return { ok: false, status: 403, body: { error: 'DRAFT_SCOPE_MISMATCH' } };
  }
  return { ok: true, draft, tokenSha256: sha256Hex(token) };
}

export interface ApprovalRoutesOptions {
  pool: pg.Pool;
  draftSigningSecret: string;
  /**
   * Cryptographic / credential re-authentication verifier invoked BEFORE issuing any step-up
   * challenge. When omitted, `POST /api/approvals/step-up` fails closed with `403`.
   */
  verifyStepUpAuth?: StepUpAuthVerifier;
}

export function registerApprovalRoutes(app: CotejoHono, options: ApprovalRoutesOptions): void {
  const { pool, draftSigningSecret, verifyStepUpAuth } = options;

  // -------------------------------------------------------------------------
  // Payee & Destination Account Master (provenance + independent human check)
  // -------------------------------------------------------------------------

  app.get('/api/payees', async (c) => {
    const session = c.get('session');
    const payees = await listPayeesWithAccounts(pool, session.scope);
    return c.json({ count: payees.length, payees });
  });

  app.post('/api/payees', requireRoles(FINANCIAL_MUTATION_ROLES), async (c) => {
    const session = c.get('session');
    const raw = await parseJsonBody(c);
    if (!raw.ok) return c.json({ error: 'INVALID_JSON' }, 400);
    const parsed = RegisterPayeeBodySchema.safeParse(raw.data);
    if (!parsed.success) {
      return c.json({ error: 'INVALID_BODY', issues: parsed.error.issues }, 400);
    }

    try {
      const payee = await registerPayee(pool, session.scope, {
        ...parsed.data,
        createdByActorId: session.actorId,
      });
      return c.json(payee, 201);
    } catch (err) {
      const mapped = mapApprovalError(err);
      return c.json(mapped.body, mapped.status);
    }
  });

  app.post('/api/payees/:payeeId/accounts', requireRoles(FINANCIAL_MUTATION_ROLES), async (c) => {
    const session = c.get('session');
    const payeeId = UuidSchema.safeParse(c.req.param('payeeId'));
    if (!payeeId.success) return c.json({ error: 'INVALID_PAYEE_ID' }, 400);
    const raw = await parseJsonBody(c);
    if (!raw.ok) return c.json({ error: 'INVALID_JSON' }, 400);
    const parsed = ProposePayeeAccountBodySchema.safeParse(raw.data);
    if (!parsed.success) {
      return c.json({ error: 'INVALID_BODY', issues: parsed.error.issues }, 400);
    }

    try {
      const created = await proposePayeeAccount(pool, session.scope, {
        payeeId: payeeId.data,
        ...parsed.data,
        proposedByActorId: session.actorId,
      });
      return c.json(created, 201);
    } catch (err) {
      const mapped = mapApprovalError(err);
      return c.json(mapped.body, mapped.status);
    }
  });

  app.post(
    '/api/payees/:payeeId/accounts/:accountId/verify',
    requireRoles(FINANCIAL_MUTATION_ROLES),
    async (c) => {
      const session = c.get('session');
      const payeeId = UuidSchema.safeParse(c.req.param('payeeId'));
      const accountId = UuidSchema.safeParse(c.req.param('accountId'));
      if (!payeeId.success || !accountId.success) {
        return c.json({ error: 'INVALID_IDENTIFIER' }, 400);
      }
      const raw = await parseJsonBody(c);
      if (!raw.ok) return c.json({ error: 'INVALID_JSON' }, 400);
      const parsed = VerifyPayeeAccountBodySchema.safeParse(raw.data);
      if (!parsed.success) {
        return c.json({ error: 'INVALID_BODY', issues: parsed.error.issues }, 400);
      }

      try {
        const verified = await verifyPayeeAccount(pool, session.scope, {
          payeeId: payeeId.data,
          accountId: accountId.data,
          verifiedByActorId: session.actorId,
          verifierIsHuman: true,
          ...parsed.data,
        });
        return c.json(verified, 200);
      } catch (err) {
        const mapped = mapApprovalError(err);
        return c.json(mapped.body, mapped.status);
      }
    },
  );

  app.post(
    '/api/payees/:payeeId/accounts/:accountId/revoke',
    requireRoles(FINANCIAL_MUTATION_ROLES),
    async (c) => {
      const session = c.get('session');
      const payeeId = UuidSchema.safeParse(c.req.param('payeeId'));
      const accountId = UuidSchema.safeParse(c.req.param('accountId'));
      if (!payeeId.success || !accountId.success) {
        return c.json({ error: 'INVALID_IDENTIFIER' }, 400);
      }
      const raw = await parseJsonBody(c);
      if (!raw.ok) return c.json({ error: 'INVALID_JSON' }, 400);
      const parsed = RevokePayeeAccountBodySchema.safeParse(raw.data);
      if (!parsed.success) {
        return c.json({ error: 'INVALID_BODY', issues: parsed.error.issues }, 400);
      }

      try {
        const revoked = await revokePayeeAccount(pool, session.scope, {
          payeeId: payeeId.data,
          accountId: accountId.data,
          actorId: session.actorId,
          reasonCode: parsed.data.reasonCode,
        });
        return c.json(revoked, 200);
      } catch (err) {
        const mapped = mapApprovalError(err);
        return c.json(mapped.body, mapped.status);
      }
    },
  );

  // -------------------------------------------------------------------------
  // Bound Approval Preview, Step-Up Auth, Confirmation, History & Revalidation
  // -------------------------------------------------------------------------

  app.post('/api/approvals/preview', async (c) => {
    const session = c.get('session');
    const raw = await parseJsonBody(c);
    if (!raw.ok) return c.json({ error: 'INVALID_JSON' }, 400);
    const parsed = PreviewApprovalBodySchema.safeParse(raw.data);
    if (!parsed.success) {
      return c.json({ error: 'INVALID_BODY', issues: parsed.error.issues }, 400);
    }

    let draftPayload: DecisionDraftPayload | null = null;
    if (parsed.data.draftToken) {
      const verifiedDraft = verifyScopedDraft(session, parsed.data.draftToken, draftSigningSecret);
      if (!verifiedDraft.ok) {
        return c.json(verifiedDraft.body, verifiedDraft.status);
      }
      draftPayload = verifiedDraft.draft;
      if (parsed.data.obligationId && parsed.data.obligationId !== draftPayload.obligationId) {
        return c.json({ error: 'DRAFT_SUBJECT_MISMATCH' }, 409);
      }
    }

    const obligationId = parsed.data.obligationId ?? draftPayload!.obligationId;
    const preview = await loadApprovalPreview(pool, session.scope, {
      obligationId,
      accountId: parsed.data.accountId,
      permissionId: parsed.data.permissionId,
    });
    if (!preview) return c.json({ error: 'OBLIGATION_NOT_FOUND' }, 404);

    return c.json({
      binding: false,
      canConfirm:
        (FINANCIAL_MUTATION_ROLES as readonly string[]).includes(session.role ?? '') &&
        sessionHasCapability(session, 'approve'),
      ...preview,
      ...(draftPayload
        ? {
            draft: {
              obligationId: draftPayload.obligationId,
              expectedAssessmentId: draftPayload.expectedAssessmentId,
              proposedAction: draftPayload.proposedAction,
              agentLabel: draftPayload.agentLabel,
              expiresAt: new Date(draftPayload.expiresAtEpochMs).toISOString(),
              stale:
                preview.snapshot.evidence.cessionAssessmentId !==
                draftPayload.expectedAssessmentId,
            },
          }
        : {}),
    });
  });

  app.post('/api/approvals/step-up', requireRoles(FINANCIAL_MUTATION_ROLES), async (c) => {
    const session = c.get('session');
    const raw = await parseJsonBody(c);
    if (!raw.ok) return c.json({ error: 'INVALID_JSON' }, 400);
    const parsed = StepUpBodySchema.safeParse(raw.data);
    if (!parsed.success) {
      return c.json({ error: 'INVALID_BODY', issues: parsed.error.issues }, 400);
    }

    if (!verifyStepUpAuth) {
      return c.json(
        {
          error: 'STEP_UP_AUTH_VERIFIER_UNAVAILABLE',
          detail: 'No step-up authentication verifier is configured for this server.',
        },
        403,
      );
    }

    let verification: { verified: true } | { verified: false; reason: string };
    try {
      verification = await verifyStepUpAuth({
        req: c.req.raw,
        session,
        revisionId: parsed.data.revisionId,
        authMethod: parsed.data.authMethod,
        reauthProof: parsed.data.reauthProof,
      });
    } catch {
      return c.json(
        {
          error: 'STEP_UP_AUTH_FAILED',
          detail: 'Step-up authentication verification threw an error.',
        },
        403,
      );
    }

    if (!verification.verified) {
      return c.json(
        {
          error: 'STEP_UP_AUTH_FAILED',
          detail: verification.reason,
        },
        403,
      );
    }

    const challenge = await issueApprovalStepUpChallenge(pool, session.scope, {
      actorId: session.actorId,
      revisionId: parsed.data.revisionId,
      authMethod: parsed.data.authMethod,
      ttlSeconds: parsed.data.ttlSeconds,
    });
    return c.json(challenge, 201);
  });

  app.post('/api/approvals/confirm', requireRoles(FINANCIAL_MUTATION_ROLES), async (c) => {
    const session = c.get('session');
    const raw = await parseJsonBody(c);
    if (!raw.ok) return c.json({ error: 'INVALID_JSON' }, 400);
    const parsed = ConfirmApprovalBodySchema.safeParse(raw.data);
    if (!parsed.success) {
      return c.json({ error: 'INVALID_BODY', issues: parsed.error.issues }, 400);
    }

    let draftCtx: {
      tenantId: string;
      legalEntityId: string;
      obligationId: string;
      expectedAssessmentId: string;
      proposedAction: string;
      expiresAt: Date;
      tokenSha256: string;
    } | null = null;

    if (parsed.data.draftToken) {
      const verifiedDraft = verifyScopedDraft(session, parsed.data.draftToken, draftSigningSecret);
      if (!verifiedDraft.ok) {
        return c.json(verifiedDraft.body, verifiedDraft.status);
      }
      draftCtx = {
        tenantId: verifiedDraft.draft.tenantId,
        legalEntityId: verifiedDraft.draft.legalEntityId,
        obligationId: verifiedDraft.draft.obligationId,
        expectedAssessmentId: verifiedDraft.draft.expectedAssessmentId,
        proposedAction: verifiedDraft.draft.proposedAction,
        expiresAt: new Date(verifiedDraft.draft.expiresAtEpochMs),
        tokenSha256: verifiedDraft.tokenSha256,
      };
    }

    try {
      const confirmed = await confirmBoundApproval(pool, session.scope, {
        obligationId: parsed.data.obligationId,
        expectedAssessmentId: parsed.data.expectedAssessmentId,
        expectedRevisionId: parsed.data.expectedRevisionId,
        accountId: parsed.data.accountId,
        permissionId: parsed.data.permissionId,
        stepUpChallengeId: parsed.data.stepUpChallengeId,
        actorId: session.actorId,
        actorRole: session.role ?? 'unknown',
        actorIsHuman: true,
        idempotencyKey: parsed.data.idempotencyKey,
        rationale: parsed.data.rationale,
        draft: draftCtx,
      });
      return c.json(confirmed, 201);
    } catch (err) {
      const mapped = mapApprovalError(err);
      return c.json(mapped.body, mapped.status);
    }
  });

  app.get('/api/approvals', async (c) => {
    const session = c.get('session');
    const oblParam = c.req.query('obligationId');
    let obligationId: string | undefined;
    if (oblParam !== undefined) {
      const parsed = UuidSchema.safeParse(oblParam);
      if (!parsed.success) return c.json({ error: 'INVALID_OBLIGATION_ID' }, 400);
      obligationId = parsed.data;
    }
    const bindings = await listApprovalBindings(pool, session.scope, obligationId);
    return c.json({ count: bindings.length, bindings });
  });

  app.get('/api/approvals/:id', async (c) => {
    const session = c.get('session');
    const bindingId = UuidSchema.safeParse(c.req.param('id'));
    if (!bindingId.success) return c.json({ error: 'INVALID_APPROVAL_ID' }, 400);

    const record = await getApprovalBindingWithHistory(pool, session.scope, bindingId.data);
    if (!record) return c.json({ error: 'NOT_FOUND' }, 404);
    return c.json(record);
  });

  app.post(
    '/api/approvals/:id/revalidate',
    requireRoles(FINANCIAL_MUTATION_ROLES),
    async (c) => {
      const session = c.get('session');
    const bindingId = UuidSchema.safeParse(c.req.param('id'));
    if (!bindingId.success) return c.json({ error: 'INVALID_APPROVAL_ID' }, 400);

    const result = await revalidateApprovalBinding(pool, session.scope, {
      bindingId: bindingId.data,
      actorId: session.actorId,
    });
    if (!result) return c.json({ error: 'NOT_FOUND' }, 404);
    return c.json(result, 200);
  });
}
