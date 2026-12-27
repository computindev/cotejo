import crypto from 'node:crypto';
import type pg from 'pg';
import { withTenantTx, type TenantScope } from './client.js';

export interface AlreadyExportedObligation {
  obligationId: string;
  batchId: string;
  recordedAt: string;
  netAmountClp: number;
}

export interface PaymentBatchItemInput {
  obligationId: string;
  decisionId: string;
  assessmentId: string;
  grossAmountClp: number;
  creditNoteDeductionClp: number;
  netAmountClp: number;
}

export interface PaymentBatchItemRecord {
  id: string;
  obligationId: string;
  decisionId: string;
  assessmentId: string;
  grossAmountClp: number;
  creditNoteDeductionClp: number;
  netAmountClp: number;
  recordedAt: string;
}

export interface RecordPaymentBatchInput {
  id?: string;
  idempotencyKey?: string | null;
  bankFormat: string;
  rowCount?: number;
  totalAmountClp?: number;
  csvSha256: string;
  exportedByUserId: string;
  exportedByEmail: string;
  items: readonly PaymentBatchItemInput[];
}

export interface PaymentBatchSummary {
  id: string;
  idempotencyKey: string | null;
  bankFormat: string;
  rowCount: number;
  totalAmountClp: number;
  csvSha256: string;
  exportedByUserId: string;
  exportedByEmail: string;
  recordedAt: string;
}

export interface PaymentBatchRecord extends PaymentBatchSummary {
  items: PaymentBatchItemRecord[];
}

interface PaymentBatchRow {
  id: string;
  idempotency_key: string | null;
  bank_format: string;
  row_count: number;
  total_amount_clp: string;
  csv_sha256: string;
  exported_by_user_id: string;
  exported_by_email: string;
  recorded_at: Date;
}

interface PaymentBatchItemRow {
  id: string;
  obligation_id: string;
  decision_id: string;
  assessment_id: string;
  gross_amount_clp: string;
  credit_note_deduction_clp: string;
  net_amount_clp: string;
  recorded_at: Date;
}

function mapBatchSummary(row: PaymentBatchRow): PaymentBatchSummary {
  return {
    id: row.id,
    idempotencyKey: row.idempotency_key,
    bankFormat: row.bank_format,
    rowCount: Number(row.row_count),
    totalAmountClp: Number(row.total_amount_clp),
    csvSha256: row.csv_sha256,
    exportedByUserId: row.exported_by_user_id,
    exportedByEmail: row.exported_by_email,
    recordedAt: row.recorded_at.toISOString(),
  };
}

function mapBatchItem(row: PaymentBatchItemRow): PaymentBatchItemRecord {
  return {
    id: row.id,
    obligationId: row.obligation_id,
    decisionId: row.decision_id,
    assessmentId: row.assessment_id,
    grossAmountClp: Number(row.gross_amount_clp),
    creditNoteDeductionClp: Number(row.credit_note_deduction_clp),
    netAmountClp: Number(row.net_amount_clp),
    recordedAt: row.recorded_at.toISOString(),
  };
}

function assertPositiveSafeInteger(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`PAYMENT_BATCH_INVALID_AMOUNT: ${field} must be a positive integer (got ${value})`);
  }
}

function assertNonNegativeSafeInteger(value: number, field: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`PAYMENT_BATCH_INVALID_AMOUNT: ${field} must be a non-negative integer (got ${value})`);
  }
}

/**
 * Finds obligations in the active tenant/legal-entity scope that have already been
 * recorded in any prior immutable `payment_batch_items` row (latest batch per obligation).
 * Must be called inside an active `withTenantTx` transaction.
 */
export async function findAlreadyExportedObligations(
  client: pg.PoolClient,
  scope: TenantScope,
  obligationIds: readonly string[],
): Promise<AlreadyExportedObligation[]> {
  if (obligationIds.length === 0) {
    return [];
  }

  const uniqueIds = Array.from(new Set(obligationIds));
  const res = await client.query<{
    obligation_id: string;
    batch_id: string;
    recorded_at: Date;
    net_amount_clp: string;
  }>(
    `SELECT DISTINCT ON (obligation_id)
        obligation_id,
        batch_id,
        recorded_at,
        net_amount_clp
       FROM payment_batch_items
      WHERE tenant_id = $1
        AND legal_entity_id = $2
        AND obligation_id = ANY($3::uuid[])
      ORDER BY obligation_id ASC, recorded_at DESC, id DESC`,
    [scope.tenantId, scope.legalEntityId, uniqueIds],
  );

  return res.rows.map((row) => ({
    obligationId: row.obligation_id,
    batchId: row.batch_id,
    recordedAt: row.recorded_at.toISOString(),
    netAmountClp: Number(row.net_amount_clp),
  }));
}

