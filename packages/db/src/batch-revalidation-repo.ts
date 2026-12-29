import crypto from 'node:crypto';
import type pg from 'pg';
import {
  EXPORT_RECEIPT_DISCLAIMER_ES,
  VERIFIED_BATCH_POLICY,
  buildPostExportAlertPayload,
  computeBatchRevisionId,
  computeEntityReviewRevisionId,
  computeExportReceiptDigest,
  type BatchLifecycleStatus,
  type BatchProposalStatus,
  type BatchRevisionId,
  type BatchRevisionMember,
  type EntityRevisionId,
  type ExportedBatchReceipt,
  type PostExportAlertPayload,
  type PostExportReconciliationOutcome,
  type ReplacementBatchProposalPlan,
} from '@cotejo/core';
import { withTenantTx, type TenantScope } from './client.js';
import type { SemaforoItem } from './readiness-repo.js';

export interface BatchLifecycleEventRecord {
  id: string;
  eventSeq: number;
  eventType: BatchLifecycleStatus;
  reasonCode: string;
  affectedObligationIds: string[];
  causedByAssessmentId: string | null;
  reconciliationRequired: boolean;
  reconciliationOutcome: PostExportReconciliationOutcome | null;
  cannotRecallFromBank: boolean;
  actorId: string;
  recordedAt: string;
}

export interface BatchAlertRecord {
  id: string;
  batchId: string;
  correlationId: string;
  recipientActorRef: string;
  alertKind: 'POST_EXPORT_CESSION_DETECTED';
  severity: 'critical' | 'warning';
  affectedObligationCount: number;
  cannotRecallFromBank: true;
  reconciliationRequired: true;
  payload: PostExportAlertPayload;
  recordedAt: string;
}

export interface BatchReceiptAndLifecycle {
  receipt: ExportedBatchReceipt | null;
  lifecycleStatus: BatchLifecycleStatus;
  reconciliationRequired: boolean;
  cannotRecallFromBank: boolean;
  lifecycleEvents: BatchLifecycleEventRecord[];
  alerts: BatchAlertRecord[];
}

export interface BatchProposalRecord {
  id: string;
  previousBatchRevisionId: BatchRevisionId;
  proposedBatchRevisionId: BatchRevisionId;
  bankFormat: string;
  requestedObligationIds: string[];
  proposedObligationIds: string[];
  excludedObligationIds: string[];
  proposedRowCount: number;
  proposedTotalAmountClp: number;
  blockingCauses: unknown[];
  status: BatchProposalStatus;
  createdByActorId: string;
  recordedAt: string;
  events: Array<{
    id: string;
    eventSeq: number;
    eventType: BatchProposalStatus;
    actorId: string;
    actorRole: string;
    rationale: string;
    recordedAt: string;
  }>;
}

export function semaforoItemsToRevisionMembers(
  items: readonly SemaforoItem[],
): BatchRevisionMember[] {
  return items.map((item) => ({
    obligationId: item.obligationId,
    documentType: item.documentType,
    netPayableClp: item.readiness.netPayableClp,
    cessionAssessmentId: item.cessionAssessmentId,
    cessionCleanValidUntil: item.readiness.validUntil,
    latestDecisionId: item.latestDecisionId,
    latestDecisionStatus: item.latestDecisionStatus,
    readinessState: item.readiness.state,
  }));
}

export function computeBatchRevisionFromItems(input: {
  scope: TenantScope;
  entityRut: string | null;
  items: readonly SemaforoItem[];
  bankFormat?: string;
}): BatchRevisionId {
  return computeBatchRevisionId({
    tenantId: input.scope.tenantId,
    legalEntityId: input.scope.legalEntityId,
    entityRut: input.entityRut,
    policyVersion: VERIFIED_BATCH_POLICY.version,
    bankFormat: input.bankFormat ?? 'cl_standard_csv_v1',
    members: semaforoItemsToRevisionMembers(input.items),
  });
}

export function computeEntityRevisionFromItems(input: {
  scope: TenantScope;
  entityRut: string | null;
  items: readonly SemaforoItem[];
}): EntityRevisionId {
  return computeEntityReviewRevisionId({
    tenantId: input.scope.tenantId,
    legalEntityId: input.scope.legalEntityId,
    entityRut: input.entityRut,
    members: semaforoItemsToRevisionMembers(input.items),
  });
}

export async function resolveEntityRutInTx(
  client: pg.PoolClient,
  scope: TenantScope,
): Promise<string | null> {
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
  return res.rows[0]?.value ?? null;
}

/**
 * Records the immutable Exported Batch Receipt (distinct from bank confirmation) and initial
 * `'exported'` lifecycle event inside the caller's serialized export transaction.
 */
export async function recordExportedBatchReceiptInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  input: {
    batchId: string;
    batchRevisionId: BatchRevisionId;
    entityRut: string | null;
    bankFormat: string;
    rowCount: number;
    totalAmountClp: number;
    csvSha256: string;
    exportedAtIso: string;
    exportedByActorRef: string;
  },
): Promise<ExportedBatchReceipt> {
  const policyVersion = VERIFIED_BATCH_POLICY.version;
  const receiptId = crypto.randomUUID();
  const receiptSha256 = computeExportReceiptDigest({
    batchId: input.batchId,
    batchRevisionId: input.batchRevisionId,
    entityRut: input.entityRut,
    policyVersion,
    bankFormat: input.bankFormat,
    rowCount: input.rowCount,
    totalAmountClp: input.totalAmountClp,
    csvSha256: input.csvSha256,
    exportedAtIso: input.exportedAtIso,
    exportedByActorRef: input.exportedByActorRef,
  });

  await client.query(
    `INSERT INTO payment_batch_receipts (
       id, tenant_id, legal_entity_id, batch_id, batch_revision_id, entity_rut,
       policy_version, bank_format, row_count, total_amount_clp, csv_sha256,
       exported_by_actor_ref, receipt_kind, is_bank_confirmation,
       bank_confirmation_status, disclaimer_es, receipt_sha256, recorded_at
     )
     VALUES (
       $1, $2, $3, $4, $5, $6,
       $7, $8, $9, $10, $11,
       $12, 'export_file_generated', false,
       'not_confirmed_by_bank', $13, $14, $15::timestamptz
     )`,
    [
      receiptId,
      scope.tenantId,
      scope.legalEntityId,
      input.batchId,
      input.batchRevisionId,
      input.entityRut,
      policyVersion,
      input.bankFormat,
      input.rowCount,
      String(input.totalAmountClp),
      input.csvSha256,
      input.exportedByActorRef,
      EXPORT_RECEIPT_DISCLAIMER_ES,
      receiptSha256,
      input.exportedAtIso,
    ],
  );

  await client.query(
    `INSERT INTO payment_batch_lifecycle_events (
       tenant_id, legal_entity_id, batch_id, event_type, reason_code,
       affected_obligation_ids, reconciliation_required, cannot_recall_from_bank,
       actor_id, recorded_at
     )
     VALUES ($1, $2, $3, 'exported', 'EXPORT_FILE_GENERATED', ARRAY[]::uuid[], false, true, $4, $5::timestamptz)`,
    [
      scope.tenantId,
      scope.legalEntityId,
      input.batchId,
      input.exportedByActorRef,
      input.exportedAtIso,
    ],
  );

  return {
    receiptId,
    batchId: input.batchId,
    batchRevisionId: input.batchRevisionId,
    entityRut: input.entityRut,
    policyVersion,
    bankFormat: input.bankFormat,
    rowCount: input.rowCount,
    totalAmountClp: input.totalAmountClp,
    csvSha256: input.csvSha256,
    exportedAt: input.exportedAtIso,
    exportedByActorRef: input.exportedByActorRef,
    receiptKind: 'export_file_generated',
    isBankConfirmation: false,
    bankConfirmationStatus: 'not_confirmed_by_bank',
    disclaimerEs: EXPORT_RECEIPT_DISCLAIMER_ES,
    receiptSha256,
  };
}

export async function getExportedBatchReceiptAndLifecycleInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  batchId: string,
): Promise<BatchReceiptAndLifecycle> {
  const receiptRes = await client.query<{
    id: string;
    batch_id: string;
    batch_revision_id: BatchRevisionId;
    entity_rut: string | null;
    policy_version: number;
    bank_format: string;
    row_count: number;
    total_amount_clp: string;
    csv_sha256: string;
    exported_by_actor_ref: string;
    disclaimer_es: string;
    receipt_sha256: string;
    recorded_at: Date;
  }>(
    `SELECT id, batch_id, batch_revision_id, entity_rut, policy_version, bank_format,
            row_count, total_amount_clp, csv_sha256, exported_by_actor_ref,
            disclaimer_es, receipt_sha256, recorded_at
       FROM payment_batch_receipts
      WHERE tenant_id = $1 AND legal_entity_id = $2 AND batch_id = $3
      LIMIT 1`,
    [scope.tenantId, scope.legalEntityId, batchId],
  );
  const r = receiptRes.rows[0];
  const receipt: ExportedBatchReceipt | null = r
    ? {
        receiptId: r.id,
        batchId: r.batch_id,
        batchRevisionId: r.batch_revision_id,
        entityRut: r.entity_rut,
        policyVersion: r.policy_version,
        bankFormat: r.bank_format,
        rowCount: Number(r.row_count),
        totalAmountClp: Number(r.total_amount_clp),
        csvSha256: r.csv_sha256,
        exportedAt: r.recorded_at.toISOString(),
        exportedByActorRef: r.exported_by_actor_ref,
        receiptKind: 'export_file_generated',
        isBankConfirmation: false,
        bankConfirmationStatus: 'not_confirmed_by_bank',
        disclaimerEs: r.disclaimer_es,
        receiptSha256: r.receipt_sha256,
      }
    : null;

  const eventsRes = await client.query<{
    id: string;
    event_seq: string | number;
    event_type: BatchLifecycleStatus;
    reason_code: string;
    affected_obligation_ids: string[];
    caused_by_assessment_id: string | null;
    reconciliation_required: boolean;
    reconciliation_outcome: PostExportReconciliationOutcome | null;
    cannot_recall_from_bank: boolean;
    actor_id: string;
    recorded_at: Date;
  }>(
    `SELECT id, event_seq, event_type, reason_code, affected_obligation_ids,
            caused_by_assessment_id, reconciliation_required, reconciliation_outcome,
            cannot_recall_from_bank, actor_id, recorded_at
       FROM payment_batch_lifecycle_events
      WHERE tenant_id = $1 AND legal_entity_id = $2 AND batch_id = $3
      ORDER BY event_seq ASC`,
    [scope.tenantId, scope.legalEntityId, batchId],
  );
  const lifecycleEvents: BatchLifecycleEventRecord[] = eventsRes.rows.map((ev) => ({
    id: ev.id,
    eventSeq: Number(ev.event_seq),
    eventType: ev.event_type,
    reasonCode: ev.reason_code,
    affectedObligationIds: ev.affected_obligation_ids ?? [],
    causedByAssessmentId: ev.caused_by_assessment_id,
    reconciliationRequired: ev.reconciliation_required,
    reconciliationOutcome: ev.reconciliation_outcome,
    cannotRecallFromBank: ev.cannot_recall_from_bank,
    actorId: ev.actor_id,
    recordedAt: ev.recorded_at.toISOString(),
  }));

  const alertsRes = await client.query<{
    id: string;
    batch_id: string;
    correlation_id: string;
    recipient_actor_ref: string;
    alert_kind: 'POST_EXPORT_CESSION_DETECTED';
    severity: 'critical' | 'warning';
    affected_obligation_count: number;
    payload: PostExportAlertPayload;
    recorded_at: Date;
  }>(
    `SELECT id, batch_id, correlation_id, recipient_actor_ref, alert_kind,
            severity, affected_obligation_count, payload, recorded_at
       FROM payment_batch_alerts
      WHERE tenant_id = $1 AND legal_entity_id = $2 AND batch_id = $3
      ORDER BY recorded_at ASC, id ASC`,
    [scope.tenantId, scope.legalEntityId, batchId],
  );
  const alerts: BatchAlertRecord[] = alertsRes.rows.map((a) => ({
    id: a.id,
    batchId: a.batch_id,
    correlationId: a.correlation_id,
    recipientActorRef: a.recipient_actor_ref,
    alertKind: a.alert_kind,
    severity: a.severity,
    affectedObligationCount: Number(a.affected_obligation_count),
    cannotRecallFromBank: true,
    reconciliationRequired: true,
    payload: a.payload,
    recordedAt: a.recorded_at.toISOString(),
  }));

  const latest = lifecycleEvents[lifecycleEvents.length - 1];
  return {
    receipt,
    lifecycleStatus: latest?.eventType ?? 'exported',
    reconciliationRequired: latest?.reconciliationRequired ?? false,
    cannotRecallFromBank: latest?.cannotRecallFromBank ?? true,
    lifecycleEvents,
    alerts,
  };
}

