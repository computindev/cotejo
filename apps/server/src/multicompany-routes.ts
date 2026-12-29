import type pg from 'pg';
import { z } from 'zod';
import {
  DEFAULT_MINIMAL_MOBILE_FIELDS,
  DeviceConnectionStateSchema,
  EntityAccessCapabilitySchema,
  EntityInvitationRoleSchema,
  ExternalNoticeCategorySchema,
  FULL_AUTHORIZED_MOBILE_FIELDS,
  MobileAuthorizedFieldSchema,
  MobileUrgencySchema,
  MulticompanySortModeSchema,
  buildAuthorizedMobileSummary,
  capabilitiesForRole,
  normalizeCanonicalRutForComparison,
  roleHasCapability,
  type EntityInvitationRole,
  type MobilePendingItemInput,
  type MobileSourceCoverage,
  type MobileUrgency,
} from '@cotejo/core';
import {
  computeEntityRevisionFromItems,
  createEntityInvitation,
  createRoutineTemplate,
  evaluateLoadedReadiness,
  evaluateUserEntityInvitation,
  getEntityProfile,
  getLatestEntitySyncHeartbeat,
  listEntityInvitationAuditTrail,
  listEntityInvitations,
  listRoutineTemplates,
  listUserMemberships,
  loadApprovalPreview,
  loadReadinessFactsInTx,
  loadSemaforo,
  recordEntitySyncHeartbeat,
  recordExternalNoticeDispatch,
  replicateRoutineTemplateToEntity,
  revokeEntityInvitation,
  verifyUserMembership,
  withTenantTx,
  type SemaforoItem,
  type SourceCoverageSummary,
  type TenantScope,
} from '@cotejo/db';
import {
  DOCUMENT_CONTRIBUTION_ROLES,
  FINANCIAL_MUTATION_ROLES,
  REVIEW_PROPOSAL_ROLES,
  parseJsonBody,
  requireRoles,
  type CotejoHono,
  type SessionContext,
} from './http.js';

const UuidSchema = z.string().uuid();
const IsoDateInputSchema = z
  .string()
  .datetime({ offset: true })
  .transform((v) => new Date(v));

const CreateInvitationBodySchema = z
  .object({
    firmId: z.string().trim().min(2).max(128),
    firmName: z.string().trim().min(2).max(200),
    inviteeUserId: z.string().trim().min(1).max(128),
    inviteeEmail: z.string().trim().email().max(255),
    role: EntityInvitationRoleSchema,
    capabilities: z.array(EntityAccessCapabilitySchema).min(1).optional(),
    allowedMobileFields: z.array(MobileAuthorizedFieldSchema).min(1).optional(),
    validFrom: IsoDateInputSchema,
    validUntil: IsoDateInputSchema,
    claimedEntityRut: z.string().trim().min(3).max(20).optional(),
  })
  .strict();

const RevokeInvitationBodySchema = z
  .object({
    reasonCode: z.string().trim().min(2).max(100).default('INVITATION_REVOKED_BY_OWNER'),
    mode: z.enum(['revoked', 'removed']).default('revoked'),
  })
  .strict();

const RemoveEntityBodySchema = z
  .object({
    targetUserId: z.string().trim().min(1).max(128),
    firmId: z.string().trim().min(1).max(128).optional(),
    reasonCode: z.string().trim().min(2).max(100).default('ENTITY_REMOVED_FROM_FIRM'),
  })
  .strict();

const ReplicateTemplateBodySchema = z
  .object({
    targetTenantId: UuidSchema,
    targetLegalEntityId: UuidSchema,
    targetTemplateKey: z
      .string()
      .min(2)
      .max(100)
      .regex(/^[a-z0-9][a-z0-9._-]{1,99}$/)
      .optional(),
  })
  .strict();

const DeviceHeartbeatBodySchema = z
  .object({
    deviceId: z.string().trim().min(2).max(128),
    deviceState: DeviceConnectionStateSchema,
    lastSyncAt: IsoDateInputSchema.nullable().optional(),
  })
  .strict();

