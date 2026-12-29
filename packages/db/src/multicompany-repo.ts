import crypto from 'node:crypto';
import type pg from 'pg';
import {
  DEFAULT_MINIMAL_MOBILE_FIELDS,
  ROLE_DEFAULT_CAPABILITIES,
  buildExternalNoticeProjection,
  cloneRoutineTemplateDefinition,
  evaluateEntityInvitationAccess,
  normalizeCanonicalRutForComparison,
  type DeviceConnectionState,
  type EntityAccessCapability,
  type EntityInvitationEvaluation,
  type EntityInvitationRole,
  type EntityInvitationState,
  type EntityInvitationStatus,
  type ExternalNoticeCategory,
  type ExternalNoticeProjection,
  type MobileAuthorizedField,
  type MobileUrgency,
  type RoutineTemplateDefinition,
  type TemplateCadence,
  type TemplateRequiredSource,
  type TemplateRuleSpec,
} from '@cotejo/core';
import { withTenantTx, type TenantScope } from './client.js';

export interface EntityInvitationEventRecord {
  id: string;
  eventSeq: number;
  invitationId: string;
  eventType: 'invited' | 'accepted' | 'revoked' | 'removed' | 'expired';
  reasonCode: string;
  actorId: string;
  recordedAt: Date;
}

export interface EntityInvitationRecord extends EntityInvitationState {
  invitedByActorId: string;
  latestEvent: EntityInvitationEventRecord | null;
}

export interface CreateEntityInvitationInput {
  id?: string;
  firmId: string;
  firmName: string;
  inviteeUserId: string;
  inviteeEmail: string;
  role: EntityInvitationRole;
  capabilities?: readonly EntityAccessCapability[];
  allowedMobileFields?: readonly MobileAuthorizedField[];
  validFrom: Date;
  validUntil: Date;
  invitedByActorId: string;
  /** Optional client-claimed RUT; verified against authoritative `tax_identifiers`, never trusted. */
  claimedEntityRut?: string;
}

export interface RevokeEntityInvitationInput {
  invitationId: string;
  actorId: string;
  reasonCode: string;
  mode?: 'revoked' | 'removed';
}

export interface RoutineTemplateRecord {
  id: string;
  tenantId: string;
  legalEntityId: string;
  templateKey: string;
  version: number;
  name: string;
  description: string;
  scheduleCadence: TemplateCadence;
  requiredSources: TemplateRequiredSource[];
  ruleSpecs: TemplateRuleSpec[];
  replicatedFromTemplateKey: string | null;
  createdByActorId: string;
  recordedAt: Date;
}

export interface EntitySyncHeartbeatRecord {
  id: string;
  heartbeatSeq: number;
  tenantId: string;
  legalEntityId: string;
  deviceId: string;
  deviceState: DeviceConnectionState;
  lastSyncAt: Date | null;
  reportedByActorId: string;
  recordedAt: Date;
}

export interface ExternalNoticeDispatchRecord {
  id: string;
  tenantId: string;
  legalEntityId: string;
  correlationId: string;
  eventCategory: ExternalNoticeCategory;
  urgency: MobileUrgency;
  recipientUserId: string;
  authenticatedEntryUrl: string;
  recordedAt: Date;
}

async function resolveAuthoritativeEntityRutInTx(
  client: pg.PoolClient,
  scope: TenantScope,
): Promise<string> {
  const res = await client.query<{ value: string }>(
    `SELECT value
       FROM tax_identifiers
      WHERE tenant_id = $1
        AND legal_entity_id = $2
        AND scheme = 'CL_RUT'
      ORDER BY recorded_at DESC
      LIMIT 1`,
    [scope.tenantId, scope.legalEntityId],
  );
  const raw = res.rows[0]?.value;
  if (!raw) {
    throw new Error(
      `ENTITY_RUT_NOT_REGISTERED: legal entity ${scope.legalEntityId} lacks a CL_RUT entry in tax_identifiers`,
    );
  }
  return normalizeCanonicalRutForComparison(raw);
}

function mapLatestEventStatus(
  eventType: EntityInvitationEventRecord['eventType'] | null,
): EntityInvitationStatus {
  if (eventType === 'revoked') return 'revoked';
  if (eventType === 'removed') return 'removed';
  if (eventType === 'expired') return 'expired';
  return 'active';
}

const ROLE_AUTHORITY_RANK: Readonly<Record<EntityInvitationRole, number>> = Object.freeze({
  viewer: 1,
  document_contributor: 2,
  analyst: 3,
  controller: 4,
  cfo: 5,
  admin: 6,
  owner: 7,
});

