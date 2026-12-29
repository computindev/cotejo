import crypto from 'node:crypto';
import type pg from 'pg';
import {
  VERIFIED_BATCH_POLICY,
  computeAccountFingerprint,
  computeApprovalRevisionId,
  computeEvidenceDigest,
  detectApprovalMaterialDrift,
  evaluateApprovalConfirmation,
  evaluatePayeeAccountVerification,
  normalizeCanonicalRutForComparison,
  type ApprovalAccountSummary,
  type ApprovalConfirmationBlocker,
  type ApprovalDocumentSummary,
  type ApprovalEvidenceSummary,
  type ApprovalMaterialChangeCode,
  type ApprovalPayeeSummary,
  type ApprovalPermissionSummary,
  type ApprovalRevisionSnapshot,
  type DraftContext,
  type PayeeAccountStatus,
  type PayeeAccountType,
  type PayeeProvenanceSource,
  type PayeeVerificationChannel,
  type StepUpAuthMethod,
  type StepUpProof,
} from '@cotejo/core';
import { withTenantTx, type TenantScope } from './client.js';
import { evaluateLoadedReadiness, loadReadinessFactsInTx } from './readiness-repo.js';

export interface RegisterPayeeInput {
  issuerRut: string;
  legalName: string;
  provenanceSource: PayeeProvenanceSource;
  provenanceRef: string;
  createdByActorId: string;
}

export interface ProposePayeeAccountInput {
  payeeId: string;
  bankCode: string;
  accountType: PayeeAccountType;
  /** Raw account number (hashed in memory; never persisted in clear text). */
  accountNumber?: string | undefined;
  /** Optional pre-hashed fingerprint + last4 if caller already hashed off-band. */
  accountLast4?: string | undefined;
  accountFingerprintSha256?: string | undefined;
  provenanceSource: PayeeProvenanceSource;
  provenanceRef: string;
  proposedByActorId: string;
  supersedesAccountId?: string | undefined;
}

export interface VerifyPayeeAccountInput {
  payeeId: string;
  accountId: string;
  verifiedByActorId: string;
  verifierIsHuman: boolean;
  verificationChannel: PayeeVerificationChannel;
  verificationRef: string;
  validUntil: Date;
}

export interface RevokePayeeAccountInput {
  payeeId: string;
  accountId: string;
  actorId: string;
  reasonCode: string;
}

export interface PayeeWithAccountsRecord {
  payee: ApprovalPayeeSummary;
  accounts: ApprovalAccountSummary[];
  activeVerifiedAccount: ApprovalAccountSummary | null;
}

export interface IssueStepUpChallengeInput {
  actorId: string;
  revisionId: string;
  authMethod: StepUpAuthMethod;
  ttlSeconds?: number | undefined;
}

export interface IssuedStepUpChallenge {
  challengeId: string;
  actorId: string;
  revisionId: string;
  authMethod: StepUpAuthMethod;
  authenticatedAt: Date;
  expiresAt: Date;
}

export interface LoadApprovalPreviewInput {
  obligationId: string;
  /** Optional explicit destination account ID; defaults to the payee's latest account. */
  accountId?: string | undefined;
  /** Optional entity-scoped permission ID (#5) to bind and validate. */
  permissionId?: string | undefined;
}

export interface ApprovalPreviewResult {
  revisionId: string;
  evaluatedAt: Date;
  approvable: boolean;
  blockers: ApprovalConfirmationBlocker[];
  snapshot: ApprovalRevisionSnapshot;
}

export interface ConfirmBoundApprovalInput {
  obligationId: string;
  expectedAssessmentId: string;
  expectedRevisionId: string;
  accountId?: string | undefined;
  permissionId?: string | undefined;
  stepUpChallengeId: string;
  actorId: string;
  actorRole: string;
  actorIsHuman: boolean;
  idempotencyKey: string;
  rationale: string;
  draft?: (DraftContext & { tokenSha256: string }) | null | undefined;
}

export interface ApprovalBindingEventRecord {
  id: string;
  eventSeq: number;
  eventType:
    | 'confirmed'
    | 'superseded_material_change'
    | 'superseded_by_new_approval'
    | 'revoked'
    | 'expired';
  reasonCode: string;
  changeCodes: string[];
  replacedByBindingId: string | null;
  causedByAssessmentId: string | null;
  actorId: string;
  recordedAt: Date;
}

export interface ApprovalBindingRecord {
  id: string;
  decisionId: string;
  obligationId: string;
  expectedAssessmentId: string;
  revisionId: string;
  policyVersion: number;
  ruleVersionIds: string[];
  currency: 'CLP';
  netAmountClp: number;
  payeeId: string;
  accountId: string;
  permissionId: string | null;
  stepUpChallengeId: string;
  stepUpAuthMethod: StepUpAuthMethod;
  actorId: string;
  actorRole: string;
  idempotencyKey: string;
  evidenceDigestSha256: string;
  validUntil: Date;
  recordedAt: Date;
  status: ApprovalBindingEventRecord['eventType'];
  snapshot: ApprovalRevisionSnapshot;
  events: ApprovalBindingEventRecord[];
}

export interface RevalidateApprovalBindingResult {
  bindingId: string;
  decisionId: string;
  status: ApprovalBindingEventRecord['eventType'];
  valid: boolean;
  changes: readonly ApprovalMaterialChangeCode[];
  boundRevisionId: string;
  liveRevisionId: string | null;
  evaluatedAt: Date;
  events: ApprovalBindingEventRecord[];
}

async function dbNow(client: pg.PoolClient): Promise<Date> {
  const res = await client.query<{ now: Date }>('SELECT clock_timestamp() AS now');
  return new Date(res.rows[0]!.now);
}

interface PayeeRow {
  id: string;
  issuer_rut: string;
  legal_name: string;
  provenance_source: PayeeProvenanceSource;
  provenance_ref: string;
}

interface PayeeAccountJoinedRow {
  id: string;
  account_seq: string | number;
  payee_id: string;
  bank_code: string;
  account_type: PayeeAccountType;
  account_last4: string;
  account_fingerprint_sha256: string;
  currency: 'CLP';
  provenance_source: PayeeProvenanceSource;
  provenance_ref: string;
  proposed_by_actor_id: string;
  event_type: 'proposed' | 'verified' | 'revoked' | 'superseded';
  verification_channel: PayeeVerificationChannel | null;
  verification_ref: string | null;
  verified_by_actor_id: string | null;
  verified_valid_until: Date | null;
}

function mapEventToStatus(
  eventType: PayeeAccountJoinedRow['event_type'],
): PayeeAccountStatus {
  if (eventType === 'proposed') return 'pending_verification';
  return eventType;
}

function mapAccountRow(row: PayeeAccountJoinedRow): ApprovalAccountSummary {
  return {
    accountId: row.id,
    accountSeq: Number(row.account_seq),
    bankCode: row.bank_code,
    accountType: row.account_type,
    accountLast4: row.account_last4,
    accountFingerprintSha256: row.account_fingerprint_sha256,
    currency: row.currency,
    status: mapEventToStatus(row.event_type),
    provenanceSource: row.provenance_source,
    provenanceRef: row.provenance_ref,
    proposedByActorId: row.proposed_by_actor_id,
    verificationChannel: row.verification_channel,
    verificationRef: row.verification_ref,
    verifiedByActorId: row.verified_by_actor_id,
    verifiedValidUntil: row.verified_valid_until ? new Date(row.verified_valid_until) : null,
  };
}

async function loadAccountsForPayeeInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  payeeId: string,
): Promise<ApprovalAccountSummary[]> {
  const res = await client.query<PayeeAccountJoinedRow>(
    `SELECT pa.id,
            pa.account_seq,
            pa.payee_id,
            pa.bank_code,
            pa.account_type,
            pa.account_last4,
            pa.account_fingerprint_sha256,
            pa.currency,
            pa.provenance_source,
            pa.provenance_ref,
            pa.proposed_by_actor_id,
            latest.event_type,
            ver.verification_channel,
            ver.verification_ref,
            ver.actor_id AS verified_by_actor_id,
            ver.valid_until AS verified_valid_until
       FROM payee_accounts pa
       JOIN LATERAL (
         SELECT ev.event_type
           FROM payee_account_events ev
          WHERE ev.tenant_id = pa.tenant_id
            AND ev.legal_entity_id = pa.legal_entity_id
            AND ev.account_id = pa.id
          ORDER BY ev.event_seq DESC
          LIMIT 1
       ) latest ON TRUE
       LEFT JOIN LATERAL (
         SELECT ev.verification_channel,
                ev.verification_ref,
                ev.actor_id,
                ev.valid_until
           FROM payee_account_events ev
          WHERE ev.tenant_id = pa.tenant_id
            AND ev.legal_entity_id = pa.legal_entity_id
            AND ev.account_id = pa.id
            AND ev.event_type = 'verified'
          ORDER BY ev.event_seq DESC
          LIMIT 1
       ) ver ON TRUE
      WHERE pa.tenant_id = $1
        AND pa.legal_entity_id = $2
        AND pa.payee_id = $3
      ORDER BY pa.account_seq DESC`,
    [scope.tenantId, scope.legalEntityId, payeeId],
  );
  return res.rows.map(mapAccountRow);
}

