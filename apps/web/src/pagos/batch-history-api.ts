import { z } from 'zod';
import { ApiError, getActiveEntityGuardHeaders, parseApiError } from '../api';

/**
 * Dedicated client & strict runtime schemas for Payment Batch History and Post-Export
 * Reconciliation (Issue #75). Kept independent from BatchReview's revision client.
 */

export const HistoryBatchRevisionIdSchema = z.string().regex(/^batch_[0-9a-f]{64}$/);
export type HistoryBatchRevisionId = z.infer<typeof HistoryBatchRevisionIdSchema>;

export const BatchLifecycleStatusSchema = z.enum([
  'exported',
  'superseded_post_export',
  'reconciliation_confirmed',
]);
export type BatchLifecycleStatus = z.infer<typeof BatchLifecycleStatusSchema>;

export const PostExportReconciliationOutcomeSchema = z.enum([
  'not_submitted_to_bank',
  'recalled_at_bank',
  'settled_at_bank_confirmed',
]);
export type PostExportReconciliationOutcome = z.infer<
  typeof PostExportReconciliationOutcomeSchema
>;

export const ExportedBatchReceiptSchema = z.object({
  receiptId: z.string().uuid(),
  batchId: z.string().uuid(),
  batchRevisionId: HistoryBatchRevisionIdSchema,
  entityRut: z.string().min(1).nullable(),
  policyVersion: z.number().int().positive(),
  bankFormat: z.string().min(1),
  rowCount: z.number().int().positive(),
  totalAmountClp: z.number().int().nonnegative(),
  csvSha256: z.string().regex(/^[0-9a-f]{64}$/i),
  exportedAt: z.string().datetime({ offset: true }),
  exportedByActorRef: z.string().min(1),
  receiptKind: z.literal('export_file_generated'),
  isBankConfirmation: z.literal(false),
  bankConfirmationStatus: z.literal('not_confirmed_by_bank'),
  disclaimerEs: z.string().min(1),
  receiptSha256: z.string().regex(/^[0-9a-f]{64}$/i),
});
export type ExportedBatchReceipt = z.infer<typeof ExportedBatchReceiptSchema>;

export const BatchLifecycleEventSchema = z.object({
  id: z.string().uuid(),
  eventSeq: z.number().int().positive(),
  eventType: BatchLifecycleStatusSchema,
  reasonCode: z.string().min(1),
  affectedObligationIds: z.array(z.string().uuid()),
  causedByAssessmentId: z.string().uuid().nullable(),
  reconciliationRequired: z.boolean(),
  reconciliationOutcome: PostExportReconciliationOutcomeSchema.nullable(),
  cannotRecallFromBank: z.boolean(),
  actorId: z.string().min(1),
  recordedAt: z.string().datetime({ offset: true }),
});
export type BatchLifecycleEvent = z.infer<typeof BatchLifecycleEventSchema>;

export const PostExportAlertPayloadSchema = z.object({
  schemaVersion: z.literal(1),
  channel: z.literal('external_alerts'),
  correlationId: z.string().regex(/^alrt_[0-9a-f]{16,64}$/),
  alertKind: z.literal('POST_EXPORT_CESSION_DETECTED'),
  severity: z.enum(['critical', 'warning']),
  batchRef: z.string().regex(/^batch_[0-9a-f]{16}$/),
  affectedObligationCount: z.number().int().positive(),
  cannotRecallFromBank: z.literal(true),
  reconciliationRequired: z.literal(true),
  recommendedAction: z.literal('VERIFY_BANK_EXECUTION_AND_RECONCILE'),
  messageEs: z.string().min(1),
  recordedAt: z.string().datetime({ offset: true }),
});
export type PostExportAlertPayload = z.infer<typeof PostExportAlertPayloadSchema>;

export const BatchAlertRecordSchema = z.object({
  id: z.string().uuid(),
  batchId: z.string().uuid(),
  correlationId: z.string().min(1),
  recipientActorRef: z.string().min(1),
  alertKind: z.literal('POST_EXPORT_CESSION_DETECTED'),
  severity: z.enum(['critical', 'warning']),
  affectedObligationCount: z.number().int().positive(),
  cannotRecallFromBank: z.literal(true),
  reconciliationRequired: z.literal(true),
  payload: PostExportAlertPayloadSchema,
  recordedAt: z.string().datetime({ offset: true }),
});
export type BatchAlertRecord = z.infer<typeof BatchAlertRecordSchema>;

