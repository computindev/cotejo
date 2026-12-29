import type pg from 'pg';
import { z } from 'zod';
import { ReadinessLightSchema } from '@cotejo/core';
import {
  dismissBankPayment,
  loadSemaforo,
  reviewBankPayments,
  SEMAFORO_DEFAULT_LIMIT,
  SEMAFORO_MAX_LIMIT,
} from '@cotejo/db';
import {
  FINANCIAL_MUTATION_ROLES,
  parseJsonBody,
  requireRoles,
  type CotejoHono,
} from './http.js';

const SemaforoQuerySchema = z.object({
  light: ReadinessLightSchema.optional(),
  limit: z.coerce.number().int().min(1).max(SEMAFORO_MAX_LIMIT).default(SEMAFORO_DEFAULT_LIMIT),
  offset: z.coerce.number().int().min(0).default(0),
});

const TrimmedReasonSchema = z.string().trim().min(3).max(500);

const DismissPaymentSchema = z
  .object({
    obligationId: z.string().uuid(),
    movementId: z.string().uuid(),
    reason: TrimmedReasonSchema,
  })
  .strict();

const ReviewAllocationSchema = z
  .object({
    movementId: z.string().uuid(),
    obligationId: z.string().uuid(),
    amountClp: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();

const ReviewPaymentsSchema = z
  .object({
    movementIds: z
      .array(z.string().uuid())
      .min(1)
      .max(500)
      .refine((ids) => new Set(ids).size === ids.length, 'Duplicate movementIds'),
    supplierRut: z.string().trim().min(1).max(32).nullable(),
    allocations: z.array(ReviewAllocationSchema).min(1).max(500).optional(),
    remainderReason: TrimmedReasonSchema.optional(),
    advanceRut: z.string().trim().min(1).max(32).optional(),
    confirmDifferentRut: z.boolean().optional(),
    reason: TrimmedReasonSchema,
    idempotencyKey: z.string().uuid(),
  })
  .strict()
  .refine(
    (data) => data.supplierRut === null || data.movementIds.length === 1,
    'supplierRut is only allowed when reviewing a single movement',
  );

export function registerSemaforoRoutes(app: CotejoHono, { pool }: { pool: pg.Pool }): void {
  app.get('/api/semaforo', async (c) => {
    const query = SemaforoQuerySchema.safeParse(c.req.query());
    if (!query.success) return c.json({ error: 'INVALID_QUERY', issues: query.error.issues }, 400);
    const { light, limit, offset } = query.data;
    return c.json(
      await loadSemaforo(pool, c.get('session').scope, {
        ...(light ? { light } : {}),
        limit,
        offset,
      }),
    );
  });

  app.post('/api/bank-payment-dismissals', requireRoles(FINANCIAL_MUTATION_ROLES), async (c) => {
    const session = c.get('session');
    if (!session.userId || c.req.header('authorization')) {
      return c.json({ error: 'UNAUTHENTICATED' }, 401);
    }
    const rawJson = await parseJsonBody(c);
    if (!rawJson.ok) return c.json({ error: 'INVALID_JSON' }, 400);
    const body = DismissPaymentSchema.safeParse(rawJson.data);
    if (!body.success) return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);

    const saved = await dismissBankPayment(pool, session.scope, {
      ...body.data,
      actorId: session.actorId,
    });
    if (!saved) {
      return c.json({ error: 'BANK_PAYMENT_NOT_HOLDING' }, 409);
    }
    return c.json(saved);
  });

  app.post('/api/bank-payment-reviews', requireRoles(FINANCIAL_MUTATION_ROLES), async (c) => {
    const session = c.get('session');
    if (!session.userId || c.req.header('authorization')) {
      return c.json({ error: 'UNAUTHENTICATED' }, 401);
    }
    const rawJson = await parseJsonBody(c);
    if (!rawJson.ok) return c.json({ error: 'INVALID_JSON' }, 400);
    const body = ReviewPaymentsSchema.safeParse(rawJson.data);
    if (!body.success) return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);

    const saved = await reviewBankPayments(pool, session.scope, {
      ...body.data,
      actorId: session.actorId,
    });
    if (!saved) {
      return c.json({ error: 'BANK_REVIEW_CONFLICT' }, 409);
    }
    return c.json(saved);
  });
}