function validateInvitationCapabilitiesForRole(
  role: EntityInvitationRole,
  requested?: readonly EntityAccessCapability[],
): EntityAccessCapability[] {
  const ceiling = ROLE_DEFAULT_CAPABILITIES[role];
  const ceilingSet = new Set<EntityAccessCapability>(ceiling);
  const caps = requested && requested.length > 0 ? Array.from(new Set(requested)) : [...ceiling];
  for (const cap of caps) {
    if (!ceilingSet.has(cap)) {
      throw new Error(
        `ROLE_CAPABILITY_ESCALATION_FORBIDDEN: role '${role}' cannot be granted capability '${cap}'`,
      );
    }
  }
  return caps;
}

interface RawInvitationWithLatestRow {
  id: string;
  tenant_id: string;
  legal_entity_id: string;
  entity_rut: string;
  firm_id: string;
  firm_name: string;
  invitee_user_id: string;
  invitee_email: string;
  role: EntityInvitationRole;
  capabilities: EntityAccessCapability[];
  allowed_mobile_fields: MobileAuthorizedField[];
  valid_from: Date;
  valid_until: Date;
  invited_by_actor_id: string;
  recorded_at: Date;
  ev_id: string | null;
  ev_seq: string | number | null;
  ev_type: EntityInvitationEventRecord['eventType'] | null;
  ev_reason: string | null;
  ev_actor: string | null;
  ev_recorded_at: Date | null;
}

function mapInvitationRow(row: RawInvitationWithLatestRow): EntityInvitationRecord {
  const latestEvent: EntityInvitationEventRecord | null = row.ev_id
    ? {
        id: row.ev_id,
        eventSeq: Number(row.ev_seq ?? 0),
        invitationId: row.id,
        eventType: row.ev_type!,
        reasonCode: row.ev_reason!,
        actorId: row.ev_actor!,
        recordedAt: row.ev_recorded_at!,
      }
    : null;

  return {
    id: row.id,
    firmId: row.firm_id,
    firmName: row.firm_name,
    tenantId: row.tenant_id,
    legalEntityId: row.legal_entity_id,
    entityRut: row.entity_rut,
    inviteeUserId: row.invitee_user_id,
    inviteeEmail: row.invitee_email,
    role: row.role,
    capabilities: [...row.capabilities],
    allowedMobileFields: [...row.allowed_mobile_fields],
    status: mapLatestEventStatus(latestEvent?.eventType ?? null),
    validFrom: row.valid_from,
    validUntil: row.valid_until,
    invitedByActorId: row.invited_by_actor_id,
    recordedAt: row.recorded_at,
    latestEvent,
  };
}

/**
 * Invites a user/firm to a SINGLE legal entity (RUT) with explicit role, capabilities,
 * authorized mobile fields, and validity window. Never crosses into any other RUT.
 */