export const BatchHistoryAlertsListSchema = z.object({
  count: z.number().int().nonnegative(),
  alerts: z.array(BatchAlertRecordSchema),
});
export type BatchHistoryAlertsList = z.infer<typeof BatchHistoryAlertsListSchema>;

export const BatchHistorySummarySchema = z.object({
  id: z.string().uuid(),
  rowCount: z.number().int().nonnegative(),
  totalAmountClp: z.number().int().nonnegative(),
  csvSha256: z.string().min(1),
  bankFormat: z.string().min(1).optional(),
  exportedByEmail: z.string().min(1),
  recordedAt: z.string().datetime({ offset: true }),
});
export type BatchHistorySummary = z.infer<typeof BatchHistorySummarySchema>;

export const BatchHistoryListSchema = z.object({
  count: z.number().int().nonnegative().optional(),
  batches: z.array(BatchHistorySummarySchema),
});
export type BatchHistoryList = z.infer<typeof BatchHistoryListSchema>;

export const BatchHistoryItemSchema = z.object({
  obligationId: z.string().uuid(),
  folio: z.string().min(1),
  issuerRut: z.string().min(1),
  issuerName: z.string().nullable(),
  netAmountClp: z.number().int().nonnegative(),
});
export type BatchHistoryItem = z.infer<typeof BatchHistoryItemSchema>;

export const BatchLifecycleEnvelopeSchema = z.object({
  receipt: ExportedBatchReceiptSchema.nullable(),
  lifecycleStatus: BatchLifecycleStatusSchema,
  reconciliationRequired: z.boolean(),
  cannotRecallFromBank: z.boolean(),
  lifecycleEvents: z.array(BatchLifecycleEventSchema),
  alerts: z.array(BatchAlertRecordSchema),
});
export type BatchLifecycleEnvelope = z.infer<typeof BatchLifecycleEnvelopeSchema>;

export const BatchHistoryDetailSchema = BatchHistorySummarySchema.extend({
  items: z.array(BatchHistoryItemSchema),
  receipt: ExportedBatchReceiptSchema.nullable(),
  lifecycleStatus: BatchLifecycleStatusSchema,
  reconciliationRequired: z.boolean(),
  cannotRecallFromBank: z.boolean(),
  lifecycleEvents: z.array(BatchLifecycleEventSchema),
  alerts: z.array(BatchAlertRecordSchema),
}).superRefine((val, ctx) => {
  if (val.lifecycleStatus === 'superseded_post_export' && !val.reconciliationRequired) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['reconciliationRequired'],
      message: 'superseded_post_export batch must require reconciliation',
    });
  }
  if (val.lifecycleStatus === 'reconciliation_confirmed' && val.reconciliationRequired) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['reconciliationRequired'],
      message: 'reconciliation_confirmed batch cannot still require reconciliation',
    });
  }
  if (val.receipt !== null && val.receipt.batchId !== val.id) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['receipt', 'batchId'],
      message: 'receipt.batchId must match batch.id',
    });
  }
});
export type BatchHistoryDetail = z.infer<typeof BatchHistoryDetailSchema>;

export const BatchReconcileResponseSchema = BatchLifecycleEnvelopeSchema.extend({
  batchId: z.string().uuid(),
});
export type BatchReconcileResponse = z.infer<typeof BatchReconcileResponseSchema>;

export const SupersededCsvConflictSchema = z.object({
  error: z.literal('PAYMENT_BATCH_BLOCKED'),
  reason: z.literal('PAYMENT_BATCH_SUPERSEDED_RECONCILIATION_REQUIRED'),
  cannotRecallFromBank: z.literal(true),
  reconciliationRequired: z.literal(true),
  lifecycleStatus: BatchLifecycleStatusSchema,
  alerts: z.array(BatchAlertRecordSchema).optional(),
});

export const BlockedCsvConflictSchema = z.object({
  error: z.literal('PAYMENT_BATCH_BLOCKED'),
  blockedItems: z
    .array(
      z.object({
        obligationId: z.string().min(1),
        folio: z.string().min(1),
        reason: z.string().min(1),
      }),
    )
    .min(1),
});

export type HistoryCsvDownloadOutcome =
  | {
      readonly ok: true;
      readonly csv: string;
      readonly filename: string;
      readonly batchRevisionId: HistoryBatchRevisionId | null;
      readonly receiptKind: 'export_file_generated';
      readonly bankConfirmation: 'not_confirmed_by_bank';
    }
  | {
      readonly ok: false;
      readonly kind: 'superseded_reconciliation_required';
      readonly lifecycleStatus: BatchLifecycleStatus;
    }
  | {
      readonly ok: false;
      readonly kind: 'blocked';
      readonly blockedItems: readonly { obligationId: string; folio: string; reason: string }[];
    }
  | {
      readonly ok: false;
      readonly kind: 'hash_mismatch';
    };

