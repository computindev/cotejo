import { createHash } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import {
  buildPaymentBatchCsv,
  type BlockedPaymentItem,
  type PaymentBatchCandidate,
} from '@cotejo/adapters';
import {
  BatchRevisionIdSchema,
  PostExportReconciliationOutcomeSchema,
  buildReplacementBatchProposal,
  type ExportedBatchReceipt,
  type ReadinessBlocker,
} from '@cotejo/core';
import {
  approveReplacementBatchProposalInTx,
  computeBatchRevisionFromItems,
  confirmPostExportBatchReconciliation,
  evaluateLoadedReadiness,
  findAlreadyExportedObligations,
  findPaymentBatchByIdempotencyKey,
  findPendingUnapprovedProposalInTx,
  findUncertainExportedObligationsInTx,
  getBatchProposal,
  getBatchProposalInTx,
  getExportedBatchReceiptAndLifecycleInTx,
  getPaymentBatchInTx,
  listBatchProposals,
  listPaymentBatches,
  listPostExportBatchAlerts,
  loadReadinessFactsInTx,
  recordExportedBatchReceiptInTx,
  recordPaymentBatch,
  recordReplacementBatchProposalInTx,
  reproposeStaleReplacementBatchInTx,
  resolveEntityRutInTx,
  semaforoItemsToRevisionMembers,
  verifyBoundApprovalsForExportInTx,
  withTenantTx,
  type PaymentBatchDetailRecord,
  type TenantScope,
} from '@cotejo/db';
import {
  FINANCIAL_MUTATION_ROLES,
  parseJsonBody,
  requireRoles,
  type CotejoHono,
} from './http.js';

const ObligationIdsSchema = z.array(z.string().uuid()).min(1).max(500);

const PreviewBatchBodySchema = z.object({
  obligationIds: ObligationIdsSchema,
  bankFormat: z.string().trim().min(1).max(64).default('cl_standard_csv_v1'),
});

const ExportBatchBodySchema = z.object({
  obligationIds: ObligationIdsSchema,
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
  expectedBatchRevisionId: BatchRevisionIdSchema.optional(),
  allowReexport: z.boolean().default(false),
  bankFormat: z.string().trim().min(1).max(64).default('cl_standard_csv_v1'),
});

const ApproveProposalBodySchema = z
  .object({
    expectedBatchRevisionId: BatchRevisionIdSchema,
    rationale: z.string().trim().min(3).max(1000),
  })
  .strict();

const ReconcileBatchBodySchema = z
  .object({
    outcome: PostExportReconciliationOutcomeSchema,
    rationale: z.string().trim().min(3).max(1000),
  })
  .strict();

const UuidParamSchema = z.string().uuid();

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Blockers the CSV builder (final gate) already reports in its own words. */
const REPORTED_BY_CSV_GATE: ReadonlySet<ReadinessBlocker> = new Set([
  'CESSION_DETECTED',
  'HELD_BY_DECISION',
  'MARKED_DUPLICATE',
  'RPETC_MISSING',
  'RPETC_NOT_CLEAN',
  'RPETC_EXPIRED',
  'RPETC_EXPIRES_SOON',
  'BANK_STATEMENT_EXPIRES_SOON',
  'PURCHASES_EXPIRE_SOON',
  'APPROVAL_MISSING',
  'DOCUMENT_NOT_PAYABLE',
]);

function describeBlocker(
  blocker: ReadinessBlocker,
  codes: { duplicate: string; claimWindow: string },
): string {
  switch (blocker) {
    case 'NO_BALANCE':
      return 'NET_PAYABLE_ZERO_OR_FULLY_CREDITED';
    case 'CESSION_EVIDENCE_UNASSESSED':
      return 'UNASSESSED_RPETC_CESSION_EVIDENCE';
    case 'DUPLICATE_OBLIGATION':
      return `DUPLICATE_OBLIGATION_BLOCKED:${codes.duplicate}`;
    case 'CREDIT_NOTE_INOPONIBLE':
    case 'CLAIM_WINDOW_BLOCKING':
      return `CLAIM_WINDOW_BLOCKED:${codes.claimWindow}`;
    case 'DUPLICATE_PAYMENT_DETECTED':
    case 'OVERPAYMENT_IGNORING_CREDIT_NOTE':
      return `RECONCILIATION_BLOCKED:${blocker}`;
    case 'UNLINKED_CREDIT_NOTE':
    case 'AMBIGUOUS_BANK_PAYMENT':
    case 'BANK_STATEMENT_PARTIAL':
    case 'RCV_SNAPSHOT_PARTIAL':
    case 'PURCHASES_INCOMPLETE':
      return blocker;
    default:
      return blocker;
  }
}