export async function createEntityInvitation(
  pool: pg.Pool,
  scope: TenantScope,
  input: CreateEntityInvitationInput,
): Promise<EntityInvitationRecord> {
  if (input.validUntil.getTime() <= input.validFrom.getTime()) {
    throw new Error('INVALID_VALIDITY_WINDOW: validUntil must be strictly after validFrom');
  }

  const capabilities = validateInvitationCapabilitiesForRole(input.role, input.capabilities);
  const allowedMobileFields =
    input.allowedMobileFields && input.allowedMobileFields.length > 0
      ? Array.from(new Set(input.allowedMobileFields))
      : [...DEFAULT_MINIMAL_MOBILE_FIELDS];

  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const entityRut = await resolveAuthoritativeEntityRutInTx(client, scope);
      if (input.claimedEntityRut !== undefined) {
        const claimed = normalizeCanonicalRutForComparison(input.claimedEntityRut);
        if (claimed !== entityRut) {
          throw new Error(
            `CLIENT_RUT_UNTRUSTED_MISMATCH: claimed RUT '${claimed}' does not match authoritative entity RUT '${entityRut}'`,
          );
        }
      }

      const nowRes = await client.query<{ ts: Date }>('SELECT clock_timestamp() AS ts');
      const now = nowRes.rows[0]!.ts;
      const invitationId = input.id ?? crypto.randomUUID();
      const eventId = crypto.randomUUID();

      await client.query(
        `INSERT INTO entity_invitations
           (id, tenant_id, legal_entity_id, entity_rut, firm_id, firm_name,
            invitee_user_id, invitee_email, role, capabilities, allowed_mobile_fields,
            valid_from, valid_until, invited_by_actor_id, recorded_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::text[], $11::text[], $12, $13, $14, $15)`,
        [
          invitationId,
          scope.tenantId,
          scope.legalEntityId,
          entityRut,
          input.firmId.trim(),
          input.firmName.trim(),
          input.inviteeUserId.trim(),
          input.inviteeEmail.trim().toLowerCase(),
          input.role,
          capabilities,
          allowedMobileFields,
          input.validFrom,
          input.validUntil,
          input.invitedByActorId,
          now,
        ],
      );

      const evRes = await client.query<{ event_seq: string }>(
        `INSERT INTO entity_invitation_events
           (id, tenant_id, legal_entity_id, invitation_id, event_type, reason_code, actor_id, recorded_at)
         VALUES ($1, $2, $3, $4, 'invited', 'ENTITY_INVITATION_ISSUED', $5, $6)
         RETURNING event_seq`,
        [eventId, scope.tenantId, scope.legalEntityId, invitationId, input.invitedByActorId, now],
      );

      return {
        id: invitationId,
        firmId: input.firmId.trim(),
        firmName: input.firmName.trim(),
        tenantId: scope.tenantId,
        legalEntityId: scope.legalEntityId,
        entityRut,
        inviteeUserId: input.inviteeUserId.trim(),
        inviteeEmail: input.inviteeEmail.trim().toLowerCase(),
        role: input.role,
        capabilities,
        allowedMobileFields,
        status: 'active',
        validFrom: input.validFrom,
        validUntil: input.validUntil,
        invitedByActorId: input.invitedByActorId,
        recordedAt: now,
        latestEvent: {
          id: eventId,
          eventSeq: Number(evRes.rows[0]!.event_seq),
          invitationId,
          eventType: 'invited',
          reasonCode: 'ENTITY_INVITATION_ISSUED',
          actorId: input.invitedByActorId,
          recordedAt: now,
        },
      };
    },
    { serializeEntityWrites: true },
  );
}

/**
 * Lists all invitations for the active entity under FORCE RLS (newest first).
 */
export async function listEntityInvitations(
  pool: pg.Pool,
  scope: TenantScope,
  options?: { inviteeUserId?: string },
): Promise<EntityInvitationRecord[]> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const params: unknown[] = [scope.tenantId, scope.legalEntityId];
      let userClause = '';
      if (options?.inviteeUserId) {
        params.push(options.inviteeUserId);
        userClause = `AND inv.invitee_user_id = $${params.length}`;
      }

      const res = await client.query<RawInvitationWithLatestRow>(
        `SELECT
           inv.id,
           inv.tenant_id,
           inv.legal_entity_id,
           inv.entity_rut,
           inv.firm_id,
           inv.firm_name,
           inv.invitee_user_id,
           inv.invitee_email,
           inv.role,
           inv.capabilities,
           inv.allowed_mobile_fields,
           inv.valid_from,
           inv.valid_until,
           inv.invited_by_actor_id,
           inv.recorded_at,
           ev.id AS ev_id,
           ev.event_seq AS ev_seq,
           ev.event_type AS ev_type,
           ev.reason_code AS ev_reason,
           ev.actor_id AS ev_actor,
           ev.recorded_at AS ev_recorded_at
         FROM entity_invitations inv
         LEFT JOIN LATERAL (
           SELECT id, event_seq, event_type, reason_code, actor_id, recorded_at
             FROM entity_invitation_events e
            WHERE e.tenant_id = inv.tenant_id
              AND e.legal_entity_id = inv.legal_entity_id
              AND e.invitation_id = inv.id
            ORDER BY e.event_seq DESC
            LIMIT 1
         ) ev ON true
         WHERE inv.tenant_id = $1
           AND inv.legal_entity_id = $2
           ${userClause}
         ORDER BY inv.recorded_at DESC`,
        params,
      );

      return res.rows.map(mapInvitationRow);
    },
    { readOnly: true },
  );
}

/**
 * Lists full immutable append-only invitation audit events for the active entity.
 * Reserved to the entity's own responsible owners/admins (FORCE RLS).
 */