export type ReconcileBatchOutcome =
  | {
      readonly kind: 'confirmed';
      readonly updated: BatchReconcileResponse;
    }
  | {
      readonly kind: 'idempotent_already_confirmed';
      readonly detail: BatchHistoryDetail;
    }
  | {
      readonly kind: 'stale_state_refetched';
      readonly detail: BatchHistoryDetail;
      readonly existingOutcome: PostExportReconciliationOutcome | null;
    };

async function getValidatedJson<S extends z.ZodTypeAny>(
  path: string,
  schema: S,
): Promise<z.infer<S>> {
  const res = await fetch(path, {
    credentials: 'include',
    headers: getActiveEntityGuardHeaders(),
  });
  if (!res.ok) throw await parseApiError(res, 'Batch history request failed');
  const raw: unknown = await res.json().catch(() => null);
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new ApiError({
      status: res.status,
      code: 'MALFORMED_HISTORY_RESPONSE',
      message: `MALFORMED_HISTORY_RESPONSE: ${parsed.error.issues[0]?.message ?? 'invalid payload'}`,
    });
  }
  return parsed.data;
}

export function fetchBatchHistoryList(limit = 50): Promise<BatchHistoryList> {
  const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 200);
  return getValidatedJson(`/api/payment-batches?limit=${safeLimit}`, BatchHistoryListSchema);
}

export function fetchBatchHistoryDetail(batchId: string): Promise<BatchHistoryDetail> {
  const validId = z.string().uuid().parse(batchId);
  return getValidatedJson(
    `/api/payment-batches/${encodeURIComponent(validId)}`,
    BatchHistoryDetailSchema,
  );
}

export function fetchBatchHistoryAlerts(limit = 50): Promise<BatchHistoryAlertsList> {
  const safeLimit = Math.min(Math.max(Math.trunc(limit), 1), 200);
  return getValidatedJson(
    `/api/payment-batches/alerts?limit=${safeLimit}`,
    BatchHistoryAlertsListSchema,
  );
}

function latestReconciliationOutcome(
  events: readonly BatchLifecycleEvent[],
): PostExportReconciliationOutcome | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (ev?.eventType === 'reconciliation_confirmed' && ev.reconciliationOutcome) {
      return ev.reconciliationOutcome;
    }
  }
  return null;
}

/**
 * Submits human reconciliation outcome to `POST /api/payment-batches/:id/reconcile`.
 * If a retry receives `409 BATCH_RECONCILIATION_NOT_REQUIRED`, re-fetches the authoritative
 * batch detail to distinguish an idempotent retry (same outcome already persisted) from a
 * stale form where another actor recorded a different state.
 */
export async function reconcileSupersededBatch(input: {
  readonly batchId: string;
  readonly outcome: PostExportReconciliationOutcome;
  readonly rationale: string;
}): Promise<ReconcileBatchOutcome> {
  const batchId = z.string().uuid().parse(input.batchId);
  const outcome = PostExportReconciliationOutcomeSchema.parse(input.outcome);
  const rationale = z.string().trim().min(3).max(1000).parse(input.rationale);

  const res = await fetch(`/api/payment-batches/${encodeURIComponent(batchId)}/reconcile`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json', ...getActiveEntityGuardHeaders() },
    body: JSON.stringify({ outcome, rationale }),
  });

  if (res.status === 409) {
    const err = await parseApiError(res, 'Batch reconciliation conflict');
    if (err.code === 'BATCH_RECONCILIATION_NOT_REQUIRED') {
      const fresh = await fetchBatchHistoryDetail(batchId);
      const recordedOutcome = latestReconciliationOutcome(fresh.lifecycleEvents);
      if (fresh.lifecycleStatus === 'reconciliation_confirmed' && recordedOutcome === outcome) {
        return { kind: 'idempotent_already_confirmed', detail: fresh };
      }
      return {
        kind: 'stale_state_refetched',
        detail: fresh,
        existingOutcome: recordedOutcome,
      };
    }
    throw err;
  }

  if (!res.ok) {
    throw await parseApiError(res, 'Batch reconciliation failed');
  }

  const raw: unknown = await res.json().catch(() => null);
  const parsed = BatchReconcileResponseSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ApiError({
      status: res.status,
      code: 'MALFORMED_HISTORY_RESPONSE',
      message: 'MALFORMED_HISTORY_RESPONSE: invalid reconciliation response payload',
    });
  }
  return { kind: 'confirmed', updated: parsed.data };
}

