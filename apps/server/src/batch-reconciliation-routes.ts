import type pg from 'pg';
import { z } from 'zod';
import {
  detectBankStatementEntityMismatch,
  parseBankStatement,
  parseBankStatementCsv,
  parseBankStatementOfx,
  toBankTransactionInputs,
} from '@cotejo/adapters';
import { ReconciliationResolutionTypeSchema } from '@cotejo/core';
import {
  getBatchReconciliationOverview,
  getEntityProfile,
  getObligationReconciliationDossier,
  importStatementForBatchReconciliation,
  resolveAmbiguousReconciliationMovement,
} from '@cotejo/db';
import {
  FINANCIAL_MUTATION_ROLES,
  parseJsonBody,
  requireRoles,
  type CotejoHono,
} from './http.js';

const DEDUP_WARNING_RE = /^DEDUP:/;
const UuidParamSchema = z.string().uuid();

const ImportBatchStatementBodySchema = z
  .object({
    format: z.enum(['auto', 'csv', 'ofx']).default('auto'),
    content: z.string().min(1),
    filename: z.string().trim().min(1).max(255).optional(),
    accountKey: z.string().trim().min(1).max(120).default('default'),
    currency: z
      .string()
      .trim()
      .min(2)
      .max(5)
      .regex(/^[A-Za-z]{2,5}$/)
      .default('CLP'),
    windowStart: z.string().datetime({ offset: true }).optional(),
    windowEnd: z.string().datetime({ offset: true }).optional(),
    status: z.enum(['complete', 'partial', 'failed']).default('complete'),
    validForHours: z.number().positive().max(720).default(24),
  })
  .strict();

const ResolveReconciliationBodySchema = z
  .object({
    movementId: z.string().uuid(),
    resolutionType: ReconciliationResolutionTypeSchema,
    allocations: z
      .array(
        z
          .object({
            obligationId: z.string().uuid(),
            amountClp: z.number().int().positive(),
          })
          .strict(),
      )
      .max(100)
      .default([]),
    causeCode: z
      .string()
      .trim()
      .min(2)
      .max(120)
      .regex(/^[A-Z0-9_.:-]+$/),
    rationale: z.string().trim().min(3).max(1000),
  })
  .strict()
  .refine(
    (val) => new Set(val.allocations.map((a) => a.obligationId)).size === val.allocations.length,
    { message: 'DUPLICATE_OBLIGATION_ID_IN_ALLOCATIONS', path: ['allocations'] },
  );

