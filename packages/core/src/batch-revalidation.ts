import { z } from 'zod';
import { sha256HexPure } from './approval-binding.js';
import { normalizeCanonicalRutForComparison } from './scoped-permissions.js';
import { DocumentTypeSchema } from './types.js';
import { VERIFIED_BATCH_POLICY } from './verified-batch.js';

export const EXPORT_RECEIPT_DISCLAIMER_ES =
  'Comprobante de versión exportada por Cotejo. No constituye confirmación bancaria ni acredita pago ejecutado; la ejecución y confirmación ocurren en el banco.';

export const BatchRevisionIdSchema = z.string().regex(/^batch_[0-9a-f]{64}$/);
export type BatchRevisionId = z.infer<typeof BatchRevisionIdSchema>;

export const EntityRevisionIdSchema = z.string().regex(/^ent_[0-9a-f]{64}$/);
export type EntityRevisionId = z.infer<typeof EntityRevisionIdSchema>;

export const BatchLifecycleStatusSchema = z.enum([
  'exported',
  'superseded_post_export',
  'reconciliation_confirmed',
]);
export type BatchLifecycleStatus = z.infer<typeof BatchLifecycleStatusSchema>;

export const BatchProposalStatusSchema = z.enum(['proposed', 'approved', 'superseded']);
export type BatchProposalStatus = z.infer<typeof BatchProposalStatusSchema>;

export const PostExportReconciliationOutcomeSchema = z.enum([
  'not_submitted_to_bank',
  'recalled_at_bank',
  'settled_at_bank_confirmed',
]);
export type PostExportReconciliationOutcome = z.infer<
  typeof PostExportReconciliationOutcomeSchema
>;

export const BatchRevisionMemberSchema = z
  .object({
    obligationId: z.string().uuid(),
    documentType: DocumentTypeSchema,
    netPayableClp: z.number().int().safe().nonnegative(),
    cessionAssessmentId: z.string().uuid().nullable(),
    cessionCleanValidUntil: z.date().nullable(),
    latestDecisionId: z.string().uuid().nullable(),
    latestDecisionStatus: z.string().nullable(),
    readinessState: z.string().min(1),
  })
  .strict();
export type BatchRevisionMember = z.infer<typeof BatchRevisionMemberSchema>;

/**
 * Deterministic, entity-scoped batch revision identifier shared across Semáforo,
 * detail views, MCP `get_semaforo`, digest summaries, batch preview, and export.
 * Any change to entity identity, obligation set, net payable amounts, latest
 * assessments, expiry deadlines, or active decisions produces a new revision ID.
 */
export function computeBatchRevisionId(input: {
  tenantId: string;
  legalEntityId: string;
  entityRut: string | null;
  policyVersion?: number;
  bankFormat?: string;
  members: readonly BatchRevisionMember[];
}): BatchRevisionId {
  const sorted = [...input.members]
    .sort((a, b) => (a.obligationId < b.obligationId ? -1 : a.obligationId > b.obligationId ? 1 : 0))
    .map((m) => ({
      obligationId: m.obligationId,
      documentType: m.documentType,
      netPayableClp: m.netPayableClp,
      cessionAssessmentId: m.cessionAssessmentId,
      cessionCleanValidUntil: m.cessionCleanValidUntil?.toISOString() ?? null,
      latestDecisionId: m.latestDecisionId,
      latestDecisionStatus: m.latestDecisionStatus,
      readinessState: m.readinessState,
    }));

  const canonical = JSON.stringify({
    v: 1,
    tenantId: input.tenantId,
    legalEntityId: input.legalEntityId,
    entityRut: input.entityRut ? normalizeCanonicalRutForComparison(input.entityRut) : null,
    policyVersion: input.policyVersion ?? VERIFIED_BATCH_POLICY.version,
    bankFormat: input.bankFormat ?? 'cl_standard_csv_v1',
    members: sorted,
  });

  return `batch_${sha256HexPure(canonical)}`;
}