export async function listEntityInvitationAuditTrail(
  pool: pg.Pool,
  scope: TenantScope,
): Promise<EntityInvitationEventRecord[]> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const res = await client.query<{
        id: string;
        event_seq: string;
        invitation_id: string;
        event_type: EntityInvitationEventRecord['eventType'];
        reason_code: string;
        actor_id: string;
        recorded_at: Date;
      }>(
        `SELECT id, event_seq, invitation_id, event_type, reason_code, actor_id, recorded_at
           FROM entity_invitation_events
          WHERE tenant_id = $1
            AND legal_entity_id = $2
          ORDER BY event_seq ASC`,
        [scope.tenantId, scope.legalEntityId],
      );
      return res.rows.map((r) => ({
        id: r.id,
        eventSeq: Number(r.event_seq),
        invitationId: r.invitation_id,
        eventType: r.event_type,
        reasonCode: r.reason_code,
        actorId: r.actor_id,
        recordedAt: r.recorded_at,
      }));
    },
    { readOnly: true },
  );
}

/**
 * Appends a terminal `revoked` or `removed` event to an entity invitation inside a
 * serialized transaction reading `clock_timestamp()` AFTER acquiring the advisory lock.
 * Never updates or deletes ledger rows; does not affect any other entity.
 */
export async function revokeEntityInvitation(
  pool: pg.Pool,
  scope: TenantScope,
  input: RevokeEntityInvitationInput,
): Promise<{
  invitation: EntityInvitationRecord;
  event: EntityInvitationEventRecord;
}> {
  const targetEventType = input.mode ?? 'revoked';

  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const existingRes = await client.query<RawInvitationWithLatestRow>(
        `SELECT
           inv.id,
           inv.tenant_id,
           inv.legal_entity_id,
           inv.entity_rut,
           inv.firm_id,
           inv.firm_name,
           inv.invitee_user_id,
           inv.invitee_email,
           inv.role,
           inv.capabilities,
           inv.allowed_mobile_fields,
           inv.valid_from,
           inv.valid_until,
           inv.invited_by_actor_id,
           inv.recorded_at,
           ev.id AS ev_id,
           ev.event_seq AS ev_seq,
           ev.event_type AS ev_type,
           ev.reason_code AS ev_reason,
           ev.actor_id AS ev_actor,
           ev.recorded_at AS ev_recorded_at
         FROM entity_invitations inv
         LEFT JOIN LATERAL (
           SELECT id, event_seq, event_type, reason_code, actor_id, recorded_at
             FROM entity_invitation_events e
            WHERE e.tenant_id = inv.tenant_id
              AND e.legal_entity_id = inv.legal_entity_id
              AND e.invitation_id = inv.id
            ORDER BY e.event_seq DESC
            LIMIT 1
         ) ev ON true
         WHERE inv.tenant_id = $1
           AND inv.legal_entity_id = $2
           AND inv.id = $3
         LIMIT 1`,
        [scope.tenantId, scope.legalEntityId, input.invitationId],
      );

      const row = existingRes.rows[0];
      if (!row) {
        throw new Error(`INVITATION_NOT_FOUND: ${input.invitationId}`);
      }
      const current = mapInvitationRow(row);
      if (current.status === 'revoked' || current.status === 'removed') {
        throw new Error(`INVITATION_ALREADY_TERMINAL: ${input.invitationId}`);
      }

      const nowRes = await client.query<{ ts: Date }>('SELECT clock_timestamp() AS ts');
      const now = nowRes.rows[0]!.ts;
      const eventId = crypto.randomUUID();

      const evRes = await client.query<{ event_seq: string }>(
        `INSERT INTO entity_invitation_events
           (id, tenant_id, legal_entity_id, invitation_id, event_type, reason_code, actor_id, recorded_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING event_seq`,
        [
          eventId,
          scope.tenantId,
          scope.legalEntityId,
          input.invitationId,
          targetEventType,
          input.reasonCode.trim(),
          input.actorId,
          now,
        ],
      );

      const event: EntityInvitationEventRecord = {
        id: eventId,
        eventSeq: Number(evRes.rows[0]!.event_seq),
        invitationId: input.invitationId,
        eventType: targetEventType,
        reasonCode: input.reasonCode.trim(),
        actorId: input.actorId,
        recordedAt: now,
      };

      return {
        invitation: {
          ...current,
          status: targetEventType,
          latestEvent: event,
        },
        event,
      };
    },
    { serializeEntityWrites: true },
  );
}

/**
 * Evaluates a user's latest invitation for the active entity against DB `clock_timestamp()`
 * and authoritative `tax_identifiers` RUT.
 * Returns `null` if the user has NO invitation record for this entity (e.g. direct internal owner).
 */
export interface EffectiveInvitationGrant {
  invitationId: string;
  role: EntityInvitationRole;
  capabilities: EntityAccessCapability[];
}