/**
 * Invalidates currently active (`latest event_type = 'confirmed'`) approval bindings matching
 * the filter by appending a new `superseded_material_change` event to `approval_binding_events`
 * AND superseding/revoking the underlying `decisions` row via `decision_events` (append-only).
 */
export async function invalidateActiveApprovalBindingsInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  options: {
    bindingId?: string | undefined;
    excludeBindingId?: string | undefined;
    obligationId?: string | undefined;
    payeeId?: string | undefined;
    accountId?: string | undefined;
    permissionId?: string | undefined;
    allEntity?: boolean | undefined;
    reasonCode: string;
    changeCodes: readonly ApprovalMaterialChangeCode[];
    actorId: string;
    now: Date;
    causedByAssessmentId?: string | null | undefined;
    decisionStatus?: 'superseded_by_recheck' | 'revoked' | undefined;
    replacedByBindingId?: string | null | undefined;
    eventType?: 'superseded_material_change' | 'superseded_by_new_approval' | 'revoked' | 'expired' | undefined;
  },
): Promise<string[]> {
  const conditions: string[] = [
    'ab.tenant_id = $1',
    'ab.legal_entity_id = $2',
    `latest.event_type = 'confirmed'`,
  ];
  const params: unknown[] = [scope.tenantId, scope.legalEntityId];

  if (options.bindingId) {
    params.push(options.bindingId);
    conditions.push(`ab.id = $${params.length}`);
  }
  if (options.excludeBindingId) {
    params.push(options.excludeBindingId);
    conditions.push(`ab.id <> $${params.length}`);
  }
  if (options.obligationId) {
    params.push(options.obligationId);
    conditions.push(`ab.obligation_id = $${params.length}`);
  }
  if (options.payeeId) {
    params.push(options.payeeId);
    conditions.push(`ab.payee_id = $${params.length}`);
  }
  if (options.accountId) {
    params.push(options.accountId);
    conditions.push(`ab.account_id = $${params.length}`);
  }
  if (options.permissionId) {
    params.push(options.permissionId);
    conditions.push(`ab.permission_id = $${params.length}`);
  }
  if (
    !options.allEntity &&
    !options.bindingId &&
    !options.obligationId &&
    !options.payeeId &&
    !options.accountId &&
    !options.permissionId
  ) {
    return [];
  }

  const active = await client.query<{ id: string; decision_id: string }>(
    `SELECT ab.id, ab.decision_id
       FROM approval_bindings ab
       JOIN LATERAL (
         SELECT abe.event_type
           FROM approval_binding_events abe
          WHERE abe.tenant_id = ab.tenant_id
            AND abe.legal_entity_id = ab.legal_entity_id
            AND abe.binding_id = ab.id
          ORDER BY abe.event_seq DESC
          LIMIT 1
       ) latest ON TRUE
      WHERE ${conditions.join(' AND ')}`,
    params,
  );

  const invalidatedIds: string[] = [];
  const bindingEventType = options.eventType ?? 'superseded_material_change';
  const targetDecisionStatus = options.decisionStatus ?? 'superseded_by_recheck';

  for (const row of active.rows) {
    await client.query(
      `INSERT INTO approval_binding_events (
         tenant_id, legal_entity_id, binding_id, event_type, reason_code,
         change_codes, replaced_by_binding_id, caused_by_assessment_id, actor_id, recorded_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        scope.tenantId,
        scope.legalEntityId,
        row.id,
        bindingEventType,
        options.reasonCode,
        [...options.changeCodes],
        options.replacedByBindingId ?? null,
        options.causedByAssessmentId ?? null,
        options.actorId,
        options.now,
      ],
    );

    // Ensure underlying decision_events row is also superseded/revoked if still active
    const decStatus = await client.query<{ status: string }>(
      `SELECT status
         FROM decision_events
        WHERE tenant_id = $1
          AND legal_entity_id = $2
          AND decision_id = $3
        ORDER BY recorded_at DESC, id DESC
        LIMIT 1`,
      [scope.tenantId, scope.legalEntityId, row.decision_id],
    );
    if (decStatus.rows[0]?.status === 'active') {
      await client.query(
        `INSERT INTO decision_events (
           tenant_id, legal_entity_id, id, decision_id, status,
           caused_by_assessment_id, reason, recorded_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          scope.tenantId,
          scope.legalEntityId,
          crypto.randomUUID(),
          row.decision_id,
          targetDecisionStatus,
          options.causedByAssessmentId ?? null,
          `Approval binding invalidated (${options.reasonCode})`,
          options.now,
        ],
      );
    }

    invalidatedIds.push(row.id);
  }

  return invalidatedIds;
}

// ---------------------------------------------------------------------------
// 1. Payee & Destination Account Master
// ---------------------------------------------------------------------------

