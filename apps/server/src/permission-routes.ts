import type { Hono } from 'hono';
import type pg from 'pg';
import { z } from 'zod';
import {
  DelegableOperationSchema,
  PermissionCheckpointSchema,
  PermissionEnvironmentSchema,
  PermissionPurposeSchema,
  ScopedPermissionFieldSchema,
} from '@cotejo/core';
import {
  enqueuePermissionDelivery,
  grantScopedPermission,
  listPermissionDeliveries,
  listScopedPermissions,
  processPendingPermissionDeliveries,
  revalidateScopedPermission,
  revokeScopedPermission,
  updateScopedPermission,
} from '@cotejo/db';
import {
  FINANCIAL_MUTATION_ROLES,
  parseJsonBody,
  requireRoles,
  type SessionContext,
} from './http.js';

const UuidSchema = z.string().uuid();
const IsoDateInputSchema = z
  .string()
  .datetime({ offset: true })
  .transform((v) => new Date(v));

const GrantPermissionBodySchema = z.object({
  subjectPersonId: z.string().min(1).max(128),
  applicationId: z.string().min(1).max(128),
  deviceId: z.string().min(1).max(128),
  environment: PermissionEnvironmentSchema,
  purpose: PermissionPurposeSchema,
  operations: z.array(z.string().min(1)).min(1),
  allowedFields: z.array(ScopedPermissionFieldSchema).min(1),
  validFrom: IsoDateInputSchema,
  validUntil: IsoDateInputSchema,
  claimedEntityRut: z.string().min(3).max(20).optional(),
}).strict();

const UpdatePermissionBodySchema = z.object({
  operations: z.array(z.string().min(1)).min(1),
  allowedFields: z.array(ScopedPermissionFieldSchema).min(1),
  validFrom: IsoDateInputSchema,
  validUntil: IsoDateInputSchema,
  reasonCode: z.string().min(1).max(100),
}).strict();

const RevokePermissionBodySchema = z.object({
  reasonCode: z.string().min(1).max(100).default('MANUAL_REVOCATION'),
}).strict();

const RevalidatePermissionBodySchema = z.object({
  subjectPersonId: z.string().min(1).max(128),
  applicationId: z.string().min(1).max(128),
  deviceId: z.string().min(1).max(128),
  environment: PermissionEnvironmentSchema,
  purpose: PermissionPurposeSchema,
  checkpoint: PermissionCheckpointSchema,
  operation: z.string().min(1),
  requestedFields: z.array(ScopedPermissionFieldSchema).min(1),
  claimedEntityRut: z.string().min(3).max(20).optional(),
}).strict();

const EnqueueDeliveryBodySchema = z.object({
  subjectPersonId: z.string().min(1).max(128),
  applicationId: z.string().min(1).max(128),
  deviceId: z.string().min(1).max(128),
  environment: PermissionEnvironmentSchema,
  purpose: PermissionPurposeSchema,
  operation: DelegableOperationSchema,
  requestedFields: z.array(ScopedPermissionFieldSchema).min(1),
  payloadRef: z.string().min(1).max(200),
  claimedEntityRut: z.string().min(3).max(20).optional(),
}).strict();

function mapPermissionError(err: unknown): { status: 400 | 403 | 404 | 409; body: { error: string; detail: string } } {
  const detail = err instanceof Error ? err.message : String(err);
  if (detail.startsWith('APPROVAL_DELEGATION_FORBIDDEN:')) {
    return { status: 403, body: { error: 'APPROVAL_DELEGATION_FORBIDDEN', detail } };
  }
  if (detail.startsWith('CLIENT_RUT_UNTRUSTED_MISMATCH:')) {
    return { status: 403, body: { error: 'CLIENT_RUT_UNTRUSTED_MISMATCH', detail } };
  }
  if (detail.startsWith('PERMISSION_DENIED:')) {
    return { status: 403, body: { error: 'PERMISSION_DENIED', detail } };
  }
  if (detail.startsWith('PERMISSION_NOT_FOUND')) {
    return { status: 404, body: { error: 'NOT_FOUND', detail } };
  }
  if (detail.startsWith('PERMISSION_ALREADY_REVOKED:')) {
    return { status: 409, body: { error: 'PERMISSION_ALREADY_REVOKED', detail } };
  }
  if (detail.startsWith('ENTITY_RUT_NOT_REGISTERED:')) {
    return { status: 409, body: { error: 'ENTITY_RUT_NOT_REGISTERED', detail } };
  }
  return { status: 400, body: { error: 'INVALID_PERMISSION_REQUEST', detail } };
}