export async function evaluateUserEntityInvitation(
  pool: pg.Pool,
  scope: TenantScope,
  input: {
    userId: string;
    requiredCapability: EntityAccessCapability;
    claimedEntityRut?: string;
  },
): Promise<{
  invitation: EntityInvitationRecord;
  evaluation: EntityInvitationEvaluation;
  /** Highest-ranked currently valid role across active invitations (null when denied). */
  effectiveRole: EntityInvitationRole | null;
  /** Full set of currently valid roles across active invitations (preserves incomparable roles like document_contributor + analyst). */
  effectiveRoles: EntityInvitationRole[];
  /** Individual currently valid invitation grants preserving each grant's exact role-to-capabilities binding. */
  effectiveGrants: EffectiveInvitationGrant[];
  evaluatedAt: Date;
} | null> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const nowRes = await client.query<{ ts: Date }>('SELECT clock_timestamp() AS ts');
      const evaluatedAt = nowRes.rows[0]!.ts;

      const invRes = await client.query<RawInvitationWithLatestRow>(
        `SELECT
           inv.id,
           inv.tenant_id,
           inv.legal_entity_id,
           inv.entity_rut,
           inv.firm_id,
           inv.firm_name,
           inv.invitee_user_id,
           inv.invitee_email,
           inv.role,
           inv.capabilities,
           inv.allowed_mobile_fields,
           inv.valid_from,
           inv.valid_until,
           inv.invited_by_actor_id,
           inv.recorded_at,
           ev.id AS ev_id,
           ev.event_seq AS ev_seq,
           ev.event_type AS ev_type,
           ev.reason_code AS ev_reason,
           ev.actor_id AS ev_actor,
           ev.recorded_at AS ev_recorded_at
         FROM entity_invitations inv
         LEFT JOIN LATERAL (
           SELECT id, event_seq, event_type, reason_code, actor_id, recorded_at
             FROM entity_invitation_events e
            WHERE e.tenant_id = inv.tenant_id
              AND e.legal_entity_id = inv.legal_entity_id
              AND e.invitation_id = inv.id
            ORDER BY e.event_seq DESC
            LIMIT 1
         ) ev ON true
         WHERE inv.tenant_id = $1
           AND inv.legal_entity_id = $2
           AND inv.invitee_user_id = $3
         ORDER BY inv.recorded_at DESC`,
        [scope.tenantId, scope.legalEntityId, input.userId],
      );

      if (invRes.rows.length === 0) return null;

      const authoritativeEntityRut = await resolveAuthoritativeEntityRutInTx(client, scope);
      const evaluated = invRes.rows.map((row) => {
        const invitation = mapInvitationRow(row);
        const evaluation = evaluateEntityInvitationAccess(
          {
            id: invitation.id,
            firmId: invitation.firmId,
            firmName: invitation.firmName,
            tenantId: invitation.tenantId,
            legalEntityId: invitation.legalEntityId,
            entityRut: invitation.entityRut,
            inviteeUserId: invitation.inviteeUserId,
            inviteeEmail: invitation.inviteeEmail,
            role: invitation.role,
            capabilities: invitation.capabilities,
            allowedMobileFields: invitation.allowedMobileFields,
            status: invitation.status,
            validFrom: invitation.validFrom,
            validUntil: invitation.validUntil,
            recordedAt: invitation.recordedAt,
          },
          {
            tenantId: scope.tenantId,
            legalEntityId: scope.legalEntityId,
            authoritativeEntityRut,
            ...(input.claimedEntityRut ? { claimedEntityRut: input.claimedEntityRut } : {}),
            userId: input.userId,
            requiredCapability: input.requiredCapability,
          },
          evaluatedAt,
        );
        return { invitation, evaluation, evaluatedAt };
      });

      // When a user holds multiple currently valid invitations on the same entity (e.g. from
      // two firms), combine their allowed effective capabilities, mobile fields, and roles
      // across all currently valid invitations so:
      // 1) expired higher-privilege invitations (e.g. short-lived admin) immediately lose authority,
      // 2) incomparable roles (e.g. document_contributor + analyst) remain simultaneously usable.
      const allowedMatches = evaluated.filter((e) => e.evaluation.allowed);
      if (allowedMatches.length > 0) {
        const unionCaps = Array.from(
          new Set(allowedMatches.flatMap((m) => m.evaluation.effectiveCapabilities)),
        );
        const unionFields = Array.from(
          new Set(allowedMatches.flatMap((m) => m.evaluation.allowedMobileFields)),
        );
        const sortedByRank = [...allowedMatches].sort(
          (a, b) =>
            ROLE_AUTHORITY_RANK[b.invitation.role] - ROLE_AUTHORITY_RANK[a.invitation.role],
        );
        const primary = sortedByRank[0]!;
        const effectiveRoles = Array.from(
          new Set(sortedByRank.map((m) => m.invitation.role)),
        );
        const effectiveGrants: EffectiveInvitationGrant[] = sortedByRank.map((m) => ({
          invitationId: m.invitation.id,
          role: m.invitation.role,
          capabilities: [...m.evaluation.effectiveCapabilities],
        }));
        return {
          invitation: primary.invitation,
          evaluation: {
            allowed: true,
            blockers: [],
            effectiveCapabilities: unionCaps,
            allowedMobileFields: unionFields,
          },
          effectiveRole: primary.invitation.role,
          effectiveRoles,
          effectiveGrants,
          evaluatedAt,
        };
      }
      const activeMatch = evaluated.find((e) => e.invitation.status === 'active');
      const fallback = activeMatch ?? evaluated[0]!;
      return {
        ...fallback,
        effectiveRole: null,
        effectiveRoles: [],
        effectiveGrants: [],
      };
    },
    { readOnly: true },
  );
}