function parseSafeHistoryFilename(
  contentDisposition: string | null,
  fallbackDateIso: string,
): string {
  if (contentDisposition) {
    const match = /filename="(cotejo-nomina-[a-zA-Z0-9_-]+\.csv)"/.exec(contentDisposition);
    if (match?.[1]) return match[1];
  }
  return `cotejo-nomina-${fallbackDateIso.slice(0, 10)}.csv`;
}

/**
 * Downloads CSV ONLY for non-superseded batches verified by the server.
 * Fails closed on 409 superseded/blocked responses, empty payloads, or forged bank-confirmation headers.
 */
export async function downloadHistoryBatchCsv(
  batchId: string,
  recordedAtIso: string,
): Promise<HistoryCsvDownloadOutcome> {
  const validId = z.string().uuid().parse(batchId);
  const res = await fetch(`/api/payment-batches/${encodeURIComponent(validId)}/csv`, {
    credentials: 'include',
    headers: getActiveEntityGuardHeaders(),
  });

  if (res.status === 409) {
    const raw: unknown = await res.clone().json().catch(() => null);
    const superseded = SupersededCsvConflictSchema.safeParse(raw);
    if (superseded.success) {
      return {
        ok: false,
        kind: 'superseded_reconciliation_required',
        lifecycleStatus: superseded.data.lifecycleStatus,
      };
    }
    const blocked = BlockedCsvConflictSchema.safeParse(raw);
    if (blocked.success) {
      return {
        ok: false,
        kind: 'blocked',
        blockedItems: blocked.data.blockedItems,
      };
    }
    if (
      typeof raw === 'object' &&
      raw !== null &&
      'error' in raw &&
      (raw as { error?: unknown }).error === 'PAYMENT_BATCH_HASH_MISMATCH'
    ) {
      return { ok: false, kind: 'hash_mismatch' };
    }
    throw await parseApiError(res, 'Download blocked');
  }

  if (!res.ok) {
    throw await parseApiError(res, 'Download failed');
  }

  const contentType = res.headers.get('content-type');
  if (contentType && !contentType.toLowerCase().includes('text/csv')) {
    throw new ApiError({
      status: res.status,
      code: 'MALFORMED_HISTORY_RESPONSE',
      message: 'MALFORMED_HISTORY_RESPONSE: unexpected content-type for CSV download',
    });
  }

  const csv = await res.text();
  if (csv.trim().length === 0) {
    throw new ApiError({
      status: res.status,
      code: 'MALFORMED_HISTORY_RESPONSE',
      message: 'MALFORMED_HISTORY_RESPONSE: empty CSV payload',
    });
  }

  const receiptKind = res.headers.get('x-cotejo-receipt-kind');
  if (receiptKind !== null && receiptKind !== 'export_file_generated') {
    throw new ApiError({
      status: res.status,
      code: 'MALFORMED_HISTORY_RESPONSE',
      message: 'MALFORMED_HISTORY_RESPONSE: invalid receipt kind header',
    });
  }

  const bankConfirmation = res.headers.get('x-cotejo-bank-confirmation');
  if (bankConfirmation !== null && bankConfirmation !== 'not_confirmed_by_bank') {
    throw new ApiError({
      status: res.status,
      code: 'MALFORMED_HISTORY_RESPONSE',
      message: 'MALFORMED_HISTORY_RESPONSE: invalid bank confirmation header',
    });
  }

  const rawRevisionId = res.headers.get('x-cotejo-batch-revision-id');
  let batchRevisionId: HistoryBatchRevisionId | null = null;
  if (rawRevisionId !== null) {
    const revParsed = HistoryBatchRevisionIdSchema.safeParse(rawRevisionId);
    if (!revParsed.success) {
      throw new ApiError({
        status: res.status,
        code: 'MALFORMED_HISTORY_RESPONSE',
        message: 'MALFORMED_HISTORY_RESPONSE: invalid batch revision header',
      });
    }
    batchRevisionId = revParsed.data;
  }

  return {
    ok: true,
    csv,
    filename: parseSafeHistoryFilename(res.headers.get('content-disposition'), recordedAtIso),
    batchRevisionId,
    receiptKind: 'export_file_generated',
    bankConfirmation: 'not_confirmed_by_bank',
  };
}