export async function registerPayee(
  pool: pg.Pool,
  scope: TenantScope,
  input: RegisterPayeeInput,
): Promise<ApprovalPayeeSummary> {
  const canonicalRut = normalizeCanonicalRutForComparison(input.issuerRut);
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const now = await dbNow(client);
      const existing = await client.query<PayeeRow>(
        `SELECT id, issuer_rut, legal_name, provenance_source, provenance_ref
           FROM payees
          WHERE tenant_id = $1 AND legal_entity_id = $2 AND issuer_rut = $3`,
        [scope.tenantId, scope.legalEntityId, canonicalRut],
      );
      if (existing.rows[0]) {
        throw new Error(`PAYEE_ALREADY_EXISTS:${canonicalRut}`);
      }

      const id = crypto.randomUUID();
      await client.query(
        `INSERT INTO payees (
           id, tenant_id, legal_entity_id, issuer_rut, legal_name,
           provenance_source, provenance_ref, created_by_actor_id, recorded_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [
          id,
          scope.tenantId,
          scope.legalEntityId,
          canonicalRut,
          input.legalName.trim(),
          input.provenanceSource,
          input.provenanceRef.trim(),
          input.createdByActorId,
          now,
        ],
      );

      return {
        payeeId: id,
        issuerRut: canonicalRut,
        legalName: input.legalName.trim(),
        provenanceSource: input.provenanceSource,
        provenanceRef: input.provenanceRef.trim(),
      };
    },
    { serializeEntityWrites: true },
  );
}

export async function proposePayeeAccount(
  pool: pg.Pool,
  scope: TenantScope,
  input: ProposePayeeAccountInput,
): Promise<{
  account: ApprovalAccountSummary;
  supersededAccountIds: string[];
  invalidatedBindingIds: string[];
}> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const now = await dbNow(client);
      const payeeRes = await client.query<PayeeRow>(
        `SELECT id, issuer_rut, legal_name, provenance_source, provenance_ref
           FROM payees
          WHERE tenant_id = $1 AND legal_entity_id = $2 AND id = $3`,
        [scope.tenantId, scope.legalEntityId, input.payeeId],
      );
      const payee = payeeRes.rows[0];
      if (!payee) {
        throw new Error(`PAYEE_NOT_FOUND:${input.payeeId}`);
      }

      let accountLast4: string;
      let accountFingerprintSha256: string;
      if (input.accountNumber !== undefined) {
        const computed = computeAccountFingerprint({
          bankCode: input.bankCode,
          accountType: input.accountType,
          accountNumber: input.accountNumber,
          issuerRut: payee.issuer_rut,
        });
        accountLast4 = computed.accountLast4;
        accountFingerprintSha256 = computed.accountFingerprintSha256;
      } else if (input.accountLast4 && input.accountFingerprintSha256) {
        accountLast4 = input.accountLast4;
        accountFingerprintSha256 = input.accountFingerprintSha256;
      } else {
        throw new Error('INVALID_ACCOUNT_INPUT: provide accountNumber or fingerprint+last4');
      }

      const existingAccounts = await loadAccountsForPayeeInTx(client, scope, input.payeeId);
      const priorActive = existingAccounts.filter(
        (acc) => acc.status === 'pending_verification' || acc.status === 'verified',
      );

      if (
        input.supersedesAccountId &&
        !existingAccounts.some((acc) => acc.accountId === input.supersedesAccountId)
      ) {
        throw new Error(`ACCOUNT_NOT_FOUND:${input.supersedesAccountId}`);
      }
      const supersedesId = input.supersedesAccountId ?? priorActive[0]?.accountId ?? null;

      const accountId = crypto.randomUUID();
      await client.query(
        `INSERT INTO payee_accounts (
           id, tenant_id, legal_entity_id, payee_id, supersedes_account_id,
           bank_code, account_type, account_last4, account_fingerprint_sha256,
           currency, provenance_source, provenance_ref, proposed_by_actor_id, recorded_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'CLP', $10, $11, $12, $13)`,
        [
          accountId,
          scope.tenantId,
          scope.legalEntityId,
          input.payeeId,
          supersedesId,
          input.bankCode.trim().toUpperCase(),
          input.accountType,
          accountLast4,
          accountFingerprintSha256,
          input.provenanceSource,
          input.provenanceRef.trim(),
          input.proposedByActorId,
          now,
        ],
      );

      await client.query(
        `INSERT INTO payee_account_events (
           tenant_id, legal_entity_id, payee_id, account_id, event_type,
           actor_id, actor_is_human, reason_code, recorded_at
         )
         VALUES ($1, $2, $3, $4, 'proposed', $5, true, $6, $7)`,
        [
          scope.tenantId,
          scope.legalEntityId,
          input.payeeId,
          accountId,
          input.proposedByActorId,
          supersedesId ? 'ACCOUNT_REVISION_PROPOSED' : 'INITIAL_ACCOUNT_PROPOSED',
          now,
        ],
      );

      const supersededAccountIds: string[] = [];
      for (const oldAcc of priorActive) {
        await client.query(
          `INSERT INTO payee_account_events (
             tenant_id, legal_entity_id, payee_id, account_id, event_type,
             actor_id, actor_is_human, reason_code, recorded_at
           )
           VALUES ($1, $2, $3, $4, 'superseded', $5, true, 'SUPERSEDED_BY_NEW_ACCOUNT', $6)`,
          [
            scope.tenantId,
            scope.legalEntityId,
            input.payeeId,
            oldAcc.accountId,
            input.proposedByActorId,
            now,
          ],
        );
        supersededAccountIds.push(oldAcc.accountId);
      }

      // Immediately invalidate any active bound approvals for this payee on account change
      const invalidatedBindingIds = await invalidateActiveApprovalBindingsInTx(client, scope, {
        payeeId: input.payeeId,
        reasonCode: 'ACCOUNT_CHANGED',
        changeCodes: ['ACCOUNT_CHANGED'],
        actorId: input.proposedByActorId,
        now,
      });

      const refreshed = await loadAccountsForPayeeInTx(client, scope, input.payeeId);
      const created = refreshed.find((acc) => acc.accountId === accountId);
      if (!created) throw new Error('ACCOUNT_PERSIST_ERROR');

      return { account: created, supersededAccountIds, invalidatedBindingIds };
    },
    { serializeEntityWrites: true },
  );
}

export async function verifyPayeeAccount(
  pool: pg.Pool,
  scope: TenantScope,
  input: VerifyPayeeAccountInput,
): Promise<ApprovalAccountSummary> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const now = await dbNow(client);
      const accounts = await loadAccountsForPayeeInTx(client, scope, input.payeeId);
      const target = accounts.find((acc) => acc.accountId === input.accountId);
      if (!target) {
        throw new Error(`ACCOUNT_NOT_FOUND:${input.accountId}`);
      }

      const check = evaluatePayeeAccountVerification(
        { status: target.status, proposedByActorId: target.proposedByActorId },
        {
          verifiedByActorId: input.verifiedByActorId,
          verifierIsHuman: input.verifierIsHuman,
          verificationChannel: input.verificationChannel,
          verificationRef: input.verificationRef,
          validUntil: input.validUntil,
        },
        now,
      );
      if (!check.allowed) {
        throw new Error(`${check.blockers[0]}:${check.blockers.join(',')}`);
      }

      await client.query(
        `INSERT INTO payee_account_events (
           tenant_id, legal_entity_id, payee_id, account_id, event_type,
           actor_id, actor_is_human, verification_channel, verification_ref,
           valid_until, reason_code, recorded_at
         )
         VALUES ($1, $2, $3, $4, 'verified', $5, $6, $7, $8, $9, 'INDEPENDENT_HUMAN_VERIFIED', $10)`,
        [
          scope.tenantId,
          scope.legalEntityId,
          input.payeeId,
          input.accountId,
          input.verifiedByActorId,
          input.verifierIsHuman,
          input.verificationChannel,
          input.verificationRef.trim(),
          input.validUntil,
          now,
        ],
      );

      const refreshed = await loadAccountsForPayeeInTx(client, scope, input.payeeId);
      const verified = refreshed.find((acc) => acc.accountId === input.accountId);
      if (!verified) throw new Error('ACCOUNT_VERIFY_PERSIST_ERROR');
      return verified;
    },
    { serializeEntityWrites: true },
  );
}

export async function revokePayeeAccount(
  pool: pg.Pool,
  scope: TenantScope,
  input: RevokePayeeAccountInput,
): Promise<{ account: ApprovalAccountSummary; invalidatedBindingIds: string[] }> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const now = await dbNow(client);
      const accounts = await loadAccountsForPayeeInTx(client, scope, input.payeeId);
      const target = accounts.find((acc) => acc.accountId === input.accountId);
      if (!target) {
        throw new Error(`ACCOUNT_NOT_FOUND:${input.accountId}`);
      }

      if (target.status !== 'revoked') {
        await client.query(
          `INSERT INTO payee_account_events (
             tenant_id, legal_entity_id, payee_id, account_id, event_type,
             actor_id, actor_is_human, reason_code, recorded_at
           )
           VALUES ($1, $2, $3, $4, 'revoked', $5, true, $6, $7)`,
          [
            scope.tenantId,
            scope.legalEntityId,
            input.payeeId,
            input.accountId,
            input.actorId,
            input.reasonCode.trim() || 'ACCOUNT_REVOKED',
            now,
          ],
        );
      }

      const invalidatedBindingIds = await invalidateActiveApprovalBindingsInTx(client, scope, {
        accountId: input.accountId,
        reasonCode: input.reasonCode.trim() || 'ACCOUNT_REVOKED',
        changeCodes: ['ACCOUNT_REVOKED', 'ACCOUNT_CHANGED'],
        actorId: input.actorId,
        now,
      });

      const refreshed = await loadAccountsForPayeeInTx(client, scope, input.payeeId);
      const revoked = refreshed.find((acc) => acc.accountId === input.accountId);
      if (!revoked) throw new Error('ACCOUNT_REVOKE_PERSIST_ERROR');
      return { account: revoked, invalidatedBindingIds };
    },
    { serializeEntityWrites: true },
  );
}

export async function listPayeesWithAccounts(
  pool: pg.Pool,
  scope: TenantScope,
): Promise<PayeeWithAccountsRecord[]> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const now = await dbNow(client);
      const payeesRes = await client.query<PayeeRow>(
        `SELECT id, issuer_rut, legal_name, provenance_source, provenance_ref
           FROM payees
          WHERE tenant_id = $1 AND legal_entity_id = $2
          ORDER BY recorded_at DESC`,
        [scope.tenantId, scope.legalEntityId],
      );

      const records: PayeeWithAccountsRecord[] = [];
      for (const row of payeesRes.rows) {
        const accounts = await loadAccountsForPayeeInTx(client, scope, row.id);
        const activeVerifiedAccount =
          accounts.find(
            (acc) =>
              acc.status === 'verified' &&
              acc.verifiedValidUntil !== null &&
              acc.verifiedValidUntil.getTime() > now.getTime(),
          ) ?? null;
        records.push({
          payee: {
            payeeId: row.id,
            issuerRut: row.issuer_rut,
            legalName: row.legal_name,
            provenanceSource: row.provenance_source,
            provenanceRef: row.provenance_ref,
          },
          accounts,
          activeVerifiedAccount,
        });
      }
      return records;
    },
    { readOnly: true },
  );
}

// ---------------------------------------------------------------------------
// 2. Step-Up Authentication Challenges
// ---------------------------------------------------------------------------

export async function issueApprovalStepUpChallenge(
  pool: pg.Pool,
  scope: TenantScope,
  input: IssueStepUpChallengeInput,
): Promise<IssuedStepUpChallenge> {
  const ttlSeconds = Math.min(Math.max(input.ttlSeconds ?? 180, 10), 300);
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const now = await dbNow(client);
      const expiresAt = new Date(now.getTime() + ttlSeconds * 1000);
      const challengeId = crypto.randomUUID();
      const challengeSha256 = crypto
        .createHash('sha256')
        .update(`${challengeId}:${scope.tenantId}:${scope.legalEntityId}:${input.actorId}:${input.revisionId}:${now.toISOString()}`)
        .digest('hex');

      await client.query(
        `INSERT INTO approval_step_up_challenges (
           id, tenant_id, legal_entity_id, actor_id, revision_id,
           auth_method, challenge_sha256, authenticated_at, expires_at, recorded_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          challengeId,
          scope.tenantId,
          scope.legalEntityId,
          input.actorId,
          input.revisionId,
          input.authMethod,
          challengeSha256,
          now,
          expiresAt,
          now,
        ],
      );

      return {
        challengeId,
        actorId: input.actorId,
        revisionId: input.revisionId,
        authMethod: input.authMethod,
        authenticatedAt: now,
        expiresAt,
      };
    },
    { serializeEntityWrites: true },
  );
}