export async function getExportedBatchReceiptAndLifecycle(
  pool: pg.Pool,
  scope: TenantScope,
  batchId: string,
): Promise<BatchReceiptAndLifecycle> {
  return withTenantTx(
    pool,
    scope,
    (client) => getExportedBatchReceiptAndLifecycleInTx(client, scope, batchId),
    { readOnly: true },
  );
}

/**
 * Called atomically inside cession evaluation transactions whenever a cession exception is
 * persisted. Marks any previously exported payment batch containing the ceded obligation(s)
 * as `superseded_post_export` (`reconciliation_required = true`, `cannot_recall_from_bank = true`)
 * and emits a strictly privacy-safe operational alert (zero RUT/folio/amount/supplier/email).
 */
export async function markExportedBatchesSupersededInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  input: {
    affected: ReadonlyArray<{ obligationId: string; assessmentId: string; reasonCode: string }>;
    actorId: string;
    now: Date;
  },
): Promise<{ supersededBatchIds: string[]; alertIds: string[] }> {
  if (input.affected.length === 0) return { supersededBatchIds: [], alertIds: [] };

  const oblIds = Array.from(new Set(input.affected.map((a) => a.obligationId)));
  const assessmentByObl = new Map(input.affected.map((a) => [a.obligationId, a]));

  const rows = await client.query<{
    batch_id: string;
    obligation_id: string;
    exported_by_user_id: string;
  }>(
    `SELECT pb.id AS batch_id, pbi.obligation_id, pb.exported_by_user_id
       FROM payment_batch_items pbi
       JOIN payment_batches pb
         ON pb.tenant_id = pbi.tenant_id
        AND pb.legal_entity_id = pbi.legal_entity_id
        AND pb.id = pbi.batch_id
      WHERE pbi.tenant_id = $1
        AND pbi.legal_entity_id = $2
        AND pbi.obligation_id = ANY($3::uuid[])
        AND pb.recorded_at <= $4
      ORDER BY pb.recorded_at DESC, pb.id ASC`,
    [scope.tenantId, scope.legalEntityId, oblIds, input.now],
  );

  const byBatch = new Map<
    string,
    { recipientActorRef: string; obligationIds: Set<string> }
  >();
  for (const row of rows.rows) {
    const entry = byBatch.get(row.batch_id) ?? {
      recipientActorRef: row.exported_by_user_id,
      obligationIds: new Set<string>(),
    };
    entry.obligationIds.add(row.obligation_id);
    byBatch.set(row.batch_id, entry);
  }

  const supersededBatchIds: string[] = [];
  const alertIds: string[] = [];

  for (const [batchId, info] of byBatch) {
    const affectedOblIds = Array.from(info.obligationIds).sort();

    // Collect obligations already reported in prior post-export superseding events for this batch.
    // Re-syncing RPETC with new assessment IDs for the same already-ceded obligation must neither
    // emit duplicate alerts nor reopen a batch whose reconciliation was already confirmed.
    const priorRes = await client.query<{ affected_obligation_ids: string[] }>(
      `SELECT affected_obligation_ids
         FROM payment_batch_lifecycle_events
        WHERE tenant_id = $1
          AND legal_entity_id = $2
          AND batch_id = $3
          AND event_type = 'superseded_post_export'`,
      [scope.tenantId, scope.legalEntityId, batchId],
    );
    const alreadyReported = new Set<string>();
    for (const row of priorRes.rows) {
      for (const id of row.affected_obligation_ids ?? []) alreadyReported.add(id);
    }
    const newAffectedOblIds = affectedOblIds.filter((id) => !alreadyReported.has(id));
    if (newAffectedOblIds.length === 0) continue;

    const firstInfo = assessmentByObl.get(newAffectedOblIds[0]!);

    await client.query(
      `INSERT INTO payment_batch_lifecycle_events (
         tenant_id, legal_entity_id, batch_id, event_type, reason_code,
         affected_obligation_ids, caused_by_assessment_id,
         reconciliation_required, cannot_recall_from_bank, actor_id, recorded_at
       )
       VALUES ($1, $2, $3, 'superseded_post_export', 'POST_EXPORT_CESSION_DETECTED', $4, $5, true, true, $6, $7)`,
      [
        scope.tenantId,
        scope.legalEntityId,
        batchId,
        newAffectedOblIds,
        firstInfo?.assessmentId ?? null,
        input.actorId,
        input.now,
      ],
    );

    const payload = buildPostExportAlertPayload({
      batchId,
      affectedObligationCount: newAffectedOblIds.length,
      recordedAt: input.now,
    });
    const alertId = crypto.randomUUID();
    await client.query(
      `INSERT INTO payment_batch_alerts (
         id, tenant_id, legal_entity_id, batch_id, correlation_id,
         recipient_actor_ref, alert_kind, severity, affected_obligation_count,
         cannot_recall_from_bank, reconciliation_required, payload, recorded_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, true, true, $10::jsonb, $11)`,
      [
        alertId,
        scope.tenantId,
        scope.legalEntityId,
        batchId,
        payload.correlationId,
        info.recipientActorRef,
        payload.alertKind,
        payload.severity,
        payload.affectedObligationCount,
        JSON.stringify(payload),
        input.now,
      ],
    );

    supersededBatchIds.push(batchId);
    alertIds.push(alertId);
  }

  return { supersededBatchIds, alertIds };
}

