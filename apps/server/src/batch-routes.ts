import { createHash } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import {
  buildPaymentBatchCsv,
  type BlockedPaymentItem,
  type PaymentBatchCandidate,
} from '@cotejo/adapters';
import type { ReadinessBlocker } from '@cotejo/core';
import {
  evaluateLoadedReadiness,
  findAlreadyExportedObligations,
  findPaymentBatchByIdempotencyKey,
  getPaymentBatch,
  getPaymentBatchInTx,
  listPaymentBatches,
  loadReadinessFactsInTx,
  recordPaymentBatch,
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

const PreviewBatchBodySchema = z.object({ obligationIds: ObligationIdsSchema });

const ExportBatchBodySchema = z.object({
  obligationIds: ObligationIdsSchema,
  idempotencyKey: z.string().trim().min(1).max(128).optional(),
  allowReexport: z.boolean().default(false),
  bankFormat: z.string().trim().min(1).max(64).default('cl_standard_csv_v1'),
});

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
    case 'RCV_SNAPSHOT_PARTIAL':
      return blocker;
    default:
      return blocker;
  }
}

/**
 * The single export decision, shared by preview and export. An obligation goes out only when
 * `evaluatePaymentReadiness` says `exportable` AND `buildPaymentBatchCsv` accepts the batch.
 * `allowReexport` waives only the "already in a batch" rule, never a control.
 */
async function evaluateBatchInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  obligationIds: readonly string[],
  allowReexport: boolean,
  options: { persistBindingInvalidation?: boolean; actorId?: string } = {},
) {
  const loaded = await loadReadinessFactsInTx(client, scope, { obligationIds });
  if (allowReexport) {
    for (const item of loaded.items) item.facts.latestBatchRecordedAt = null;
  }
  const factsById = new Map(loaded.items.map((item) => [item.obligationId, item.facts]));
  const itemById = new Map(
    evaluateLoadedReadiness(loaded).map((item) => [item.obligationId, item]),
  );

  // Sorted so the CSV can be rebuilt byte-for-byte from the ledger.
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
  return { evaluatedAt: loaded.evaluatedAt, items, csvGate, blockedItems, alreadyExportedIds };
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
  const evaluation = await evaluateBatchInTx(client, scope, ids, true);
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
): Response {
  return new Response(csv, {
    status: 200,
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="cotejo-nomina-${batch.id}.csv"`,
      'x-cotejo-exported-count': String(batch.rowCount),
      'x-cotejo-total-clp': String(batch.totalAmountClp),
      'x-cotejo-batch-id': batch.id,
      'x-cotejo-batch-sha256': batch.csvSha256,
      'x-cotejo-batch-replayed': String(replayed),
    },
  });
}

export function registerBatchRoutes(app: CotejoHono, { pool }: { pool: pg.Pool }): void {
  app.post('/api/payment-batches/preview', async (c) => {
    const { scope } = c.get('session');
    const rawJson = await parseJsonBody(c);
    if (!rawJson.ok) return c.json({ error: 'INVALID_JSON' }, 400);
    const body = PreviewBatchBodySchema.safeParse(rawJson.data);
    if (!body.success) return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);
    const { obligationIds } = body.data;
    if (new Set(obligationIds).size !== obligationIds.length) {
      return c.json({ error: 'DUPLICATE_OBLIGATION_IDS' }, 400);
    }

    const result = await withTenantTx(
      pool,
      scope,
      (client) => evaluateBatchInTx(client, scope, obligationIds, false),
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
    return c.json({
      evaluatedAt: result.evaluatedAt,
      exportable: blockedItems.length === 0,
      readyCount: ready.length,
      readyTotalClp: ready.reduce((sum, item) => sum + item.readiness.netPayableClp, 0),
      items: result.items,
      blockedItems,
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

  app.get('/api/payment-batches/:id', async (c) => {
    const id = UuidParamSchema.safeParse(c.req.param('id'));
    if (!id.success) return c.json({ error: 'INVALID_PAYMENT_BATCH_ID' }, 400);
    const batch = await getPaymentBatch(pool, c.get('session').scope, id.data);
    return batch ? c.json(batch) : c.json({ error: 'PAYMENT_BATCH_NOT_FOUND' }, 404);
  });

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
        const blockedItems = await verifyRecordedBatchStillPayableInTx(client, scope, batch);
        if (blockedItems.length > 0) {
          return { kind: 'blocked' as const, blockedItems };
        }
        const csv = rebuildBatchCsv(batch);
        return csv === null
          ? { kind: 'hash_mismatch' as const }
          : { kind: 'ok' as const, batch, csv };
      },
      { isolationLevel: 'REPEATABLE READ', readOnly: true },
    );
    switch (outcome.kind) {
      case 'not_found':
        return c.json({ error: 'PAYMENT_BATCH_NOT_FOUND' }, 404);
      case 'blocked':
        return c.json({ error: 'PAYMENT_BATCH_BLOCKED', blockedItems: outcome.blockedItems }, 409);
      case 'hash_mismatch':
        return c.json({ error: 'PAYMENT_BATCH_HASH_MISMATCH' }, 409);
      case 'ok':
        return csvResponse(outcome.batch, outcome.csv, true);
    }
  });

  app.post('/api/export/payment-batch', requireRoles(FINANCIAL_MUTATION_ROLES), async (c) => {
    const session = c.get('session');
    const { scope } = session;
    const rawJson = await parseJsonBody(c);
    if (!rawJson.ok) return c.json({ error: 'INVALID_JSON' }, 400);
    const body = ExportBatchBodySchema.safeParse(rawJson.data);
    if (!body.success) return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);
    const { obligationIds, idempotencyKey, allowReexport, bankFormat } = body.data;
    if (new Set(obligationIds).size !== obligationIds.length) {
      return c.json({ error: 'DUPLICATE_OBLIGATION_IDS' }, 400);
    }

    const outcome = await withTenantTx(
      pool,
      scope,
      async (client) => {
        // Idempotency first, inside the entity lock, so a retry never re-evaluates.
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
            const blockedItems = await verifyRecordedBatchStillPayableInTx(client, scope, existing);
            if (blockedItems.length > 0) {
              return { kind: 'blocked' as const, blockedItems };
            }
            const csv = rebuildBatchCsv(existing, obligationIds);
            return csv === null
              ? { kind: 'hash_mismatch' as const }
              : { kind: 'exported' as const, batch: existing, csv, replayed: true };
          }
        }

        const result = await evaluateBatchInTx(client, scope, obligationIds, allowReexport, {
          persistBindingInvalidation: true,
          actorId: session.actorId,
        });
        if (result.blockedItems.length > 0 || !result.csvGate.ok) {
          return { kind: 'blocked' as const, blockedItems: result.blockedItems };
        }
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

        const { csv, exportedCount, totalAmountClp } = result.csvGate;
        const batch = await recordPaymentBatch(client, scope, {
          idempotencyKey: idempotencyKey ?? null,
          bankFormat,
          rowCount: exportedCount,
          totalAmountClp,
          csvSha256: sha256Hex(csv),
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
        return { kind: 'exported' as const, batch, csv, replayed: false };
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
      case 'blocked':
        return c.json({ error: 'PAYMENT_BATCH_BLOCKED', blockedItems: outcome.blockedItems }, 409);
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
        return csvResponse(outcome.batch, outcome.csv, outcome.replayed);
    }
  });
}