// ---------------------------------------------------------------------------
// 3. Authoritative Live Preview & Revision Calculation
// ---------------------------------------------------------------------------

async function loadPermissionSummaryInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  permissionId: string,
): Promise<ApprovalPermissionSummary | null> {
  const res = await client.query<{
    id: string;
    subject_person_id: string;
    entity_rut: string;
    purpose: string;
    event_type: 'granted' | 'updated' | 'revoked';
    valid_from: Date;
    valid_until: Date;
    event_seq: string | number;
  }>(
    `SELECT sp.id,
            sp.subject_person_id,
            sp.entity_rut,
            sp.purpose,
            ev.event_type,
            ev.valid_from,
            ev.valid_until,
            ev.event_seq
       FROM scoped_permissions sp
       JOIN LATERAL (
         SELECT spe.event_type, spe.valid_from, spe.valid_until, spe.event_seq
           FROM scoped_permission_events spe
          WHERE spe.tenant_id = sp.tenant_id
            AND spe.legal_entity_id = sp.legal_entity_id
            AND spe.permission_id = sp.id
          ORDER BY spe.event_seq DESC
          LIMIT 1
       ) ev ON TRUE
      WHERE sp.tenant_id = $1
        AND sp.legal_entity_id = $2
        AND sp.id = $3`,
    [scope.tenantId, scope.legalEntityId, permissionId],
  );
  const row = res.rows[0];
  if (!row) return null;
  return {
    permissionId: row.id,
    subjectPersonId: row.subject_person_id,
    entityRut: row.entity_rut,
    status: row.event_type === 'revoked' ? 'revoked' : 'active',
    purpose: row.purpose,
    validFrom: new Date(row.valid_from),
    validUntil: new Date(row.valid_until),
    latestEventSeq: Number(row.event_seq),
  };
}

async function loadActiveRuleVersionIdsInTx(
  client: pg.PoolClient,
  scope: TenantScope,
): Promise<string[]> {
  const res = await client.query<{ id: string }>(
    `WITH latest_versions AS (
       SELECT DISTINCT ON (rv.rule_key)
         rv.tenant_id,
         rv.legal_entity_id,
         rv.id,
         rv.rule_key
       FROM rule_versions rv
       WHERE rv.tenant_id = $1 AND rv.legal_entity_id = $2
       ORDER BY rv.rule_key, rv.version DESC
     )
     SELECT lv.id
       FROM latest_versions lv
       LEFT JOIN LATERAL (
         SELECT re.event_type
           FROM rule_events re
          WHERE re.tenant_id = lv.tenant_id
            AND re.legal_entity_id = lv.legal_entity_id
            AND re.rule_version_id = lv.id
          ORDER BY re.recorded_at DESC, re.id DESC
          LIMIT 1
       ) le ON TRUE
      WHERE COALESCE(le.event_type, 'created') <> 'archived'
      ORDER BY lv.id ASC`,
    [scope.tenantId, scope.legalEntityId],
  );
  return res.rows.map((r) => r.id);
}

export async function loadApprovalPreviewInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  input: LoadApprovalPreviewInput,
  evaluatedAt: Date,
): Promise<ApprovalPreviewResult | null> {
  const entityRes = await client.query<{ legal_name: string; rut: string | null }>(
    `SELECT le.legal_name,
            (
              SELECT ti.value
                FROM tax_identifiers ti
               WHERE ti.tenant_id = le.tenant_id
                 AND ti.legal_entity_id = le.id
                 AND ti.scheme = 'CL_RUT'
               ORDER BY ti.recorded_at DESC
               LIMIT 1
            ) AS rut
       FROM legal_entities le
      WHERE le.tenant_id = $1 AND le.id = $2`,
    [scope.tenantId, scope.legalEntityId],
  );
  const entityRow = entityRes.rows[0];
  if (!entityRow) return null;

  const loaded = await loadReadinessFactsInTx(client, scope, {
    obligationIds: [input.obligationId],
  });
  // Align evaluation clock with the caller's transactional clock
  loaded.evaluatedAt = evaluatedAt;
  const loadedItem = loaded.items[0];
  const semaforoItem = evaluateLoadedReadiness(loaded)[0];
  if (!loadedItem || !semaforoItem) return null;

  const canonicalIssuerRut = normalizeCanonicalRutForComparison(loadedItem.issuerRut);

  // Load payee bound to this obligation's issuer RUT
  const payeeRes = await client.query<PayeeRow>(
    `SELECT id, issuer_rut, legal_name, provenance_source, provenance_ref
       FROM payees
      WHERE tenant_id = $1
        AND legal_entity_id = $2
        AND issuer_rut = $3
      LIMIT 1`,
    [scope.tenantId, scope.legalEntityId, canonicalIssuerRut],
  );
  const payeeRow = payeeRes.rows[0];
  const payee: ApprovalPayeeSummary | null = payeeRow
    ? {
        payeeId: payeeRow.id,
        issuerRut: payeeRow.issuer_rut,
        legalName: payeeRow.legal_name,
        provenanceSource: payeeRow.provenance_source,
        provenanceRef: payeeRow.provenance_ref,
      }
    : null;

  let destinationAccount: ApprovalAccountSummary | null = null;
  if (payee) {
    const accounts = await loadAccountsForPayeeInTx(client, scope, payee.payeeId);
    if (input.accountId) {
      destinationAccount = accounts.find((acc) => acc.accountId === input.accountId) ?? null;
    } else {
      destinationAccount = accounts[0] ?? null;
    }
  } else if (input.accountId) {
    // Even if accountId belongs to a different payee, load it so issuer mismatch is caught cleanly
    const accPayeeRes = await client.query<{ payee_id: string }>(
      `SELECT payee_id
         FROM payee_accounts
        WHERE tenant_id = $1 AND legal_entity_id = $2 AND id = $3`,
      [scope.tenantId, scope.legalEntityId, input.accountId],
    );
    const foreignPayeeId = accPayeeRes.rows[0]?.payee_id;
    if (foreignPayeeId) {
      const foreignAccounts = await loadAccountsForPayeeInTx(client, scope, foreignPayeeId);
      destinationAccount = foreignAccounts.find((acc) => acc.accountId === input.accountId) ?? null;
    }
  }

  const ruleVersionIds = await loadActiveRuleVersionIdsInTx(client, scope);
  const permission = input.permissionId
    ? await loadPermissionSummaryInTx(client, scope, input.permissionId)
    : null;

  const facts = loadedItem.facts;
  const rpetcSnap = loaded.coverage.sii_rpetc;
  const bankSnap = loaded.coverage.bank_feed;
  const rcvSnap = loaded.coverage.sii_rcv;

  const isReconDuplicate =
    facts.reconciliation?.result === 'exception' &&
    (facts.reconciliation.reasonCode === 'DUPLICATE_PAYMENT_DETECTED' ||
      facts.reconciliation.reasonCode === 'OVERPAYMENT_IGNORING_CREDIT_NOTE');
  const isMarkedDuplicate =
    facts.latestDecision?.status === 'active' && facts.latestDecision.action === 'mark_duplicate';

  const evidenceBase = {
    cessionAssessmentId: facts.cession?.assessmentId ?? null,
    cessionResult: facts.cession?.result ?? null,
    cessionReasonCode: facts.cession?.reasonCode ?? null,
    cessionCleanValidUntil: facts.cession?.cleanValidUntil ?? null,
    rpetcSnapshotId: rpetcSnap?.snapshotId ?? null,
    rpetcValidUntil: rpetcSnap?.validUntil ?? null,
    bankSnapshotId: bankSnap?.snapshotId ?? null,
    bankValidUntil: bankSnap?.validUntil ?? null,
    rcvSnapshotId: rcvSnap?.snapshotId ?? null,
    rcvValidUntil: rcvSnap?.validUntil ?? null,
    matchedBankOutflowClp: facts.matchedBankOutflowClp,
    confirmedCessionEvidenceCount: facts.confirmedCessionEvidenceCount,
    hasUnassessedCessionEvidence: facts.hasUnassessedCessionEvidence,
    duplicateBlocked: facts.duplicate?.result === 'exception' || isReconDuplicate || isMarkedDuplicate,
    claimWindowBlocked: facts.claimWindow?.result === 'exception',
    unlinkedCreditNoteCount: facts.unlinkedCreditNoteCount ?? 0,
    ambiguousBankPaymentCount: facts.ambiguousBankPaymentCount ?? 0,
    rcvSnapshotPartial: Boolean(facts.rcvSnapshotPartial),
    bankSnapshotPartial: Boolean(facts.bankSnapshotPartial),
    reconciliationAssessmentId: facts.reconciliation?.assessmentId ?? null,
    duplicateAssessmentId: facts.duplicate?.assessmentId ?? null,
    claimWindowAssessmentId: facts.claimWindow?.assessmentId ?? null,
  };
  const evidence: ApprovalEvidenceSummary = {
    ...evidenceBase,
    evidenceDigestSha256: computeEvidenceDigest(evidenceBase),
  };

  const docSummary: ApprovalDocumentSummary = {
    obligationId: loadedItem.obligationId,
    issuerRut: canonicalIssuerRut,
    folio: loadedItem.folio,
    documentType: loadedItem.documentType,
    grossAmountClp: semaforoItem.readiness.grossAmountClp,
    creditNoteDeductionClp: semaforoItem.readiness.creditNoteDeductionClp,
    netPayableClp: semaforoItem.readiness.netPayableClp,
    expectedAssessmentId: facts.cession?.assessmentId ?? null,
  };

  const candidateDeadlines: number[] = [];
  if (facts.cession?.result === 'clean' && facts.cession.cleanValidUntil) {
    candidateDeadlines.push(facts.cession.cleanValidUntil.getTime());
  }
  if (destinationAccount?.status === 'verified' && destinationAccount.verifiedValidUntil) {
    candidateDeadlines.push(destinationAccount.verifiedValidUntil.getTime());
  }
  if (permission?.status === 'active') {
    candidateDeadlines.push(permission.validUntil.getTime());
  }

  const validUntil =
    candidateDeadlines.length > 0 && Math.min(...candidateDeadlines) > evaluatedAt.getTime()
      ? new Date(Math.min(...candidateDeadlines))
      : null;

  const snapshot: ApprovalRevisionSnapshot = {
    company: {
      tenantId: scope.tenantId,
      legalEntityId: scope.legalEntityId,
      legalName: entityRow.legal_name,
      entityRut: entityRow.rut ? normalizeCanonicalRutForComparison(entityRow.rut) : 'UNREGISTERED',
    },
    documents: [docSummary],
    currency: 'CLP',
    totalNetAmountClp: docSummary.netPayableClp,
    payee,
    destinationAccount,
    evidence,
    policy: {
      policyVersion: VERIFIED_BATCH_POLICY.version,
      ruleVersionIds,
    },
    permission,
    validUntil,
  };

  const revisionId = computeApprovalRevisionId(snapshot);

  // Preview-level readiness check (excluding step-up proof, which is validated at confirm time)
  const previewBlockers: ApprovalConfirmationBlocker[] = [];
  const kind = VERIFIED_BATCH_POLICY.classes[docSummary.documentType];
  if (kind === 'non_payable' || kind === 'unsupported') previewBlockers.push('DOCUMENT_NOT_PAYABLE');
  if (docSummary.netPayableClp <= 0) previewBlockers.push('NO_BALANCE');
  if (evidence.confirmedCessionEvidenceCount > 0) previewBlockers.push('CESSION_DETECTED');
  if (evidence.hasUnassessedCessionEvidence) previewBlockers.push('CESSION_EVIDENCE_UNASSESSED');
  if (evidence.duplicateBlocked) previewBlockers.push('DUPLICATE_OBLIGATION');
  if (evidence.claimWindowBlocked) previewBlockers.push('CLAIM_WINDOW_BLOCKING');
  if (evidence.unlinkedCreditNoteCount > 0) previewBlockers.push('UNLINKED_CREDIT_NOTE');
  if (evidence.ambiguousBankPaymentCount > 0) previewBlockers.push('AMBIGUOUS_BANK_PAYMENT');
  if (evidence.rcvSnapshotPartial) previewBlockers.push('RCV_SNAPSHOT_PARTIAL');
  if (evidence.bankSnapshotPartial) previewBlockers.push('BANK_STATEMENT_PARTIAL');
  if (evidence.matchedBankOutflowClp > 0) {
    previewBlockers.push(
      evidence.matchedBankOutflowClp >= docSummary.netPayableClp ? 'ALREADY_PAID' : 'PARTIAL_PAYMENT',
    );
  }
  if (
    evidence.cessionResult !== 'clean' ||
    !evidence.cessionCleanValidUntil ||
    evidence.cessionCleanValidUntil.getTime() <= evaluatedAt.getTime()
  ) {
    previewBlockers.push('APPROVAL_REQUIRES_FRESH_CLEAN');
  }
  if (!payee) previewBlockers.push('PAYEE_MISSING');
  if (!destinationAccount) {
    previewBlockers.push('ACCOUNT_MISSING');
  } else {
    if (destinationAccount.status !== 'verified') previewBlockers.push('ACCOUNT_UNVERIFIED');
    if (
      destinationAccount.verifiedByActorId &&
      destinationAccount.verifiedByActorId === destinationAccount.proposedByActorId
    ) {
      previewBlockers.push('INDEPENDENT_VERIFIER_REQUIRED');
    }
    if (
      !destinationAccount.verifiedValidUntil ||
      destinationAccount.verifiedValidUntil.getTime() <= evaluatedAt.getTime()
    ) {
      previewBlockers.push('PAYEE_EXPIRED');
    }
  }
  if (input.permissionId && !permission) {
    previewBlockers.push('PERMISSION_MISMATCH');
  } else if (permission) {
    if (permission.status !== 'active') previewBlockers.push('PERMISSION_REVOKED');
    if (evaluatedAt.getTime() < permission.validFrom.getTime()) {
      previewBlockers.push('PERMISSION_NOT_YET_VALID');
    }
    if (evaluatedAt.getTime() >= permission.validUntil.getTime()) {
      previewBlockers.push('PERMISSION_EXPIRED');
    }
  }

  return {
    revisionId,
    evaluatedAt,
    approvable: previewBlockers.length === 0 && validUntil !== null,
    blockers: previewBlockers,
    snapshot,
  };
}

