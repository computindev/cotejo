import { z } from 'zod';
import type { DocumentType, SourceCoverageStatus } from '../types.js';

export const NON_PAYABLE_TYPES: ReadonlySet<DocumentType> = new Set(['dte_61']);

export const BatchReconciliationStatusSchema = z.enum([
  'paid',
  'partially_paid',
  'confirmed_rejected',
  'unknown',
  'missing_evidence',
]);
export type BatchReconciliationStatus = z.infer<typeof BatchReconciliationStatusSchema>;

export const BankMovementKindSchema = z.enum([
  'payment_outflow',
  'grouped_payment_outflow',
  'refund_or_return_inflow',
  'credit_inflow',
  'bank_rejection_notice',
]);
export type BankMovementKind = z.infer<typeof BankMovementKindSchema>;

export const ReconciliationAllocationKindSchema = z.enum([
  'payment_match',
  'grouped_payment_split',
  'refund_return',
  'confirmed_rejection',
  'ambiguous_hold',
  'human_resolution',
]);
export type ReconciliationAllocationKind = z.infer<typeof ReconciliationAllocationKindSchema>;

export const ReconciliationMatchRuleSchema = z.enum([
  'unique_folio_and_rut',
  'unique_batch_grouped_payment',
  'unique_supplier_grouped_payment',
  'unique_exact_net_amount_and_rut',
  'unique_refund_return_match',
  'unique_confirmed_rejection',
  'human_assigned',
  'human_bank_payment_review',
  'ambiguous_hold',
  'unmatched_outflow',
]);
export type ReconciliationMatchRule = z.infer<typeof ReconciliationMatchRuleSchema>;

export const ReconciliationAmbiguityReasonSchema = z.enum([
  'MULTIPLE_OBLIGATIONS_MATCH_FOLIO_AND_RUT',
  'EXPLICIT_FOLIO_NOT_FOUND',
  'MULTIPLE_OBLIGATIONS_MATCH_AMOUNT_AND_RUT',
  'MULTIPLE_BATCHES_MATCH_GROUPED_AMOUNT',
  'MULTIPLE_SUPPLIER_SUBSETS_MATCH_GROUPED_AMOUNT',
  'PARTIAL_PAYMENT_WITHOUT_UNIQUE_OBLIGATION',
  'MULTIPLE_OUTFLOWS_MATCH_REFUND',
  'UNATTRIBUTED_OUTFLOW_CANDIDATE_BATCH',
]);
export type ReconciliationAmbiguityReason = z.infer<typeof ReconciliationAmbiguityReasonSchema>;

export const ReconciliationResolutionTypeSchema = z.enum([
  'assign_obligations',
  'assign_refund',
  'confirm_rejection',
  'mark_non_payable_expense',
  'assign_supplier_unidentified',
  'assign_advance',
]);
export type ReconciliationResolutionType = z.infer<typeof ReconciliationResolutionTypeSchema>;

export interface StatementScopeSnapshot {
  id: string;
  accountKey: string;
  currency: string;
  status: SourceCoverageStatus;
  windowStart: Date | null;
  windowEnd: Date | null;
  effectiveAt: Date;
  validUntil: Date;
  recordedAt: Date;
}

export interface StatementMovementRecord {
  id: string;
  sourceSnapshotId: string;
  accountKey: string;
  currency: string;
  fitId: string;
  dedupKey: string;
  direction: 'outflow' | 'inflow';
  movementKind: BankMovementKind;
  amountClp: number;
  postedAt: Date;
  counterpartyRut: string | null;
  counterpartyName: string;
  description: string;
  referenceFolio: string | null;
  recordedAt: Date;
}

export interface ExportedBatchForReconciliation {
  batchId: string;
  totalAmountClp: number;
  recordedAt: Date;
  currency: string;
  items: Array<{
    obligationId: string;
    netAmountClp: number;
  }>;
}

export interface PersistedAllocationRecord {
  id: string;
  movementId: string | null;
  obligationId: string | null;
  batchId: string | null;
  allocationKind: ReconciliationAllocationKind;
  matchRule: ReconciliationMatchRule;
  allocatedAmountClp: number;
  candidateObligationIds: string[];
  ambiguityReason: string | null;
  resolutionType: ReconciliationResolutionType | null;
  causeCode: string;
  rationale: string | null;
  actorId: string;
  supersedesAllocationId: string | null;
  reviewSeq?: number | null;
  recordedAt: Date;
}

export interface ProposedStatementAllocation {
  movementId: string;
  obligationId: string | null;
  batchId: string | null;
  allocationKind: ReconciliationAllocationKind;
  matchRule: ReconciliationMatchRule;
  allocatedAmountClp: number;
  candidateObligationIds: string[];
  ambiguityReason: ReconciliationAmbiguityReason | null;
  causeCode: string;
  /** When refreshing an existing unresolved `ambiguous_hold` with newly arrived eligible invoices. */
  supersedesAllocationId?: string | null;
}

export interface ObligationReconciliationDossier {
  obligationId: string;
  issuerRut: string;
  folio: string;
  documentType: DocumentType;
  currency: string;
  grossAmountClp: number;
  creditNotesTotalClp: number;
  netPayableClp: number;
  grossPaidClp: number;
  refundedClp: number;
  netPaidClp: number;
  remainingBalanceClp: number;
  status: BatchReconciliationStatus;
  reasonCode: string;
  /** False while paid, partially_paid, unknown, ambiguous, or missing_evidence. */
  mayRepeatPayment: boolean;
  /** Always 0: reconciliation NEVER instructs payments. */
  paymentInstructionsEmitted: 0;
  exportedBatchIds: string[];
  linkedPaymentMovementIds: string[];
  linkedRefundMovementIds: string[];
  confirmedRejectionMovementIds: string[];
  unresolvedAmbiguityIds: string[];
  allocationHistory: PersistedAllocationRecord[];
}

export interface AccountCurrencyControlTotals {
  accountKey: string;
  currency: string;
  windowStart: string | null;
  windowEnd: string | null;
  statementStatus: SourceCoverageStatus | 'missing';
  snapshotCount: number;
  latestSnapshotId: string | null;
  exportedBatchesTotalClp: number;
  /**
   * Exported batch amount in this currency not yet attributable to any specific account when
   * multiple accounts share the same currency (exposed separately so each account's
   * `differenceExportedVsNetObservedClp` never compares entity-wide exports against one account).
   */
  unassignedExportedBatchesTotalClp: number;
  statementOutflowsTotalClp: number;
  statementRefundsInflowsTotalClp: number;
  netStatementOutflowsTotalClp: number;
  allocatedPaymentsClp: number;
  allocatedRefundsClp: number;
  netAllocatedClp: number;
  unallocatedOutflowsClp: number;
  differenceExportedVsNetObservedClp: number;
  pendingBalanceClp: number;
  unresolvedAmbiguityCount: number;
  countsByStatus: Record<BatchReconciliationStatus, number>;
  paymentInstructionsEmitted: 0;
}