// ---------------------------------------------------------------------------
// Declarative Routine Templates (Definitions ONLY, ZERO Data)
// ---------------------------------------------------------------------------

interface RawTemplateRow {
  id: string;
  tenant_id: string;
  legal_entity_id: string;
  template_key: string;
  version: number;
  name: string;
  description: string;
  schedule_cadence: TemplateCadence;
  required_sources: TemplateRequiredSource[];
  rule_specs: TemplateRuleSpec[];
  replicated_from_template_key: string | null;
  created_by_actor_id: string;
  recorded_at: Date;
}

function mapTemplateRow(row: RawTemplateRow): RoutineTemplateRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    legalEntityId: row.legal_entity_id,
    templateKey: row.template_key,
    version: row.version,
    name: row.name,
    description: row.description,
    scheduleCadence: row.schedule_cadence,
    requiredSources: [...row.required_sources],
    ruleSpecs: Array.isArray(row.rule_specs) ? row.rule_specs : [],
    replicatedFromTemplateKey: row.replicated_from_template_key,
    createdByActorId: row.created_by_actor_id,
    recordedAt: row.recorded_at,
  };
}

export async function createRoutineTemplate(
  pool: pg.Pool,
  scope: TenantScope,
  input: {
    rawDefinition: unknown;
    createdByActorId: string;
    replicatedFromTemplateKey?: string | null;
  },
): Promise<RoutineTemplateRecord> {
  const cloned = cloneRoutineTemplateDefinition(input.rawDefinition);
  if (!cloned.ok) {
    throw new Error(`${cloned.error}: ${cloned.findings.join('; ')}`);
  }

  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const nowRes = await client.query<{ ts: Date }>('SELECT clock_timestamp() AS ts');
      const now = nowRes.rows[0]!.ts;

      const verRes = await client.query<{ max_ver: number | null }>(
        `SELECT MAX(version) AS max_ver
           FROM routine_templates
          WHERE tenant_id = $1
            AND legal_entity_id = $2
            AND template_key = $3`,
        [scope.tenantId, scope.legalEntityId, cloned.definition.templateKey],
      );
      const nextVersion = Number(verRes.rows[0]?.max_ver ?? 0) + 1;
      const id = crypto.randomUUID();

      await client.query(
        `INSERT INTO routine_templates
           (id, tenant_id, legal_entity_id, template_key, version, name, description,
            schedule_cadence, required_sources, rule_specs, replicated_from_template_key,
            created_by_actor_id, recorded_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::text[], $10::jsonb, $11, $12, $13)`,
        [
          id,
          scope.tenantId,
          scope.legalEntityId,
          cloned.definition.templateKey,
          nextVersion,
          cloned.definition.name,
          cloned.definition.description,
          cloned.definition.scheduleCadence,
          cloned.definition.requiredSources,
          JSON.stringify(cloned.definition.ruleSpecs),
          input.replicatedFromTemplateKey ?? null,
          input.createdByActorId,
          now,
        ],
      );

      return {
        id,
        tenantId: scope.tenantId,
        legalEntityId: scope.legalEntityId,
        templateKey: cloned.definition.templateKey,
        version: nextVersion,
        name: cloned.definition.name,
        description: cloned.definition.description,
        scheduleCadence: cloned.definition.scheduleCadence,
        requiredSources: [...cloned.definition.requiredSources],
        ruleSpecs: cloned.definition.ruleSpecs,
        replicatedFromTemplateKey: input.replicatedFromTemplateKey ?? null,
        createdByActorId: input.createdByActorId,
        recordedAt: now,
      };
    },
    { serializeEntityWrites: true },
  );
}