export async function loadApprovalPreview(
  pool: pg.Pool,
  scope: TenantScope,
  input: LoadApprovalPreviewInput,
): Promise<ApprovalPreviewResult | null> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const now = await dbNow(client);
      return loadApprovalPreviewInTx(client, scope, input, now);
    },
    { isolationLevel: 'REPEATABLE READ', readOnly: true },
  );
}

// ---------------------------------------------------------------------------
// 4. Transactional Bound Approval Confirmation & History
// ---------------------------------------------------------------------------

async function loadBindingEventsInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  bindingId: string,
): Promise<ApprovalBindingEventRecord[]> {
  const res = await client.query<{
    id: string;
    event_seq: string | number;
    event_type: ApprovalBindingEventRecord['eventType'];
    reason_code: string;
    change_codes: string[];
    replaced_by_binding_id: string | null;
    caused_by_assessment_id: string | null;
    actor_id: string;
    recorded_at: Date;
  }>(
    `SELECT id, event_seq, event_type, reason_code, change_codes,
            replaced_by_binding_id, caused_by_assessment_id, actor_id, recorded_at
       FROM approval_binding_events
      WHERE tenant_id = $1
        AND legal_entity_id = $2
        AND binding_id = $3
      ORDER BY event_seq ASC`,
    [scope.tenantId, scope.legalEntityId, bindingId],
  );
  return res.rows.map((r) => ({
    id: r.id,
    eventSeq: Number(r.event_seq),
    eventType: r.event_type,
    reasonCode: r.reason_code,
    changeCodes: r.change_codes ?? [],
    replacedByBindingId: r.replaced_by_binding_id,
    causedByAssessmentId: r.caused_by_assessment_id,
    actorId: r.actor_id,
    recordedAt: new Date(r.recorded_at),
  }));
}

function hydrateSnapshotDates(raw: Record<string, unknown>): ApprovalRevisionSnapshot {
  const s = raw as unknown as {
    company: ApprovalRevisionSnapshot['company'];
    documents: ApprovalRevisionSnapshot['documents'];
    currency: 'CLP';
    totalNetAmountClp: number;
    payee: ApprovalRevisionSnapshot['payee'];
    destinationAccount: (Omit<ApprovalAccountSummary, 'verifiedValidUntil'> & {
      verifiedValidUntil: string | Date | null;
    }) | null;
    evidence: Omit<
      ApprovalEvidenceSummary,
      'cessionCleanValidUntil' | 'rpetcValidUntil' | 'bankValidUntil' | 'rcvValidUntil'
    > & {
      cessionCleanValidUntil: string | Date | null;
      rpetcValidUntil: string | Date | null;
      bankValidUntil: string | Date | null;
      rcvValidUntil: string | Date | null;
    };
    policy: ApprovalRevisionSnapshot['policy'];
    permission: (Omit<ApprovalPermissionSummary, 'validFrom' | 'validUntil'> & {
      validFrom: string | Date;
      validUntil: string | Date;
    }) | null;
    validUntil: string | Date | null;
  };
  const toDate = (v: string | Date | null | undefined): Date | null =>
    v ? new Date(v) : null;

  return {
    company: s.company,
    documents: s.documents,
    currency: s.currency,
    totalNetAmountClp: s.totalNetAmountClp,
    payee: s.payee,
    destinationAccount: s.destinationAccount
      ? {
          ...s.destinationAccount,
          verifiedValidUntil: toDate(s.destinationAccount.verifiedValidUntil),
        }
      : null,
    evidence: {
      ...s.evidence,
      cessionCleanValidUntil: toDate(s.evidence.cessionCleanValidUntil),
      rpetcValidUntil: toDate(s.evidence.rpetcValidUntil),
      bankValidUntil: toDate(s.evidence.bankValidUntil),
      rcvValidUntil: toDate(s.evidence.rcvValidUntil),
    },
    policy: s.policy,
    permission: s.permission
      ? {
          ...s.permission,
          validFrom: new Date(s.permission.validFrom),
          validUntil: new Date(s.permission.validUntil),
        }
      : null,
    validUntil: toDate(s.validUntil),
  };
}

