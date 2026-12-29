import crypto from 'node:crypto';
import type pg from 'pg';
import {
  evaluateRuleTransition,
  RuleDefinitionSchema,
  type RuleDefinition,
  type RuleMode,
  type RuleState,
} from '@cotejo/core';
import { withTenantTx, type TenantScope } from './client.js';
import { invalidateActiveApprovalBindingsInTx } from './approval-binding-repo.js';

type DbRuleMode = 'shadow' | 'propose' | 'enforce';
export type RuleEventType = 'created' | 'promoted' | 'demoted' | 'archived';

export interface PersistedRuleVersion extends RuleState {
  id: string;
  ruleKey: string;
  version: number;
  mode: RuleMode;
  shadowMatches: number;
  shadowConflicts: number;
  definition: RuleDefinition;
  lastEventType: RuleEventType | null;
  lastActorId: string | null;
  recordedAt: Date;
}

export interface CreateRuleVersionInput {
  id?: string;
  ruleKey: string;
  definition: RuleDefinition;
  actorId: string;
}

export interface RecordShadowOutcomeInput {
  ruleKey: string;
  matched: boolean;
  actorId: string;
}

export interface TransitionRuleModeInput {
  ruleKey: string;
  targetMode: RuleMode;
  actorId: string;
}

export interface TransitionRuleResult extends PersistedRuleVersion {
  reason: string;
}

interface StoredRulePayload extends RuleDefinition {
  shadowMatches: number;
  shadowConflicts: number;
}

interface RawRuleVersionRow {
  id: string;
  rule_key: string;
  version: number;
  mode: DbRuleMode;
  definition: Record<string, unknown>;
  recorded_at: Date;
  last_event_type: RuleEventType | null;
  last_actor_id: string | null;
}

async function dbNow(client: pg.PoolClient): Promise<Date> {
  const res = await client.query<{ ts: Date }>('SELECT clock_timestamp() AS ts');
  return res.rows[0]!.ts;
}

function parseRow(row: RawRuleVersionRow): PersistedRuleVersion {
  const raw = row.definition ?? {};
  const definition = RuleDefinitionSchema.parse(raw);
  const shadowMatches =
    typeof raw.shadowMatches === 'number' && Number.isInteger(raw.shadowMatches) && raw.shadowMatches >= 0
      ? raw.shadowMatches
      : 0;
  const shadowConflicts =
    typeof raw.shadowConflicts === 'number' &&
    Number.isInteger(raw.shadowConflicts) &&
    raw.shadowConflicts >= 0
      ? raw.shadowConflicts
      : 0;
  const derivedMode: RuleMode =
    row.last_event_type === 'archived' ? 'archived' : row.mode;

  return {
    id: row.id,
    ruleKey: row.rule_key,
    version: row.version,
    mode: derivedMode,
    shadowMatches,
    shadowConflicts,
    definition,
    lastEventType: row.last_event_type,
    lastActorId: row.last_actor_id,
    recordedAt: row.recorded_at,
  };
}

async function loadLatestRuleVersionRaw(
  client: pg.PoolClient,
  ruleKey: string,
): Promise<RawRuleVersionRow | null> {
  const res = await client.query<RawRuleVersionRow>(
    `SELECT
       rv.id,
       rv.rule_key,
       rv.version,
       rv.mode,
       rv.definition,
       rv.recorded_at,
       le.event_type AS last_event_type,
       le.actor_id AS last_actor_id
     FROM rule_versions rv
     LEFT JOIN LATERAL (
       SELECT re.event_type, re.actor_id
       FROM rule_events re
       WHERE re.tenant_id = rv.tenant_id
         AND re.legal_entity_id = rv.legal_entity_id
         AND re.rule_version_id = rv.id
       ORDER BY re.recorded_at DESC, re.id DESC
       LIMIT 1
     ) le ON true
     WHERE rv.rule_key = $1
     ORDER BY rv.version DESC
     LIMIT 1`,
    [ruleKey],
  );
  return res.rows[0] ?? null;
}

/**
 * Inserts version 1 of a policy rule in `'shadow'` mode (append-only) and
 * appends a `'created'` event to `rule_events`.
 */