export async function listRoutineTemplates(
  pool: pg.Pool,
  scope: TenantScope,
): Promise<RoutineTemplateRecord[]> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const res = await client.query<RawTemplateRow>(
        `SELECT DISTINCT ON (template_key)
           id,
           tenant_id,
           legal_entity_id,
           template_key,
           version,
           name,
           description,
           schedule_cadence,
           required_sources,
           rule_specs,
           replicated_from_template_key,
           created_by_actor_id,
           recorded_at
         FROM routine_templates
         WHERE tenant_id = $1
           AND legal_entity_id = $2
         ORDER BY template_key ASC, version DESC`,
        [scope.tenantId, scope.legalEntityId],
      );
      return res.rows.map(mapTemplateRow);
    },
    { readOnly: true },
  );
}

/**
 * Replicates ONLY the stripped declarative template definition from `sourceScope`
 * into `targetScope`. Each side runs in its own isolated `withTenantTx` under FORCE RLS.
 * Guarantees 0 copied dossiers, 0 copied credentials, 0 copied permissions.
 */
export async function replicateRoutineTemplateToEntity(
  pool: pg.Pool,
  sourceScope: TenantScope,
  targetScope: TenantScope,
  input: {
    templateKey: string;
    targetTemplateKey?: string;
    actorId: string;
  },
): Promise<{
  template: RoutineTemplateRecord;
  copiedDossiers: 0;
  copiedCredentials: 0;
  copiedPermissions: 0;
}> {
  if (
    sourceScope.tenantId === targetScope.tenantId &&
    sourceScope.legalEntityId === targetScope.legalEntityId
  ) {
    throw new Error('REPLICATION_TARGET_MUST_DIFFER: choose a different target legal entity');
  }

  const sourceDefinition = await withTenantTx(
    pool,
    sourceScope,
    async (client): Promise<RoutineTemplateDefinition | null> => {
      const res = await client.query<RawTemplateRow>(
        `SELECT
           id, tenant_id, legal_entity_id, template_key, version, name, description,
           schedule_cadence, required_sources, rule_specs, replicated_from_template_key,
           created_by_actor_id, recorded_at
         FROM routine_templates
         WHERE tenant_id = $1
           AND legal_entity_id = $2
           AND template_key = $3
         ORDER BY version DESC
         LIMIT 1`,
        [sourceScope.tenantId, sourceScope.legalEntityId, input.templateKey],
      );
      const row = res.rows[0];
      if (!row) return null;

      const cloned = cloneRoutineTemplateDefinition({
        templateKey: input.targetTemplateKey ?? row.template_key,
        name: row.name,
        description: row.description,
        scheduleCadence: row.schedule_cadence,
        requiredSources: row.required_sources,
        ruleSpecs: row.rule_specs,
      });
      if (!cloned.ok) {
        throw new Error(`${cloned.error}: ${cloned.findings.join('; ')}`);
      }
      return cloned.definition;
    },
    { readOnly: true },
  );

  if (!sourceDefinition) {
    throw new Error(`TEMPLATE_NOT_FOUND: ${input.templateKey}`);
  }

  const created = await createRoutineTemplate(pool, targetScope, {
    rawDefinition: sourceDefinition,
    createdByActorId: input.actorId,
    replicatedFromTemplateKey: input.templateKey,
  });

  return {
    template: created,
    copiedDossiers: 0,
    copiedCredentials: 0,
    copiedPermissions: 0,
  };
}

// ---------------------------------------------------------------------------
// Entity Sync Heartbeats (online / device_offline / connector_off_files_only)
// ---------------------------------------------------------------------------