/**
 * The single export decision, shared by preview, proposal approval, and export.
 * Revalidates every mandatory control, expiry, identity, and version-bound approval
 * inside the caller's entity-scoped transaction at the post-lock DB `clock_timestamp()`.
 * `allowReexport` waives only the "already in a batch" rule, never a control.
 */
async function evaluateBatchInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  obligationIds: readonly string[],
  allowReexport: boolean,
  options: {
    bankFormat?: string;
    persistBindingInvalidation?: boolean;
    actorId?: string;
  } = {},
) {
  const bankFormat = options.bankFormat ?? 'cl_standard_csv_v1';
  const loaded = await loadReadinessFactsInTx(client, scope, { obligationIds });
  const entityRut = await resolveEntityRutInTx(client, scope);
  if (allowReexport) {
    for (const item of loaded.items) item.facts.latestBatchRecordedAt = null;
  }
  const factsById = new Map(loaded.items.map((item) => [item.obligationId, item.facts]));
  const itemById = new Map(
    evaluateLoadedReadiness(loaded).map((item) => [item.obligationId, item]),
  );

  // Sorted so the CSV and revision hash are 100% deterministic.
  const sortedIds = [...obligationIds].sort();
  const bindingViolations = await verifyBoundApprovalsForExportInTx(
    client,
    scope,
    sortedIds,
    loaded.evaluatedAt,
    {
      ...(options.persistBindingInvalidation ? { persistInvalidation: true } : {}),
      ...(options.actorId ? { actorId: options.actorId } : {}),
    },
  );
  const bindingViolationByObl = new Map(bindingViolations.map((v) => [v.obligationId, v]));

  const unreconciledOblIds = new Set(
    loaded.items
      .filter((item) => item.facts.postExportReconciliationRequired)
      .map((item) => item.obligationId),
  );
  const bankSettledOblIds = new Set(
    loaded.items
      .filter((item) => item.facts.settledAtBankConfirmed)
      .map((item) => item.obligationId),
  );
  const uncertainBatchObls = await findUncertainExportedObligationsInTx(
    client,
    scope,
    sortedIds,
    loaded.evaluatedAt,
  );

  const candidates = sortedIds.map((id): PaymentBatchCandidate => {
    const item = itemById.get(id);
    const facts = factsById.get(id);
    if (!item || !facts) {
      return {
        obligationId: id,
        issuerRut: 'unknown',
        documentType: 'other',
        folio: 'unknown',
        amountClp: 0,
        latestAssessment: null,
        latestDecision: null,
      };
    }
    const bindingViolation = bindingViolationByObl.get(id);
    const decisionForGate =
      facts.latestDecision && bindingViolation
        ? {
            ...facts.latestDecision,
            status: bindingViolation.reasons.includes('PERMISSION_REVOKED')
              ? ('revoked' as const)
              : ('superseded_by_recheck' as const),
          }
        : facts.latestDecision;
    return {
      obligationId: id,
      issuerRut: item.issuerRut,
      ...(item.issuerName ? { issuerName: item.issuerName } : {}),
      documentType: item.documentType,
      folio: item.folio,
      amountClp: item.readiness.netPayableClp,
      latestAssessment: facts.cession
        ? {
            id: facts.cession.assessmentId,
            result: facts.cession.result,
            reasonCode: facts.cession.reasonCode,
            cleanValidUntil: facts.cession.cleanValidUntil,
          }
        : null,
      latestDecision: decisionForGate,
    };
  });

  const csvGate = buildPaymentBatchCsv(candidates, loaded.evaluatedAt);
  const blockedItems: BlockedPaymentItem[] = [...csvGate.blockedItems];
  const alreadyExportedIds: string[] = [];
  const reported = new Set(blockedItems.map((b) => b.obligationId));

  for (const violation of bindingViolations) {
    const item = itemById.get(violation.obligationId);
    blockedItems.push({
      obligationId: violation.obligationId,
      folio: item?.folio ?? 'unknown',
      reason: `APPROVAL_BINDING_INVALID:${violation.reasons.join(',')}`,
    });
    reported.add(violation.obligationId);
  }

  for (const oblId of unreconciledOblIds) {
    const item = itemById.get(oblId);
    blockedItems.push({
      obligationId: oblId,
      folio: item?.folio ?? 'unknown',
      reason: 'POST_EXPORT_RECONCILIATION_REQUIRED',
    });
    reported.add(oblId);
  }

  for (const oblId of bankSettledOblIds) {
    const item = itemById.get(oblId);
    blockedItems.push({
      obligationId: oblId,
      folio: item?.folio ?? 'unknown',
      reason: 'ALREADY_SETTLED_AT_BANK_CONFIRMED',
    });
    reported.add(oblId);
  }

  for (const [oblId, info] of uncertainBatchObls.entries()) {
    const item = itemById.get(oblId);
    blockedItems.push({
      obligationId: oblId,
      folio: item?.folio ?? 'unknown',
      reason: `UNCERTAIN_BATCH_RECONCILIATION:${info.status}:${info.reasonCode}`,
    });
    reported.add(oblId);
  }

  for (const id of sortedIds) {
    const item = itemById.get(id);
    if (!item || item.readiness.exportable) continue;
    if (item.readiness.state === 'en_nomina' && !reported.has(id)) {
      alreadyExportedIds.push(id);
      continue;
    }
    const facts = factsById.get(id);
    for (const blocker of item.readiness.blockers) {
      if (reported.has(id) && REPORTED_BY_CSV_GATE.has(blocker)) continue;
      if (blocker === 'POST_EXPORT_RECONCILIATION_REQUIRED' && unreconciledOblIds.has(id)) continue;
      if (blocker === 'ALREADY_SETTLED_AT_BANK_CONFIRMED' && bankSettledOblIds.has(id)) continue;
      blockedItems.push({
        obligationId: id,
        folio: item.folio,
        reason: describeBlocker(blocker, {
          duplicate: facts?.duplicate?.reasonCode ?? 'UNKNOWN',
          claimWindow: facts?.claimWindow?.reasonCode ?? 'UNKNOWN',
        }),
      });
    }
  }

  const items = sortedIds.flatMap((id) => itemById.get(id) ?? []);
  const batchRevisionId = computeBatchRevisionFromItems({
    scope,
    entityRut,
    items,
    bankFormat,
  });

  return {
    evaluatedAt: loaded.evaluatedAt,
    entityRut,
    bankFormat,
    batchRevisionId,
    sortedIds,
    items,
    csvGate,
    blockedItems,
    alreadyExportedIds,
  };
}