interface BindingRow {
  id: string;
  decision_id: string;
  obligation_id: string;
  expected_assessment_id: string;
  revision_id: string;
  policy_version: number;
  rule_version_ids: string[];
  currency: 'CLP';
  net_amount_clp: string | number;
  payee_id: string;
  account_id: string;
  permission_id: string | null;
  step_up_challenge_id: string;
  step_up_auth_method: StepUpAuthMethod;
  actor_id: string;
  actor_role: string;
  idempotency_key: string;
  evidence_digest_sha256: string;
  bound_snapshot: Record<string, unknown>;
  valid_until: Date;
  recorded_at: Date;
}

async function loadBindingRecordInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  bindingId: string,
): Promise<ApprovalBindingRecord | null> {
  const res = await client.query<BindingRow>(
    `SELECT id, decision_id, obligation_id, expected_assessment_id, revision_id,
            policy_version, rule_version_ids, currency, net_amount_clp,
            payee_id, account_id, permission_id, step_up_challenge_id, step_up_auth_method,
            actor_id, actor_role, idempotency_key, evidence_digest_sha256,
            bound_snapshot, valid_until, recorded_at
       FROM approval_bindings
      WHERE tenant_id = $1 AND legal_entity_id = $2 AND id = $3`,
    [scope.tenantId, scope.legalEntityId, bindingId],
  );
  const row = res.rows[0];
  if (!row) return null;
  const events = await loadBindingEventsInTx(client, scope, bindingId);
  const latestStatus = events[events.length - 1]?.eventType ?? 'confirmed';

  return {
    id: row.id,
    decisionId: row.decision_id,
    obligationId: row.obligation_id,
    expectedAssessmentId: row.expected_assessment_id,
    revisionId: row.revision_id,
    policyVersion: row.policy_version,
    ruleVersionIds: row.rule_version_ids ?? [],
    currency: row.currency,
    netAmountClp: Number(row.net_amount_clp),
    payeeId: row.payee_id,
    accountId: row.account_id,
    permissionId: row.permission_id,
    stepUpChallengeId: row.step_up_challenge_id,
    stepUpAuthMethod: row.step_up_auth_method,
    actorId: row.actor_id,
    actorRole: row.actor_role,
    idempotencyKey: row.idempotency_key,
    evidenceDigestSha256: row.evidence_digest_sha256,
    validUntil: new Date(row.valid_until),
    recordedAt: new Date(row.recorded_at),
    status: latestStatus,
    snapshot: hydrateSnapshotDates(row.bound_snapshot),
    events,
  };
}

/**
 * Atomically confirms a version-bound human approval inside a serialized entity transaction:
 * - Acquires `pg_advisory_xact_lock` BEFORE reading `clock_timestamp()`
 * - Enforces idempotency key & single-use MCP draft token & single-use step-up challenge
 * - Validates live `expectedAssessmentId`, exact `expectedRevisionId`, verified destination account,
 *   optional `#5` scoped permission, and concurrent single-winner lock per revision
 * - Supersedes prior active bindings for the same obligation via append-only events (zero UPDATE/DELETE)
 */
export async function confirmBoundApproval(
  pool: pg.Pool,
  scope: TenantScope,
  input: ConfirmBoundApprovalInput,
): Promise<ApprovalBindingRecord> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const now = await dbNow(client);

      // 1. Idempotency guard (prevents double effects)
      const dupKey = await client.query<{ id: string }>(
        `SELECT id FROM approval_bindings
          WHERE tenant_id = $1 AND legal_entity_id = $2 AND idempotency_key = $3`,
        [scope.tenantId, scope.legalEntityId, input.idempotencyKey],
      );
      if (dupKey.rows[0]) {
        throw new Error(`DUPLICATE_IDEMPOTENCY_KEY:${input.idempotencyKey}`);
      }

      // 2. Single-use MCP draft guard (shared across approval_bindings AND decisions `draft:<sha256>`)
      const draftDecisionKey = input.draft ? `draft:${input.draft.tokenSha256}` : null;
      if (input.draft && draftDecisionKey) {
        const dupDraft = await client.query<{ id: string }>(
          `SELECT id FROM approval_bindings
            WHERE tenant_id = $1 AND legal_entity_id = $2 AND draft_token_sha256 = $3
           UNION ALL
           SELECT id FROM decisions
            WHERE tenant_id = $1 AND legal_entity_id = $2 AND idempotency_key = $4
           LIMIT 1`,
          [scope.tenantId, scope.legalEntityId, input.draft.tokenSha256, draftDecisionKey],
        );
        if (dupDraft.rows[0]) {
          throw new Error('DRAFT_ALREADY_USED: draft link was already consumed');
        }
      }

      // 3. Recompute live preview authoritatively inside the locked transaction
      const live = await loadApprovalPreviewInTx(
        client,
        scope,
        {
          obligationId: input.obligationId,
          accountId: input.accountId,
          permissionId: input.permissionId,
        },
        now,
      );
      if (!live) {
        throw new Error(`OBLIGATION_NOT_FOUND:${input.obligationId}`);
      }

      // 4. Verify explicit permission existence if caller requested permission binding
      if (input.permissionId && !live.snapshot.permission) {
        throw new Error(`PERMISSION_MISMATCH: permission ${input.permissionId} not found in entity scope`);
      }

      // 5. Verify reinforced step-up challenge (single-use, actor-bound, revision-bound, unexpired)
      const stepUpRes = await client.query<{
        id: string;
        actor_id: string;
        revision_id: string;
        auth_method: StepUpAuthMethod;
        authenticated_at: Date;
        expires_at: Date;
      }>(
        `SELECT id, actor_id, revision_id, auth_method, authenticated_at, expires_at
           FROM approval_step_up_challenges
          WHERE tenant_id = $1 AND legal_entity_id = $2 AND id = $3`,
        [scope.tenantId, scope.legalEntityId, input.stepUpChallengeId],
      );
      const suRow = stepUpRes.rows[0];
      if (!suRow) {
        throw new Error('STEP_UP_AUTH_REQUIRED: challenge not found in entity scope');
      }
      const alreadyUsedChallenge = await client.query<{ id: string }>(
        `SELECT id FROM approval_bindings
          WHERE tenant_id = $1 AND legal_entity_id = $2 AND step_up_challenge_id = $3`,
        [scope.tenantId, scope.legalEntityId, input.stepUpChallengeId],
      );
      if (alreadyUsedChallenge.rows[0]) {
        throw new Error('STEP_UP_AUTH_REPLAYED: step-up challenge already consumed');
      }

      const stepUpProof: StepUpProof = {
        challengeId: suRow.id,
        actorId: suRow.actor_id,
        revisionId: suRow.revision_id,
        authMethod: suRow.auth_method,
        authenticatedAt: new Date(suRow.authenticated_at),
        expiresAt: new Date(suRow.expires_at),
      };

      // 6. Run pure core confirmation gate
      const evalResult = evaluateApprovalConfirmation(
        {
          snapshot: live.snapshot,
          liveRevisionId: live.revisionId,
          expectedRevisionId: input.expectedRevisionId,
          expectedAssessmentId: input.expectedAssessmentId,
          actorId: input.actorId,
          actorRole: input.actorRole,
          actorIsHuman: input.actorIsHuman,
          stepUp: stepUpProof,
          draft: input.draft
            ? {
                tenantId: input.draft.tenantId,
                legalEntityId: input.draft.legalEntityId,
                obligationId: input.draft.obligationId,
                expectedAssessmentId: input.draft.expectedAssessmentId,
                proposedAction: input.draft.proposedAction,
                expiresAt: input.draft.expiresAt,
              }
            : null,
        },
        now,
      );
      if (!evalResult.allowed || !evalResult.validUntil) {
        const primary = evalResult.blockers[0] ?? 'APPROVAL_CONFIRMATION_DENIED';
        throw new Error(`${primary}:${evalResult.blockers.join(',')}`);
      }

      // 7. Concurrent single-winner check: prevent two reviewers from double-confirming the exact same live revision
      const alreadyConfirmedRev = await client.query<{ id: string; actor_id: string }>(
        `SELECT ab.id, ab.actor_id
           FROM approval_bindings ab
           JOIN LATERAL (
             SELECT abe.event_type
               FROM approval_binding_events abe
              WHERE abe.tenant_id = ab.tenant_id
                AND abe.legal_entity_id = ab.legal_entity_id
                AND abe.binding_id = ab.id
              ORDER BY abe.event_seq DESC
              LIMIT 1
           ) latest ON TRUE
          WHERE ab.tenant_id = $1
            AND ab.legal_entity_id = $2
            AND ab.obligation_id = $3
            AND ab.revision_id = $4
            AND latest.event_type = 'confirmed'
          LIMIT 1`,
        [scope.tenantId, scope.legalEntityId, input.obligationId, live.revisionId],
      );
      if (alreadyConfirmedRev.rows[0]) {
        throw new Error(
          `REVISION_ALREADY_CONFIRMED: revision ${live.revisionId} already confirmed by ${alreadyConfirmedRev.rows[0].actor_id}`,
        );
      }

      // 8. Persist decision + decision_events + approval_bindings + approval_binding_events atomically
      const decisionId = crypto.randomUUID();
      const bindingId = crypto.randomUUID();

      const decisionIdempotencyKey = draftDecisionKey ?? input.idempotencyKey;
      await client.query(
        `INSERT INTO decisions (
           tenant_id, legal_entity_id, id, obligation_id, assessment_id,
           actor_id, action, idempotency_key, rationale, recorded_at
         )
         VALUES ($1, $2, $3, $4, $5, $6, 'approve_for_payment', $7, $8, $9)`,
        [
          scope.tenantId,
          scope.legalEntityId,
          decisionId,
          input.obligationId,
          input.expectedAssessmentId,
          input.actorId,
          decisionIdempotencyKey,
          input.rationale,
          now,
        ],
      );

      await client.query(
        `INSERT INTO decision_events (
           tenant_id, legal_entity_id, id, decision_id, status,
           caused_by_assessment_id, reason, recorded_at
         )
         VALUES ($1, $2, $3, $4, 'active', NULL, $5, $6)`,
        [
          scope.tenantId,
          scope.legalEntityId,
          crypto.randomUUID(),
          decisionId,
          `Version-bound human approval (${live.revisionId})`,
          now,
        ],
      );

      const boundSnapshot: ApprovalRevisionSnapshot = {
        ...live.snapshot,
        validUntil: evalResult.validUntil,
      };

      await client.query(
        `INSERT INTO approval_bindings (
           id, tenant_id, legal_entity_id, decision_id, obligation_id,
           expected_assessment_id, revision_id, policy_version, rule_version_ids,
           currency, net_amount_clp, payee_id, account_id, permission_id,
           step_up_challenge_id, step_up_auth_method, actor_id, actor_role,
           draft_token_sha256, idempotency_key, evidence_digest_sha256,
           bound_snapshot, valid_until, recorded_at
         )
         VALUES (
           $1, $2, $3, $4, $5,
           $6, $7, $8, $9,
           'CLP', $10, $11, $12, $13,
           $14, $15, $16, $17,
           $18, $19, $20,
           $21::jsonb, $22, $23
         )`,
        [
          bindingId,
          scope.tenantId,
          scope.legalEntityId,
          decisionId,
          input.obligationId,
          input.expectedAssessmentId,
          live.revisionId,
          boundSnapshot.policy.policyVersion,
          boundSnapshot.policy.ruleVersionIds,
          boundSnapshot.totalNetAmountClp,
          boundSnapshot.payee!.payeeId,
          boundSnapshot.destinationAccount!.accountId,
          boundSnapshot.permission?.permissionId ?? null,
          stepUpProof.challengeId,
          stepUpProof.authMethod,
          input.actorId,
          input.actorRole,
          input.draft?.tokenSha256 ?? null,
          input.idempotencyKey,
          boundSnapshot.evidence.evidenceDigestSha256,
          JSON.stringify(boundSnapshot),
          evalResult.validUntil,
          now,
        ],
      );

      await client.query(
        `INSERT INTO approval_binding_events (
           tenant_id, legal_entity_id, binding_id, event_type, reason_code,
           change_codes, actor_id, recorded_at
         )
         VALUES ($1, $2, $3, 'confirmed', 'BOUND_APPROVAL_CONFIRMED', ARRAY[]::text[], $4, $5)`,
        [scope.tenantId, scope.legalEntityId, bindingId, input.actorId, now],
      );

      // Supersede any older active binding for this obligation (linked via replaced_by_binding_id)
      await invalidateActiveApprovalBindingsInTx(client, scope, {
        obligationId: input.obligationId,
        excludeBindingId: bindingId,
        reasonCode: 'SUPERSEDED_BY_NEW_APPROVAL',
        changeCodes: [],
        actorId: input.actorId,
        now,
        replacedByBindingId: bindingId,
        eventType: 'superseded_by_new_approval',
        decisionStatus: 'superseded_by_recheck',
      });

      const persisted = await loadBindingRecordInTx(client, scope, bindingId);
      if (!persisted) throw new Error('APPROVAL_BINDING_PERSIST_ERROR');
      return persisted;
    },
    { serializeEntityWrites: true },
  );
}