export function registerPermissionRoutes(
  app: Hono<{ Variables: { session: SessionContext } }>,
  deps: { pool: pg.Pool },
): void {
  const { pool } = deps;

  app.get('/api/permissions', async (c) => {
    const session = c.get('session');
    const permissions = await listScopedPermissions(pool, session.scope);
    return c.json({ count: permissions.length, permissions });
  });

  app.post('/api/permissions', requireRoles(FINANCIAL_MUTATION_ROLES), async (c) => {
    const session = c.get('session');
    const raw = await parseJsonBody(c);
    if (!raw.ok) return c.json({ error: 'INVALID_JSON' }, 400);
    const parsed = GrantPermissionBodySchema.safeParse(raw.data);
    if (!parsed.success) {
      return c.json({ error: 'INVALID_BODY', issues: parsed.error.issues }, 400);
    }

    try {
      const created = await grantScopedPermission(pool, session.scope, {
        ...parsed.data,
        grantedByActorId: session.actorId,
      });
      return c.json(created, 201);
    } catch (err) {
      const mapped = mapPermissionError(err);
      return c.json(mapped.body, mapped.status);
    }
  });

  app.post('/api/permissions/:id/update', requireRoles(FINANCIAL_MUTATION_ROLES), async (c) => {
    const session = c.get('session');
    const parsedId = UuidSchema.safeParse(c.req.param('id'));
    if (!parsedId.success) return c.json({ error: 'INVALID_PERMISSION_ID' }, 400);
    const raw = await parseJsonBody(c);
    if (!raw.ok) return c.json({ error: 'INVALID_JSON' }, 400);
    const parsed = UpdatePermissionBodySchema.safeParse(raw.data);
    if (!parsed.success) {
      return c.json({ error: 'INVALID_BODY', issues: parsed.error.issues }, 400);
    }

    try {
      const updated = await updateScopedPermission(pool, session.scope, {
        permissionId: parsedId.data,
        actorId: session.actorId,
        ...parsed.data,
      });
      return c.json(updated, 200);
    } catch (err) {
      const mapped = mapPermissionError(err);
      return c.json(mapped.body, mapped.status);
    }
  });

  app.post('/api/permissions/:id/revoke', requireRoles(FINANCIAL_MUTATION_ROLES), async (c) => {
    const session = c.get('session');
    const parsedId = UuidSchema.safeParse(c.req.param('id'));
    if (!parsedId.success) return c.json({ error: 'INVALID_PERMISSION_ID' }, 400);
    const raw = await parseJsonBody(c);
    if (!raw.ok) return c.json({ error: 'INVALID_JSON' }, 400);
    const parsed = RevokePermissionBodySchema.safeParse(raw.data);
    if (!parsed.success) {
      return c.json({ error: 'INVALID_BODY', issues: parsed.error.issues }, 400);
    }

    try {
      const result = await revokeScopedPermission(pool, session.scope, {
        permissionId: parsedId.data,
        actorId: session.actorId,
        reasonCode: parsed.data.reasonCode,
      });
      return c.json(result, 200);
    } catch (err) {
      const mapped = mapPermissionError(err);
      return c.json(mapped.body, mapped.status);
    }
  });

  app.post('/api/permissions/:id/revalidate', async (c) => {
    const session = c.get('session');
    const parsedId = UuidSchema.safeParse(c.req.param('id'));
    if (!parsedId.success) return c.json({ error: 'INVALID_PERMISSION_ID' }, 400);
    const raw = await parseJsonBody(c);
    if (!raw.ok) return c.json({ error: 'INVALID_JSON' }, 400);
    const parsed = RevalidatePermissionBodySchema.safeParse(raw.data);
    if (!parsed.success) {
      return c.json({ error: 'INVALID_BODY', issues: parsed.error.issues }, 400);
    }

    const evaluation = await revalidateScopedPermission(pool, session.scope, {
      permissionId: parsedId.data,
      ...parsed.data,
    });
    if (!evaluation) return c.json({ error: 'NOT_FOUND' }, 404);
    return c.json(evaluation, evaluation.allowed ? 200 : 403);
  });

  app.get('/api/permissions/deliveries', async (c) => {
    const session = c.get('session');
    const deliveries = await listPermissionDeliveries(pool, session.scope);
    return c.json({ count: deliveries.length, deliveries });
  });

  app.post('/api/permissions/:id/deliveries', requireRoles(FINANCIAL_MUTATION_ROLES), async (c) => {
    const session = c.get('session');
    const parsedId = UuidSchema.safeParse(c.req.param('id'));
    if (!parsedId.success) return c.json({ error: 'INVALID_PERMISSION_ID' }, 400);
    const raw = await parseJsonBody(c);
    if (!raw.ok) return c.json({ error: 'INVALID_JSON' }, 400);
    const parsed = EnqueueDeliveryBodySchema.safeParse(raw.data);
    if (!parsed.success) {
      return c.json({ error: 'INVALID_BODY', issues: parsed.error.issues }, 400);
    }

    try {
      const created = await enqueuePermissionDelivery(pool, session.scope, {
        permissionId: parsedId.data,
        actorId: session.actorId,
        ...parsed.data,
      });
      return c.json(created, 201);
    } catch (err) {
      const mapped = mapPermissionError(err);
      return c.json(mapped.body, mapped.status);
    }
  });

  app.post('/api/permissions/deliveries/process', requireRoles(FINANCIAL_MUTATION_ROLES), async (c) => {
    const session = c.get('session');
    const result = await processPendingPermissionDeliveries(pool, session.scope, {
      workerActorId: session.actorId,
    });
    return c.json(result, 200);
  });
}