/**
 * Looks up a previously recorded payment batch by its per-entity idempotency key,
 * returning the batch header together with its items sorted deterministically by `obligationId`.
 * Must be called inside an active `withTenantTx` transaction.
 */
export async function findPaymentBatchByIdempotencyKey(
  client: pg.PoolClient,
  scope: TenantScope,
  idempotencyKey: string,
): Promise<PaymentBatchRecord | null> {
  const normalizedKey = idempotencyKey.trim();
  if (normalizedKey.length === 0) {
    return null;
  }

  const batchRes = await client.query<PaymentBatchRow>(
    `SELECT
        id,
        idempotency_key,
        bank_format,
        row_count,
        total_amount_clp,
        csv_sha256,
        exported_by_user_id,
        exported_by_email,
        recorded_at
       FROM payment_batches
      WHERE tenant_id = $1
        AND legal_entity_id = $2
        AND idempotency_key = $3
      LIMIT 1`,
    [scope.tenantId, scope.legalEntityId, normalizedKey],
  );

  const batchRow = batchRes.rows[0];
  if (!batchRow) {
    return null;
  }

  const itemsRes = await client.query<PaymentBatchItemRow>(
    `SELECT
        id,
        obligation_id,
        decision_id,
        assessment_id,
        gross_amount_clp,
        credit_note_deduction_clp,
        net_amount_clp,
        recorded_at
       FROM payment_batch_items
      WHERE tenant_id = $1
        AND legal_entity_id = $2
        AND batch_id = $3
      ORDER BY obligation_id ASC, id ASC`,
    [scope.tenantId, scope.legalEntityId, batchRow.id],
  );

  return {
    ...mapBatchSummary(batchRow),
    items: itemsRes.rows.map(mapBatchItem),
  };
}

/**
 * Append-only insertion of an immutable payment batch header plus bulk `payment_batch_items`
 * via `unnest(...)`. Must be called inside the caller's serialized entity-locked transaction
 * (`withTenantTx(..., { serializeEntityWrites: true })`); reads `clock_timestamp()` from PG.
 */