export function registerBatchReconciliationRoutes(
  app: CotejoHono,
  { pool }: { pool: pg.Pool },
): void {
  /**
   * Read-only overview of batch-vs-statement reconciliation:
   * - per-obligation immutable dossiers (5-state model, zero payment instructions)
   * - control totals & differences per (accountKey, currency) with date scope
   * - unresolved ambiguities requiring human resolution
   */
  app.get('/api/reconciliation/batches', async (c) => {
    const session = c.get('session');
    const asOfRaw = c.req.query('asOf');
    const asOf = asOfRaw ? new Date(asOfRaw) : undefined;
    if (asOf && Number.isNaN(asOf.getTime())) {
      return c.json({ error: 'INVALID_AS_OF_TIMESTAMP' }, 400);
    }
    const accountKeyFilter = c.req.query('accountKey')?.trim() || undefined;
    const currencyFilter = c.req.query('currency')?.trim().toUpperCase() || undefined;

    const overview = await getBatchReconciliationOverview(pool, session.scope, {
      ...(asOf ? { asOf } : {}),
    });

    const controlTotalsByAccount = overview.controlTotalsByAccount.filter((ct) => {
      if (accountKeyFilter && ct.accountKey !== accountKeyFilter) return false;
      if (currencyFilter && ct.currency !== currencyFilter) return false;
      return true;
    });

    return c.json({
      evaluatedAt: overview.evaluatedAt,
      dossiers: overview.dossiers,
      controlTotalsByAccount,
      unresolvedAmbiguities: overview.unresolvedAmbiguities,
      paymentInstructionsEmitted: 0 as const,
    });
  });

  /**
   * Immutable reconciliation dossier for a single obligation (relationships with
   * batches, payments, installments, credit notes, refunds/returns & human resolutions).
   */
  app.get('/api/obligations/:id/reconciliation-dossier', async (c) => {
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

    const dossier = await getObligationReconciliationDossier(
      pool,
      session.scope,
      parsedId.data,
      { ...(asOf ? { asOf } : {}) },
    );
    if (!dossier) {
      return c.json({ error: 'OBLIGATION_NOT_FOUND' }, 404);
    }
    return c.json(dossier);
  });

  /**
   * Imports a bank statement (CSV or OFX) for a specific `(accountKey, currency, windowStart..windowEnd)`,
   * deduplicates re-imports identically, applies deterministic matching rules, routes ambiguities
   * to human review, re-evaluates affected controls, and exposes control totals — emitting
   * ZERO payment instructions.
   */
  app.post(
    '/api/reconciliation/statements/import',
    requireRoles(FINANCIAL_MUTATION_ROLES),
    async (c) => {
      const session = c.get('session');
      const rawJson = await parseJsonBody(c);
      if (!rawJson.ok) return c.json({ error: 'INVALID_JSON' }, 400);
      const body = ImportBatchStatementBodySchema.safeParse(rawJson.data);
      if (!body.success) {
        return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);
      }

      const entity = await getEntityProfile(pool, session.scope);
      const mismatch = detectBankStatementEntityMismatch({
        contentText: body.data.content,
        filename: body.data.filename,
        expectedEntityRut: entity?.rut ?? null,
      });
      if (mismatch) {
        return c.json(
          {
            error: 'UPLOAD_WRONG_ENTITY',
            expectedRut: mismatch.expectedRut,
            detectedRut: mismatch.detectedRut,
          },
          422,
        );
      }

      const parsed =
        body.data.format === 'ofx'
          ? parseBankStatementOfx(body.data.content)
          : body.data.format === 'csv'
            ? parseBankStatementCsv(body.data.content)
            : parseBankStatement(body.data.content);

      const hasRealWarnings =
        parsed.warnings.some((w) => !DEDUP_WARNING_RE.test(w)) ||
        (parsed.transactions.length === 0 && parsed.warnings.length > 0);
      const effectiveStatus =
        body.data.status === 'complete' && hasRealWarnings ? 'partial' : body.data.status;

      const now = new Date();
      const validUntil = new Date(now.getTime() + body.data.validForHours * 60 * 60 * 1000);
      const windowStart = body.data.windowStart ? new Date(body.data.windowStart) : null;
      const windowEnd = body.data.windowEnd ? new Date(body.data.windowEnd) : null;
      if (windowStart && windowEnd && windowEnd.getTime() < windowStart.getTime()) {
        return c.json({ error: 'INVALID_STATEMENT_WINDOW' }, 400);
      }

      const rawHashById = new Map(parsed.transactions.map((tx) => [tx.id, tx.rawHash]));
      const txInputs = toBankTransactionInputs(parsed.transactions, {
        sourceSnapshotId: 'pending',
        recordedAt: now,
      }).map((tx) => ({ ...tx, rawHash: rawHashById.get(tx.id) }));

      const result = await importStatementForBatchReconciliation(pool, session.scope, {
        accountKey: body.data.accountKey,
        currency: body.data.currency.toUpperCase(),
        windowStart,
        windowEnd,
        status: effectiveStatus,
        effectiveAt: now,
        validUntil,
        payloadSha256: parsed.payloadSha256,
        recordedBy: session.actorId,
        transactions: txInputs,
      });

      return c.json({
        ...result,
        detectedFormat: parsed.format,
        status: effectiveStatus,
        validUntil: validUntil.toISOString(),
        payloadSha256: parsed.payloadSha256,
        warnings: parsed.warnings,
      });
    },
  );

  /**
   * Records a human resolution for an ambiguous/unallocated bank movement with explicit
   * `causeCode` and `rationale`, preserving prior `ambiguous_hold` history, re-evaluating
   * affected controls, and emitting ZERO payment instructions.
   */
  app.post(
    '/api/reconciliation/resolutions',
    requireRoles(FINANCIAL_MUTATION_ROLES),
    async (c) => {
      const session = c.get('session');
      const rawJson = await parseJsonBody(c);
      if (!rawJson.ok) return c.json({ error: 'INVALID_JSON' }, 400);
      const body = ResolveReconciliationBodySchema.safeParse(rawJson.data);
      if (!body.success) {
        return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);
      }

      try {
        const resolved = await resolveAmbiguousReconciliationMovement(pool, session.scope, {
          movementId: body.data.movementId,
          resolutionType: body.data.resolutionType,
          allocations: body.data.allocations,
          causeCode: body.data.causeCode,
          rationale: body.data.rationale,
          actorId: session.actorId,
        });
        return c.json(resolved, 201);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const code = msg.split(':', 1)[0] ?? 'RESOLUTION_FAILED';
        if (code === 'MOVEMENT_NOT_FOUND' || code === 'OBLIGATION_NOT_FOUND') {
          return c.json({ error: code, detail: msg }, 404);
        }
        if (code === 'MOVEMENT_ALREADY_RESOLVED' || code === 'MOVEMENT_ALREADY_ALLOCATED') {
          return c.json({ error: code, detail: msg }, 409);
        }
        if (
          code === 'ALLOCATION_SUM_MISMATCH' ||
          code === 'INVALID_RESOLUTION' ||
          code === 'INVALID_OBLIGATION'
        ) {
          return c.json({ error: code, detail: msg }, 400);
        }
        throw err;
      }
    },
  );
}
