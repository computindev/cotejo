import type pg from 'pg';
import { z } from 'zod';
import { ReadinessLightSchema } from '@cotejo/core';
import { loadSemaforo, SEMAFORO_DEFAULT_LIMIT, SEMAFORO_MAX_LIMIT } from '@cotejo/db';
import type { CotejoHono } from './http.js';

const SemaforoQuerySchema = z.object({
  light: ReadinessLightSchema.optional(),
  limit: z.coerce.number().int().min(1).max(SEMAFORO_MAX_LIMIT).default(SEMAFORO_DEFAULT_LIMIT),
  offset: z.coerce.number().int().min(0).default(0),
});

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
}