const ExternalNoticePreviewBodySchema = z
  .object({
    eventCategory: ExternalNoticeCategorySchema,
    urgency: MobileUrgencySchema,
    recipientUserId: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

const MobileSummaryQuerySchema = z.object({
  sort: MulticompanySortModeSchema.default('urgency'),
  previousRevisionId: z.string().min(4).max(128).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

const INVITATION_ADMIN_ROLES = ['owner', 'admin'] as const;

const ROLE_AUTHORITY_RANK: Readonly<Record<EntityInvitationRole, number>> = Object.freeze({
  viewer: 1,
  document_contributor: 2,
  analyst: 3,
  controller: 4,
  cfo: 5,
  admin: 6,
  owner: 7,
});

function toEntityInvitationRole(raw: string | undefined): EntityInvitationRole {
  const parsed = EntityInvitationRoleSchema.safeParse(raw);
  return parsed.success ? parsed.data : 'viewer';
}

/**
 * Runs an invitation mutation (`app_runtime`) together with its reconciliation read and
 * `tenant_memberships` / `mcp_api_keys` update (`auth_runtime`) inside a single PostgreSQL
 * transaction-scoped advisory lock (`pg_advisory_xact_lock`) per entity on `authPool`.
 *
 * Lock ordering is strictly `auth_tx_lock('cotejo:inv_reconcile:' || legalEntityId)` ->
 * `runtime_tx_lock(legalEntityId)` (never reversed), preventing deadlocks while completely
 * serializing concurrent invite/revoke/remove mutations across connections and processes.
 */
async function withSerializedInvitationReconciliation<T>(
  authPool: pg.Pool | undefined,
  scope: TenantScope,
  fn: (authClient: pg.PoolClient | null) => Promise<T>,
): Promise<T> {
  if (!authPool) {
    return fn(null);
  }
  const client = await authPool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      `cotejo:inv_reconcile:${scope.legalEntityId}`,
    ]);
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // Never mask the root error
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Reconciles `tenant_memberships` and entity-scoped MCP keys with the user's remaining
 * active (non-revoked, non-removed) invitations for `scope` using the caller's already
 * advisory-locked `authClient` transaction and PostgreSQL `clock_timestamp()`.
 */
async function reconcileMembershipWithActiveInvitationsInTx(
  pool: pg.Pool,
  authClient: pg.PoolClient,
  scope: TenantScope,
  userId: string,
): Promise<{
  membershipRemoved: boolean;
  mcpKeysRevoked: number;
  reconciledRole: EntityInvitationRole | null;
}> {
  const [remaining, nowRes] = await Promise.all([
    listEntityInvitations(pool, scope, { inviteeUserId: userId }),
    authClient.query<{ ts: Date }>('SELECT clock_timestamp() AS ts'),
  ]);
  // Defense-in-depth: if NO invitation has ever existed for (scope, userId), this user is
  // NOT invitation-governed (may hold a pre-existing direct membership) — NEVER overwrite
  // or delete direct access during invitation reconciliation.
  if (remaining.length === 0) {
    return {
      membershipRemoved: false,
      mcpKeysRevoked: 0,
      reconciledRole: null,
    };
  }
  const nowMs = nowRes.rows[0]!.ts.getTime();
  // Retain membership for BOTH currently active AND future-dated non-expired invitations
  // (future-dated invitations remain fail-closed blocked by `evaluateUserEntityInvitation`
  // until `clock_timestamp() >= valid_from`, then become usable automatically without another mutation).
  const nonExpiredActive = remaining.filter(
    (inv) => inv.status === 'active' && inv.validUntil.getTime() > nowMs,
  );

  if (nonExpiredActive.length === 0) {
    const removedRes = await authClient.query<{ id: string }>(
      `DELETE FROM tenant_memberships
        WHERE user_id = $1
          AND tenant_id = $2
          AND legal_entity_id = $3
        RETURNING id`,
      [userId, scope.tenantId, scope.legalEntityId],
    );
    const revokedKeysRes = await authClient.query<{ id: string }>(
      `UPDATE mcp_api_keys
          SET revoked_at = COALESCE(revoked_at, clock_timestamp())
        WHERE tenant_id = $1
          AND legal_entity_id = $2
          AND created_by_user_id = $3
          AND revoked_at IS NULL
        RETURNING id`,
      [scope.tenantId, scope.legalEntityId, userId],
    );
    return {
      membershipRemoved: (removedRes.rowCount ?? 0) > 0,
      mcpKeysRevoked: revokedKeysRes.rowCount ?? 0,
      reconciledRole: null,
    };
  }

  const currentlyValid = nonExpiredActive.filter((inv) => inv.validFrom.getTime() <= nowMs);
  const roleSource = currentlyValid.length > 0 ? currentlyValid : nonExpiredActive;
  roleSource.sort((a, b) => ROLE_AUTHORITY_RANK[b.role] - ROLE_AUTHORITY_RANK[a.role]);
  const reconciledRole = roleSource[0]!.role;
  const userExists = await authClient.query<{ id: string }>(
    `SELECT id FROM "user" WHERE id = $1 LIMIT 1`,
    [userId],
  );
  if (userExists.rows[0]) {
    await authClient.query(
      `INSERT INTO tenant_memberships (id, user_id, tenant_id, legal_entity_id, role)
       VALUES (gen_random_uuid(), $1, $2, $3, $4)
       ON CONFLICT (user_id, tenant_id, legal_entity_id)
       DO UPDATE SET role = EXCLUDED.role`,
      [userId, scope.tenantId, scope.legalEntityId, reconciledRole],
    );
  }
  return {
    membershipRemoved: false,
    mcpKeysRevoked: 0,
    reconciledRole,
  };
}

function mapSourceCoverage(
  coverage: SourceCoverageSummary,
  evaluatedAt: Date,
): MobileSourceCoverage[] {
  const sources = ['sii_rcv', 'sii_rpetc', 'bank_feed'] as const;
  return sources.map((source) => {
    const snap = coverage[source];
    if (!snap) {
      return {
        source,
        status: 'missing',
        lastCutoffAt: null,
        validUntil: null,
        fresh: false,
      };
    }
    const expired = snap.validUntil.getTime() <= evaluatedAt.getTime();
    const status =
      snap.status === 'failed'
        ? 'missing'
        : snap.status === 'partial'
          ? 'partial'
          : expired
            ? 'expired'
            : 'complete';
    return {
      source,
      status,
      lastCutoffAt: snap.effectiveAt.toISOString(),
      validUntil: snap.validUntil.toISOString(),
      fresh: status === 'complete',
    };
  });
}

function latestSyncFromCoverage(
  coverage: SourceCoverageSummary,
  heartbeatSyncAt: Date | null,
): Date | null {
  const timestamps: number[] = [];
  if (heartbeatSyncAt) timestamps.push(heartbeatSyncAt.getTime());
  for (const key of ['sii_rcv', 'sii_rpetc', 'bank_feed'] as const) {
    const snap = coverage[key];
    if (snap) timestamps.push(snap.recordedAt.getTime());
  }
  if (timestamps.length === 0) return null;
  return new Date(Math.max(...timestamps));
}

function mapSemaforoItemToMobilePending(
  item: SemaforoItem,
  evaluatedAt: Date,
): MobilePendingItemInput {
  const { readiness } = item;
  let urgency: MobileUrgency = 'low';
  if (readiness.light === 'rojo') urgency = 'critical';
  else if (readiness.light === 'amarillo') urgency = 'high';
  else if (readiness.light === 'verde' && readiness.state === 'por_aprobar') urgency = 'medium';

  let responsibleRole = 'Finanzas';
  let statusLabel: string = readiness.state;
  let nextStep = 'Revisar respaldo en la sesión autenticada.';

  switch (readiness.state) {
    case 'cedida':
      responsibleRole = 'Contraloría / Finanzas';
      statusLabel = 'Bloqueada: factura cedida a factoring';
      nextStep = 'No pagar al proveedor original; verificar cesionario en RPETC.';
      break;
    case 'duplicada':
      responsibleRole = 'Contraloría / Cuentas por pagar';
      statusLabel = 'Bloqueada: posible duplicado';
      nextStep = 'Confirmar con proveedor o descartar duplicado antes de pagar.';
      break;
    case 'nota_credito':
      responsibleRole = 'Analista contable';
      statusLabel = 'Nota de crédito en conflicto o sin asociar';
      nextStep = 'Revisar nota de crédito DTE 61 para confirmar el monto neto.';
      break;
    case 'sin_verificar':
      responsibleRole = 'Tesorería / Aporte documental';
      statusLabel = 'Falta evidencia vigente (RCV, RPETC o cartola)';
      nextStep = 'Subir archivos oficiales vigentes descargados hoy.';
      break;
    case 'vence_pronto':
      responsibleRole = 'Tesorería / Aporte documental';
      statusLabel = 'Verificación RPETC próxima a vencer (<2 h)';
      nextStep = 'Renovar archivo RPETC o completar revisión antes del vencimiento.';
      break;
    case 'pago_parcial':
      responsibleRole = 'Contraloría / Conciliación';
      statusLabel = 'Pago parcial detectado en cartola';
      nextStep = 'Cuadrar saldo pendiente en conciliación bancaria.';
      break;
    case 'retenida':
      responsibleRole = 'Contraloría / Finanzas';
      statusLabel = 'Retenida por decisión humana o plazo Ley 19.983';
      nextStep = 'Revisar motivo de retención antes de continuar.';
      break;
    case 'por_aprobar':
      responsibleRole = 'Aprobador designado';
      statusLabel = 'Verificada para aprobación local';
      nextStep = 'Confirmar mediante el circuito local de validación de versión exacta.';
      break;
    case 'lista':
      responsibleRole = 'Tesorería / Exportación';
      statusLabel = 'Aprobada en versión vigente';
      nextStep = 'Revalidar e incluir en nómina bancaria.';
      break;
    default:
      responsibleRole = 'Finanzas';
      statusLabel = readiness.state;
      nextStep = 'Consultar detalle en auditoría.';
      break;
  }

  const validUntilIso = readiness.validUntil ? readiness.validUntil.toISOString() : null;
  const isExpired = Boolean(
    readiness.validUntil && readiness.validUntil.getTime() <= evaluatedAt.getTime(),
  );
  const isStale = isExpired || readiness.state === 'sin_verificar';

  return {
    obligationId: item.obligationId,
    folio: item.folio,
    supplierName: item.issuerName,
    supplierRut: item.issuerRut,
    amountClp: readiness.outstandingClp,
    urgency,
    responsibleRole,
    statusCode: readiness.state,
    statusLabel,
    light: readiness.light,
    validUntil: validUntilIso,
    isExpired,
    isStale,
    nextStep,
    canConfirmInCurrentState: readiness.state === 'por_aprobar',
    confirmationBlockedReason:
      readiness.state === 'por_aprobar' ? null : `STATE_${readiness.state.toUpperCase()}`,
  };
}

function mapMulticompanyError(err: unknown): {
  status: 400 | 403 | 404 | 409;
  body: { error: string; detail: string };
} {
  const detail = err instanceof Error ? err.message : String(err);
  const code = detail.split(':', 1)[0] ?? 'MULTICOMPANY_ERROR';

  if (
    code === 'CLIENT_RUT_UNTRUSTED_MISMATCH' ||
    code === 'ROLE_CAPABILITY_ESCALATION_FORBIDDEN'
  ) {
    return { status: 403, body: { error: code, detail } };
  }
  if (code === 'INVITATION_NOT_FOUND' || code === 'TEMPLATE_NOT_FOUND') {
    return { status: 404, body: { error: code, detail } };
  }
  if (
    code === 'INVITATION_ALREADY_TERMINAL' ||
    code === 'ENTITY_RUT_NOT_REGISTERED' ||
    code === 'REPLICATION_TARGET_MUST_DIFFER' ||
    code === 'DIRECT_MEMBERSHIP_PROTECTED'
  ) {
    return { status: 409, body: { error: code, detail } };
  }
  if (code === 'TEMPLATE_CONTAINS_ENTITY_DATA' || code === 'INVALID_TEMPLATE_DEFINITION') {
    return { status: 400, body: { error: code, detail } };
  }
  return { status: 400, body: { error: 'INVALID_MULTICOMPANY_REQUEST', detail } };
}

export interface MulticompanyRoutesOptions {
  pool: pg.Pool;
  authPool?: pg.Pool;
  webBaseUrl: string;
}

export function registerMulticompanyRoutes(
  app: CotejoHono,
  options: MulticompanyRoutesOptions,
): void {
  const { pool, authPool, webBaseUrl } = options;

  /**
   * Lists ONLY the active, authorized entities (RUTs) in the current user's portfolio.
   * Each entity's summary metadata is queried in its own isolated `withTenantTx` under FORCE RLS;
   * NEVER mixes obligation rows, folios, or dossiers across RUTs.
   */
  app.get('/api/multicompany/portfolio', async (c) => {
    const session = c.get('session');

    const candidateScopes: Array<{
      tenantId: string;
      tenantName: string;
      legalEntityId: string;
      legalName: string;
      rut: string | null;
      role: EntityInvitationRole;
    }> = [];

    if (authPool && session.userId) {
      const memberships = await listUserMemberships(authPool, session.userId);
      for (const m of memberships) {
        candidateScopes.push({
          tenantId: m.tenantId,
          tenantName: m.tenantName,
          legalEntityId: m.legalEntityId,
          legalName: m.legalName,
          rut: m.rut,
          role: toEntityInvitationRole(m.role),
        });
      }
    } else {
      const profile = await getEntityProfile(pool, session.scope);
      candidateScopes.push({
        tenantId: session.scope.tenantId,
        tenantName: profile?.legalName ?? 'Entidad activa',
        legalEntityId: session.scope.legalEntityId,
        legalName: profile?.legalName ?? 'Entidad activa',
        rut: profile?.rut ?? null,
        role: toEntityInvitationRole(session.role),
      });
    }

    const entities: Array<{
      tenantId: string;
      tenantName: string;
      legalEntityId: string;
      legalName: string;
      entityRut: string | null;
      isActive: boolean;
      role: EntityInvitationRole;
      capabilities: readonly string[];
      allowedMobileFields: readonly string[];
      firmId: string | null;
      firmName: string | null;
      invitationValidUntil: string | null;
      lastSyncAt: string | null;
      deviceState: 'online' | 'device_offline' | 'connector_off_files_only';
      isStale: boolean;
      pendingCount: number;
      criticalCount: number;
    }> = [];

    for (const candidate of candidateScopes) {
      const scope: TenantScope = {
        tenantId: candidate.tenantId,
        legalEntityId: candidate.legalEntityId,
      };

      let firmId: string | null = null;
      let firmName: string | null = null;
      let invitationValidUntil: string | null = null;
      let effectiveRole: EntityInvitationRole = candidate.role;
      let capabilities = capabilitiesForRole(candidate.role);
      let allowedMobileFields =
        roleHasCapability(candidate.role, 'approve') || roleHasCapability(candidate.role, 'review')
          ? FULL_AUTHORIZED_MOBILE_FIELDS
          : DEFAULT_MINIMAL_MOBILE_FIELDS;

      if (session.userId) {
        const invCheck = await evaluateUserEntityInvitation(pool, scope, {
          userId: session.userId,
          requiredCapability: 'read',
        });
        if (invCheck) {
          if (!invCheck.evaluation.allowed) {
            // Revoked, removed, future-dated, or expired entity disappears from portfolio!
            continue;
          }
          firmId = invCheck.invitation.firmId;
          firmName = invCheck.invitation.firmName;
          invitationValidUntil = invCheck.invitation.validUntil.toISOString();
          effectiveRole = invCheck.effectiveRole ?? candidate.role;
          capabilities = invCheck.evaluation.effectiveCapabilities;
          allowedMobileFields = invCheck.evaluation.allowedMobileFields;
        }
      }

      const [semaforo, heartbeat] = await Promise.all([
        loadSemaforo(pool, scope, { limit: 1 }),
        getLatestEntitySyncHeartbeat(pool, scope),
      ]);
      const coverageList = mapSourceCoverage(semaforo.coverage, semaforo.evaluatedAt);
      const deviceState = heartbeat?.deviceState ?? 'connector_off_files_only';
      const isStale =
        deviceState === 'device_offline' || coverageList.some((cov) => !cov.fresh);
      const lastSyncAt = latestSyncFromCoverage(
        semaforo.coverage,
        heartbeat?.lastSyncAt ?? null,
      );

      entities.push({
        tenantId: candidate.tenantId,
        tenantName: candidate.tenantName,
        legalEntityId: candidate.legalEntityId,
        legalName: candidate.legalName,
        entityRut: candidate.rut ? normalizeCanonicalRutForComparison(candidate.rut) : null,
        isActive:
          candidate.tenantId === session.scope.tenantId &&
          candidate.legalEntityId === session.scope.legalEntityId,
        role: effectiveRole,
        capabilities,
        allowedMobileFields,
        firmId,
        firmName,
        invitationValidUntil,
        lastSyncAt: lastSyncAt ? lastSyncAt.toISOString() : null,
        deviceState,
        isStale,
        pendingCount:
          semaforo.summary.byLight.rojo.count +
          semaforo.summary.byLight.amarillo.count +
          semaforo.summary.pendingApprovalCount,
        criticalCount: semaforo.summary.byLight.rojo.count,
      });
    }

    return c.json({
      activeScope: session.scope,
      count: entities.length,
      entities,
    });
  });

  /**
   * Single-RUT authorized mobile summary for the active entity.
   * Ordered by urgency, responsible, or validity; shows lastSyncAt, coverage,
   * device_offline, stale status, changes since last review, field-level redaction,
   * and #12 local exact-version confirmation circuit requirements.
   */
  app.get('/api/multicompany/mobile-summary', async (c) => {
    const session = c.get('session');
    const parsedQuery = MobileSummaryQuerySchema.safeParse(c.req.query());
    if (!parsedQuery.success) {
      return c.json({ error: 'INVALID_QUERY', issues: parsedQuery.error.issues }, 400);
    }

    const activeRole = toEntityInvitationRole(session.role);
    let capabilities = capabilitiesForRole(activeRole);
    let allowedMobileFields =
      roleHasCapability(activeRole, 'approve') || roleHasCapability(activeRole, 'review')
        ? FULL_AUTHORIZED_MOBILE_FIELDS
        : DEFAULT_MINIMAL_MOBILE_FIELDS;
    let firmId: string | null = null;
    let firmName: string | null = null;

    if (session.userId) {
      const invCheck = await evaluateUserEntityInvitation(pool, session.scope, {
        userId: session.userId,
        requiredCapability: 'read',
      });
      if (invCheck) {
        if (!invCheck.evaluation.allowed) {
          return c.json(
            { error: 'INVITATION_REVOKED', blockers: invCheck.evaluation.blockers },
            403,
          );
        }
        capabilities = invCheck.evaluation.effectiveCapabilities;
        allowedMobileFields = invCheck.evaluation.allowedMobileFields;
        firmId = invCheck.invitation.firmId;
        firmName = invCheck.invitation.firmName;
      }
    }

    const [loaded, entity, heartbeat] = await Promise.all([
      withTenantTx(
        pool,
        session.scope,
        (client) => loadReadinessFactsInTx(client, session.scope),
        { isolationLevel: 'REPEATABLE READ', readOnly: true },
      ),
      getEntityProfile(pool, session.scope),
      getLatestEntitySyncHeartbeat(pool, session.scope),
    ]);

    if (!entity || !entity.rut) {
      return c.json({ error: 'ENTITY_RUT_NOT_REGISTERED' }, 409);
    }

    const allSemaforoItems = evaluateLoadedReadiness(loaded);
    const coverage = mapSourceCoverage(loaded.coverage, loaded.evaluatedAt);
    const deviceState = heartbeat?.deviceState ?? 'connector_off_files_only';
    const lastSyncAt = latestSyncFromCoverage(
      loaded.coverage,
      heartbeat?.lastSyncAt ?? null,
    );

    const pendingItems = allSemaforoItems
      .filter((item) => item.readiness.light !== 'gris')
      .map((item) => mapSemaforoItemToMobilePending(item, loaded.evaluatedAt));

    const previousRevisionId = parsedQuery.data.previousRevisionId ?? null;
    const currentRevisionId = computeEntityRevisionFromItems({
      scope: session.scope,
      entityRut: entity.rut,
      items: allSemaforoItems,
    });
    // Without a stored item-level snapshot for previousRevisionId, report honestly that
    // changes occurred (`changedCount: null`) instead of fabricating a count from currently
    // blocked/stale obligations.
    const changedCount =
      previousRevisionId && previousRevisionId !== currentRevisionId ? null : 0;

    // Build whole-entity totals and deterministic sort over ALL pending obligations
    // BEFORE applying explicit limit/offset pagination (zero silent 500-row truncation).
    const summary = buildAuthorizedMobileSummary({
      evaluatedAt: loaded.evaluatedAt,
      sortMode: parsedQuery.data.sort,
      limit: parsedQuery.data.limit,
      offset: parsedQuery.data.offset,
      tenantId: session.scope.tenantId,
      legalEntityId: session.scope.legalEntityId,
      legalName: entity.legalName,
      entityRut: entity.rut,
      activeRole,
      capabilities,
      allowedMobileFields,
      firmId,
      firmName,
      lastSyncAt,
      deviceState,
      coverage,
      currentRevisionId,
      previousRevisionId,
      changedCount,
      items: pendingItems,
    });

    // For approvers with non-stale evidence, bind each displayed `por_aprobar` item's
    // confirmationCircuit to its exact per-obligation approval preview revision (#12)
    // rather than the whole-entity Semáforo revision.
    const canApprove = summary.entityScope.capabilities.includes('approve');
    if (canApprove && !summary.syncStatus.isStale) {
      const enrichedItems = await Promise.all(
        summary.items.map(async (item) => {
          if (item.statusCode !== 'por_aprobar' || !item.obligationId || item.isExpired) {
            return item;
          }
          const preview = await loadApprovalPreview(pool, session.scope, {
            obligationId: item.obligationId,
          });
          if (!preview) {
            return item;
          }
          return {
            ...item,
            confirmationCircuit: {
              ...item.confirmationCircuit,
              canConfirm: preview.approvable,
              requiredRevisionId: preview.revisionId,
              blockedReason: preview.approvable
                ? null
                : preview.blockers[0] ?? 'APPROVAL_PREVIEW_BLOCKED',
            },
          };
        }),
      );
      return c.json({ ...summary, items: enrichedItems });
    }

    return c.json(summary);
  });

  // -------------------------------------------------------------------------
  // Separate Per-Company Invitations & Removal (Reserved to Entity Owners/Admins)
  // -------------------------------------------------------------------------
  app.get('/api/multicompany/invitations', requireRoles(INVITATION_ADMIN_ROLES), async (c) => {
    const session = c.get('session');
    const [invitations, auditTrail] = await Promise.all([
      listEntityInvitations(pool, session.scope),
      listEntityInvitationAuditTrail(pool, session.scope),
    ]);
    return c.json({ count: invitations.length, invitations, auditTrail });
  });

  app.post('/api/multicompany/invitations', requireRoles(INVITATION_ADMIN_ROLES), async (c) => {
    const session = c.get('session');
    const raw = await parseJsonBody(c);
    if (!raw.ok) return c.json({ error: 'INVALID_JSON' }, 400);
    const body = CreateInvitationBodySchema.safeParse(raw.data);
    if (!body.success) {
      return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);
    }

    // Prevent self-invitation / self-escalation and enforce caller authority ceiling.
    if (session.userId && body.data.inviteeUserId === session.userId) {
      return c.json(
        {
          error: 'SELF_INVITATION_FORBIDDEN',
          detail: 'Callers cannot invite themselves or rewrite their own role/capabilities.',
        },
        403,
      );
    }
    const requestedCaps =
      body.data.capabilities && body.data.capabilities.length > 0
        ? body.data.capabilities
        : capabilitiesForRole(body.data.role);
    if (session.effectiveGrants) {
      // Keep role and capability authority ceilings bound to the SAME administering grant
      // (a read-only `owner` grant + an `admin` grant with `approve` cannot combine to invite an `owner`).
      const adminGrants = session.effectiveGrants.filter(
        (g) =>
          (INVITATION_ADMIN_ROLES as readonly string[]).includes(g.role) &&
          g.capabilities.includes('approve'),
      );
      const roleEligibleGrants = adminGrants.filter(
        (g) => ROLE_AUTHORITY_RANK[body.data.role] <= ROLE_AUTHORITY_RANK[g.role],
      );
      if (roleEligibleGrants.length === 0) {
        const highestAdminRole =
          [...adminGrants].sort(
            (a, b) => ROLE_AUTHORITY_RANK[b.role] - ROLE_AUTHORITY_RANK[a.role],
          )[0]?.role ?? toEntityInvitationRole(session.role);
        return c.json(
          {
            error: 'ROLE_ESCALATION_FORBIDDEN',
            callerRole: highestAdminRole,
            requestedRole: body.data.role,
          },
          403,
        );
      }
      const grantSupportsAllCaps = roleEligibleGrants.some((g) =>
        requestedCaps.every((cap) => g.capabilities.includes(cap)),
      );
      if (!grantSupportsAllCaps) {
        const unionAdminCaps = new Set(roleEligibleGrants.flatMap((g) => g.capabilities));
        const escalatedCaps = requestedCaps.filter((cap) => !unionAdminCaps.has(cap));
        return c.json(
          {
            error: 'CAPABILITY_ESCALATION_FORBIDDEN',
            escalatedCapabilities: escalatedCaps.length > 0 ? escalatedCaps : requestedCaps,
          },
          403,
        );
      }
    } else {
      const callerRole = toEntityInvitationRole(session.role);
      if (ROLE_AUTHORITY_RANK[body.data.role] > ROLE_AUTHORITY_RANK[callerRole]) {
        return c.json(
          {
            error: 'ROLE_ESCALATION_FORBIDDEN',
            callerRole,
            requestedRole: body.data.role,
          },
          403,
        );
      }
      const callerCapabilities = new Set(
        session.capabilities ?? capabilitiesForRole(callerRole),
      );
      const escalatedCaps = requestedCaps.filter((cap) => !callerCapabilities.has(cap));
      if (escalatedCaps.length > 0) {
        return c.json(
          {
            error: 'CAPABILITY_ESCALATION_FORBIDDEN',
            escalatedCapabilities: escalatedCaps,
          },
          403,
        );
      }
    }

    try {
      let createdInvitationId: string | null = null;
      let invitation;
      try {
        invitation = await withSerializedInvitationReconciliation(
          authPool,
          session.scope,
          async (authClient) => {
            if (authClient) {
              // Reject invitations that would overwrite a pre-existing direct (non-invitation)
              // entity membership (e.g., an admin inviting a direct owner as a viewer).
              const [directMemRes, existingInvitations] = await Promise.all([
                authClient.query<{ role: string }>(
                  `SELECT role FROM tenant_memberships
                    WHERE user_id = $1
                      AND tenant_id = $2
                      AND legal_entity_id = $3
                    LIMIT 1`,
                  [body.data.inviteeUserId, session.scope.tenantId, session.scope.legalEntityId],
                ),
                listEntityInvitations(pool, session.scope, {
                  inviteeUserId: body.data.inviteeUserId,
                }),
              ]);
              if (directMemRes.rows.length > 0 && existingInvitations.length === 0) {
                throw new Error(
                  'DIRECT_MEMBERSHIP_PROTECTED: target user already holds direct entity membership and cannot be overwritten by an invitation',
                );
              }
            }

            const created = await createEntityInvitation(pool, session.scope, {
              firmId: body.data.firmId,
              firmName: body.data.firmName,
              inviteeUserId: body.data.inviteeUserId,
              inviteeEmail: body.data.inviteeEmail,
              role: body.data.role,
              ...(body.data.capabilities ? { capabilities: body.data.capabilities } : {}),
              ...(body.data.allowedMobileFields
                ? { allowedMobileFields: body.data.allowedMobileFields }
                : {}),
              validFrom: body.data.validFrom,
              validUntil: body.data.validUntil,
              ...(body.data.claimedEntityRut
                ? { claimedEntityRut: body.data.claimedEntityRut }
                : {}),
              invitedByActorId: session.actorId,
            });
            createdInvitationId = created.id;

            if (authClient) {
              await reconcileMembershipWithActiveInvitationsInTx(
                pool,
                authClient,
                session.scope,
                body.data.inviteeUserId,
              );
            }

            return created;
          },
        );
      } catch (authErr) {
        if (createdInvitationId && authPool) {
          // Compensate in append-only ledger so no orphaned active invitation survives
          // if the least-privilege auth_runtime pool fails (including on COMMIT) after
          // app_runtime committed.
          try {
            await revokeEntityInvitation(pool, session.scope, {
              invitationId: createdInvitationId,
              actorId: session.actorId,
              reasonCode: 'MEMBERSHIP_SYNC_FAILED_COMPENSATION',
              mode: 'revoked',
            });
          } catch {
            // Never mask the root auth_runtime failure
          }
        }
        throw authErr;
      }

      return c.json({ invitation }, 201);
    } catch (err) {
      const mapped = mapMulticompanyError(err);
      return c.json(mapped.body, mapped.status);
    }
  });

  app.post(
    '/api/multicompany/invitations/:id/revoke',
    requireRoles(INVITATION_ADMIN_ROLES),
    async (c) => {
      const session = c.get('session');
      const parsedId = UuidSchema.safeParse(c.req.param('id'));
      if (!parsedId.success) return c.json({ error: 'INVALID_INVITATION_ID' }, 400);
      const raw = await parseJsonBody(c);
      if (!raw.ok) return c.json({ error: 'INVALID_JSON' }, 400);
      const body = RevokeInvitationBodySchema.safeParse(raw.data);
      if (!body.success) {
        return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);
      }

      try {
        const { result, membershipRemoved, mcpKeysRevoked, reconciledRole } =
          await withSerializedInvitationReconciliation(
            authPool,
            session.scope,
            async (authClient) => {
              const revoked = await revokeEntityInvitation(pool, session.scope, {
                invitationId: parsedId.data,
                actorId: session.actorId,
                reasonCode: body.data.reasonCode,
                mode: body.data.mode,
              });

              let memRemoved = false;
              let keysRevoked = 0;
              let recRole: EntityInvitationRole | null = null;
              if (authClient) {
                const reconciled = await reconcileMembershipWithActiveInvitationsInTx(
                  pool,
                  authClient,
                  session.scope,
                  revoked.invitation.inviteeUserId,
                );
                memRemoved = reconciled.membershipRemoved;
                keysRevoked = reconciled.mcpKeysRevoked;
                recRole = reconciled.reconciledRole;
              }
              return {
                result: revoked,
                membershipRemoved: memRemoved,
                mcpKeysRevoked: keysRevoked,
                reconciledRole: recRole,
              };
            },
          );

        const { notice } = await recordExternalNoticeDispatch(pool, session.scope, {
          eventCategory: 'access_revoked',
          urgency: 'high',
          recipientUserId: result.invitation.inviteeUserId,
          webBaseUrl,
        });

        return c.json(
          {
            ...result,
            membershipRemoved,
            mcpKeysRevoked,
            reconciledRole,
            externalNotice: notice,
          },
          200,
        );
      } catch (err) {
        const mapped = mapMulticompanyError(err);
        return c.json(mapped.body, mapped.status);
      }
    },
  );

  app.post('/api/multicompany/entities/remove', requireRoles(INVITATION_ADMIN_ROLES), async (c) => {
    const session = c.get('session');
    const raw = await parseJsonBody(c);
    if (!raw.ok) return c.json({ error: 'INVALID_JSON' }, 400);
    const body = RemoveEntityBodySchema.safeParse(raw.data);
    if (!body.success) {
      return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);
    }

    try {
      const { revokedIds, membershipRemoved, mcpKeysRevoked, reconciledRole } =
        await withSerializedInvitationReconciliation(
          authPool,
          session.scope,
          async (authClient) => {
            const invitations = await listEntityInvitations(pool, session.scope, {
              inviteeUserId: body.data.targetUserId,
            });
            if (invitations.length === 0) {
              if (authClient) {
                const directMemRes = await authClient.query<{ role: string }>(
                  `SELECT role FROM tenant_memberships
                    WHERE user_id = $1
                      AND tenant_id = $2
                      AND legal_entity_id = $3
                    LIMIT 1`,
                  [body.data.targetUserId, session.scope.tenantId, session.scope.legalEntityId],
                );
                if (directMemRes.rows.length > 0) {
                  throw new Error(
                    'DIRECT_MEMBERSHIP_PROTECTED: direct entity membership cannot be removed via invitation removal',
                  );
                }
              }
              return {
                revokedIds: [] as string[],
                membershipRemoved: false,
                mcpKeysRevoked: 0,
                reconciledRole: null as EntityInvitationRole | null,
              };
            }

            const toRemove = invitations.filter(
              (inv) =>
                inv.status === 'active' &&
                (body.data.firmId === undefined || inv.firmId === body.data.firmId),
            );

            const ids: string[] = [];
            for (const inv of toRemove) {
              await revokeEntityInvitation(pool, session.scope, {
                invitationId: inv.id,
                actorId: session.actorId,
                reasonCode: body.data.reasonCode,
                mode: 'removed',
              });
              ids.push(inv.id);
            }

            let memRemoved = false;
            let keysRevoked = 0;
            let recRole: EntityInvitationRole | null = null;
            if (authClient) {
              const reconciled = await reconcileMembershipWithActiveInvitationsInTx(
                pool,
                authClient,
                session.scope,
                body.data.targetUserId,
              );
              memRemoved = reconciled.membershipRemoved;
              keysRevoked = reconciled.mcpKeysRevoked;
              recRole = reconciled.reconciledRole;
            }
            return {
              revokedIds: ids,
              membershipRemoved: memRemoved,
              mcpKeysRevoked: keysRevoked,
              reconciledRole: recRole,
            };
          },
        );

      const { notice } = await recordExternalNoticeDispatch(pool, session.scope, {
        eventCategory: 'access_revoked',
        urgency: 'high',
        recipientUserId: body.data.targetUserId,
        webBaseUrl,
      });

      return c.json({
        removedEntityScope: session.scope,
        targetUserId: body.data.targetUserId,
        revokedInvitationIds: revokedIds,
        membershipRemoved,
        mcpKeysRevoked,
        reconciledRole,
        auditPreservedForEntityOwners: true,
        externalNotice: notice,
      });
    } catch (err) {
      const mapped = mapMulticompanyError(err);
      return c.json(mapped.body, mapped.status);
    }
  });

  // -------------------------------------------------------------------------
  // Declarative Routine Template Replication (Definitions ONLY, ZERO Data)
  // -------------------------------------------------------------------------
  app.get('/api/multicompany/templates', async (c) => {
    const session = c.get('session');
    const templates = await listRoutineTemplates(pool, session.scope);
    return c.json({ count: templates.length, templates });
  });

  app.post('/api/multicompany/templates', requireRoles(REVIEW_PROPOSAL_ROLES), async (c) => {
    const session = c.get('session');
    const raw = await parseJsonBody(c);
    if (!raw.ok) return c.json({ error: 'INVALID_JSON' }, 400);

    try {
      const template = await createRoutineTemplate(pool, session.scope, {
        rawDefinition: raw.data,
        createdByActorId: session.actorId,
      });
      return c.json({ template }, 201);
    } catch (err) {
      const mapped = mapMulticompanyError(err);
      return c.json(mapped.body, mapped.status);
    }
  });

  app.post(
    '/api/multicompany/templates/:templateKey/replicate',
    requireRoles(REVIEW_PROPOSAL_ROLES),
    async (c) => {
      const session = c.get('session');
      const templateKey = c.req.param('templateKey');
      const raw = await parseJsonBody(c);
      if (!raw.ok) return c.json({ error: 'INVALID_JSON' }, 400);
      const body = ReplicateTemplateBodySchema.safeParse(raw.data);
      if (!body.success) {
        return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);
      }

      const targetScope: TenantScope = {
        tenantId: body.data.targetTenantId,
        legalEntityId: body.data.targetLegalEntityId,
      };

      // Verify caller holds authorized non-revoked access in the target RUT before replicating!
      let targetMembershipRole: EntityInvitationRole | null = null;
      if (authPool) {
        if (!session.userId) {
          return c.json({ error: 'FORBIDDEN_TARGET_ENTITY_SCOPE' }, 403);
        }
        const targetMembership = await verifyUserMembership(authPool, session.userId, targetScope);
        if (!targetMembership) {
          return c.json({ error: 'FORBIDDEN_TARGET_ENTITY_SCOPE' }, 403);
        }
        targetMembershipRole = targetMembership.role;
      }
      if (session.userId) {
        const targetInv = await evaluateUserEntityInvitation(pool, targetScope, {
          userId: session.userId,
          requiredCapability: 'review',
        });
        if (targetInv) {
          // Authorize strictly against live invitation grants on the target entity (requiring
          // at least one currently valid grant with BOTH a review-capable role AND 'review'
          // capability), so a previously future-dated analyst invitation activates automatically
          // once validFrom arrives even if tenant_memberships still stores document_contributor.
          const reviewAllowed =
            targetInv.evaluation.allowed &&
            targetInv.effectiveGrants.some(
              (g) =>
                (REVIEW_PROPOSAL_ROLES as readonly string[]).includes(g.role) &&
                g.capabilities.includes('review'),
            );
          if (!reviewAllowed) {
            return c.json(
              {
                error: 'FORBIDDEN_TARGET_ENTITY_SCOPE',
                blockers: targetInv.evaluation.blockers,
              },
              403,
            );
          }
        } else if (
          targetMembershipRole !== null &&
          !roleHasCapability(targetMembershipRole, 'review')
        ) {
          // Direct membership without invitations: fall back to stored membership role.
          return c.json({ error: 'FORBIDDEN_TARGET_ENTITY_SCOPE' }, 403);
        }
      }

      try {
        const replicated = await replicateRoutineTemplateToEntity(
          pool,
          session.scope,
          targetScope,
          {
            templateKey,
            ...(body.data.targetTemplateKey
              ? { targetTemplateKey: body.data.targetTemplateKey }
              : {}),
            actorId: session.actorId,
          },
        );
        return c.json(replicated, 201);
      } catch (err) {
        const mapped = mapMulticompanyError(err);
        return c.json(mapped.body, mapped.status);
      }
    },
  );

  // -------------------------------------------------------------------------
  // Device Heartbeat & Zero-Leakage External Notice Preview
  // -------------------------------------------------------------------------
  app.post(
    '/api/multicompany/device-heartbeat',
    requireRoles(DOCUMENT_CONTRIBUTION_ROLES),
    async (c) => {
      const session = c.get('session');
      const raw = await parseJsonBody(c);
      if (!raw.ok) return c.json({ error: 'INVALID_JSON' }, 400);
      const body = DeviceHeartbeatBodySchema.safeParse(raw.data);
      if (!body.success) {
        return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);
      }

      const heartbeat = await recordEntitySyncHeartbeat(pool, session.scope, {
        deviceId: body.data.deviceId,
        deviceState: body.data.deviceState,
        ...(body.data.lastSyncAt !== undefined ? { lastSyncAt: body.data.lastSyncAt } : {}),
        reportedByActorId: session.actorId,
      });
      return c.json({ heartbeat }, 201);
    },
  );

  app.post(
    '/api/multicompany/external-notices/preview',
    requireRoles(REVIEW_PROPOSAL_ROLES),
    async (c) => {
      const session = c.get('session');
      const raw = await parseJsonBody(c);
      if (!raw.ok) return c.json({ error: 'INVALID_JSON' }, 400);
      const body = ExternalNoticePreviewBodySchema.safeParse(raw.data);
      if (!body.success) {
        return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);
      }

      const dispatched = await recordExternalNoticeDispatch(pool, session.scope, {
        eventCategory: body.data.eventCategory,
        urgency: body.data.urgency,
        recipientUserId: body.data.recipientUserId ?? session.userId ?? session.actorId,
        webBaseUrl,
      });
      return c.json(dispatched, 201);
    },
  );
}