/**
 * Deterministic entity-wide review revision identifier covering all obligations
 * currently visible in the entity's Semáforo snapshot.
 */
export function computeEntityReviewRevisionId(input: {
  tenantId: string;
  legalEntityId: string;
  entityRut: string | null;
  members: readonly BatchRevisionMember[];
}): EntityRevisionId {
  const sorted = [...input.members]
    .sort((a, b) => (a.obligationId < b.obligationId ? -1 : a.obligationId > b.obligationId ? 1 : 0))
    .map((m) => ({
      obligationId: m.obligationId,
      documentType: m.documentType,
      netPayableClp: m.netPayableClp,
      cessionAssessmentId: m.cessionAssessmentId,
      cessionCleanValidUntil: m.cessionCleanValidUntil?.toISOString() ?? null,
      latestDecisionId: m.latestDecisionId,
      latestDecisionStatus: m.latestDecisionStatus,
      readinessState: m.readinessState,
    }));

  const canonical = JSON.stringify({
    v: 1,
    tenantId: input.tenantId,
    legalEntityId: input.legalEntityId,
    entityRut: input.entityRut ? normalizeCanonicalRutForComparison(input.entityRut) : null,
    policyVersion: VERIFIED_BATCH_POLICY.version,
    members: sorted,
  });

  return `ent_${sha256HexPure(canonical)}`;
}