export async function getApprovalBindingWithHistory(
  pool: pg.Pool,
  scope: TenantScope,
  bindingId: string,
): Promise<ApprovalBindingRecord | null> {
  return withTenantTx(
    pool,
    scope,
    (client) => loadBindingRecordInTx(client, scope, bindingId),
    { readOnly: true },
  );
}

export async function listApprovalBindings(
  pool: pg.Pool,
  scope: TenantScope,
  obligationId?: string,
): Promise<ApprovalBindingRecord[]> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const res = await client.query<{ id: string }>(
        obligationId
          ? `SELECT id FROM approval_bindings
              WHERE tenant_id = $1 AND legal_entity_id = $2 AND obligation_id = $3
              ORDER BY recorded_at DESC`
          : `SELECT id FROM approval_bindings
              WHERE tenant_id = $1 AND legal_entity_id = $2
              ORDER BY recorded_at DESC`,
        obligationId
          ? [scope.tenantId, scope.legalEntityId, obligationId]
          : [scope.tenantId, scope.legalEntityId],
      );
      const out: ApprovalBindingRecord[] = [];
      for (const row of res.rows) {
        const rec = await loadBindingRecordInTx(client, scope, row.id);
        if (rec) out.push(rec);
      }
      return out;
    },
    { readOnly: true },
  );
}

/**
 * Revalidates a bound approval against live transactional state; if any material condition
 * drifted (account, amount, cession, assessment, evidence, policy, permission, or expiry),
 * appends an immutable invalidation event to `approval_binding_events` and `decision_events`.
 */
export async function revalidateApprovalBinding(
  pool: pg.Pool,
  scope: TenantScope,
  input: {
    bindingId: string;
    actorId: string;
    /** Optional deterministic clock override for boundary testing only. */
    evaluatedAtOverride?: Date | undefined;
  },
): Promise<RevalidateApprovalBindingResult | null> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const now = input.evaluatedAtOverride ?? (await dbNow(client));
      const existing = await loadBindingRecordInTx(client, scope, input.bindingId);
      if (!existing) return null;

      const live = await loadApprovalPreviewInTx(
        client,
        scope,
        {
          obligationId: existing.obligationId,
          permissionId: existing.permissionId ?? undefined,
        },
        now,
      );

      if (!live) {
        return {
          bindingId: existing.id,
          decisionId: existing.decisionId,
          status: existing.status,
          valid: false,
          changes: ['EVIDENCE_CHANGED'],
          boundRevisionId: existing.revisionId,
          liveRevisionId: null,
          evaluatedAt: now,
          events: existing.events,
        };
      }

      const drift = detectApprovalMaterialDrift(existing.snapshot, live.snapshot, now);
      if (existing.status === 'confirmed' && !drift.valid) {
        const onlyExpired =
          drift.changes.length === 1 && drift.changes[0] === 'APPROVAL_EXPIRED';
        const hasPermRevoked = drift.changes.includes('PERMISSION_REVOKED');
        await invalidateActiveApprovalBindingsInTx(client, scope, {
          bindingId: existing.id,
          reasonCode: drift.changes[0] ?? 'MATERIAL_CHANGE_DETECTED',
          changeCodes: drift.changes,
          actorId: input.actorId,
          now,
          causedByAssessmentId:
            live.snapshot.evidence.cessionAssessmentId !== existing.expectedAssessmentId
              ? live.snapshot.evidence.cessionAssessmentId
              : null,
          eventType: onlyExpired ? 'expired' : 'superseded_material_change',
          decisionStatus: hasPermRevoked ? 'revoked' : 'superseded_by_recheck',
        });
      }

      const refreshed = await loadBindingRecordInTx(client, scope, input.bindingId);
      const finalRecord = refreshed ?? existing;
      return {
        bindingId: finalRecord.id,
        decisionId: finalRecord.decisionId,
        status: finalRecord.status,
        valid: finalRecord.status === 'confirmed' && drift.valid,
        changes: drift.changes,
        boundRevisionId: finalRecord.revisionId,
        liveRevisionId: live.revisionId,
        evaluatedAt: now,
        events: finalRecord.events,
      };
    },
    { serializeEntityWrites: true },
  );
}