/**
 * Re-verifies every invoice in a previously recorded batch before serving its CSV again
 * (both `GET /api/payment-batches/:id/csv` and idempotent replay of `POST /api/export/payment-batch`).
 * Waives ONLY the "already in a batch" rule, never cession/expiry/paid/duplicate/credit-note/RCV controls.
 */
async function verifyRecordedBatchStillPayableInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  batch: PaymentBatchDetailRecord,
): Promise<BlockedPaymentItem[]> {
  const ids = batch.items.map((item) => item.obligationId);
  const evaluation = await evaluateBatchInTx(client, scope, ids, true, {
    bankFormat: batch.bankFormat,
  });
  const blocked: BlockedPaymentItem[] = [...evaluation.blockedItems];
  const currentById = new Map(evaluation.items.map((item) => [item.obligationId, item]));
  const alreadyBlockedIds = new Set(blocked.map((b) => b.obligationId));

  for (const recorded of batch.items) {
    const current = currentById.get(recorded.obligationId);
    if (!current) {
      if (!alreadyBlockedIds.has(recorded.obligationId)) {
        blocked.push({
          obligationId: recorded.obligationId,
          folio: recorded.folio,
          reason: 'OBLIGATION_NOT_FOUND',
        });
      }
      continue;
    }
    if (
      !alreadyBlockedIds.has(recorded.obligationId) &&
      current.readiness.netPayableClp !== recorded.netAmountClp
    ) {
      blocked.push({
        obligationId: recorded.obligationId,
        folio: recorded.folio,
        reason: 'NET_PAYABLE_CHANGED',
      });
    }
  }
  return blocked;
}

/**
 * Rebuilds a recorded batch and returns it only if it hashes to the recorded SHA-256.
 * Batches exported before M10 carried no supplier names and kept the request's row order.
 */
function rebuildBatchCsv(
  batch: PaymentBatchDetailRecord,
  requestOrder?: readonly string[],
): string | null {
  const byId = new Map(batch.items.map((item) => [item.obligationId, item]));
  const validUntilMs = batch.items.flatMap((item) =>
    item.assessmentCleanValidUntil ? [Date.parse(item.assessmentCleanValidUntil)] : [],
  );
  const exportedAt = new Date(Math.min(Date.parse(batch.recordedAt), ...validUntilMs));

  const build = (ids: readonly string[], withNames: boolean): string | null => {
    const result = buildPaymentBatchCsv(
      ids.flatMap((id): PaymentBatchCandidate[] => {
        const item = byId.get(id);
        if (!item) return [];
        return [
          {
            obligationId: id,
            issuerRut: item.issuerRut,
            ...(withNames && item.issuerName ? { issuerName: item.issuerName } : {}),
            documentType: item.documentType,
            folio: item.folio,
            amountClp: item.netAmountClp,
            latestAssessment: {
              id: item.assessmentId,
              // Only `clean` items can be recorded; the SHA-256 check below proves it.
              result: 'clean',
              reasonCode: item.assessmentReasonCode,
              cleanValidUntil: item.assessmentCleanValidUntil
                ? new Date(item.assessmentCleanValidUntil)
                : null,
            },
            latestDecision: {
              id: item.decisionId,
              action: 'approve_for_payment',
              status: 'active',
            },
          },
        ];
      }),
      exportedAt,
    );
    return result.ok && sha256Hex(result.csv) === batch.csvSha256 ? result.csv : null;
  };

  const sortedIds = batch.items.map((item) => item.obligationId);
  return (
    build(sortedIds, true) ??
    build(sortedIds, false) ??
    (requestOrder ? build(requestOrder, false) : null)
  );
}