export async function recordEntitySyncHeartbeat(
  pool: pg.Pool,
  scope: TenantScope,
  input: {
    deviceId: string;
    deviceState: DeviceConnectionState;
    lastSyncAt?: Date | null;
    reportedByActorId: string;
  },
): Promise<EntitySyncHeartbeatRecord> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const nowRes = await client.query<{ ts: Date }>('SELECT clock_timestamp() AS ts');
      const now = nowRes.rows[0]!.ts;
      const id = crypto.randomUUID();
      const effectiveSyncAt =
        input.lastSyncAt !== undefined
          ? input.lastSyncAt
          : input.deviceState === 'online'
            ? now
            : null;

      const res = await client.query<{ heartbeat_seq: string }>(
        `INSERT INTO entity_sync_heartbeats
           (id, tenant_id, legal_entity_id, device_id, device_state, last_sync_at,
            reported_by_actor_id, recorded_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING heartbeat_seq`,
        [
          id,
          scope.tenantId,
          scope.legalEntityId,
          input.deviceId.trim(),
          input.deviceState,
          effectiveSyncAt,
          input.reportedByActorId,
          now,
        ],
      );

      return {
        id,
        heartbeatSeq: Number(res.rows[0]!.heartbeat_seq),
        tenantId: scope.tenantId,
        legalEntityId: scope.legalEntityId,
        deviceId: input.deviceId.trim(),
        deviceState: input.deviceState,
        lastSyncAt: effectiveSyncAt,
        reportedByActorId: input.reportedByActorId,
        recordedAt: now,
      };
    },
    { serializeEntityWrites: true },
  );
}

export async function getLatestEntitySyncHeartbeat(
  pool: pg.Pool,
  scope: TenantScope,
): Promise<EntitySyncHeartbeatRecord | null> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const res = await client.query<{
        id: string;
        heartbeat_seq: string;
        tenant_id: string;
        legal_entity_id: string;
        device_id: string;
        device_state: DeviceConnectionState;
        last_sync_at: Date | null;
        reported_by_actor_id: string;
        recorded_at: Date;
      }>(
        `SELECT id, heartbeat_seq, tenant_id, legal_entity_id, device_id, device_state,
                last_sync_at, reported_by_actor_id, recorded_at
           FROM entity_sync_heartbeats
          WHERE tenant_id = $1
            AND legal_entity_id = $2
          ORDER BY heartbeat_seq DESC
          LIMIT 1`,
        [scope.tenantId, scope.legalEntityId],
      );
      const row = res.rows[0];
      if (!row) return null;
      return {
        id: row.id,
        heartbeatSeq: Number(row.heartbeat_seq),
        tenantId: row.tenant_id,
        legalEntityId: row.legal_entity_id,
        deviceId: row.device_id,
        deviceState: row.device_state,
        lastSyncAt: row.last_sync_at,
        reportedByActorId: row.reported_by_actor_id,
        recordedAt: row.recorded_at,
      };
    },
    { readOnly: true },
  );
}

// ---------------------------------------------------------------------------
// Zero-Leakage External Notice Dispatch Log
// ---------------------------------------------------------------------------

export async function recordExternalNoticeDispatch(
  pool: pg.Pool,
  scope: TenantScope,
  input: {
    eventCategory: ExternalNoticeCategory;
    urgency: MobileUrgency;
    recipientUserId: string;
    webBaseUrl: string;
  },
): Promise<{
  notice: ExternalNoticeProjection;
  record: ExternalNoticeDispatchRecord;
}> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const nowRes = await client.query<{ ts: Date }>('SELECT clock_timestamp() AS ts');
      const now = nowRes.rows[0]!.ts;
      const noticeId = crypto.randomUUID();
      const correlationId = `notice-${noticeId.replace(/-/g, '').slice(0, 16)}`;

      const notice = buildExternalNoticeProjection({
        noticeId,
        correlationId,
        eventCategory: input.eventCategory,
        urgency: input.urgency,
        webBaseUrl: input.webBaseUrl,
        createdAt: now,
      });

      await client.query(
        `INSERT INTO external_notice_dispatches
           (id, tenant_id, legal_entity_id, correlation_id, event_category, urgency,
            recipient_user_id, authenticated_entry_url, recorded_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          notice.noticeId,
          scope.tenantId,
          scope.legalEntityId,
          notice.correlationId,
          notice.eventCategory,
          notice.urgency,
          input.recipientUserId,
          notice.authenticatedEntryUrl,
          now,
        ],
      );

      return {
        notice,
        record: {
          id: notice.noticeId,
          tenantId: scope.tenantId,
          legalEntityId: scope.legalEntityId,
          correlationId: notice.correlationId,
          eventCategory: notice.eventCategory,
          urgency: notice.urgency,
          recipientUserId: input.recipientUserId,
          authenticatedEntryUrl: notice.authenticatedEntryUrl,
          recordedAt: now,
        },
      };
    },
    { serializeEntityWrites: true },
  );
}
