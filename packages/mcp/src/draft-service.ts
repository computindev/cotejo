import type pg from 'pg';
import type { CopilotDecisionAction, ReadinessState } from '@cotejo/core';
import {
  evaluateLoadedReadiness,
  loadReadinessFactsInTx,
  withTenantTx,
  type SemaforoItem,
  type TenantScope,
} from '@cotejo/db';
import { signDecisionDraftToken } from './draft-token.js';

export const DRAFT_MAX_TTL_MS = 24 * 60 * 60 * 1000;

/** `en_nomina` stays approvable: a batch the bank rejected needs a newer approval to go out again. */
const APPROVABLE_STATES: ReadonlySet<ReadinessState> = new Set([
  'por_aprobar',
  'vence_pronto',
  'en_nomina',
]);

export interface DraftSubject {
  item: SemaforoItem;
  evaluatedAt: Date;
  /** End of the RPETC-backed clean window, or null when there is no unexpired clean. */
  cleanValidUntil: Date | null;
  approvable: boolean;
}

export async function loadDraftSubject(
  pool: pg.Pool,
  scope: TenantScope,
  obligationId: string,
): Promise<DraftSubject | null> {
  const loaded = await withTenantTx(
    pool,
    scope,
    (client) => loadReadinessFactsInTx(client, scope, { obligationIds: [obligationId] }),
    { isolationLevel: 'REPEATABLE READ', readOnly: true },
  );
  const item = evaluateLoadedReadiness(loaded)[0];
  if (!item) return null;
  const cession = loaded.items[0]?.facts.cession;
  const cleanValidUntil =
    cession?.result === 'clean' &&
    cession.cleanValidUntil !== null &&
    cession.cleanValidUntil > loaded.evaluatedAt
      ? cession.cleanValidUntil
      : null;
  return {
    item,
    evaluatedAt: loaded.evaluatedAt,
    cleanValidUntil,
    approvable: cleanValidUntil !== null && APPROVABLE_STATES.has(item.readiness.state),
  };
}

export interface CreateDecisionDraftInput {
  obligationId: string;
  expectedAssessmentId: string;
  proposedAction: CopilotDecisionAction;
  rationale: string;
  agentLabel: string;
  /** Authenticated requester. Set by the server only, never from agent-supplied arguments. */
  requestedByUser?: string;
}

export type CreateDecisionDraftResult =
  | { ok: true; reviewUrl: string; expiresAt: Date }
  | { ok: false; error: 'OBLIGATION_NOT_FOUND' }
  | {
      ok: false;
      error: 'STALE_ASSESSMENT_CAS';
      expectedAssessmentId: string;
      latestAssessmentId: string | null;
    }
  | { ok: false; error: 'DRAFT_NOT_APPROVABLE'; state: ReadinessState };

/** The single way to create a non-binding draft, shared by MCP, `POST /api/drafts` and Ayuda. */
export async function createDecisionDraft(
  deps: { pool: pg.Pool; scope: TenantScope; webBaseUrl: string; draftSigningSecret: string },
  input: CreateDecisionDraftInput,
): Promise<CreateDecisionDraftResult> {
  const subject = await loadDraftSubject(deps.pool, deps.scope, input.obligationId);
  if (!subject) return { ok: false, error: 'OBLIGATION_NOT_FOUND' };
  const { item, evaluatedAt, cleanValidUntil, approvable } = subject;

  if (item.cessionAssessmentId !== input.expectedAssessmentId) {
    return {
      ok: false,
      error: 'STALE_ASSESSMENT_CAS',
      expectedAssessmentId: input.expectedAssessmentId,
      latestAssessmentId: item.cessionAssessmentId,
    };
  }
  const isApproval = input.proposedAction === 'approve_for_payment';
  if (isApproval && !approvable) {
    return { ok: false, error: 'DRAFT_NOT_APPROVABLE', state: item.readiness.state };
  }

  const issuedAtEpochMs = evaluatedAt.getTime();
  const expiresAtEpochMs = Math.min(
    issuedAtEpochMs + DRAFT_MAX_TTL_MS,
    isApproval && cleanValidUntil ? cleanValidUntil.getTime() : Number.POSITIVE_INFINITY,
  );
  const token = signDecisionDraftToken(
    { ...input, ...deps.scope, issuedAtEpochMs, expiresAtEpochMs },
    deps.draftSigningSecret,
  );
  return {
    ok: true,
    // Fragment, not query: the token never reaches server logs or the Referer header.
    reviewUrl: `${deps.webBaseUrl.replace(/\/$/, '')}/review#draft=${token}`,
    expiresAt: new Date(expiresAtEpochMs),
  };
}