export async function recordPaymentBatch(
  client: pg.PoolClient,
  scope: TenantScope,
  input: RecordPaymentBatchInput,
): Promise<PaymentBatchRecord> {
  if (input.items.length === 0) {
    throw new Error('PAYMENT_BATCH_EMPTY: cannot record payment batch with zero items');
  }
  if (input.bankFormat.trim().length === 0) {
    throw new Error('PAYMENT_BATCH_INVALID_FORMAT: bankFormat is required');
  }
  if (input.csvSha256.trim().length === 0) {
    throw new Error('PAYMENT_BATCH_INVALID_SHA256: csvSha256 is required');
  }
  if (input.exportedByUserId.trim().length === 0 || input.exportedByEmail.trim().length === 0) {
    throw new Error('PAYMENT_BATCH_INVALID_ACTOR: exportedByUserId and exportedByEmail are required');
  }

  const seenObligations = new Set<string>();
  let computedTotal = 0;
  for (const item of input.items) {
    if (seenObligations.has(item.obligationId)) {
      throw new Error(
        `PAYMENT_BATCH_DUPLICATE_OBLIGATION: duplicate obligationId '${item.obligationId}' in batch`,
      );
    }
    seenObligations.add(item.obligationId);
    assertPositiveSafeInteger(item.grossAmountClp, 'grossAmountClp');
    assertNonNegativeSafeInteger(item.creditNoteDeductionClp, 'creditNoteDeductionClp');
    assertPositiveSafeInteger(item.netAmountClp, 'netAmountClp');
    computedTotal += item.netAmountClp;
  }

  const rowCount = input.items.length;
  if (input.rowCount !== undefined && input.rowCount !== rowCount) {
    throw new Error(
      `PAYMENT_BATCH_ROW_COUNT_MISMATCH: expected ${rowCount}, got ${input.rowCount}`,
    );
  }
  if (input.totalAmountClp !== undefined && input.totalAmountClp !== computedTotal) {
    throw new Error(
      `PAYMENT_BATCH_TOTAL_MISMATCH: expected ${computedTotal}, got ${input.totalAmountClp}`,
    );
  }

  const normalizedKey =
    input.idempotencyKey && input.idempotencyKey.trim().length > 0
      ? input.idempotencyKey.trim()
      : null;

  const tsRes = await client.query<{ ts: Date }>('SELECT clock_timestamp() AS ts');
  const recordedAt = tsRes.rows[0]!.ts;
  const recordedAtIso = recordedAt.toISOString();

  const batchId = input.id ?? crypto.randomUUID();

  await client.query(
    `INSERT INTO payment_batches
       (id, tenant_id, legal_entity_id, idempotency_key, bank_format, row_count, total_amount_clp, csv_sha256, exported_by_user_id, exported_by_email, recorded_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      batchId,
      scope.tenantId,
      scope.legalEntityId,
      normalizedKey,
      input.bankFormat,
      rowCount,
      String(computedTotal),
      input.csvSha256,
      input.exportedByUserId,
      input.exportedByEmail,
      recordedAt,
    ],
  );

  // Sort items deterministically by obligationId ascending so returned record matches
  // findPaymentBatchByIdempotencyKey ordering.
  const sortedItems = [...input.items]
    .sort((a, b) =>
      a.obligationId < b.obligationId ? -1 : a.obligationId > b.obligationId ? 1 : 0,
    )
    .map((item) => ({
      id: crypto.randomUUID(),
      ...item,
    }));

  await client.query(
    `INSERT INTO payment_batch_items
       (id, tenant_id, legal_entity_id, batch_id, obligation_id, decision_id, assessment_id, gross_amount_clp, credit_note_deduction_clp, net_amount_clp, recorded_at)
     SELECT
       u.id,
       $1::uuid,
       $2::uuid,
       $3::uuid,
       u.obligation_id,
       u.decision_id,
       u.assessment_id,
       u.gross_amount_clp,
       u.credit_note_deduction_clp,
       u.net_amount_clp,
       $4::timestamptz
     FROM unnest(
       $5::uuid[],
       $6::uuid[],
       $7::uuid[],
       $8::uuid[],
       $9::bigint[],
       $10::bigint[],
       $11::bigint[]
     ) AS u(
       id,
       obligation_id,
       decision_id,
       assessment_id,
       gross_amount_clp,
       credit_note_deduction_clp,
       net_amount_clp
     )`,
    [
      scope.tenantId,
      scope.legalEntityId,
      batchId,
      recordedAt,
      sortedItems.map((it) => it.id),
      sortedItems.map((it) => it.obligationId),
      sortedItems.map((it) => it.decisionId),
      sortedItems.map((it) => it.assessmentId),
      sortedItems.map((it) => String(it.grossAmountClp)),
      sortedItems.map((it) => String(it.creditNoteDeductionClp)),
      sortedItems.map((it) => String(it.netAmountClp)),
    ],
  );

  return {
    id: batchId,
    idempotencyKey: normalizedKey,
    bankFormat: input.bankFormat,
    rowCount,
    totalAmountClp: computedTotal,
    csvSha256: input.csvSha256,
    exportedByUserId: input.exportedByUserId,
    exportedByEmail: input.exportedByEmail,
    recordedAt: recordedAtIso,
    items: sortedItems.map((it) => ({
      id: it.id,
      obligationId: it.obligationId,
      decisionId: it.decisionId,
      assessmentId: it.assessmentId,
      grossAmountClp: it.grossAmountClp,
      creditNoteDeductionClp: it.creditNoteDeductionClp,
      netAmountClp: it.netAmountClp,
      recordedAt: recordedAtIso,
    })),
  };
}

/**
 * Lists recorded payment batches in the active tenant/legal-entity scope, newest first.
 * Default limit is 50 (clamped to 1..200).
 */
export async function listPaymentBatches(
  pool: pg.Pool,
  scope: TenantScope,
  options: { limit?: number } = {},
): Promise<PaymentBatchSummary[]> {
  const rawLimit = options.limit ?? 50;
  const limit = Number.isFinite(rawLimit)
    ? Math.min(Math.max(Math.trunc(rawLimit), 1), 200)
    : 50;

  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const res = await client.query<PaymentBatchRow>(
        `SELECT
            id,
            idempotency_key,
            bank_format,
            row_count,
            total_amount_clp,
            csv_sha256,
            exported_by_user_id,
            exported_by_email,
            recorded_at
           FROM payment_batches
          WHERE tenant_id = $1
            AND legal_entity_id = $2
          ORDER BY recorded_at DESC, id DESC
          LIMIT $3`,
        [scope.tenantId, scope.legalEntityId, limit],
      );
      return res.rows.map(mapBatchSummary);
    },
    { readOnly: true },
  );
}