function csvResponse(
  batch: { id: string; rowCount: number; totalAmountClp: number; csvSha256: string },
  csv: string,
  replayed: boolean,
  receipt?: ExportedBatchReceipt | null,
): Response {
  const headers: Record<string, string> = {
    'content-type': 'text/csv; charset=utf-8',
    'content-disposition': `attachment; filename="cotejo-nomina-${batch.id}.csv"`,
    'x-cotejo-exported-count': String(batch.rowCount),
    'x-cotejo-total-clp': String(batch.totalAmountClp),
    'x-cotejo-batch-id': batch.id,
    'x-cotejo-batch-sha256': batch.csvSha256,
    'x-cotejo-batch-replayed': String(replayed),
    'x-cotejo-receipt-kind': 'export_file_generated',
    'x-cotejo-bank-confirmation': 'not_confirmed_by_bank',
  };
  if (receipt) {
    headers['x-cotejo-batch-revision-id'] = receipt.batchRevisionId;
    headers['x-cotejo-receipt-id'] = receipt.receiptId;
    headers['x-cotejo-receipt-sha256'] = receipt.receiptSha256;
  }
  return new Response(csv, { status: 200, headers });
}

export function registerBatchRoutes(app: CotejoHono, { pool }: { pool: pg.Pool }): void {
  app.post('/api/payment-batches/preview', async (c) => {
    const { scope } = c.get('session');
    const rawJson = await parseJsonBody(c);
    if (!rawJson.ok) return c.json({ error: 'INVALID_JSON' }, 400);
    const body = PreviewBatchBodySchema.safeParse(rawJson.data);
    if (!body.success) return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);
    const { obligationIds, bankFormat } = body.data;
    if (new Set(obligationIds).size !== obligationIds.length) {
      return c.json({ error: 'DUPLICATE_OBLIGATION_IDS' }, 400);
    }

    const result = await withTenantTx(
      pool,
      scope,
      (client) => evaluateBatchInTx(client, scope, obligationIds, false, { bankFormat }),
      { isolationLevel: 'REPEATABLE READ', readOnly: true },
    );
    const ready = result.items.filter((item) => item.readiness.exportable);
    const folioById = new Map(result.items.map((item) => [item.obligationId, item.folio]));
    const blockedItems = [
      ...result.blockedItems,
      ...result.alreadyExportedIds.map((id) => ({
        obligationId: id,
        folio: folioById.get(id) ?? 'unknown',
        reason: 'ALREADY_IN_PAYMENT_BATCH',
      })),
    ];
    const blockedIds = new Set(blockedItems.map((b) => b.obligationId));
    const proposedRevision =
      blockedIds.size > 0
        ? buildReplacementBatchProposal({
            tenantId: scope.tenantId,
            legalEntityId: scope.legalEntityId,
            entityRut: result.entityRut,
            bankFormat: result.bankFormat,
            previousBatchRevisionId: result.batchRevisionId,
            requestedMembers: semaforoItemsToRevisionMembers(result.items),
            blockedObligationIds: blockedIds,
          })
        : null;

    return c.json({
      evaluatedAt: result.evaluatedAt,
      batchRevisionId: result.batchRevisionId,
      exportable: blockedItems.length === 0,
      readyCount: ready.length,
      readyTotalClp: ready.reduce((sum, item) => sum + item.readiness.netPayableClp, 0),
      items: result.items,
      blockedItems,
      proposedRevision,
    });
  });

  const listBatches = async (scope: TenantScope, rawLimit: string | undefined) => {
    const parsed = Number.parseInt(rawLimit ?? '', 10);
    const batches = await listPaymentBatches(
      pool,
      scope,
      Number.isFinite(parsed) ? { limit: parsed } : {},
    );
    return { count: batches.length, batches };
  };
  app.get('/api/payment-batches', async (c) =>
    c.json(await listBatches(c.get('session').scope, c.req.query('limit'))),
  );
  app.get('/api/export/payment-batches', async (c) =>
    c.json(await listBatches(c.get('session').scope, c.req.query('limit'))),
  );

  // Static subpaths MUST come before `/:id`
  app.get('/api/payment-batches/alerts', async (c) => {
    const { scope } = c.get('session');
    const parsed = Number.parseInt(c.req.query('limit') ?? '', 10);
    const alerts = await listPostExportBatchAlerts(
      pool,
      scope,
      Number.isFinite(parsed) ? parsed : 50,
    );
    return c.json({ count: alerts.length, alerts });
  });

  app.get('/api/payment-batches/proposals', async (c) => {
    const { scope } = c.get('session');
    const parsed = Number.parseInt(c.req.query('limit') ?? '', 10);
    const proposals = await listBatchProposals(
      pool,
      scope,
      Number.isFinite(parsed) ? parsed : 50,
    );
    return c.json({ count: proposals.length, proposals });
  });

  app.get('/api/payment-batches/proposals/:id', async (c) => {
    const proposalId = UuidParamSchema.safeParse(c.req.param('id'));
    if (!proposalId.success) return c.json({ error: 'INVALID_PROPOSAL_ID' }, 400);
    const { scope } = c.get('session');
    const proposal = await getBatchProposal(pool, scope, proposalId.data);
    return proposal ? c.json(proposal) : c.json({ error: 'BATCH_PROPOSAL_NOT_FOUND' }, 404);
  });

  app.post(
    '/api/payment-batches/proposals/:id/approve',
    requireRoles(FINANCIAL_MUTATION_ROLES),
    async (c) => {
      const session = c.get('session');
      const proposalId = UuidParamSchema.safeParse(c.req.param('id'));
      if (!proposalId.success) return c.json({ error: 'INVALID_PROPOSAL_ID' }, 400);
      const rawJson = await parseJsonBody(c);
      if (!rawJson.ok) return c.json({ error: 'INVALID_JSON' }, 400);
      const body = ApproveProposalBodySchema.safeParse(rawJson.data);
      if (!body.success) return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);

      const outcome = await withTenantTx(
        pool,
        session.scope,
        async (client) => {
          const proposal = await getBatchProposalInTx(client, session.scope, proposalId.data);
          if (!proposal) return { kind: 'not_found' as const };

          const liveEval = await evaluateBatchInTx(
            client,
            session.scope,
            proposal.proposedObligationIds,
            false,
            {
              bankFormat: proposal.bankFormat,
              persistBindingInvalidation: true,
              actorId: session.actorId,
            },
          );
          if (liveEval.blockedItems.length > 0 || !liveEval.csvGate.ok) {
            return {
              kind: 'blocked' as const,
              batchRevisionId: liveEval.batchRevisionId,
              blockedItems: liveEval.blockedItems,
            };
          }
          if (liveEval.alreadyExportedIds.length > 0) {
            return {
              kind: 'conflict' as const,
              error: 'ALREADY_EXPORTED_OBLIGATIONS',
              detail: 'One or more obligations in the proposal were already exported.',
            };
          }

          try {
            const approved = await approveReplacementBatchProposalInTx(client, session.scope, {
              proposalId: proposalId.data,
              expectedBatchRevisionId: body.data.expectedBatchRevisionId,
              liveBatchRevisionId: liveEval.batchRevisionId,
              actorId: session.actorId,
              actorRole: session.role ?? 'unknown',
              rationale: body.data.rationale,
              now: liveEval.evaluatedAt,
            });
            return { kind: 'approved' as const, proposal: approved };
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return { kind: 'conflict' as const, error: msg.split(':', 1)[0] ?? 'PROPOSAL_CONFLICT', detail: msg };
          }
        },
        { serializeEntityWrites: true },
      );

      switch (outcome.kind) {
        case 'not_found':
          return c.json({ error: 'BATCH_PROPOSAL_NOT_FOUND' }, 404);
        case 'blocked':
          return c.json(
            {
              error: 'PAYMENT_BATCH_BLOCKED',
              batchRevisionId: outcome.batchRevisionId,
              blockedItems: outcome.blockedItems,
            },
            409,
          );
        case 'conflict':
          return c.json({ error: outcome.error, detail: outcome.detail }, 409);
        case 'approved':
          return c.json(outcome.proposal, 200);
      }
    },
  );

  app.get('/api/payment-batches/:id', async (c) => {
    const id = UuidParamSchema.safeParse(c.req.param('id'));
    if (!id.success) return c.json({ error: 'INVALID_PAYMENT_BATCH_ID' }, 400);
    const { scope } = c.get('session');
    const detail = await withTenantTx(
      pool,
      scope,
      async (client) => {
        const batch = await getPaymentBatchInTx(client, scope, id.data);
        if (!batch) return null;
        const lifecycle = await getExportedBatchReceiptAndLifecycleInTx(client, scope, batch.id);
        return { ...batch, ...lifecycle };
      },
      { isolationLevel: 'REPEATABLE READ', readOnly: true },
    );
    return detail ? c.json(detail) : c.json({ error: 'PAYMENT_BATCH_NOT_FOUND' }, 404);
  });

  app.get('/api/payment-batches/:id/receipt', async (c) => {
    const id = UuidParamSchema.safeParse(c.req.param('id'));
    if (!id.success) return c.json({ error: 'INVALID_PAYMENT_BATCH_ID' }, 400);
    const { scope } = c.get('session');
    const detail = await withTenantTx(
      pool,
      scope,
      async (client) => {
        const batch = await getPaymentBatchInTx(client, scope, id.data);
        if (!batch) return null;
        const lifecycle = await getExportedBatchReceiptAndLifecycleInTx(client, scope, batch.id);
        return { batchId: batch.id, ...lifecycle };
      },
      { isolationLevel: 'REPEATABLE READ', readOnly: true },
    );
    return detail ? c.json(detail) : c.json({ error: 'PAYMENT_BATCH_NOT_FOUND' }, 404);
  });

  app.post(
    '/api/payment-batches/:id/reconcile',
    requireRoles(FINANCIAL_MUTATION_ROLES),
    async (c) => {
      const session = c.get('session');
      const id = UuidParamSchema.safeParse(c.req.param('id'));
      if (!id.success) return c.json({ error: 'INVALID_PAYMENT_BATCH_ID' }, 400);
      const rawJson = await parseJsonBody(c);
      if (!rawJson.ok) return c.json({ error: 'INVALID_JSON' }, 400);
      const body = ReconcileBatchBodySchema.safeParse(rawJson.data);
      if (!body.success) return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);

      try {
        const updated = await confirmPostExportBatchReconciliation(pool, session.scope, {
          batchId: id.data,
          outcome: body.data.outcome,
          rationale: body.data.rationale,
          actorId: session.actorId,
        });
        if (!updated) return c.json({ error: 'PAYMENT_BATCH_NOT_FOUND' }, 404);
        return c.json({ batchId: id.data, ...updated }, 200);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return c.json(
          { error: msg.split(':', 1)[0] ?? 'BATCH_RECONCILIATION_CONFLICT', detail: msg },
          409,
        );
      }
    },
  );

  app.get('/api/payment-batches/:id/csv', async (c) => {
    const id = UuidParamSchema.safeParse(c.req.param('id'));
    if (!id.success) return c.json({ error: 'INVALID_PAYMENT_BATCH_ID' }, 400);
    const { scope } = c.get('session');
    const outcome = await withTenantTx(
      pool,
      scope,
      async (client) => {
        const batch = await getPaymentBatchInTx(client, scope, id.data);
        if (!batch) return { kind: 'not_found' as const };
        const lifecycle = await getExportedBatchReceiptAndLifecycleInTx(client, scope, batch.id);
        if (lifecycle.reconciliationRequired) {
          return {
            kind: 'superseded_reconciliation_required' as const,
            lifecycle,
          };
        }
        const blockedItems = await verifyRecordedBatchStillPayableInTx(client, scope, batch);
        if (blockedItems.length > 0) {
          return { kind: 'blocked' as const, blockedItems };
        }
        const csv = rebuildBatchCsv(batch);
        return csv === null
          ? { kind: 'hash_mismatch' as const }
          : { kind: 'ok' as const, batch, csv, receipt: lifecycle.receipt };
      },
      { isolationLevel: 'REPEATABLE READ', readOnly: true },
    );
    switch (outcome.kind) {
      case 'not_found':
        return c.json({ error: 'PAYMENT_BATCH_NOT_FOUND' }, 404);
      case 'superseded_reconciliation_required':
        return c.json(
          {
            error: 'PAYMENT_BATCH_BLOCKED',
            reason: 'PAYMENT_BATCH_SUPERSEDED_RECONCILIATION_REQUIRED',
            cannotRecallFromBank: true,
            reconciliationRequired: true,
            lifecycleStatus: outcome.lifecycle.lifecycleStatus,
            alerts: outcome.lifecycle.alerts,
          },
          409,
        );
      case 'blocked':
        return c.json({ error: 'PAYMENT_BATCH_BLOCKED', blockedItems: outcome.blockedItems }, 409);
      case 'hash_mismatch':
        return c.json({ error: 'PAYMENT_BATCH_HASH_MISMATCH' }, 409);
      case 'ok':
        return csvResponse(outcome.batch, outcome.csv, true, outcome.receipt);
    }
  });

  app.post('/api/export/payment-batch', requireRoles(FINANCIAL_MUTATION_ROLES), async (c) => {
    const session = c.get('session');
    const { scope } = session;
    const rawJson = await parseJsonBody(c);
    if (!rawJson.ok) return c.json({ error: 'INVALID_JSON' }, 400);
    const body = ExportBatchBodySchema.safeParse(rawJson.data);
    if (!body.success) return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);
    const { obligationIds, idempotencyKey, expectedBatchRevisionId, allowReexport, bankFormat } =
      body.data;
    if (new Set(obligationIds).size !== obligationIds.length) {
      return c.json({ error: 'DUPLICATE_OBLIGATION_IDS' }, 400);
    }

    const outcome = await withTenantTx(
      pool,
      scope,
      async (client) => {
        // Idempotency first, inside the entity lock, so a retry never duplicates batches.
        if (idempotencyKey !== undefined) {
          const found = await findPaymentBatchByIdempotencyKey(client, scope, idempotencyKey);
          const existing = found && (await getPaymentBatchInTx(client, scope, found.id));
          if (existing) {
            const sameIds =
              existing.items.map((item) => item.obligationId).join() ===
              [...obligationIds].sort().join();
            if (!sameIds || existing.bankFormat !== bankFormat) {
              return { kind: 'idempotency_conflict' as const, batchId: existing.id };
            }
            const lifecycle = await getExportedBatchReceiptAndLifecycleInTx(
              client,
              scope,
              existing.id,
            );
            if (lifecycle.reconciliationRequired) {
              return {
                kind: 'superseded_reconciliation_required' as const,
                lifecycle,
              };
            }
            const blockedItems = await verifyRecordedBatchStillPayableInTx(client, scope, existing);
            if (blockedItems.length > 0) {
              return { kind: 'blocked' as const, batchRevisionId: lifecycle.receipt?.batchRevisionId ?? null, blockedItems, proposedRevision: null };
            }
            const csv = rebuildBatchCsv(existing, obligationIds);
            return csv === null
              ? { kind: 'hash_mismatch' as const }
              : {
                  kind: 'exported' as const,
                  batch: existing,
                  csv,
                  replayed: true,
                  receipt: lifecycle.receipt,
                };
          }
        }

        const result = await evaluateBatchInTx(client, scope, obligationIds, allowReexport, {
          bankFormat,
          persistBindingInvalidation: true,
          actorId: session.actorId,
        });

        // 1. Fail-closed: if ANY obligation is invalid, emit ZERO CSV bytes and propose a new batch version for review.
        //    When the caller pinned `expectedBatchRevisionId` (a reviewed batch version), persist the replacement
        //    proposal so exporting the reduced subset requires explicit new human approval.
        if (result.blockedItems.length > 0 || !result.csvGate.ok) {
          const blockedIds = new Set([
            ...result.blockedItems.map((b) => b.obligationId),
            ...result.alreadyExportedIds,
          ]);
          const plan = buildReplacementBatchProposal({
            tenantId: scope.tenantId,
            legalEntityId: scope.legalEntityId,
            entityRut: result.entityRut,
            bankFormat: result.bankFormat,
            previousBatchRevisionId: expectedBatchRevisionId ?? result.batchRevisionId,
            requestedMembers: semaforoItemsToRevisionMembers(result.items),
            blockedObligationIds: blockedIds,
          });
          const persistedProposal =
            plan && expectedBatchRevisionId
              ? await recordReplacementBatchProposalInTx(client, scope, {
                  plan,
                  bankFormat: result.bankFormat,
                  blockingCauses: result.blockedItems,
                  actorId: session.actorId,
                  actorRole: session.role ?? 'unknown',
                  now: result.evaluatedAt,
                })
              : null;
          return {
            kind: 'blocked' as const,
            batchRevisionId: result.batchRevisionId,
            blockedItems: result.blockedItems,
            proposedRevision: plan
              ? {
                  ...(persistedProposal ? { proposalId: persistedProposal.id } : {}),
                  ...plan,
                }
              : null,
          };
        }

        // 2. CAS check on expectedBatchRevisionId (if caller pinned a specific reviewed batch version)
        if (expectedBatchRevisionId && result.batchRevisionId !== expectedBatchRevisionId) {
          return {
            kind: 'stale_batch_revision' as const,
            expectedBatchRevisionId,
            liveBatchRevisionId: result.batchRevisionId,
          };
        }

        // 3. Prior-batch export guard
        if (result.alreadyExportedIds.length > 0) {
          return {
            kind: 'already_exported' as const,
            alreadyExported: await findAlreadyExportedObligations(
              client,
              scope,
              result.alreadyExportedIds,
            ),
          };
        }

        // 4. Replacement batch proposal guard: a replacement version proposed after a blocked batch
        //    MUST receive explicit human approval for the exact live revision before export.
        //    If evidence or approvals changed the replacement's live revision before export,
        //    supersede the stale proposal and require renewed human approval for the live revision.
        const unapprovedProposal = await findPendingUnapprovedProposalInTx(
          client,
          scope,
          result.batchRevisionId,
          result.sortedIds,
        );
        if (unapprovedProposal) {
          const proposalForLiveRevision =
            unapprovedProposal.proposedBatchRevisionId === result.batchRevisionId
              ? unapprovedProposal
              : await reproposeStaleReplacementBatchInTx(client, scope, {
                  priorProposal: unapprovedProposal,
                  liveBatchRevisionId: result.batchRevisionId,
                  liveTotalAmountClp: result.csvGate.totalAmountClp,
                  bankFormat,
                  actorId: session.actorId,
                  actorRole: session.role ?? 'unknown',
                  now: result.evaluatedAt,
                });
          return {
            kind: 'requires_new_approval' as const,
            proposal: proposalForLiveRevision,
          };
        }

        // 5. All controls, validity windows, identity & approvals passed post-lock: persist batch + receipt
        const { csv, exportedCount, totalAmountClp } = result.csvGate;
        const csvDigest = sha256Hex(csv);
        const batch = await recordPaymentBatch(client, scope, {
          idempotencyKey: idempotencyKey ?? null,
          bankFormat,
          rowCount: exportedCount,
          totalAmountClp,
          csvSha256: csvDigest,
          exportedByUserId: session.userId ?? session.actorId,
          exportedByEmail: session.actorId,
          items: result.items.map((item) => ({
            obligationId: item.obligationId,
            // Both ids exist: the CSV gate rejects candidates without them.
            decisionId: item.latestDecisionId!,
            assessmentId: item.cessionAssessmentId!,
            grossAmountClp: item.grossAmountClp,
            creditNoteDeductionClp: item.creditNoteDeductionClp,
            netAmountClp: item.readiness.netPayableClp,
          })),
        });
        const receipt = await recordExportedBatchReceiptInTx(client, scope, {
          batchId: batch.id,
          batchRevisionId: result.batchRevisionId,
          entityRut: result.entityRut,
          bankFormat,
          rowCount: exportedCount,
          totalAmountClp,
          csvSha256: csvDigest,
          exportedAtIso: batch.recordedAt,
          exportedByActorRef: session.userId ?? session.actorId,
        });
        return { kind: 'exported' as const, batch, csv, replayed: false, receipt };
      },
      { serializeEntityWrites: true },
    );

    switch (outcome.kind) {
      case 'idempotency_conflict':
        return c.json(
          {
            error: 'IDEMPOTENCY_CONFLICT',
            message:
              'Idempotency key was already used with a different set of obligations or bank format.',
            batchId: outcome.batchId,
          },
          409,
        );
      case 'hash_mismatch':
        return c.json({ error: 'PAYMENT_BATCH_HASH_MISMATCH' }, 409);
      case 'superseded_reconciliation_required':
        return c.json(
          {
            error: 'PAYMENT_BATCH_BLOCKED',
            reason: 'PAYMENT_BATCH_SUPERSEDED_RECONCILIATION_REQUIRED',
            cannotRecallFromBank: true,
            reconciliationRequired: true,
            lifecycleStatus: outcome.lifecycle.lifecycleStatus,
            alerts: outcome.lifecycle.alerts,
          },
          409,
        );
      case 'stale_batch_revision':
        return c.json(
          {
            error: 'STALE_BATCH_REVISION',
            expectedBatchRevisionId: outcome.expectedBatchRevisionId,
            liveBatchRevisionId: outcome.liveBatchRevisionId,
          },
          409,
        );
      case 'blocked':
        return c.json(
          {
            error: 'PAYMENT_BATCH_BLOCKED',
            batchRevisionId: outcome.batchRevisionId,
            blockedItems: outcome.blockedItems,
            ...(outcome.proposedRevision ? { proposedRevision: outcome.proposedRevision } : {}),
          },
          409,
        );
      case 'requires_new_approval':
        return c.json(
          {
            error: 'BATCH_REVISION_REQUIRES_NEW_APPROVAL',
            message:
              'This replacement batch revision was proposed after a prior batch was blocked and requires explicit human approval before export.',
            proposalId: outcome.proposal.id,
            proposedBatchRevisionId: outcome.proposal.proposedBatchRevisionId,
            rowCount: outcome.proposal.proposedRowCount,
            totalAmountClp: outcome.proposal.proposedTotalAmountClp,
          },
          409,
        );
      case 'already_exported':
        return c.json(
          {
            error: 'ALREADY_EXPORTED_OBLIGATIONS',
            message:
              'One or more obligations are already in a prior payment batch. Record a new approval, or pass allowReexport: true to explicitly record a new batch.',
            alreadyExported: outcome.alreadyExported,
          },
          409,
        );
      case 'exported':
        return csvResponse(outcome.batch, outcome.csv, outcome.replayed, outcome.receipt);
    }
  });
}