export interface BoundDecisionStatusEvaluation {
  bindingId: string;
  valid: boolean;
  effectiveStatus: 'active' | 'superseded_by_recheck' | 'revoked';
  reasons: ApprovalMaterialChangeCode[];
  validUntil: Date;
}

/**
 * Evaluates version-bound approval validity at `evaluatedAt` for a set of decision IDs
 * inside an existing tenant transaction (read-only safe). Enforces binding expiration,
 * bound account verification expiration/status, and bound permission expiration/status
 * WITHOUT requiring a separate `revalidateApprovalBinding` call.
 */
export async function evaluateBoundDecisionsStatusInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  decisionIds: readonly string[],
  evaluatedAt: Date,
): Promise<Map<string, BoundDecisionStatusEvaluation>> {
  const result = new Map<string, BoundDecisionStatusEvaluation>();
  if (decisionIds.length === 0) return result;

  const res = await client.query<{
    binding_id: string;
    decision_id: string;
    valid_until: Date;
    permission_id: string | null;
    binding_event_type: ApprovalBindingEventRecord['eventType'];
    account_event_type: 'proposed' | 'verified' | 'revoked' | 'superseded' | null;
    account_valid_until: Date | null;
    permission_event_type: 'granted' | 'updated' | 'revoked' | null;
    permission_valid_from: Date | null;
    permission_valid_until: Date | null;
  }>(
    `SELECT ab.id AS binding_id,
            ab.decision_id,
            ab.valid_until,
            ab.permission_id,
            latest_ev.event_type AS binding_event_type,
            acc_ev.event_type AS account_event_type,
            acc_ver.valid_until AS account_valid_until,
            perm_ev.event_type AS permission_event_type,
            perm_ev.valid_from AS permission_valid_from,
            perm_ev.valid_until AS permission_valid_until
       FROM approval_bindings ab
       JOIN LATERAL (
         SELECT abe.event_type
           FROM approval_binding_events abe
          WHERE abe.tenant_id = ab.tenant_id
            AND abe.legal_entity_id = ab.legal_entity_id
            AND abe.binding_id = ab.id
          ORDER BY abe.event_seq DESC
          LIMIT 1
       ) latest_ev ON TRUE
       LEFT JOIN LATERAL (
         SELECT pae.event_type
           FROM payee_account_events pae
          WHERE pae.tenant_id = ab.tenant_id
            AND pae.legal_entity_id = ab.legal_entity_id
            AND pae.account_id = ab.account_id
          ORDER BY pae.event_seq DESC
          LIMIT 1
       ) acc_ev ON TRUE
       LEFT JOIN LATERAL (
         SELECT pae.valid_until
           FROM payee_account_events pae
          WHERE pae.tenant_id = ab.tenant_id
            AND pae.legal_entity_id = ab.legal_entity_id
            AND pae.account_id = ab.account_id
            AND pae.event_type = 'verified'
          ORDER BY pae.event_seq DESC
          LIMIT 1
       ) acc_ver ON TRUE
       LEFT JOIN LATERAL (
         SELECT spe.event_type, spe.valid_from, spe.valid_until
           FROM scoped_permission_events spe
          WHERE spe.tenant_id = ab.tenant_id
            AND spe.legal_entity_id = ab.legal_entity_id
            AND spe.permission_id = ab.permission_id
          ORDER BY spe.event_seq DESC
          LIMIT 1
       ) perm_ev ON ab.permission_id IS NOT NULL
      WHERE ab.tenant_id = $1
        AND ab.legal_entity_id = $2
        AND ab.decision_id = ANY($3::uuid[])`,
    [scope.tenantId, scope.legalEntityId, [...decisionIds]],
  );

  const nowMs = evaluatedAt.getTime();
  for (const row of res.rows) {
    const reasons: ApprovalMaterialChangeCode[] = [];
    const validUntil = new Date(row.valid_until);

    if (validUntil.getTime() <= nowMs) {
      reasons.push('APPROVAL_EXPIRED');
    }
    if (row.binding_event_type !== 'confirmed') {
      if (row.binding_event_type === 'expired' && !reasons.includes('APPROVAL_EXPIRED')) {
        reasons.push('APPROVAL_EXPIRED');
      } else if (row.binding_event_type !== 'expired') {
        reasons.push('EVIDENCE_CHANGED');
      }
    }
    if (row.account_event_type === 'revoked') {
      reasons.push('ACCOUNT_REVOKED');
    } else if (row.account_event_type !== 'verified') {
      reasons.push('ACCOUNT_UNVERIFIED');
    }
    if (!row.account_valid_until || new Date(row.account_valid_until).getTime() <= nowMs) {
      reasons.push('PAYEE_EXPIRED');
    }
    if (row.permission_id !== null) {
      if (row.permission_event_type === 'revoked') {
        reasons.push('PERMISSION_REVOKED');
      } else if (
        (row.permission_event_type !== 'granted' && row.permission_event_type !== 'updated') ||
        !row.permission_valid_from ||
        !row.permission_valid_until ||
        nowMs < new Date(row.permission_valid_from).getTime() ||
        nowMs >= new Date(row.permission_valid_until).getTime()
      ) {
        reasons.push('PERMISSION_EXPIRED');
      }
    }

    const valid = reasons.length === 0;
    const isRevoked =
      row.binding_event_type === 'revoked' || row.permission_event_type === 'revoked';
    result.set(row.decision_id, {
      bindingId: row.binding_id,
      valid,
      effectiveStatus: valid ? 'active' : isRevoked ? 'revoked' : 'superseded_by_recheck',
      reasons,
      validUntil,
    });
  }

  return result;
}

export interface ExportBindingViolation {
  obligationId: string;
  bindingId: string;
  decisionId: string;
  reasons: readonly ApprovalMaterialChangeCode[];
}

/**
 * Transactional export gate check: verifies every bound approval linked to the latest decision
 * of the candidate obligations against full material drift + expiration at `evaluatedAt`.
 * When `persistInvalidation` is true (inside a serialized write tx), appends immutable expiry /
 * material-change events to `approval_binding_events` and `decision_events`.
 */
export async function verifyBoundApprovalsForExportInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  obligationIds: readonly string[],
  evaluatedAt: Date,
  options: { persistInvalidation?: boolean; actorId?: string } = {},
): Promise<ExportBindingViolation[]> {
  if (obligationIds.length === 0) return [];

  const latestBindings = await client.query<{
    binding_id: string;
    decision_id: string;
    obligation_id: string;
  }>(
    `SELECT ab.id AS binding_id, ab.decision_id, ab.obligation_id
       FROM (
         SELECT DISTINCT ON (d.obligation_id) d.id AS decision_id, d.obligation_id
           FROM decisions d
          WHERE d.tenant_id = $1
            AND d.legal_entity_id = $2
            AND d.obligation_id = ANY($3::uuid[])
          ORDER BY d.obligation_id, d.recorded_at DESC, d.id DESC
       ) latest_dec
       JOIN approval_bindings ab
         ON ab.tenant_id = $1
        AND ab.legal_entity_id = $2
        AND ab.decision_id = latest_dec.decision_id`,
    [scope.tenantId, scope.legalEntityId, [...obligationIds]],
  );

  const violations: ExportBindingViolation[] = [];
  for (const row of latestBindings.rows) {
    const record = await loadBindingRecordInTx(client, scope, row.binding_id);
    if (!record) continue;

    const live = await loadApprovalPreviewInTx(
      client,
      scope,
      {
        obligationId: record.obligationId,
        permissionId: record.permissionId ?? undefined,
      },
      evaluatedAt,
    );
    const drift = live
      ? detectApprovalMaterialDrift(record.snapshot, live.snapshot, evaluatedAt)
      : { valid: false, changes: ['EVIDENCE_CHANGED' as ApprovalMaterialChangeCode] };

    if (record.status !== 'confirmed' || !drift.valid) {
      const reasons: ApprovalMaterialChangeCode[] =
        drift.changes.length > 0 ? [...drift.changes] : ['APPROVAL_EXPIRED'];
      violations.push({
        obligationId: record.obligationId,
        bindingId: record.id,
        decisionId: record.decisionId,
        reasons,
      });

      if (options.persistInvalidation && record.status === 'confirmed') {
        const onlyExpired = reasons.length === 1 && reasons[0] === 'APPROVAL_EXPIRED';
        const hasPermRevoked = reasons.includes('PERMISSION_REVOKED');
        await invalidateActiveApprovalBindingsInTx(client, scope, {
          bindingId: record.id,
          reasonCode: reasons[0] ?? 'APPROVAL_EXPIRED',
          changeCodes: reasons,
          actorId: options.actorId ?? 'system:export-gate',
          now: evaluatedAt,
          eventType: onlyExpired ? 'expired' : 'superseded_material_change',
          decisionStatus: hasPermRevoked ? 'revoked' : 'superseded_by_recheck',
        });
      }
    }
  }

  return violations;
}