export async function createRuleVersion(
  pool: pg.Pool,
  scope: TenantScope,
  input: CreateRuleVersionInput,
): Promise<PersistedRuleVersion> {
  const validatedDef = RuleDefinitionSchema.parse(input.definition);

  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const existing = await loadLatestRuleVersionRaw(client, input.ruleKey);
      if (existing) {
        throw new Error(`POLICY_ALREADY_EXISTS:${input.ruleKey}`);
      }

      const now = await dbNow(client);
      const id = input.id ?? crypto.randomUUID();
      const payload: StoredRulePayload = {
        ...validatedDef,
        shadowMatches: 0,
        shadowConflicts: 0,
      };

      await client.query(
        `INSERT INTO rule_versions
          (tenant_id, legal_entity_id, id, rule_key, version, mode, definition, recorded_at)
         VALUES ($1, $2, $3, $4, 1, 'shadow', $5::jsonb, $6)`,
        [
          scope.tenantId,
          scope.legalEntityId,
          id,
          input.ruleKey,
          JSON.stringify(payload),
          now,
        ],
      );

      await client.query(
        `INSERT INTO rule_events
          (tenant_id, legal_entity_id, id, rule_version_id, event_type, actor_id, recorded_at)
         VALUES ($1, $2, $3, $4, 'created', $5, $6)`,
        [
          scope.tenantId,
          scope.legalEntityId,
          crypto.randomUUID(),
          id,
          input.actorId,
          now,
        ],
      );

      await invalidateActiveApprovalBindingsInTx(client, scope, {
        allEntity: true,
        reasonCode: `POLICY_CREATED:${input.ruleKey}`,
        changeCodes: ['POLICY_CHANGED'],
        actorId: input.actorId,
        now,
      });

      return {
        id,
        ruleKey: input.ruleKey,
        version: 1,
        mode: 'shadow',
        shadowMatches: 0,
        shadowConflicts: 0,
        definition: validatedDef,
        lastEventType: 'created',
        lastActorId: input.actorId,
        recordedAt: now,
      };
    },
    { serializeEntityWrites: true },
  );
}

/**
 * Appends a new rule version (`version = prev + 1`) recording a shadow match
 * or conflict. If a conflict occurs while in `'enforce'` mode, automatically
 * demotes the rule to `'propose'` and logs a `'demoted'` event.
 */