export const ExportedBatchReceiptSchema = z
  .object({
    receiptId: z.string().uuid(),
    batchId: z.string().uuid(),
    batchRevisionId: BatchRevisionIdSchema,
    entityRut: z.string().min(1).nullable(),
    policyVersion: z.number().int().positive(),
    bankFormat: z.string().min(1),
    rowCount: z.number().int().positive(),
    totalAmountClp: z.number().int().positive(),
    csvSha256: z.string().regex(/^[0-9a-f]{64}$/),
    exportedAt: z.string().datetime(),
    exportedByActorRef: z.string().min(1),
    receiptKind: z.literal('export_file_generated'),
    isBankConfirmation: z.literal(false),
    bankConfirmationStatus: z.literal('not_confirmed_by_bank'),
    disclaimerEs: z.string().min(1),
    receiptSha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
export type ExportedBatchReceipt = z.infer<typeof ExportedBatchReceiptSchema>;

export function computeExportReceiptDigest(input: {
  batchId: string;
  batchRevisionId: string;
  entityRut: string | null;
  policyVersion: number;
  bankFormat: string;
  rowCount: number;
  totalAmountClp: number;
  csvSha256: string;
  exportedAtIso: string;
  exportedByActorRef: string;
}): string {
  const canonical = JSON.stringify({
    v: 1,
    receiptKind: 'export_file_generated',
    isBankConfirmation: false,
    bankConfirmationStatus: 'not_confirmed_by_bank',
    batchId: input.batchId,
    batchRevisionId: input.batchRevisionId,
    entityRut: input.entityRut ? normalizeCanonicalRutForComparison(input.entityRut) : null,
    policyVersion: input.policyVersion,
    bankFormat: input.bankFormat,
    rowCount: input.rowCount,
    totalAmountClp: input.totalAmountClp,
    csvSha256: input.csvSha256,
    exportedAt: input.exportedAtIso,
    exportedByActorRef: input.exportedByActorRef,
  });
  return sha256HexPure(canonical);
}

/**
 * Privacy-safe post-export alert payload (strictly positive-listed):
 * Contains ZERO RUTs, ZERO folios, ZERO amounts, ZERO supplier names, ZERO bank account
 * numbers, and ZERO email addresses. Explicitly communicates that Cotejo cannot recall
 * an already-exported file from the bank and that reconciliation is required.
 */
export const PostExportAlertPayloadSchema = z
  .object({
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
    messageEs: z.string().min(1).max(300),
    recordedAt: z.string().datetime(),
  })
  .strict();
export type PostExportAlertPayload = z.infer<typeof PostExportAlertPayloadSchema>;

export function buildPostExportAlertPayload(input: {
  batchId: string;
  affectedObligationCount: number;
  recordedAt: Date;
}): PostExportAlertPayload {
  const recordedAtIso = input.recordedAt.toISOString();
  const batchRef = `batch_${sha256HexPure(`batch-ref:${input.batchId}`).slice(0, 16)}`;
  const correlationId = `alrt_${sha256HexPure(`alert:${input.batchId}:${input.affectedObligationCount}:${recordedAtIso}`).slice(0, 24)}`;
  const plural = input.affectedObligationCount === 1 ? 'documento' : 'documentos';

  return PostExportAlertPayloadSchema.parse({
    schemaVersion: 1,
    channel: 'external_alerts',
    correlationId,
    alertKind: 'POST_EXPORT_CESSION_DETECTED',
    severity: 'critical',
    batchRef,
    affectedObligationCount: input.affectedObligationCount,
    cannotRecallFromBank: true,
    reconciliationRequired: true,
    recommendedAction: 'VERIFY_BANK_EXECUTION_AND_RECONCILE',
    messageEs: `Se detectó una cesión posterior a la exportación (${input.affectedObligationCount} ${plural}). Cotejo no puede retirar el archivo del banco: la nómina quedó superada y exige conciliación antes de continuar.`,
    recordedAt: recordedAtIso,
  });
}

export interface ReplacementBatchProposalPlan {
  previousBatchRevisionId: BatchRevisionId;
  proposedBatchRevisionId: BatchRevisionId;
  requestedObligationIds: string[];
  proposedObligationIds: string[];
  excludedObligationIds: string[];
  rowCount: number;
  totalAmountClp: number;
  requiresNewApproval: true;
  status: 'pending_human_review';
  reasonSummaryEs: string;
}

/**
 * Pure planner that builds a distinct replacement batch revision proposal when one or more
 * obligations in a requested batch fail revalidation. Never authorizes auto-export: the
 * replacement revision ALWAYS requires explicit new human review & approval.
 */
export function buildReplacementBatchProposal(input: {
  tenantId: string;
  legalEntityId: string;
  entityRut: string | null;
  bankFormat: string;
  previousBatchRevisionId: BatchRevisionId;
  requestedMembers: readonly BatchRevisionMember[];
  blockedObligationIds: ReadonlySet<string>;
}): ReplacementBatchProposalPlan | null {
  const requestedObligationIds = [...input.requestedMembers].map((m) => m.obligationId).sort();
  const excludedObligationIds = requestedObligationIds.filter((id) =>
    input.blockedObligationIds.has(id),
  );
  const validMembers = input.requestedMembers.filter(
    (m) => !input.blockedObligationIds.has(m.obligationId),
  );

  if (excludedObligationIds.length === 0 || validMembers.length === 0) {
    return null;
  }

  const proposedObligationIds = validMembers.map((m) => m.obligationId).sort();
  const totalAmountClp = validMembers.reduce((sum, m) => sum + m.netPayableClp, 0);
  const proposedBatchRevisionId = computeBatchRevisionId({
    tenantId: input.tenantId,
    legalEntityId: input.legalEntityId,
    entityRut: input.entityRut,
    bankFormat: input.bankFormat,
    members: validMembers,
  });

  const formattedTotal = totalAmountClp.toLocaleString('es-CL');
  return {
    previousBatchRevisionId: input.previousBatchRevisionId,
    proposedBatchRevisionId,
    requestedObligationIds,
    proposedObligationIds,
    excludedObligationIds,
    rowCount: validMembers.length,
    totalAmountClp,
    requiresNewApproval: true,
    status: 'pending_human_review',
    reasonSummaryEs: `La versión anterior (${requestedObligationIds.length} documentos) quedó bloqueada sin generar archivo. Se propone una nueva versión de ${validMembers.length} documentos por $${formattedTotal} que requiere nueva aprobación humana.`,
  };
}