export async function findUnreconciledSupersededBatchesForObligationsInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  obligationIds: readonly string[],
): Promise<Array<{ batchId: string; obligationIds: string[] }>> {
  if (obligationIds.length === 0) return [];
  const res = await client.query<{ batch_id: string; obligation_id: string }>(
    `SELECT pbi.batch_id, pbi.obligation_id
       FROM payment_batch_items pbi
       JOIN LATERAL (
         SELECT ev.event_type, ev.reconciliation_required
           FROM payment_batch_lifecycle_events ev
          WHERE ev.tenant_id = pbi.tenant_id
            AND ev.legal_entity_id = pbi.legal_entity_id
            AND ev.batch_id = pbi.batch_id
          ORDER BY ev.event_seq DESC
          LIMIT 1
       ) latest ON TRUE
      WHERE pbi.tenant_id = $1
        AND pbi.legal_entity_id = $2
        AND pbi.obligation_id = ANY($3::uuid[])
        AND latest.reconciliation_required = true`,
    [scope.tenantId, scope.legalEntityId, [...obligationIds]],
  );

  const byBatch = new Map<string, string[]>();
  for (const row of res.rows) {
    const arr = byBatch.get(row.batch_id) ?? [];
    arr.push(row.obligation_id);
    byBatch.set(row.batch_id, arr);
  }
  return Array.from(byBatch.entries()).map(([batchId, ids]) => ({
    batchId,
    obligationIds: ids.sort(),
  }));
}

/**
 * Finds obligations belonging to any prior payment batch whose post-export reconciliation
 * confirmed bank settlement (`settled_at_bank_confirmed`). Those obligations MUST remain
 * blocked from re-export (even with `allowReexport: true` or before bank statements arrive)
 * so confirmed bank-settled batches cannot be paid a second time.
 */
export async function findBankSettledBatchesForObligationsInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  obligationIds: readonly string[],
): Promise<Array<{ batchId: string; obligationIds: string[] }>> {
  if (obligationIds.length === 0) return [];
  const res = await client.query<{ batch_id: string; obligation_id: string }>(
    `SELECT DISTINCT pbi.batch_id, pbi.obligation_id
       FROM payment_batch_items pbi
      WHERE pbi.tenant_id = $1
        AND pbi.legal_entity_id = $2
        AND pbi.obligation_id = ANY($3::uuid[])
        AND EXISTS (
          SELECT 1
            FROM payment_batch_lifecycle_events ev
           WHERE ev.tenant_id = pbi.tenant_id
             AND ev.legal_entity_id = pbi.legal_entity_id
             AND ev.batch_id = pbi.batch_id
             AND ev.event_type = 'reconciliation_confirmed'
             AND ev.reconciliation_outcome = 'settled_at_bank_confirmed'
        )`,
    [scope.tenantId, scope.legalEntityId, [...obligationIds]],
  );

  const byBatch = new Map<string, string[]>();
  for (const row of res.rows) {
    const arr = byBatch.get(row.batch_id) ?? [];
    arr.push(row.obligation_id);
    byBatch.set(row.batch_id, arr);
  }
  return Array.from(byBatch.entries()).map(([batchId, ids]) => ({
    batchId,
    obligationIds: ids.sort(),
  }));
}