export async function recordShadowOutcome(
  pool: pg.Pool,
  scope: TenantScope,
  input: RecordShadowOutcomeInput,
): Promise<PersistedRuleVersion> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const prevRaw = await loadLatestRuleVersionRaw(client, input.ruleKey);
      if (!prevRaw) {
        throw new Error(`POLICY_NOT_FOUND:${input.ruleKey}`);
      }

      const current = parseRow(prevRaw);
      if (current.mode === 'archived') {
        throw new Error('POLICY_TRANSITION_DENIED:ARCHIVED_RULE_IS_TERMINAL');
      }

      const now = await dbNow(client);
      const nextVersion = current.version + 1;
      const nextShadowMatches = current.shadowMatches + (input.matched ? 1 : 0);
      const nextShadowConflicts = current.shadowConflicts + (input.matched ? 0 : 1);

      const autoDemoted = !input.matched && current.mode === 'enforce';
      const nextDbMode: DbRuleMode = autoDemoted ? 'propose' : prevRaw.mode;
      const eventType: RuleEventType = autoDemoted ? 'demoted' : 'created';

      const id = crypto.randomUUID();
      const payload: StoredRulePayload = {
        ...current.definition,
        shadowMatches: nextShadowMatches,
        shadowConflicts: nextShadowConflicts,
      };

      await client.query(
        `INSERT INTO rule_versions
          (tenant_id, legal_entity_id, id, rule_key, version, mode, definition, recorded_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)`,
        [
          scope.tenantId,
          scope.legalEntityId,
          id,
          input.ruleKey,
          nextVersion,
          nextDbMode,
          JSON.stringify(payload),
          now,
        ],
      );

      await client.query(
        `INSERT INTO rule_events
          (tenant_id, legal_entity_id, id, rule_version_id, event_type, actor_id, recorded_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          scope.tenantId,
          scope.legalEntityId,
          crypto.randomUUID(),
          id,
          eventType,
          input.actorId,
          now,
        ],
      );

      return {
        id,
        ruleKey: input.ruleKey,
        version: nextVersion,
        mode: nextDbMode,
        shadowMatches: nextShadowMatches,
        shadowConflicts: nextShadowConflicts,
        definition: current.definition,
        lastEventType: eventType,
        lastActorId: input.actorId,
        recordedAt: now,
      };
    },
    { serializeEntityWrites: true },
  );
}

/**
 * Transitions a policy rule's lifecycle mode inside a serialized tenant tx,
 * enforcing `@cotejo/core`'s `evaluateRuleTransition` state machine.
 *
 * Append-only with zero DDL changes: for `'archived'`, keeps `rule_versions.mode`
 * at the prior valid DB mode (`'shadow' | 'propose' | 'enforce'`) and appends
 * `rule_events(event_type='archived')` so `listRuleVersions` derives `'archived'`.
 */
export async function transitionRuleMode(
  pool: pg.Pool,
  scope: TenantScope,
  input: TransitionRuleModeInput,
): Promise<TransitionRuleResult> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const prevRaw = await loadLatestRuleVersionRaw(client, input.ruleKey);
      if (!prevRaw) {
        throw new Error(`POLICY_NOT_FOUND:${input.ruleKey}`);
      }

      const current = parseRow(prevRaw);
      const check = evaluateRuleTransition(current, input.targetMode);
      if (!check.allowed) {
        throw new Error(`POLICY_TRANSITION_DENIED:${check.reason}`);
      }

      const now = await dbNow(client);
      const nextVersion = current.version + 1;
      const nextDbMode: DbRuleMode =
        input.targetMode === 'archived' ? prevRaw.mode : input.targetMode;
      const eventType: RuleEventType =
        input.targetMode === 'archived'
          ? 'archived'
          : check.reason.startsWith('DEMOTED')
            ? 'demoted'
            : 'promoted';

      const id = crypto.randomUUID();
      const payload: StoredRulePayload = {
        ...current.definition,
        shadowMatches: current.shadowMatches,
        shadowConflicts: current.shadowConflicts,
      };

      await client.query(
        `INSERT INTO rule_versions
          (tenant_id, legal_entity_id, id, rule_key, version, mode, definition, recorded_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)`,
        [
          scope.tenantId,
          scope.legalEntityId,
          id,
          input.ruleKey,
          nextVersion,
          nextDbMode,
          JSON.stringify(payload),
          now,
        ],
      );

      await client.query(
        `INSERT INTO rule_events
          (tenant_id, legal_entity_id, id, rule_version_id, event_type, actor_id, recorded_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [
          scope.tenantId,
          scope.legalEntityId,
          crypto.randomUUID(),
          id,
          eventType,
          input.actorId,
          now,
        ],
      );

      await invalidateActiveApprovalBindingsInTx(client, scope, {
        allEntity: true,
        reasonCode: `POLICY_TRANSITIONED:${input.ruleKey}:${check.nextMode}`,
        changeCodes: ['POLICY_CHANGED'],
        actorId: input.actorId,
        now,
      });

      return {
        id,
        ruleKey: input.ruleKey,
        version: nextVersion,
        mode: check.nextMode,
        shadowMatches: current.shadowMatches,
        shadowConflicts: current.shadowConflicts,
        definition: current.definition,
        lastEventType: eventType,
        lastActorId: input.actorId,
        recordedAt: now,
        reason: check.reason,
      };
    },
    { serializeEntityWrites: true },
  );
}

/**
 * Lists the latest version of every policy rule in the scoped tenant/legal_entity,
 * deriving `mode = 'archived'` when the latest `rule_events` entry is `'archived'`.
 */
export async function listRuleVersions(
  pool: pg.Pool,
  scope: TenantScope,
): Promise<PersistedRuleVersion[]> {
  return withTenantTx(pool, scope, async (client) => {
    const res = await client.query<RawRuleVersionRow>(
      `WITH latest_versions AS (
         SELECT DISTINCT ON (rv.rule_key)
           rv.tenant_id,
           rv.legal_entity_id,
           rv.id,
           rv.rule_key,
           rv.version,
           rv.mode,
           rv.definition,
           rv.recorded_at
         FROM rule_versions rv
         ORDER BY rv.rule_key, rv.version DESC
       )
       SELECT
         lv.id,
         lv.rule_key,
         lv.version,
         lv.mode,
         lv.definition,
         lv.recorded_at,
         le.event_type AS last_event_type,
         le.actor_id AS last_actor_id
       FROM latest_versions lv
       LEFT JOIN LATERAL (
         SELECT re.event_type, re.actor_id
         FROM rule_events re
         WHERE re.tenant_id = lv.tenant_id
           AND re.legal_entity_id = lv.legal_entity_id
           AND re.rule_version_id = lv.id
         ORDER BY re.recorded_at DESC, re.id DESC
         LIMIT 1
       ) le ON true
       ORDER BY lv.recorded_at DESC, lv.rule_key ASC`,
    );

    return res.rows.map(parseRow);
  });
}