export async function confirmPostExportBatchReconciliation(
  pool: pg.Pool,
  scope: TenantScope,
  input: {
    batchId: string;
    outcome: PostExportReconciliationOutcome;
    rationale: string;
    actorId: string;
  },
): Promise<BatchReceiptAndLifecycle | null> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const exists = await client.query<{ id: string }>(
        `SELECT id FROM payment_batches
          WHERE tenant_id = $1 AND legal_entity_id = $2 AND id = $3`,
        [scope.tenantId, scope.legalEntityId, input.batchId],
      );
      if (!exists.rows[0]) return null;

      const nowRes = await client.query<{ now: Date }>('SELECT clock_timestamp() AS now');
      const now = new Date(nowRes.rows[0]!.now);

      const current = await getExportedBatchReceiptAndLifecycleInTx(client, scope, input.batchId);
      if (!current.reconciliationRequired) {
        throw new Error('BATCH_RECONCILIATION_NOT_REQUIRED: batch is not awaiting reconciliation');
      }

      await client.query(
        `INSERT INTO payment_batch_lifecycle_events (
           tenant_id, legal_entity_id, batch_id, event_type, reason_code,
           affected_obligation_ids, reconciliation_required, reconciliation_outcome,
           cannot_recall_from_bank, actor_id, recorded_at
         )
         VALUES ($1, $2, $3, 'reconciliation_confirmed', $4, ARRAY[]::uuid[], false, $5, true, $6, $7)`,
        [
          scope.tenantId,
          scope.legalEntityId,
          input.batchId,
          input.rationale.trim().slice(0, 120) || 'RECONCILIATION_CONFIRMED',
          input.outcome,
          input.actorId,
          now,
        ],
      );

      return getExportedBatchReceiptAndLifecycleInTx(client, scope, input.batchId);
    },
    { serializeEntityWrites: true },
  );
}

export async function listPostExportBatchAlerts(
  pool: pg.Pool,
  scope: TenantScope,
  limit = 50,
): Promise<BatchAlertRecord[]> {
  const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 200);
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const res = await client.query<{
        id: string;
        batch_id: string;
        correlation_id: string;
        recipient_actor_ref: string;
        alert_kind: 'POST_EXPORT_CESSION_DETECTED';
        severity: 'critical' | 'warning';
        affected_obligation_count: number;
        payload: PostExportAlertPayload;
        recorded_at: Date;
      }>(
        `SELECT id, batch_id, correlation_id, recipient_actor_ref, alert_kind,
                severity, affected_obligation_count, payload, recorded_at
           FROM payment_batch_alerts
          WHERE tenant_id = $1 AND legal_entity_id = $2
          ORDER BY recorded_at DESC, id DESC
          LIMIT $3`,
        [scope.tenantId, scope.legalEntityId, safeLimit],
      );
      return res.rows.map((a) => ({
        id: a.id,
        batchId: a.batch_id,
        correlationId: a.correlation_id,
        recipientActorRef: a.recipient_actor_ref,
        alertKind: a.alert_kind,
        severity: a.severity,
        affectedObligationCount: Number(a.affected_obligation_count),
        cannotRecallFromBank: true,
        reconciliationRequired: true,
        payload: a.payload,
        recordedAt: a.recorded_at.toISOString(),
      }));
    },
    { readOnly: true },
  );
}

// ---------------------------------------------------------------------------
// Replacement Batch Proposals (require explicit new human approval before export)
// ---------------------------------------------------------------------------

async function loadProposalRecordInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  proposalId: string,
): Promise<BatchProposalRecord | null> {
  const res = await client.query<{
    id: string;
    previous_batch_revision_id: BatchRevisionId;
    proposed_batch_revision_id: BatchRevisionId;
    bank_format: string;
    requested_obligation_ids: string[];
    proposed_obligation_ids: string[];
    excluded_obligation_ids: string[];
    proposed_row_count: number;
    proposed_total_amount_clp: string;
    blocking_causes: unknown[];
    created_by_actor_id: string;
    recorded_at: Date;
  }>(
    `SELECT id, previous_batch_revision_id, proposed_batch_revision_id, bank_format,
            requested_obligation_ids, proposed_obligation_ids, excluded_obligation_ids,
            proposed_row_count, proposed_total_amount_clp, blocking_causes,
            created_by_actor_id, recorded_at
       FROM payment_batch_proposals
      WHERE tenant_id = $1 AND legal_entity_id = $2 AND id = $3`,
    [scope.tenantId, scope.legalEntityId, proposalId],
  );
  const row = res.rows[0];
  if (!row) return null;

  const evRes = await client.query<{
    id: string;
    event_seq: string | number;
    event_type: BatchProposalStatus;
    actor_id: string;
    actor_role: string;
    rationale: string;
    recorded_at: Date;
  }>(
    `SELECT id, event_seq, event_type, actor_id, actor_role, rationale, recorded_at
       FROM payment_batch_proposal_events
      WHERE tenant_id = $1 AND legal_entity_id = $2 AND proposal_id = $3
      ORDER BY event_seq ASC`,
    [scope.tenantId, scope.legalEntityId, proposalId],
  );

  const events = evRes.rows.map((e) => ({
    id: e.id,
    eventSeq: Number(e.event_seq),
    eventType: e.event_type,
    actorId: e.actor_id,
    actorRole: e.actor_role,
    rationale: e.rationale,
    recordedAt: e.recorded_at.toISOString(),
  }));

  return {
    id: row.id,
    previousBatchRevisionId: row.previous_batch_revision_id,
    proposedBatchRevisionId: row.proposed_batch_revision_id,
    bankFormat: row.bank_format,
    requestedObligationIds: row.requested_obligation_ids,
    proposedObligationIds: row.proposed_obligation_ids,
    excludedObligationIds: row.excluded_obligation_ids,
    proposedRowCount: Number(row.proposed_row_count),
    proposedTotalAmountClp: Number(row.proposed_total_amount_clp),
    blockingCauses: row.blocking_causes ?? [],
    status: events[events.length - 1]?.eventType ?? 'proposed',
    createdByActorId: row.created_by_actor_id,
    recordedAt: row.recorded_at.toISOString(),
    events,
  };
}

export async function recordReplacementBatchProposalInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  input: {
    plan: ReplacementBatchProposalPlan;
    bankFormat: string;
    blockingCauses: unknown[];
    actorId: string;
    actorRole: string;
    now: Date;
  },
): Promise<BatchProposalRecord> {
  // Reuse existing active 'proposed' proposal if identical previous+proposed revision already exists
  const existing = await client.query<{ id: string }>(
    `SELECT p.id
       FROM payment_batch_proposals p
       JOIN LATERAL (
         SELECT ev.event_type
           FROM payment_batch_proposal_events ev
          WHERE ev.tenant_id = p.tenant_id
            AND ev.legal_entity_id = p.legal_entity_id
            AND ev.proposal_id = p.id
          ORDER BY ev.event_seq DESC
          LIMIT 1
       ) latest ON TRUE
      WHERE p.tenant_id = $1
        AND p.legal_entity_id = $2
        AND p.previous_batch_revision_id = $3
        AND p.proposed_batch_revision_id = $4
        AND latest.event_type = 'proposed'
      LIMIT 1`,
    [
      scope.tenantId,
      scope.legalEntityId,
      input.plan.previousBatchRevisionId,
      input.plan.proposedBatchRevisionId,
    ],
  );
  if (existing.rows[0]) {
    return (await loadProposalRecordInTx(client, scope, existing.rows[0].id))!;
  }

  const proposalId = crypto.randomUUID();
  // Supersede any older open ('proposed') or unexported stale ('approved') proposals for the
  // exact same replacement obligation set so stale revisions stay cleanly superseded.
  const staleOpenRes = await client.query<{ id: string }>(
    `SELECT p.id
       FROM payment_batch_proposals p
       JOIN LATERAL (
         SELECT ev.event_type
           FROM payment_batch_proposal_events ev
          WHERE ev.tenant_id = p.tenant_id
            AND ev.legal_entity_id = p.legal_entity_id
            AND ev.proposal_id = p.id
          ORDER BY ev.event_seq DESC
          LIMIT 1
       ) latest ON TRUE
      WHERE p.tenant_id = $1
        AND p.legal_entity_id = $2
        AND p.proposed_obligation_ids = $3::uuid[]
        AND (
          latest.event_type = 'proposed'
          OR (
            latest.event_type = 'approved'
            AND p.proposed_batch_revision_id <> $4
            AND NOT EXISTS (
              SELECT 1
                FROM payment_batch_receipts r
               WHERE r.tenant_id = p.tenant_id
                 AND r.legal_entity_id = p.legal_entity_id
                 AND r.batch_revision_id = p.proposed_batch_revision_id
            )
          )
        )`,
    [
      scope.tenantId,
      scope.legalEntityId,
      input.plan.proposedObligationIds,
      input.plan.proposedBatchRevisionId,
    ],
  );
  for (const stale of staleOpenRes.rows) {
    await client.query(
      `INSERT INTO payment_batch_proposal_events (
         tenant_id, legal_entity_id, proposal_id, event_type,
         actor_id, actor_role, rationale, recorded_at
       )
       VALUES ($1, $2, $3, 'superseded', $4, $5, $6, $7)`,
      [
        scope.tenantId,
        scope.legalEntityId,
        stale.id,
        input.actorId,
        input.actorRole,
        `Superseded by newer replacement batch proposal ${proposalId}`,
        input.now,
      ],
    );
  }

  await client.query(
    `INSERT INTO payment_batch_proposals (
       id, tenant_id, legal_entity_id, previous_batch_revision_id,
       proposed_batch_revision_id, bank_format, requested_obligation_ids,
       proposed_obligation_ids, excluded_obligation_ids, proposed_row_count,
       proposed_total_amount_clp, blocking_causes, created_by_actor_id, recorded_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14)`,
    [
      proposalId,
      scope.tenantId,
      scope.legalEntityId,
      input.plan.previousBatchRevisionId,
      input.plan.proposedBatchRevisionId,
      input.bankFormat,
      input.plan.requestedObligationIds,
      input.plan.proposedObligationIds,
      input.plan.excludedObligationIds,
      input.plan.rowCount,
      String(input.plan.totalAmountClp),
      JSON.stringify(input.blockingCauses),
      input.actorId,
      input.now,
    ],
  );

  await client.query(
    `INSERT INTO payment_batch_proposal_events (
       tenant_id, legal_entity_id, proposal_id, event_type,
       actor_id, actor_role, rationale, recorded_at
     )
     VALUES ($1, $2, $3, 'proposed', $4, $5, $6, $7)`,
    [
      scope.tenantId,
      scope.legalEntityId,
      proposalId,
      input.actorId,
      input.actorRole,
      input.plan.reasonSummaryEs,
      input.now,
    ],
  );

  return (await loadProposalRecordInTx(client, scope, proposalId))!;
}

/**
 * Checks if a replacement batch revision proposed after a blocked batch export is still
 * pending explicit human approval for the EXACT live batch revision.
 *
 * Also catches the case where a prior proposal for the same obligation set was approved for
 * an earlier revision (and not yet exported), and subsequent evidence/approval changes altered
 * the live batch revision: export MUST remain blocked until the new live revision is approved.
 */
export async function findPendingUnapprovedProposalInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  proposedBatchRevisionId: BatchRevisionId,
  sortedObligationIds: readonly string[],
): Promise<BatchProposalRecord | null> {
  // If this exact replacement batch revision already has an explicit human approval, allow export.
  const approvedExact = await client.query<{ id: string }>(
    `SELECT p.id
       FROM payment_batch_proposals p
       JOIN LATERAL (
         SELECT ev.event_type
           FROM payment_batch_proposal_events ev
          WHERE ev.tenant_id = p.tenant_id
            AND ev.legal_entity_id = p.legal_entity_id
            AND ev.proposal_id = p.id
          ORDER BY ev.event_seq DESC
          LIMIT 1
       ) latest ON TRUE
      WHERE p.tenant_id = $1
        AND p.legal_entity_id = $2
        AND p.proposed_batch_revision_id = $3
        AND latest.event_type = 'approved'
      LIMIT 1`,
    [scope.tenantId, scope.legalEntityId, proposedBatchRevisionId],
  );
  if (approvedExact.rows[0]) return null;

  const res = await client.query<{ id: string }>(
    `SELECT p.id
       FROM payment_batch_proposals p
       JOIN LATERAL (
         SELECT ev.event_type
           FROM payment_batch_proposal_events ev
          WHERE ev.tenant_id = p.tenant_id
            AND ev.legal_entity_id = p.legal_entity_id
            AND ev.proposal_id = p.id
          ORDER BY ev.event_seq DESC
          LIMIT 1
       ) latest ON TRUE
      WHERE p.tenant_id = $1
        AND p.legal_entity_id = $2
        AND (
          p.proposed_batch_revision_id = $3
          OR p.proposed_obligation_ids = $4::uuid[]
        )
        AND (
          latest.event_type = 'proposed'
          OR (
            latest.event_type = 'approved'
            AND p.proposed_batch_revision_id <> $3
            AND NOT EXISTS (
              SELECT 1
                FROM payment_batch_receipts r
               WHERE r.tenant_id = p.tenant_id
                 AND r.legal_entity_id = p.legal_entity_id
                 AND r.batch_revision_id = p.proposed_batch_revision_id
            )
          )
        )
      ORDER BY p.recorded_at DESC
      LIMIT 1`,
    [scope.tenantId, scope.legalEntityId, proposedBatchRevisionId, [...sortedObligationIds]],
  );
  if (!res.rows[0]) return null;
  return loadProposalRecordInTx(client, scope, res.rows[0].id);
}

/**
 * Supersedes a stale replacement proposal whose `proposedBatchRevisionId` no longer matches
 * the live batch revision (e.g., evidence/approvals refreshed before export) and emits a fresh
 * `'proposed'` replacement bound to `liveBatchRevisionId` so the human can review & approve it.
 */
export async function reproposeStaleReplacementBatchInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  input: {
    priorProposal: BatchProposalRecord;
    liveBatchRevisionId: BatchRevisionId;
    liveTotalAmountClp: number;
    bankFormat: string;
    actorId: string;
    actorRole: string;
    now: Date;
  },
): Promise<BatchProposalRecord> {
  const formattedTotal = input.liveTotalAmountClp.toLocaleString('es-CL');
  return recordReplacementBatchProposalInTx(client, scope, {
    plan: {
      previousBatchRevisionId: input.priorProposal.proposedBatchRevisionId,
      proposedBatchRevisionId: input.liveBatchRevisionId,
      requestedObligationIds: input.priorProposal.requestedObligationIds,
      proposedObligationIds: input.priorProposal.proposedObligationIds,
      excludedObligationIds: input.priorProposal.excludedObligationIds,
      rowCount: input.priorProposal.proposedObligationIds.length,
      totalAmountClp: input.liveTotalAmountClp,
      requiresNewApproval: true,
      status: 'pending_human_review',
      reasonSummaryEs: `La revisión de la nómina de reemplazo cambió antes de exportar (${input.priorProposal.proposedObligationIds.length} documentos por $${formattedTotal}) y exige nueva aprobación humana para la versión vigente.`,
    },
    bankFormat: input.bankFormat,
    blockingCauses: input.priorProposal.blockingCauses,
    actorId: input.actorId,
    actorRole: input.actorRole,
    now: input.now,
  });
}

export async function approveReplacementBatchProposalInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  input: {
    proposalId: string;
    expectedBatchRevisionId: BatchRevisionId;
    liveBatchRevisionId: BatchRevisionId;
    actorId: string;
    actorRole: string;
    rationale: string;
    now: Date;
  },
): Promise<BatchProposalRecord> {
  const proposal = await loadProposalRecordInTx(client, scope, input.proposalId);
  if (!proposal) {
    throw new Error(`BATCH_PROPOSAL_NOT_FOUND:${input.proposalId}`);
  }
  if (proposal.status === 'superseded') {
    throw new Error('BATCH_PROPOSAL_SUPERSEDED: proposal is no longer active');
  }
  if (
    proposal.proposedBatchRevisionId !== input.expectedBatchRevisionId ||
    input.liveBatchRevisionId !== proposal.proposedBatchRevisionId
  ) {
    throw new Error(
      `STALE_BATCH_REVISION: expected ${input.expectedBatchRevisionId}, proposal is ${proposal.proposedBatchRevisionId}, live is ${input.liveBatchRevisionId}`,
    );
  }
  if (proposal.status === 'approved') {
    return proposal;
  }

  await client.query(
    `INSERT INTO payment_batch_proposal_events (
       tenant_id, legal_entity_id, proposal_id, event_type,
       actor_id, actor_role, rationale, recorded_at
     )
     VALUES ($1, $2, $3, 'approved', $4, $5, $6, $7)`,
    [
      scope.tenantId,
      scope.legalEntityId,
      input.proposalId,
      input.actorId,
      input.actorRole,
      input.rationale.trim(),
      input.now,
    ],
  );

  // Supersede any other open proposals for the same obligation subset.
  const otherOpen = await client.query<{ id: string }>(
    `SELECT p.id
       FROM payment_batch_proposals p
       JOIN LATERAL (
         SELECT ev.event_type
           FROM payment_batch_proposal_events ev
          WHERE ev.tenant_id = p.tenant_id
            AND ev.legal_entity_id = p.legal_entity_id
            AND ev.proposal_id = p.id
          ORDER BY ev.event_seq DESC
          LIMIT 1
       ) latest ON TRUE
      WHERE p.tenant_id = $1
        AND p.legal_entity_id = $2
        AND p.id <> $3
        AND p.proposed_obligation_ids = $4::uuid[]
        AND latest.event_type = 'proposed'`,
    [scope.tenantId, scope.legalEntityId, input.proposalId, proposal.proposedObligationIds],
  );
  for (const other of otherOpen.rows) {
    await client.query(
      `INSERT INTO payment_batch_proposal_events (
         tenant_id, legal_entity_id, proposal_id, event_type,
         actor_id, actor_role, rationale, recorded_at
       )
       VALUES ($1, $2, $3, 'superseded', $4, $5, $6, $7)`,
      [
        scope.tenantId,
        scope.legalEntityId,
        other.id,
        input.actorId,
        input.actorRole,
        `Superseded by approved proposal ${input.proposalId}`,
        input.now,
      ],
    );
  }

  return (await loadProposalRecordInTx(client, scope, input.proposalId))!;
}

export async function getBatchProposalInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  proposalId: string,
): Promise<BatchProposalRecord | null> {
  return loadProposalRecordInTx(client, scope, proposalId);
}

export async function getBatchProposal(
  pool: pg.Pool,
  scope: TenantScope,
  proposalId: string,
): Promise<BatchProposalRecord | null> {
  return withTenantTx(
    pool,
    scope,
    (client) => loadProposalRecordInTx(client, scope, proposalId),
    { readOnly: true },
  );
}

export async function listBatchProposals(
  pool: pg.Pool,
  scope: TenantScope,
  limit = 50,
): Promise<BatchProposalRecord[]> {
  const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 200);
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const propRes = await client.query<{
        id: string;
        previous_batch_revision_id: BatchRevisionId;
        proposed_batch_revision_id: BatchRevisionId;
        bank_format: string;
        requested_obligation_ids: string[];
        proposed_obligation_ids: string[];
        excluded_obligation_ids: string[];
        proposed_row_count: number;
        proposed_total_amount_clp: string;
        blocking_causes: unknown[];
        created_by_actor_id: string;
        recorded_at: Date;
      }>(
        `SELECT id, previous_batch_revision_id, proposed_batch_revision_id, bank_format,
                requested_obligation_ids, proposed_obligation_ids, excluded_obligation_ids,
                proposed_row_count, proposed_total_amount_clp, blocking_causes,
                created_by_actor_id, recorded_at
           FROM payment_batch_proposals
          WHERE tenant_id = $1 AND legal_entity_id = $2
          ORDER BY recorded_at DESC, id DESC
          LIMIT $3`,
        [scope.tenantId, scope.legalEntityId, safeLimit],
      );
      if (propRes.rows.length === 0) return [];

      const proposalIds = propRes.rows.map((r) => r.id);
      const evRes = await client.query<{
        id: string;
        proposal_id: string;
        event_seq: string | number;
        event_type: BatchProposalStatus;
        actor_id: string;
        actor_role: string;
        rationale: string;
        recorded_at: Date;
      }>(
        `SELECT id, proposal_id, event_seq, event_type, actor_id, actor_role, rationale, recorded_at
           FROM payment_batch_proposal_events
          WHERE tenant_id = $1
            AND legal_entity_id = $2
            AND proposal_id = ANY($3::uuid[])
          ORDER BY proposal_id ASC, event_seq ASC`,
        [scope.tenantId, scope.legalEntityId, proposalIds],
      );

      const eventsByProposal = new Map<string, BatchProposalRecord['events']>();
      for (const e of evRes.rows) {
        const list = eventsByProposal.get(e.proposal_id) ?? [];
        list.push({
          id: e.id,
          eventSeq: Number(e.event_seq),
          eventType: e.event_type,
          actorId: e.actor_id,
          actorRole: e.actor_role,
          rationale: e.rationale,
          recordedAt: e.recorded_at.toISOString(),
        });
        eventsByProposal.set(e.proposal_id, list);
      }

      return propRes.rows.map((row) => {
        const events = eventsByProposal.get(row.id) ?? [];
        return {
          id: row.id,
          previousBatchRevisionId: row.previous_batch_revision_id,
          proposedBatchRevisionId: row.proposed_batch_revision_id,
          bankFormat: row.bank_format,
          requestedObligationIds: row.requested_obligation_ids,
          proposedObligationIds: row.proposed_obligation_ids,
          excludedObligationIds: row.excluded_obligation_ids,
          proposedRowCount: Number(row.proposed_row_count),
          proposedTotalAmountClp: Number(row.proposed_total_amount_clp),
          blockingCauses: row.blocking_causes ?? [],
          status: events[events.length - 1]?.eventType ?? 'proposed',
          createdByActorId: row.created_by_actor_id,
          recordedAt: row.recorded_at.toISOString(),
          events,
        };
      });
    },
    { readOnly: true },
  );
}
