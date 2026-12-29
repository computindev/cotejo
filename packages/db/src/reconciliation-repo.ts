import crypto from 'node:crypto';
import type pg from 'pg';
import {
  computeEffectiveAllocationTotals,
  evaluateReconciliationControl,
  matchBankTransactionsToObligations,
  type AmbiguousMatchReason,
  type BankTransactionInput,
  type BankTransactionMatchStrategy,
  type CessionEvidence,
  type ControlResult,
  type CreditNoteAdjustment,
  type DocumentType,
  type Obligation,
  type PriorDecision,
  type ReconciliationAllocationKind,
  type ReconciliationAssessment,
  type ReconciliationResolutionType,
  type SourceCoverageStatus,
  type SourceSnapshot,
} from '@cotejo/core';
import { withTenantTx, type TenantScope } from './client.js';
import { invalidateActiveApprovalBindingsInTx } from './approval-binding-repo.js';
import { RECORDED_BY_MAX_LENGTH, normalizeOptionalText } from './provenance.js';

function normalizeRecordedBy(raw: string | null | undefined): string | null {
  return normalizeOptionalText(raw, RECORDED_BY_MAX_LENGTH);
}

export const BANK_RECONCILIATION_CONTROL_KEY = 'cl.bank.reconciliation' as const;

export interface BankTxEvidencePayload {
  txId: string;
  fitId: string;
  rawHash?: string;
  direction: 'outflow' | 'inflow';
  amountClp: number;
  postedAt: string;
  counterpartyRut: string | null;
  counterpartyName: string;
  description: string;
  referenceFolio: string | null;
  matchStrategy: BankTransactionMatchStrategy;
  reversed?: boolean;
  /**
   * M10: 0-based occurrence of `rawHash` within its source statement. Together with
   * `rawHash` it forms the cross-statement dedup key for synthetic (row-index) FITIDs.
   */
  occurrenceIndex?: number;
  /** Optional bank account scope when mirrored from multi-account batch reconciliation. */
  accountKey?: string;
  ruts?: Array<{ rut: string; source: string }>;
  folios?: string[];
  invoiceFolios?: string[];
}

export interface IngestBankTransactionRecord
  extends Omit<BankTransactionInput, 'sourceSnapshotId' | 'recordedAt'> {
  sourceSnapshotId?: string | undefined;
  recordedAt?: Date | undefined;
  rawHash?: string | undefined;
}

export interface IngestBankStatementInput {
  transactions: readonly IngestBankTransactionRecord[];
  status: SourceCoverageStatus;
  validUntil: Date;
  payloadSha256: string;
  effectiveAt: Date;
  windowStart?: Date | null;
  windowEnd?: Date | null;
  accountKey?: string | null;
  /** M10: optional provenance persisted to `source_snapshots.recorded_by`. */
  recordedBy?: string | null;
}

export interface PersistedReconciliationAssessment {
  id: string;
  obligationId: string;
  folio: string;
  assessment: ReconciliationAssessment;
  recordedAt: Date;
}

export interface UnmatchedBankTransactionSummary {
  /** Unified `bank_statement_movements.id` UUID (matches `BankPaymentSummary.id`). */
  id: string;
  txId: string;
  transactionId: string;
  amountClp: number;
  postedAt: Date;
  counterpartyRut: string | null;
  description: string;
  direction: 'outflow' | 'inflow';
}

export interface AmbiguousBankTransactionSummary {
  txId: string;
  transactionId: string;
  candidateObligationIds: string[];
  reason: AmbiguousMatchReason;
  amountClp: number;
  postedAt: Date;
  counterpartyRut: string | null;
  description: string;
}

export interface IngestBankStatementResult {
  snapshotId: string;
  status: SourceCoverageStatus;
  validUntil: Date;
  recordedAt: Date;
  totalTransactions: number;
  matchedCount: number;
  insertedEvidenceCount: number;
  deduplicatedEvidenceCount: number;
  unmatchedTransactions: UnmatchedBankTransactionSummary[];
  ambiguousTransactions: AmbiguousBankTransactionSummary[];
  assessments: PersistedReconciliationAssessment[];
}

export interface LinkCreditNoteInput {
  creditNoteObligationId: string;
  targetObligationId: string;
}

export interface LinkCreditNoteResult {
  linkId: string;
  alreadyLinked: boolean;
  targetObligationId: string;
  creditNoteObligationId: string;
  assessment: PersistedReconciliationAssessment;
}

export interface LatestBankSnapshotSummary {
  id: string;
  status: SourceCoverageStatus;
  effectiveAt: Date;
  validUntil: Date;
  recordedAt: Date;
}

export interface ReconciliationLinkedCreditNote {
  obligationId: string;
  folio: string;
  amountClp: number;
}

export interface ReconciliationMatchedPayment {
  evidenceId: string;
  txId: string;
  amountClp: number;
  bookedAt: Date;
  counterpartyRut: string | null;
  reference: string;
  isDuplicateFlag?: boolean;
}

export interface ReconciliationLatestAssessment {
  id: string;
  result: ControlResult;
  reasonCode: string;
  summary: string;
  cleanValidUntil: Date | null;
  recordedAt: Date;
}

export interface ReconciliationItem {
  obligationId: string;
  issuerRut: string;
  folio: string;
  documentType: DocumentType;
  amountClp: number;
  issuedAt: Date;
  creditNotesTotalClp: number;
  netPayableClp: number;
  linkedCreditNotes: ReconciliationLinkedCreditNote[];
  matchedPayments: ReconciliationMatchedPayment[];
  latestAssessment: ReconciliationLatestAssessment | null;
}

export interface ReconciliationStatusList {
  latestBankSnapshot: LatestBankSnapshotSummary | null;
  items: ReconciliationItem[];
}

export interface ObligationReconciliationDetail {
  latestBankSnapshot: LatestBankSnapshotSummary | null;
  item: ReconciliationItem;
}

interface ObligationRow {
  id: string;
  issuer_rut: string;
  folio: string;
  document_type: DocumentType;
  amount_clp: string;
  issued_at: Date;
  effective_at: Date;
  recorded_at: Date;
}

interface CreditNoteLinkRow {
  link_id: string;
  from_obligation_id: string;
  to_obligation_id: string;
  link_recorded_at: Date;
  cn_folio: string;
  cn_issuer_rut: string;
  cn_amount_clp: string;
  cn_issued_at: Date;
  cn_effective_at: Date;
  cn_recorded_at: Date;
}

interface BankTxEvidenceRow {
  id: string;
  obligation_id: string;
  source_snapshot_id: string;
  payload: BankTxEvidencePayload;
  effective_at: Date;
  recorded_at: Date;
}

interface CessionEvidenceRow {
  id: string;
  obligation_id: string;
  source_snapshot_id: string;
  payload: { cessionaireRut: string; cessionaireName: string };
  effective_at: Date;
  recorded_at: Date;
}

interface SnapshotRow {
  id: string;
  source: SourceSnapshot['source'];
  status: SourceSnapshot['status'];
  effective_at: Date;
  recorded_at: Date;
  valid_until: Date;
}

/**
 * Control #2 exceptions representing an active payment conflict that MUST
 * supersede prior `approve_for_payment` decisions (`superseded_by_recheck`).
 * Note: `PAYMENT_NOT_FOUND_IN_STATEMENT` is intentionally excluded because an
 * approved-but-not-yet-paid invoice has not hit the bank statement yet.
 */
const SUPERSEDING_RECONCILIATION_REASON_CODES: ReadonlySet<string> = new Set([
  'DUPLICATE_PAYMENT_DETECTED',
  'OVERPAYMENT_IGNORING_CREDIT_NOTE',
  'OVERPAYMENT_DETECTED',
  'CREDIT_NOTE_INOPONIBLE_POST_CESSION',
  'CREDIT_NOTE_EXCEEDS_OBLIGATION',
]);

function normalizeRutComparable(raw: string): string {
  const cleaned = raw.replace(/[^0-9kK]/g, '').toUpperCase();
  if (cleaned.length < 2) return raw.trim().toUpperCase();
  const body = cleaned.slice(0, -1).replace(/^0+/, '') || '0';
  const dv = cleaned.slice(-1);
  return `${body}-${dv}`;
}

interface PriorDecisionRow {
  id: string;
  obligation_id: string;
  assessment_id: string;
  assessment_result: PriorDecision['assessmentResult'];
  action: PriorDecision['action'];
  status: PriorDecision['status'];
  recorded_at: Date;
}

async function dbNow(client: pg.PoolClient): Promise<Date> {
  const res = await client.query<{ ts: Date }>('SELECT clock_timestamp() AS ts');
  return res.rows[0]!.ts;
}

function mapObligationRow(row: ObligationRow): Obligation {
  return {
    id: row.id,
    issuerRut: row.issuer_rut,
    folio: row.folio,
    documentType: row.document_type,
    amountClp: Number(row.amount_clp),
    issuedAt: row.issued_at,
    effectiveAt: row.effective_at,
    recordedAt: row.recorded_at,
  };
}

function mapCreditNoteRow(row: CreditNoteLinkRow): CreditNoteAdjustment {
  const recordedAt =
    row.link_recorded_at.getTime() >= row.cn_recorded_at.getTime()
      ? row.link_recorded_at
      : row.cn_recorded_at;
  return {
    id: row.from_obligation_id,
    obligationId: row.to_obligation_id,
    folio: row.cn_folio,
    issuerRut: row.cn_issuer_rut,
    amountClp: Number(row.cn_amount_clp),
    issuedAt: row.cn_issued_at,
    effectiveAt: row.cn_effective_at,
    recordedAt,
  };
}

export interface EffectiveRefundAttribution {
  /** Total effective confirmed refund/rejection offset per obligation. */
  refundedByObligation: Map<string, number>;
  /** Movement-specific reversed CLP attributed to each `evidence.id` (`kind = 'bank_tx'`). */
  reversedAmountByEvidenceId: Map<string, number>;
}

/**
 * Loads effective confirmed refund/rejection offsets AND movement-specific reversal
 * attribution per `evidence.id` inside an active tenant-scoped transaction, combining
 * `reconciliation_allocations` (ordered by movement `posted_at` chronology) WITH any
 * legacy-only `evidence` (`kind = 'bank_tx'`) debits imported solely through
 * `/api/ingest/bank-statement`.
 */
export async function loadEffectiveRefundAttributionInTx(
  client: pg.PoolClient,
  options: { cutoff?: Date | undefined; obligationIds?: readonly string[] | undefined } = {},
): Promise<EffectiveRefundAttribution> {
  const empty = (): EffectiveRefundAttribution => ({
    refundedByObligation: new Map(),
    reversedAmountByEvidenceId: new Map(),
  });
  const filterIds =
    options.obligationIds !== undefined ? Array.from(new Set(options.obligationIds)) : null;
  if (filterIds !== null && filterIds.length === 0) {
    return empty();
  }

  const allocParams: unknown[] = [];
  const allocWhere: string[] = ['ra.obligation_id IS NOT NULL'];
  if (filterIds !== null) {
    allocParams.push(filterIds);
    allocWhere.push(`ra.obligation_id = ANY($${allocParams.length}::uuid[])`);
  }
  if (options.cutoff) {
    allocParams.push(options.cutoff);
    allocWhere.push(`ra.recorded_at <= $${allocParams.length}`);
  }

  const allocRes = await client.query<{
    id: string;
    movement_id: string | null;
    obligation_id: string;
    batch_id: string | null;
    allocation_kind: ReconciliationAllocationKind;
    resolution_type: ReconciliationResolutionType | null;
    allocated_amount_clp: string;
    recorded_at: Date;
    effective_at: Date;
    mov_account_key: string | null;
    mov_fit_id: string | null;
    mov_raw_hash: string | null;
    mov_occurrence_index: number | null;
  }>(
    `SELECT ra.id, ra.movement_id, ra.obligation_id, ra.batch_id,
            ra.allocation_kind, ra.resolution_type, ra.allocated_amount_clp,
            ra.recorded_at, COALESCE(m.posted_at, ra.recorded_at) AS effective_at,
            m.account_key AS mov_account_key, m.fit_id AS mov_fit_id,
            m.raw_hash AS mov_raw_hash, m.occurrence_index AS mov_occurrence_index
       FROM reconciliation_allocations ra
       LEFT JOIN bank_statement_movements m
         ON m.tenant_id = ra.tenant_id
        AND m.legal_entity_id = ra.legal_entity_id
        AND m.id = ra.movement_id
      WHERE ${allocWhere.join(' AND ')}
      ORDER BY COALESCE(m.posted_at, ra.recorded_at) ASC, ra.recorded_at ASC, ra.id ASC`,
    allocParams,
  );

  if (allocRes.rows.length === 0) {
    return empty();
  }

  // Only obligations that actually have at least one refund/rejection allocation can produce a refund offset
  const oblsWithRefunds = new Set<string>();
  type AllocRowWithMov = (typeof allocRes.rows)[number];
  const allocRowsByObl = new Map<string, AllocRowWithMov[]>();

  for (const r of allocRes.rows) {
    const isRef =
      r.allocation_kind === 'refund_return' ||
      r.allocation_kind === 'confirmed_rejection' ||
      (r.allocation_kind === 'human_resolution' &&
        (r.resolution_type === 'assign_refund' || r.resolution_type === 'confirm_rejection'));
    if (isRef) oblsWithRefunds.add(r.obligation_id);

    const list = allocRowsByObl.get(r.obligation_id) ?? [];
    list.push(r);
    allocRowsByObl.set(r.obligation_id, list);
  }

  if (oblsWithRefunds.size === 0) {
    return empty();
  }

  // Load ALL non-reversed `evidence` (`kind = 'bank_tx'`) outflows for obligations with refunds
  // so we can (a) link each payment allocation to its mirrored `evidence.id`, and
  // (b) include legacy-only `/api/ingest/bank-statement` debits cleanly.
  const evParams: unknown[] = [[...oblsWithRefunds]];
  const evWhere = [
    `kind = 'bank_tx'`,
    `obligation_id = ANY($1::uuid[])`,
    `COALESCE(payload->>'direction', 'outflow') = 'outflow'`,
    `COALESCE(payload->>'reversed', 'false') <> 'true'`,
    `(payload->>'amountClp') ~ '^[0-9]+$'`,
  ];
  if (options.cutoff) {
    evParams.push(options.cutoff);
    evWhere.push(`recorded_at <= $${evParams.length}`);
  }
  const evRes = await client.query<{
    id: string;
    obligation_id: string;
    payload: BankTxEvidencePayload;
    effective_at: Date;
    recorded_at: Date;
  }>(
    `SELECT id, obligation_id, payload, effective_at, recorded_at
       FROM evidence
      WHERE ${evWhere.join(' AND ')}
      ORDER BY effective_at ASC, recorded_at ASC, id ASC`,
    evParams,
  );

  const evRowsByObl = new Map<string, typeof evRes.rows>();
  for (const ev of evRes.rows) {
    const list = evRowsByObl.get(ev.obligation_id) ?? [];
    list.push(ev);
    evRowsByObl.set(ev.obligation_id, list);
  }

  const refundedByObligation = new Map<string, number>();
  const reversedAmountByEvidenceId = new Map<string, number>();

  for (const oblId of oblsWithRefunds) {
    const oblAllocRows = allocRowsByObl.get(oblId) ?? [];
    const oblEvRows = evRowsByObl.get(oblId) ?? [];
    const linkedEvidenceIds = new Set<string>();
    const evidenceIdByAllocId = new Map<string, string>();

    const oblAllocs: Array<{
      id: string;
      movementId: string | null;
      batchId: string | null;
      allocationKind: ReconciliationAllocationKind;
      resolutionType: ReconciliationResolutionType | null;
      allocatedAmountClp: number;
      recordedAt: Date;
      effectiveAt: Date;
    }> = [];

    for (const r of oblAllocRows) {
      const isPay =
        r.allocation_kind === 'payment_match' ||
        r.allocation_kind === 'grouped_payment_split' ||
        (r.allocation_kind === 'human_resolution' && r.resolution_type === 'assign_obligations');

      if (isPay) {
        const movFit = r.mov_fit_id?.trim() ?? '';
        const movAcct = r.mov_account_key?.trim() || null;
        const movHash = r.mov_raw_hash?.trim() || null;
        const movOcc = r.mov_occurrence_index;
        const synthetic = isSyntheticFitId(movFit);

        const matchesIdentity = (ev: (typeof oblEvRows)[number]): boolean => {
          if (linkedEvidenceIds.has(ev.id)) return false;
          const evAcct = ev.payload.accountKey?.trim() || null;
          if (evAcct && movAcct && evAcct !== movAcct) return false;
          if (synthetic && movHash && movOcc !== null) {
            return (
              (ev.payload.rawHash?.trim() || null) === movHash &&
              (ev.payload.occurrenceIndex ?? 0) === movOcc
            );
          }
          if (movFit.length > 0) {
            return (ev.payload.fitId || ev.payload.txId || '').trim() === movFit;
          }
          return false;
        };

        // Prefer exact accountKey match before legacy (null accountKey) match
        const matchedEv =
          oblEvRows.find(
            (ev) =>
              matchesIdentity(ev) &&
              movAcct !== null &&
              (ev.payload.accountKey?.trim() || null) === movAcct,
          ) ?? oblEvRows.find(matchesIdentity);

        if (matchedEv) {
          linkedEvidenceIds.add(matchedEv.id);
          evidenceIdByAllocId.set(r.id, matchedEv.id);
        }
      }

      oblAllocs.push({
        id: r.id,
        movementId: r.movement_id,
        batchId: r.batch_id,
        allocationKind: r.allocation_kind,
        resolutionType: r.resolution_type,
        allocatedAmountClp: Number(r.allocated_amount_clp),
        recordedAt: r.recorded_at,
        effectiveAt: r.effective_at,
      });
    }

    // Append legacy-only `evidence` debits not backed by any payment allocation row
    for (const ev of oblEvRows) {
      if (linkedEvidenceIds.has(ev.id)) continue;
      const postedAt =
        ev.payload.postedAt && !Number.isNaN(Date.parse(ev.payload.postedAt))
          ? new Date(ev.payload.postedAt)
          : ev.effective_at;
      const legacyAllocId = `legacy-ev:${ev.id}`;
      evidenceIdByAllocId.set(legacyAllocId, ev.id);
      oblAllocs.push({
        id: legacyAllocId,
        movementId: null,
        batchId: null,
        allocationKind: 'payment_match',
        resolutionType: null,
        allocatedAmountClp: Number(ev.payload.amountClp),
        recordedAt: ev.recorded_at,
        effectiveAt: postedAt,
      });
    }

    const eff = computeEffectiveAllocationTotals(oblAllocs);
    if (eff.refundedClp > 0) {
      refundedByObligation.set(oblId, eff.refundedClp);
    }
    for (const [allocId, reversedClp] of Object.entries(eff.reversedAmountByAllocationId)) {
      if (reversedClp <= 0) continue;
      const evId = evidenceIdByAllocId.get(allocId);
      if (evId) {
        reversedAmountByEvidenceId.set(
          evId,
          (reversedAmountByEvidenceId.get(evId) ?? 0) + reversedClp,
        );
      }
    }
  }

  return { refundedByObligation, reversedAmountByEvidenceId };
}

/**
 * Loads effective confirmed refund/rejection offsets per obligation inside an active
 * tenant-scoped transaction (delegates to `loadEffectiveRefundAttributionInTx`).
 */
export async function loadEffectiveRefundOffsetsInTx(
  client: pg.PoolClient,
  options: { cutoff?: Date | undefined; obligationIds?: readonly string[] | undefined } = {},
): Promise<Map<string, number>> {
  const { refundedByObligation } = await loadEffectiveRefundAttributionInTx(client, options);
  return refundedByObligation;
}

/**
 * Loads the set of obligation IDs that have >= 2 verified payments across
 * `reconciliation_allocations` plus deduplicated legacy `evidence` (`kind = 'bank_tx'`)
 * outflows (with at least 1 row in `reconciliation_allocations`), used to distinguish
 * legitimate partial installments (e.g. 40k legacy + 60k new settling a 100k invoice)
 * from genuine duplicate payments in Control #2.
 */
export async function loadInstallmentBackedObligationIdsInTx(
  client: pg.PoolClient,
  options: { cutoff?: Date | undefined; obligationIds?: readonly string[] | undefined } = {},
): Promise<Set<string>> {
  const filterIds =
    options.obligationIds !== undefined ? Array.from(new Set(options.obligationIds)) : null;
  if (filterIds !== null && filterIds.length === 0) return new Set();

  const params: unknown[] = [];
  const where = [
    'ra.obligation_id IS NOT NULL',
    `(ra.allocation_kind IN ('payment_match', 'grouped_payment_split') OR (ra.allocation_kind = 'human_resolution' AND ra.resolution_type = 'assign_obligations'))`,
  ];
  if (filterIds !== null) {
    params.push(filterIds);
    where.push(`ra.obligation_id = ANY($${params.length}::uuid[])`);
  }
  if (options.cutoff) {
    params.push(options.cutoff);
    where.push(`ra.recorded_at <= $${params.length}`);
  }

  const res = await client.query<{
    obligation_id: string;
    mov_account_key: string | null;
    mov_fit_id: string | null;
    mov_raw_hash: string | null;
    mov_occurrence_index: number | null;
  }>(
    `SELECT ra.obligation_id,
            m.account_key AS mov_account_key,
            m.fit_id AS mov_fit_id,
            m.raw_hash AS mov_raw_hash,
            m.occurrence_index AS mov_occurrence_index
       FROM reconciliation_allocations ra
       LEFT JOIN bank_statement_movements m
         ON m.tenant_id = ra.tenant_id
        AND m.legal_entity_id = ra.legal_entity_id
        AND m.id = ra.movement_id
      WHERE ${where.join(' AND ')}`,
    params,
  );

  const rowsByObl = new Map<string, typeof res.rows>();
  for (const r of res.rows) {
    const list = rowsByObl.get(r.obligation_id) ?? [];
    list.push(r);
    rowsByObl.set(r.obligation_id, list);
  }

  const backed = new Set<string>();
  const singleAllocOblIds: string[] = [];
  for (const [oblId, rows] of rowsByObl.entries()) {
    if (rows.length >= 2) {
      backed.add(oblId);
    } else if (rows.length === 1) {
      singleAllocOblIds.push(oblId);
    }
  }

  if (singleAllocOblIds.length === 0) {
    return backed;
  }

  // Check whether any obligation with 1 reconciliation_allocations payment ALSO has a
  // distinct legacy-only `evidence` (`kind = 'bank_tx'`) outflow from `/api/ingest/bank-statement`.
  const evParams: unknown[] = [singleAllocOblIds];
  const evWhere = [
    `kind = 'bank_tx'`,
    `obligation_id = ANY($1::uuid[])`,
    `COALESCE(payload->>'direction', 'outflow') = 'outflow'`,
    `COALESCE(payload->>'reversed', 'false') <> 'true'`,
    `(payload->>'amountClp') ~ '^[0-9]+$'`,
  ];
  if (options.cutoff) {
    evParams.push(options.cutoff);
    evWhere.push(`recorded_at <= $${evParams.length}`);
  }
  const evRes = await client.query<{
    id: string;
    obligation_id: string;
    payload: BankTxEvidencePayload;
  }>(
    `SELECT id, obligation_id, payload
       FROM evidence
      WHERE ${evWhere.join(' AND ')}`,
    evParams,
  );

  for (const ev of evRes.rows) {
    if (backed.has(ev.obligation_id)) continue;
    const allocRow = rowsByObl.get(ev.obligation_id)?.[0];
    if (!allocRow) continue;

    const movFit = allocRow.mov_fit_id?.trim() ?? '';
    const movAcct = allocRow.mov_account_key?.trim() || null;
    const movHash = allocRow.mov_raw_hash?.trim() || null;
    const movOcc = allocRow.mov_occurrence_index;
    const synthetic = isSyntheticFitId(movFit);

    const evAcct = ev.payload.accountKey?.trim() || null;
    const acctCompatible = !evAcct || !movAcct || evAcct === movAcct;
    const sameMovement =
      acctCompatible &&
      (synthetic && movHash && movOcc !== null
        ? (ev.payload.rawHash?.trim() || null) === movHash &&
          (ev.payload.occurrenceIndex ?? 0) === movOcc
        : movFit.length > 0 && (ev.payload.fitId || ev.payload.txId || '').trim() === movFit);

    if (!sameMovement) {
      backed.add(ev.obligation_id);
    }
  }

  return backed;
}

/**
 * Coalesces legitimate partial installment outflows (backed by `reconciliation_allocations`)
 * into a single aggregate `BankTransactionInput` per obligation before Control #2 evaluation
 * ONLY when ALL of the following safety conditions hold:
 *   1. The obligation is in `installmentBackedOblIds` (at least 2 verified payment allocations).
 *   2. Every non-reversed matched outflow is strictly smaller than `netPayableClp`.
 *   3. The combined sum does NOT exceed `netPayableClp` (never hides overpayments!).
 *   4. No two outflows share the same `(normalizedCounterpartyRut, amountClp)` within
 *      `duplicateWindowDays` (7 days), preserving detection of genuine duplicate partial transfers.
 */
/**
 * Tracks each projected `BankTransactionInput`'s original pre-refund debit amount so
 * `coalesceVerifiedInstallmentOutflows` always determines duplicate-transfer identity from
 * original bank debits (e.g., distinct 60k + 40k installments where a 20k partial refund
 * reduces 60k -> 40k are NOT falsely treated as duplicate 40k/40k debits, while genuine
 * duplicate 60k + 60k debits remain uncoalesced even after a 20k partial refund).
 */
const originalDebitAmountByProjectedTx = new WeakMap<BankTransactionInput, number>();

export function coalesceVerifiedInstallmentOutflows(
  inputs: readonly BankTransactionInput[],
  netPayableByObligation: ReadonlyMap<string, number>,
  installmentBackedOblIds: ReadonlySet<string>,
  duplicateWindowDays = 7,
  originalAmountById?: ReadonlyMap<string, number>,
): BankTransactionInput[] {
  if (installmentBackedOblIds.size === 0) return [...inputs];

  const groupedByObl = new Map<string, BankTransactionInput[]>();
  for (const tx of inputs) {
    if (
      tx.direction === 'outflow' &&
      !tx.reversed &&
      tx.matchedObligationId &&
      installmentBackedOblIds.has(tx.matchedObligationId)
    ) {
      const list = groupedByObl.get(tx.matchedObligationId) ?? [];
      list.push(tx);
      groupedByObl.set(tx.matchedObligationId, list);
    }
  }

  const windowMs = duplicateWindowDays * 24 * 60 * 60 * 1000;
  const coalescedByObl = new Map<string, BankTransactionInput>();
  for (const [oblId, txs] of groupedByObl.entries()) {
    if (txs.length < 2) continue;
    const netPayable = netPayableByObligation.get(oblId);
    if (netPayable === undefined || netPayable <= 0) continue;

    const totalPaid = txs.reduce((s, t) => s + t.amountClp, 0);
    if (totalPaid > netPayable) continue;
    if (txs.some((t) => t.amountClp <= 0 || t.amountClp >= netPayable)) continue;

    // Never coalesce if any pair had identical ORIGINAL (counterpartyRut, amountClp) within
    // duplicateWindowDays — always check pre-refund debit amounts so a partial refund cannot
    // either manufacture a false duplicate (60k - 20k = 40k vs 40k) OR mask a real duplicate
    // (60k - 20k = 40k vs 60k).
    let hasPotentialDuplicatePair = false;
    for (let i = 0; i < txs.length && !hasPotentialDuplicatePair; i += 1) {
      for (let j = i + 1; j < txs.length; j += 1) {
        const a = txs[i]!;
        const b = txs[j]!;
        const origAmountA =
          originalAmountById?.get(a.id) ?? originalDebitAmountByProjectedTx.get(a) ?? a.amountClp;
        const origAmountB =
          originalAmountById?.get(b.id) ?? originalDebitAmountByProjectedTx.get(b) ?? b.amountClp;
        if (origAmountA !== origAmountB) continue;
        const rutA = a.counterpartyRut ? normalizeRutComparable(a.counterpartyRut) : null;
        const rutB = b.counterpartyRut ? normalizeRutComparable(b.counterpartyRut) : null;
        if (
          rutA &&
          rutB &&
          rutA === rutB &&
          Math.abs(a.postedAt.getTime() - b.postedAt.getTime()) <= windowMs
        ) {
          hasPotentialDuplicatePair = true;
          break;
        }
      }
    }
    if (hasPotentialDuplicatePair) continue;

    const sorted = [...txs].sort(
      (a, b) => a.postedAt.getTime() - b.postedAt.getTime() || a.id.localeCompare(b.id),
    );
    const latest = sorted[sorted.length - 1]!;
    coalescedByObl.set(oblId, {
      ...latest,
      amountClp: totalPaid,
    });
  }

  if (coalescedByObl.size === 0) return [...inputs];

  const emittedObls = new Set<string>();
  const result: BankTransactionInput[] = [];
  for (const tx of inputs) {
    if (
      tx.direction === 'outflow' &&
      !tx.reversed &&
      tx.matchedObligationId &&
      coalescedByObl.has(tx.matchedObligationId)
    ) {
      if (!emittedObls.has(tx.matchedObligationId)) {
        emittedObls.add(tx.matchedObligationId);
        result.push(coalescedByObl.get(tx.matchedObligationId)!);
      }
      continue;
    }
    result.push(tx);
  }
  return result;
}

/**
 * Applies movement-specific confirmed refund/rejection attribution (from
 * `loadEffectiveRefundAttributionInTx`) onto immutable `bank_tx` evidence inputs in-memory
 * without mutating the ledger.
 *
 * When given `{ reversedAmountByEvidenceId }`, reverses ONLY the exact `evidence.id` debits
 * attributed to the refund/rejection (preserving legitimate later installments regardless of
 * statement import order). When given a fallback obligation-level `ReadonlyMap<string, number>`,
 * consumes outflows in chronological `postedAt ASC, id ASC` order rather than import order.
 */
export function applyConfirmedRefundOffsetsToBankTxInputs(
  inputs: readonly BankTransactionInput[],
  refundAttribution:
    | Pick<EffectiveRefundAttribution, 'reversedAmountByEvidenceId'>
    | ReadonlyMap<string, number>,
): BankTransactionInput[] {
  if ('reversedAmountByEvidenceId' in refundAttribution) {
    const { reversedAmountByEvidenceId } = refundAttribution;
    if (reversedAmountByEvidenceId.size === 0) return [...inputs];
    return inputs.map((tx) => {
      if (tx.direction !== 'outflow' || tx.reversed) return tx;
      const rev = reversedAmountByEvidenceId.get(tx.id) ?? 0;
      if (rev <= 0) return tx;
      if (rev >= tx.amountClp) return { ...tx, reversed: true };
      const projected: BankTransactionInput = { ...tx, amountClp: tx.amountClp - rev };
      originalDebitAmountByProjectedTx.set(
        projected,
        originalDebitAmountByProjectedTx.get(tx) ?? tx.amountClp,
      );
      return projected;
    });
  }

  if (refundAttribution.size === 0) return [...inputs];
  const remainingRefundByObl = new Map(refundAttribution);
  const result = [...inputs];
  const orderedIndices = inputs
    .map((tx, idx) => ({ tx, idx }))
    .filter(
      ({ tx }) => tx.direction === 'outflow' && !tx.reversed && Boolean(tx.matchedObligationId),
    )
    .sort(
      (a, b) =>
        a.tx.postedAt.getTime() - b.tx.postedAt.getTime() || a.tx.id.localeCompare(b.tx.id),
    );

  for (const { tx, idx } of orderedIndices) {
    const oblId = tx.matchedObligationId!;
    const refAvail = remainingRefundByObl.get(oblId) ?? 0;
    if (refAvail <= 0) continue;
    if (refAvail >= tx.amountClp) {
      remainingRefundByObl.set(oblId, refAvail - tx.amountClp);
      result[idx] = { ...tx, reversed: true };
    } else {
      remainingRefundByObl.set(oblId, 0);
      const projected: BankTransactionInput = { ...tx, amountClp: tx.amountClp - refAvail };
      originalDebitAmountByProjectedTx.set(
        projected,
        originalDebitAmountByProjectedTx.get(tx) ?? tx.amountClp,
      );
      result[idx] = projected;
    }
  }
  return result;
}

function mapBankTxEvidenceToInput(row: BankTxEvidenceRow): BankTransactionInput {
  const postedAt =
    row.payload.postedAt && !Number.isNaN(Date.parse(row.payload.postedAt))
      ? new Date(row.payload.postedAt)
      : row.effective_at;

  return {
    id: row.id,
    sourceSnapshotId: row.source_snapshot_id,
    fitId: row.payload.fitId || row.payload.txId || row.id,
    direction: row.payload.direction ?? 'outflow',
    amountClp: Number(row.payload.amountClp),
    postedAt,
    recordedAt: row.recorded_at,
    counterpartyRut: row.payload.counterpartyRut ?? null,
    counterpartyName: row.payload.counterpartyName ?? '',
    description: row.payload.description ?? '',
    referenceFolio: row.payload.referenceFolio ?? null,
    matchedObligationId: row.obligation_id,
    reversed: Boolean(row.payload.reversed),
  };
}

function dedupKeyForTx(tx: { fitId?: string; rawHash?: string; id: string }): string {
  if (tx.fitId && tx.fitId.trim().length > 0) {
    return `fitId:${tx.fitId.trim()}`;
  }
  if (tx.rawHash && tx.rawHash.trim().length > 0) {
    return `rawHash:${tx.rawHash.trim()}`;
  }
  return `id:${tx.id}`;
}

/**
 * Synthetic FITIDs generated by `@cotejo/adapters` when the bank export carries no
 * operation id (`csv-<16 hex>` / `ofx-<16 hex>`). They embed the ROW INDEX, so the same
 * movement gets a different FITID in an overlapping export (e.g. Mon–Wed vs Tue–Thu).
 */
const SYNTHETIC_FITID_PATTERN = /^(?:csv|ofx)-[0-9a-f]{16}$/;

export function isSyntheticFitId(fitId: string | null | undefined): boolean {
  return typeof fitId === 'string' && SYNTHETIC_FITID_PATTERN.test(fitId.trim());
}

function occurrenceDedupKey(rawHash: string, occurrenceIndex: number): string {
  return `rawHash:${rawHash.trim()}#${occurrenceIndex}`;
}

/**
 * Builds the ENTITY-WIDE set of `(rawHash, occurrenceIndex)` keys already persisted as
 * `bank_tx` evidence. Rows written before M10 carry no `occurrenceIndex`; they are assigned
 * the smallest free occurrence per `rawHash` in deterministic evidence order.
 */
function buildPersistedOccurrenceKeys(rows: readonly BankTxEvidenceRow[]): Set<string> {
  const occupied = new Map<string, Set<number>>();
  const legacy: string[] = [];
  for (const row of rows) {
    const rawHash = row.payload.rawHash?.trim();
    if (!rawHash) continue;
    const idx = row.payload.occurrenceIndex;
    if (typeof idx === 'number' && Number.isInteger(idx) && idx >= 0) {
      const set = occupied.get(rawHash) ?? new Set<number>();
      set.add(idx);
      occupied.set(rawHash, set);
    } else {
      legacy.push(rawHash);
    }
  }
  for (const rawHash of legacy) {
    const set = occupied.get(rawHash) ?? new Set<number>();
    let idx = 0;
    while (set.has(idx)) idx += 1;
    set.add(idx);
    occupied.set(rawHash, set);
  }
  const keys = new Set<string>();
  for (const [rawHash, set] of occupied) {
    for (const idx of set) keys.add(occurrenceDedupKey(rawHash, idx));
  }
  return keys;
}

async function loadReconciliationContextInTx(client: pg.PoolClient, cutoff: Date) {
  const companyRutRes = await client.query<{ value: string }>(
    `SELECT value
       FROM tax_identifiers
      WHERE scheme = 'CL_RUT'
        AND recorded_at <= $1
      ORDER BY recorded_at DESC, id DESC
      LIMIT 1`,
    [cutoff],
  );
  const companyRut = companyRutRes.rows[0]?.value ?? null;
  const oblRes = await client.query<ObligationRow>(
    `SELECT id, issuer_rut, folio, document_type, amount_clp, issued_at, effective_at, recorded_at
       FROM obligations
      WHERE recorded_at <= $1
      ORDER BY id ASC`,
    [cutoff],
  );
  const cnRes = await client.query<CreditNoteLinkRow>(
    `SELECT
        ol.id AS link_id,
        ol.from_obligation_id,
        ol.to_obligation_id,
        ol.recorded_at AS link_recorded_at,
        cn.folio AS cn_folio,
        cn.issuer_rut AS cn_issuer_rut,
        cn.amount_clp AS cn_amount_clp,
        cn.issued_at AS cn_issued_at,
        cn.effective_at AS cn_effective_at,
        cn.recorded_at AS cn_recorded_at
       FROM obligation_links ol
       JOIN obligations cn
         ON cn.tenant_id = ol.tenant_id
        AND cn.legal_entity_id = ol.legal_entity_id
        AND cn.id = ol.from_obligation_id
      WHERE ol.link_type = 'credit_note'
        AND ol.recorded_at <= $1
        AND cn.recorded_at <= $1
      ORDER BY ol.recorded_at ASC, ol.id ASC`,
    [cutoff],
  );
  const bankEvRes = await client.query<BankTxEvidenceRow>(
    `SELECT id, obligation_id, source_snapshot_id, payload, effective_at, recorded_at
       FROM evidence
      WHERE kind = 'bank_tx'
        AND recorded_at <= $1
      ORDER BY effective_at ASC, recorded_at ASC, id ASC`,
    [cutoff],
  );
  const cesEvRes = await client.query<CessionEvidenceRow>(
    `SELECT id, obligation_id, source_snapshot_id, payload, effective_at, recorded_at
       FROM evidence
      WHERE kind = 'sii_rpetc_cession'
        AND recorded_at <= $1
      ORDER BY recorded_at ASC, id ASC`,
    [cutoff],
  );
  const snapRes = await client.query<SnapshotRow & { account_key: string | null }>(
    `SELECT id, source, status, account_key, effective_at, recorded_at, valid_until
       FROM source_snapshots
      WHERE source = 'bank_feed'
        AND currency = 'CLP'
        AND recorded_at <= $1
      ORDER BY recorded_at DESC, id DESC`,
    [cutoff],
  );
  const decRes = await client.query<PriorDecisionRow>(
    `SELECT DISTINCT ON (d.id)
        d.id,
        d.obligation_id,
        d.assessment_id,
        a.result AS assessment_result,
        d.action,
        de.status,
        d.recorded_at
       FROM decisions d
       JOIN assessments a
         ON a.tenant_id = d.tenant_id
        AND a.legal_entity_id = d.legal_entity_id
        AND a.id = d.assessment_id
       JOIN decision_events de
         ON de.tenant_id = d.tenant_id
        AND de.legal_entity_id = d.legal_entity_id
        AND de.decision_id = d.id
      WHERE d.recorded_at <= $1
        AND de.recorded_at <= $1
      ORDER BY d.id, de.recorded_at DESC`,
    [cutoff],
  );
  const refundAttribution = await loadEffectiveRefundAttributionInTx(client, { cutoff });
  const confirmedRefundsByObl = refundAttribution.refundedByObligation;
  const installmentBackedOblIds = await loadInstallmentBackedObligationIdsInTx(client, { cutoff });

  const priorDecisionsByObligation = new Map<string, PriorDecision[]>();
  for (const row of decRes.rows) {
    const list = priorDecisionsByObligation.get(row.obligation_id) ?? [];
    list.push({
      id: row.id,
      assessmentId: row.assessment_id,
      assessmentResult: row.assessment_result,
      action: row.action,
      status: row.status,
      recordedAt: row.recorded_at,
    });
    priorDecisionsByObligation.set(row.obligation_id, list);
  }

  const obligations = oblRes.rows.map(mapObligationRow);
  const creditNotes = cnRes.rows.map(mapCreditNoteRow);
  const bankEvidenceRows = bankEvRes.rows;
  const cessions: CessionEvidence[] = cesEvRes.rows.map((e) => ({
    id: e.id,
    obligationId: e.obligation_id,
    sourceSnapshotId: e.source_snapshot_id,
    cessionaireRut: e.payload.cessionaireRut,
    cessionaireName: e.payload.cessionaireName,
    effectiveAt: e.effective_at,
    recordedAt: e.recorded_at,
  }));
  // Aggregate per-account latest CLP bank snapshot completeness/expiry onto the newest snapshot
  // passed to `evaluateReconciliationControl` so a `complete` upload for CLP account B NEVER
  // clears an incomplete/partial/expired statement on CLP account A.
  const latestPerClpAccount = new Map<string, SnapshotRow & { account_key: string | null }>();
  for (const s of snapRes.rows) {
    const acct = s.account_key?.trim() || 'default';
    if (!latestPerClpAccount.has(acct)) {
      latestPerClpAccount.set(acct, s);
    }
  }
  const latestAccountRows = Array.from(latestPerClpAccount.values());
  const aggregatedBankStatus: SourceCoverageStatus | null =
    latestAccountRows.length === 0
      ? null
      : latestAccountRows.some((r) => r.status === 'failed')
        ? 'failed'
        : latestAccountRows.some((r) => r.status === 'partial')
          ? 'partial'
          : 'complete';
  const earliestAccountValidUntil: Date | null =
    latestAccountRows.length === 0
      ? null
      : latestAccountRows.reduce(
          (min, r) => (r.valid_until.getTime() < min.getTime() ? r.valid_until : min),
          latestAccountRows[0]!.valid_until,
        );
  const bankSnapshots: SourceSnapshot[] = snapRes.rows.map((s, idx) => ({
    id: s.id,
    source: s.source,
    status: idx === 0 && aggregatedBankStatus ? aggregatedBankStatus : s.status,
    effectiveAt: s.effective_at,
    recordedAt: s.recorded_at,
    validUntil: idx === 0 && earliestAccountValidUntil ? earliestAccountValidUntil : s.valid_until,
  }));

  const validSnapshotIds = new Set<string>([
    ...bankSnapshots.map((s) => s.id),
    ...bankEvidenceRows.map((e) => e.source_snapshot_id),
    ...cessions.map((c) => c.sourceSnapshotId),
  ]);
  const validEvidenceIds = new Set<string>([
    ...bankEvidenceRows.map((e) => e.id),
    ...cessions.map((c) => c.id),
  ]);

  const cnTotalByObl = new Map<string, number>();
  for (const cn of creditNotes) {
    cnTotalByObl.set(cn.obligationId, (cnTotalByObl.get(cn.obligationId) ?? 0) + cn.amountClp);
  }
  const netPayableByObl = new Map<string, number>();
  for (const obl of obligations) {
    netPayableByObl.set(obl.id, Math.max(0, obl.amountClp - (cnTotalByObl.get(obl.id) ?? 0)));
  }

  const effectiveBankTxInputs = coalesceVerifiedInstallmentOutflows(
    applyConfirmedRefundOffsetsToBankTxInputs(
      bankEvidenceRows.map(mapBankTxEvidenceToInput),
      refundAttribution,
    ),
    netPayableByObl,
    installmentBackedOblIds,
  );

  return {
    companyRut,
    obligations,
    creditNotes,
    bankEvidenceRows,
    effectiveBankTxInputs,
    confirmedRefundsByObl,
    refundAttribution,
    installmentBackedOblIds,
    netPayableByObl,
    cessions,
    bankSnapshots,
    priorDecisionsByObligation,
    validSnapshotIds,
    validEvidenceIds,
  };
}

async function persistReconciliationAssessmentInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  now: Date,
  obligation: Obligation,
  assessment: ReconciliationAssessment,
  validSnapshotIds: ReadonlySet<string>,
  validEvidenceIds: ReadonlySet<string>,
): Promise<PersistedReconciliationAssessment> {
  const assessmentId = crypto.randomUUID();
  await client.query(
    `INSERT INTO assessments
      (tenant_id, legal_entity_id, id, obligation_id, control_key, result, reason_code, summary, clean_valid_until, effective_at, recorded_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
    [
      scope.tenantId,
      scope.legalEntityId,
      assessmentId,
      obligation.id,
      assessment.controlKey,
      assessment.result,
      assessment.reasonCode,
      assessment.summary,
      assessment.cleanValidUntil,
      now,
      now,
    ],
  );

  for (const snapId of assessment.snapshotIds) {
    if (!validSnapshotIds.has(snapId)) continue;
    await client.query(
      `INSERT INTO assessment_evidence
        (tenant_id, legal_entity_id, assessment_id, source_snapshot_id, evidence_id)
       VALUES ($1, $2, $3, $4, NULL)`,
      [scope.tenantId, scope.legalEntityId, assessmentId, snapId],
    );
  }

  for (const evId of assessment.evidenceIds) {
    if (!validEvidenceIds.has(evId)) continue;
    await client.query(
      `INSERT INTO assessment_evidence
        (tenant_id, legal_entity_id, assessment_id, source_snapshot_id, evidence_id)
       VALUES ($1, $2, $3, NULL, $4)`,
      [scope.tenantId, scope.legalEntityId, assessmentId, evId],
    );
  }

  if (
    assessment.result === 'exception' &&
    SUPERSEDING_RECONCILIATION_REASON_CODES.has(assessment.reasonCode)
  ) {
    for (const invalidatedDecisionId of assessment.invalidatesPriorDecisionIds) {
      await client.query(
        `INSERT INTO decision_events
          (tenant_id, legal_entity_id, id, decision_id, status, caused_by_assessment_id, reason, recorded_at)
         VALUES ($1, $2, $3, $4, 'superseded_by_recheck', $5, $6, $7)`,
        [
          scope.tenantId,
          scope.legalEntityId,
          crypto.randomUUID(),
          invalidatedDecisionId,
          assessmentId,
          `Superseded by reconciliation recheck (${assessment.reasonCode})`,
          now,
        ],
      );
    }
  }

  return {
    id: assessmentId,
    obligationId: obligation.id,
    folio: obligation.folio,
    assessment,
    recordedAt: now,
  };
}

/**
 * Links a Credit Note (`dte_61`) to a payable obligation (e.g. `dte_33`/`dte_34`)
 * idempotently under `app_runtime` + FORCE RLS and re-evaluates Control #2
 * (`cl.bank.reconciliation`) for the target obligation.
 */
export async function linkCreditNoteToObligation(
  pool: pg.Pool,
  scope: TenantScope,
  input: LinkCreditNoteInput,
): Promise<LinkCreditNoteResult> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const now = await dbNow(client);

      if (input.creditNoteObligationId === input.targetObligationId) {
        throw new Error(
          'INVALID_CREDIT_NOTE_LINK:Cannot link an obligation to itself as a credit note.',
        );
      }

      const cnRes = await client.query<ObligationRow>(
        `SELECT id, issuer_rut, folio, document_type, amount_clp, issued_at, effective_at, recorded_at
           FROM obligations
          WHERE id = $1`,
        [input.creditNoteObligationId],
      );
      const targetRes = await client.query<ObligationRow>(
        `SELECT id, issuer_rut, folio, document_type, amount_clp, issued_at, effective_at, recorded_at
           FROM obligations
          WHERE id = $1`,
        [input.targetObligationId],
      );

      const cnRow = cnRes.rows[0];
      if (!cnRow) {
        throw new Error(
          `OBLIGATION_NOT_FOUND:Credit note obligation not found in scope: ${input.creditNoteObligationId}`,
        );
      }

      const targetRow = targetRes.rows[0];
      if (!targetRow) {
        throw new Error(
          `OBLIGATION_NOT_FOUND:Target obligation not found in scope: ${input.targetObligationId}`,
        );
      }

      if (cnRow.document_type !== 'dte_61') {
        throw new Error(
          `INVALID_CREDIT_NOTE_TYPE:Credit note obligation must be dte_61 (got ${cnRow.document_type})`,
        );
      }

      if (targetRow.document_type === 'dte_61') {
        throw new Error(
          `INVALID_TARGET_OBLIGATION_TYPE:Target obligation must be a payable document (got dte_61)`,
        );
      }

      if (
        normalizeRutComparable(cnRow.issuer_rut) !==
        normalizeRutComparable(targetRow.issuer_rut)
      ) {
        throw new Error(
          `CREDIT_NOTE_ISSUER_MISMATCH:Credit note issuer RUT (${cnRow.issuer_rut}) does not match target obligation issuer RUT (${targetRow.issuer_rut})`,
        );
      }

      // Check ALL existing credit_note links for this credit note so it cannot be
      // double-allocated across multiple target obligations.
      const existingLinks = await client.query<{
        id: string;
        to_obligation_id: string;
      }>(
        `SELECT id, to_obligation_id
           FROM obligation_links
          WHERE from_obligation_id = $1
            AND link_type = 'credit_note'
          ORDER BY recorded_at ASC, id ASC`,
        [input.creditNoteObligationId],
      );

      const sameTargetLink = existingLinks.rows.find(
        (r) => r.to_obligation_id === input.targetObligationId,
      );
      const otherTargetLink = existingLinks.rows.find(
        (r) => r.to_obligation_id !== input.targetObligationId,
      );

      if (otherTargetLink) {
        throw new Error(
          `CREDIT_NOTE_ALREADY_ALLOCATED:Credit note ${input.creditNoteObligationId} is already allocated to obligation ${otherTargetLink.to_obligation_id}`,
        );
      }

      let linkId: string;
      let alreadyLinked = false;
      if (sameTargetLink) {
        linkId = sameTargetLink.id;
        alreadyLinked = true;
      } else {
        linkId = crypto.randomUUID();
        await client.query(
          `INSERT INTO obligation_links
            (tenant_id, legal_entity_id, id, from_obligation_id, to_obligation_id, link_type, recorded_at)
           VALUES ($1, $2, $3, $4, $5, 'credit_note', $6)`,
          [
            scope.tenantId,
            scope.legalEntityId,
            linkId,
            input.creditNoteObligationId,
            input.targetObligationId,
            now,
          ],
        );
      }

      if (!alreadyLinked) {
        await invalidateActiveApprovalBindingsInTx(client, scope, {
          obligationId: input.targetObligationId,
          reasonCode: 'CREDIT_NOTE_LINKED_AMOUNT_CHANGED',
          changeCodes: ['AMOUNT_CHANGED'],
          actorId: 'system:credit-note-link',
          now,
        });
      }

      const ctx = await loadReconciliationContextInTx(client, now);
      const targetObligation = mapObligationRow(targetRow);
      const bankTxInputs = ctx.effectiveBankTxInputs;

      const assessment = evaluateReconciliationControl({
        companyRut: ctx.companyRut,
        obligation: targetObligation,
        asOfRecordedAt: now,
        evaluatedAt: now,
        snapshots: ctx.bankSnapshots,
        bankTransactions: bankTxInputs,
        creditNotes: ctx.creditNotes,
        cessions: ctx.cessions,
        priorDecisions: ctx.priorDecisionsByObligation.get(targetObligation.id) ?? [],
      });

      const persisted = await persistReconciliationAssessmentInTx(
        client,
        scope,
        now,
        targetObligation,
        assessment,
        ctx.validSnapshotIds,
        ctx.validEvidenceIds,
      );

      return {
        linkId,
        alreadyLinked,
        targetObligationId: input.targetObligationId,
        creditNoteObligationId: input.creditNoteObligationId,
        assessment: persisted,
      };
    },
    { serializeEntityWrites: true },
  );
}

export interface PendingBankOutflow {
  id: string;
  sourceSnapshotId: string;
  fitId: string;
  rawHash: string | null;
  occurrenceIndex: number | null;
  amountClp: number;
  postedAt: Date;
  counterpartyRut: string | null;
  counterpartyName: string;
  description: string;
  referenceFolio: string | null;
  recordedAt: Date;
}

export interface AssignUnmatchedBankOutflowInput {
  unmatchedOutflowId: string;
  obligationId: string;
}

export interface AssignUnmatchedBankOutflowResult {
  evidenceId: string;
  obligationId: string;
  unmatchedOutflowId: string;
  assessment: PersistedReconciliationAssessment;
}

export interface PendingBankOutflowWithCandidates extends PendingBankOutflow {
  candidateObligationIds: string[];
  ambiguityReason: AmbiguousMatchReason | null;
}

/**
 * Lists pending (unmatched or ambiguous) bank outflows for the active scope along with any
 * candidate obligation IDs so a human can assign an ambiguous payment to its exact invoice.
 */
export async function listPendingBankOutflows(
  pool: pg.Pool,
  scope: TenantScope,
): Promise<PendingBankOutflowWithCandidates[]> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const now = await dbNow(client);
      const ctx = await loadReconciliationContextInTx(client, now);
      const pending = await loadPendingBankOutflowsInTx(client, now, ctx.bankEvidenceRows);
      if (pending.length === 0) return [];

      const matched = matchBankTransactionsToObligations({
        companyRut: ctx.companyRut,
        obligations: ctx.obligations,
        bankTransactions: pending.map(mapUnmatchedOutflowRowToInput),
        creditNotes: ctx.creditNotes,
        asOfRecordedAt: now,
      });

      const ambById = new Map(
        matched.ambiguous.map((a) => [a.transactionId, a]),
      );
      const uniqueById = new Map(
        matched.matches.map((m) => [m.transactionId, m.obligationId]),
      );

      return pending.map((row) => {
        const amb = ambById.get(row.id);
        const uniqueMatch = uniqueById.get(row.id);
        return {
          ...row,
          candidateObligationIds: amb
            ? amb.candidateObligationIds
            : uniqueMatch
              ? [uniqueMatch]
              : [],
          ambiguityReason: amb ? amb.reason : null,
        };
      });
    },
    { readOnly: true },
  );
}

interface UnmatchedBankOutflowRow {
  id: string;
  source_snapshot_id: string;
  fit_id: string;
  raw_hash: string | null;
  occurrence_index: number | null;
  amount_clp: string;
  posted_at: Date;
  counterparty_rut: string | null;
  counterparty_name: string;
  description: string;
  reference_folio: string | null;
  recorded_at: Date;
}

function mapUnmatchedOutflowRowToInput(row: PendingBankOutflow): BankTransactionInput {
  return {
    id: row.id,
    sourceSnapshotId: row.sourceSnapshotId,
    fitId: row.fitId,
    direction: 'outflow',
    amountClp: row.amountClp,
    postedAt: row.postedAt,
    recordedAt: row.recordedAt,
    counterpartyRut: row.counterpartyRut,
    counterpartyName: row.counterpartyName,
    description: row.description,
    referenceFolio: row.referenceFolio,
    matchedObligationId: null,
    reversed: false,
  };
}

/**
 * Loads pending (still-unassigned) bank outflows from `unmatched_bank_outflows` as of `cutoff`,
 * filtering out any outflow already persisted as matched `bank_tx` evidence.
 */
export async function loadPendingBankOutflowsInTx(
  client: pg.PoolClient,
  cutoff: Date,
  existingBankEvidence?: readonly BankTxEvidenceRow[],
): Promise<PendingBankOutflow[]> {
  const unmatchedRes = await client.query<UnmatchedBankOutflowRow>(
    `SELECT id, source_snapshot_id, fit_id, raw_hash, occurrence_index, amount_clp,
            posted_at, counterparty_rut, counterparty_name, description, reference_folio, recorded_at
       FROM unmatched_bank_outflows
      WHERE recorded_at <= $1
      ORDER BY posted_at ASC, recorded_at ASC, id ASC`,
    [cutoff],
  );
  if (unmatchedRes.rows.length === 0) return [];

  let bankRows = existingBankEvidence;
  if (!bankRows) {
    const bankEvRes = await client.query<BankTxEvidenceRow>(
      `SELECT id, obligation_id, source_snapshot_id, payload, effective_at, recorded_at
         FROM evidence
        WHERE kind = 'bank_tx'
          AND recorded_at <= $1
        ORDER BY effective_at ASC, recorded_at ASC, id ASC`,
      [cutoff],
    );
    bankRows = bankEvRes.rows;
  }

  const persistedFitIds = new Set<string>();
  for (const ev of bankRows) {
    if (ev.payload.fitId) persistedFitIds.add(ev.payload.fitId.trim());
    if (ev.payload.txId) persistedFitIds.add(ev.payload.txId.trim());
  }
  const persistedOccKeys = buildPersistedOccurrenceKeys(bankRows);

  const pending: PendingBankOutflow[] = [];
  for (const row of unmatchedRes.rows) {
    const fitId = row.fit_id.trim();
    const occKey =
      isSyntheticFitId(fitId) && row.raw_hash && row.occurrence_index !== null
        ? occurrenceDedupKey(row.raw_hash, row.occurrence_index)
        : null;
    const alreadyMatched = occKey !== null ? persistedOccKeys.has(occKey) : persistedFitIds.has(fitId);
    if (alreadyMatched) continue;
    pending.push({
      id: row.id,
      sourceSnapshotId: row.source_snapshot_id,
      fitId,
      rawHash: row.raw_hash,
      occurrenceIndex: row.occurrence_index,
      amountClp: Number(row.amount_clp),
      postedAt: row.posted_at,
      counterpartyRut: row.counterparty_rut,
      counterpartyName: row.counterparty_name,
      description: row.description,
      referenceFolio: row.reference_folio,
      recordedAt: row.recorded_at,
    });
  }
  return pending;
}

/**
 * Re-matches previously stored unmatched bank outflows against newly arrived obligations
 * inside the caller's serialized transaction (statement-before-purchases safety).
 */
export async function rematchPendingBankOutflowsInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  now: Date,
): Promise<{ matchedCount: number }> {
  const countRes = await client.query<{ n: string }>(
    `SELECT count(*)::text AS n FROM unmatched_bank_outflows WHERE recorded_at <= $1`,
    [now],
  );
  if (Number(countRes.rows[0]?.n ?? 0) === 0) return { matchedCount: 0 };

  const ctx = await loadReconciliationContextInTx(client, now);
  const pending = await loadPendingBankOutflowsInTx(client, now, ctx.bankEvidenceRows);
  if (pending.length === 0) return { matchedCount: 0 };

  const pendingById = new Map(pending.map((p) => [p.id, p]));
  const pendingInputs = pending.map(mapUnmatchedOutflowRowToInput);

  const matchResult = matchBankTransactionsToObligations({
    companyRut: ctx.companyRut,
    obligations: ctx.obligations,
    bankTransactions: pendingInputs,
    creditNotes: ctx.creditNotes,
    asOfRecordedAt: now,
  });

  if (matchResult.matches.length === 0) return { matchedCount: 0 };

  const existingDedupByObligation = new Map<string, Set<string>>();
  for (const ev of ctx.bankEvidenceRows) {
    const keySet = existingDedupByObligation.get(ev.obligation_id) ?? new Set<string>();
    keySet.add(
      dedupKeyForTx({
        fitId: ev.payload.fitId || ev.payload.txId,
        ...(ev.payload.rawHash ? { rawHash: ev.payload.rawHash } : {}),
        id: ev.id,
      }),
    );
    existingDedupByObligation.set(ev.obligation_id, keySet);
  }
  const persistedOccurrenceKeys = buildPersistedOccurrenceKeys(ctx.bankEvidenceRows);
  const rawBankTxInputs: BankTransactionInput[] =
    ctx.bankEvidenceRows.map(mapBankTxEvidenceToInput);

  let matchedCount = 0;
  const touchedObligationIds = new Set<string>();

  for (const match of matchResult.matches) {
    const row = pendingById.get(match.transactionId);
    if (!row) continue;
    const dKey = dedupKeyForTx({
      fitId: row.fitId,
      ...(row.rawHash ? { rawHash: row.rawHash } : {}),
      id: row.id,
    });
    const occKey =
      isSyntheticFitId(row.fitId) && row.rawHash && row.occurrenceIndex !== null
        ? occurrenceDedupKey(row.rawHash, row.occurrenceIndex)
        : null;
    const keySet = existingDedupByObligation.get(match.obligationId) ?? new Set<string>();
    const alreadyPersisted =
      occKey !== null ? persistedOccurrenceKeys.has(occKey) : keySet.has(dKey);
    if (alreadyPersisted) continue;

    const evidenceId = crypto.randomUUID();
    const payload: BankTxEvidencePayload = {
      txId: row.fitId,
      fitId: row.fitId,
      ...(row.rawHash ? { rawHash: row.rawHash } : {}),
      ...(row.occurrenceIndex !== null ? { occurrenceIndex: row.occurrenceIndex } : {}),
      direction: 'outflow',
      amountClp: row.amountClp,
      postedAt: row.postedAt.toISOString(),
      counterpartyRut: row.counterpartyRut,
      counterpartyName: row.counterpartyName,
      description: row.description,
      referenceFolio: row.referenceFolio,
      matchStrategy: match.matchStrategy,
    };

    await client.query(
      `INSERT INTO evidence
        (tenant_id, legal_entity_id, id, obligation_id, source_snapshot_id, kind, payload, effective_at, recorded_at)
       VALUES ($1, $2, $3, $4, $5, 'bank_tx', $6::jsonb, $7, $8)`,
      [
        scope.tenantId,
        scope.legalEntityId,
        evidenceId,
        match.obligationId,
        row.sourceSnapshotId,
        JSON.stringify(payload),
        row.postedAt,
        now,
      ],
    );

    keySet.add(dKey);
    existingDedupByObligation.set(match.obligationId, keySet);
    if (occKey !== null) persistedOccurrenceKeys.add(occKey);
    ctx.validEvidenceIds.add(evidenceId);
    ctx.validSnapshotIds.add(row.sourceSnapshotId);
    rawBankTxInputs.push({
      ...mapUnmatchedOutflowRowToInput(row),
      id: evidenceId,
      matchedObligationId: match.obligationId,
      recordedAt: now,
    });
    touchedObligationIds.add(match.obligationId);
    matchedCount += 1;
  }

  if (touchedObligationIds.size > 0) {
    const effectiveInstallmentBackedOblIds = await loadInstallmentBackedObligationIdsInTx(client, {
      cutoff: now,
    });
    const effectiveRefundAttribution = await loadEffectiveRefundAttributionInTx(client, {
      cutoff: now,
    });
    const persistedBankTxInputs: BankTransactionInput[] = coalesceVerifiedInstallmentOutflows(
      applyConfirmedRefundOffsetsToBankTxInputs(rawBankTxInputs, effectiveRefundAttribution),
      ctx.netPayableByObl,
      effectiveInstallmentBackedOblIds,
    );
    const matchedTxIds = new Set(matchResult.matches.map((m) => m.transactionId));
    const stillPendingInputs = pendingInputs.filter((tx) => !matchedTxIds.has(tx.id));
    const allBankTxForEval = [...persistedBankTxInputs, ...stillPendingInputs];
    for (const obligation of ctx.obligations) {
      if (!touchedObligationIds.has(obligation.id)) continue;
      const assessment = evaluateReconciliationControl({
        companyRut: ctx.companyRut,
        obligation,
        asOfRecordedAt: now,
        evaluatedAt: now,
        snapshots: ctx.bankSnapshots,
        bankTransactions: allBankTxForEval,
        creditNotes: ctx.creditNotes,
        cessions: ctx.cessions,
        priorDecisions: ctx.priorDecisionsByObligation.get(obligation.id) ?? [],
      });
      await persistReconciliationAssessmentInTx(
        client,
        scope,
        now,
        obligation,
        assessment,
        ctx.validSnapshotIds,
        ctx.validEvidenceIds,
      );
    }
  }

  return { matchedCount };
}

/**
 * Allows an authenticated human to explicitly assign an ambiguous/unmatched bank outflow
 * to a specific payable obligation inside a serialized transaction, recording immutable
 * `bank_tx` evidence and re-evaluating Control #2.
 */
export async function assignUnmatchedBankOutflow(
  pool: pg.Pool,
  scope: TenantScope,
  input: AssignUnmatchedBankOutflowInput,
): Promise<AssignUnmatchedBankOutflowResult> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const now = await dbNow(client);
      const ctx = await loadReconciliationContextInTx(client, now);
      const targetObligation = ctx.obligations.find((o) => o.id === input.obligationId);
      if (!targetObligation) {
        throw new Error(`OBLIGATION_NOT_FOUND:Obligation not found in scope: ${input.obligationId}`);
      }
      if (targetObligation.documentType === 'dte_61') {
        throw new Error(
          'INVALID_TARGET_OBLIGATION_TYPE:Cannot assign a bank payment to a dte_61 credit note',
        );
      }

      const pending = await loadPendingBankOutflowsInTx(client, now, ctx.bankEvidenceRows);
      const outflow = pending.find((p) => p.id === input.unmatchedOutflowId);
      if (!outflow) {
        throw new Error(
          `UNMATCHED_OUTFLOW_NOT_FOUND:Pending bank outflow not found or already assigned: ${input.unmatchedOutflowId}`,
        );
      }

      const evidenceId = crypto.randomUUID();
      const payload: BankTxEvidencePayload = {
        txId: outflow.fitId,
        fitId: outflow.fitId,
        ...(outflow.rawHash ? { rawHash: outflow.rawHash } : {}),
        ...(outflow.occurrenceIndex !== null ? { occurrenceIndex: outflow.occurrenceIndex } : {}),
        direction: 'outflow',
        amountClp: outflow.amountClp,
        postedAt: outflow.postedAt.toISOString(),
        counterpartyRut: outflow.counterpartyRut,
        counterpartyName: outflow.counterpartyName,
        description: outflow.description,
        referenceFolio: outflow.referenceFolio,
        matchStrategy: 'explicit_link',
      };

      await client.query(
        `INSERT INTO evidence
          (tenant_id, legal_entity_id, id, obligation_id, source_snapshot_id, kind, payload, effective_at, recorded_at)
         VALUES ($1, $2, $3, $4, $5, 'bank_tx', $6::jsonb, $7, $8)`,
        [
          scope.tenantId,
          scope.legalEntityId,
          evidenceId,
          targetObligation.id,
          outflow.sourceSnapshotId,
          JSON.stringify(payload),
          outflow.postedAt,
          now,
        ],
      );

      ctx.validEvidenceIds.add(evidenceId);
      ctx.validSnapshotIds.add(outflow.sourceSnapshotId);
      const rawBankTxInputs: BankTransactionInput[] = [
        ...ctx.bankEvidenceRows.map(mapBankTxEvidenceToInput),
        {
          ...mapUnmatchedOutflowRowToInput(outflow),
          id: evidenceId,
          matchedObligationId: targetObligation.id,
          recordedAt: now,
        },
      ];
      const effectiveInstallmentBackedOblIds = await loadInstallmentBackedObligationIdsInTx(
        client,
        { cutoff: now },
      );
      const effectiveRefundAttribution = await loadEffectiveRefundAttributionInTx(client, {
        cutoff: now,
      });
      const persistedBankTxInputs: BankTransactionInput[] = coalesceVerifiedInstallmentOutflows(
        applyConfirmedRefundOffsetsToBankTxInputs(rawBankTxInputs, effectiveRefundAttribution),
        ctx.netPayableByObl,
        effectiveInstallmentBackedOblIds,
      );
      const stillPendingInputs = pending
        .filter((p) => p.id !== outflow.id)
        .map(mapUnmatchedOutflowRowToInput);
      const bankTxInputs = [...persistedBankTxInputs, ...stillPendingInputs];

      const assessment = evaluateReconciliationControl({
        companyRut: ctx.companyRut,
        obligation: targetObligation,
        asOfRecordedAt: now,
        evaluatedAt: now,
        snapshots: ctx.bankSnapshots,
        bankTransactions: bankTxInputs,
        creditNotes: ctx.creditNotes,
        cessions: ctx.cessions,
        priorDecisions: ctx.priorDecisionsByObligation.get(targetObligation.id) ?? [],
      });

      const persisted = await persistReconciliationAssessmentInTx(
        client,
        scope,
        now,
        targetObligation,
        assessment,
        ctx.validSnapshotIds,
        ctx.validEvidenceIds,
      );

      return {
        evidenceId,
        obligationId: targetObligation.id,
        unmatchedOutflowId: outflow.id,
        assessment: persisted,
      };
    },
    { serializeEntityWrites: true },
  );
}

/**
 * Ingests a `bank_feed` source snapshot, matches bank outflows to obligations in scope,
 * persists newly matched `bank_tx` evidence rows idempotently (deduplicated per obligation),
 * and re-evaluates Control #2 (`cl.bank.reconciliation`) across every obligation in entity scope.
 */
export async function ingestBankStatementAndReconcile(
  pool: pg.Pool,
  scope: TenantScope,
  input: IngestBankStatementInput,
): Promise<IngestBankStatementResult> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const now = await dbNow(client);
      const snapshotId = crypto.randomUUID();

      const snapshotAccountKey = input.accountKey ?? null;
      const movementAccountKey =
        snapshotAccountKey !== null && snapshotAccountKey.trim().length > 0
          ? snapshotAccountKey.trim()
          : 'default';

      await client.query(
        `INSERT INTO source_snapshots
          (tenant_id, legal_entity_id, id, source, status, effective_at, recorded_at, valid_until,
           payload_sha256, window_start, window_end, account_key, recorded_by)
         VALUES ($1, $2, $3, 'bank_feed', $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          scope.tenantId,
          scope.legalEntityId,
          snapshotId,
          input.status,
          input.effectiveAt,
          now,
          input.validUntil,
          input.payloadSha256,
          input.windowStart ?? null,
          input.windowEnd ?? null,
          snapshotAccountKey,
          normalizeRecordedBy(input.recordedBy),
        ],
      );

      const ctx = await loadReconciliationContextInTx(client, now);

      const incomingById = new Map<
        string,
        { input: BankTransactionInput; rawHash?: string; occurrenceIndex?: number }
      >();
      const rawHashOccurrences = new Map<string, number>();
      const normalizedIncoming: BankTransactionInput[] = input.transactions.map((tx) => {
        const stamped: BankTransactionInput = {
          id: tx.id,
          sourceSnapshotId: snapshotId,
          fitId: tx.fitId ?? tx.id,
          direction: tx.direction,
          amountClp: tx.amountClp,
          postedAt: tx.postedAt,
          recordedAt: now,
          counterpartyRut: tx.counterpartyRut ?? null,
          counterpartyName: tx.counterpartyName ?? '',
          description: tx.description ?? '',
          referenceFolio: tx.referenceFolio ?? null,
          ...(tx.ruts ? { ruts: tx.ruts } : {}),
          ...(tx.folios ? { folios: tx.folios } : {}),
          ...(tx.invoiceFolios ? { invoiceFolios: tx.invoiceFolios } : {}),
          matchedObligationId: tx.matchedObligationId ?? null,
          reversed: Boolean(tx.reversed),
        };
        const rawHash = tx.rawHash?.trim() ? tx.rawHash.trim() : undefined;
        let occurrenceIndex: number | undefined;
        if (rawHash) {
          occurrenceIndex = rawHashOccurrences.get(rawHash) ?? 0;
          rawHashOccurrences.set(rawHash, occurrenceIndex + 1);
        }
        incomingById.set(stamped.id, {
          input: stamped,
          ...(rawHash !== undefined ? { rawHash } : {}),
          ...(occurrenceIndex !== undefined ? { occurrenceIndex } : {}),
        });
        return stamped;
      });

      const matchResult = matchBankTransactionsToObligations({
        companyRut: ctx.companyRut,
        obligations: ctx.obligations,
        bankTransactions: normalizedIncoming,
        creditNotes: ctx.creditNotes,
        asOfRecordedAt: now,
      });

      // Build per-obligation deduplication index from existing persisted bank_tx evidence
      const existingDedupByObligation = new Map<string, Set<string>>();
      const persistedFitIds = new Set<string>();
      for (const ev of ctx.bankEvidenceRows) {
        const keySet = existingDedupByObligation.get(ev.obligation_id) ?? new Set<string>();
        keySet.add(
          dedupKeyForTx({
            fitId: ev.payload.fitId || ev.payload.txId,
            ...(ev.payload.rawHash ? { rawHash: ev.payload.rawHash } : {}),
            id: ev.id,
          }),
        );
        existingDedupByObligation.set(ev.obligation_id, keySet);
        if (ev.payload.fitId) persistedFitIds.add(ev.payload.fitId);
      }

      const rawBankTxInputs: BankTransactionInput[] =
        ctx.bankEvidenceRows.map(mapBankTxEvidenceToInput);

      // M10 overlap-safe dedup: synthetic (row-index) FITIDs are deduplicated ENTITY-WIDE by
      // (rawHash, occurrence-within-statement), so an overlapping cartola never re-inserts an
      // already-ingested movement, while two genuine identical payments inside the same
      // statement (occurrences #0 and #1) are both preserved.
      const persistedOccurrenceKeys = buildPersistedOccurrenceKeys(ctx.bankEvidenceRows);
      const occurrenceKeyFor = (record: {
        input: BankTransactionInput;
        rawHash?: string;
        occurrenceIndex?: number;
      }): string | null => {
        const fitId = record.input.fitId ?? record.input.id;
        if (!isSyntheticFitId(fitId)) return null;
        if (!record.rawHash || record.occurrenceIndex === undefined) return null;
        return occurrenceDedupKey(record.rawHash, record.occurrenceIndex);
      };

      // Ensure every incoming movement is persisted into the unified `019` `bank_statement_movements`
      // store (idempotent on (tenant_id, legal_entity_id, account_key, currency, dedup_key)) so
      // human bank-payment reviews and dismissals can reference the canonical movement UUID.
      const movementIdByTxId = new Map<string, string>();
      for (const tx of normalizedIncoming) {
        const record = incomingById.get(tx.id);
        const txFitId = (tx.fitId ?? tx.id).trim();
        const occKey = record ? occurrenceKeyFor(record) : null;
        const movDedupKey = occKey ?? dedupKeyForTx({
          fitId: txFitId,
          ...(record?.rawHash ? { rawHash: record.rawHash } : {}),
          id: tx.id,
        });
        const candidateMovId = crypto.randomUUID();
        const movKind =
          tx.direction === 'outflow' ? 'payment_outflow' : 'credit_inflow';
        const insRes = await client.query<{ id: string }>(
          `INSERT INTO bank_statement_movements
            (tenant_id, legal_entity_id, id, source_snapshot_id, account_key, currency,
             fit_id, dedup_key, raw_hash, occurrence_index, direction, movement_kind,
             amount_clp, posted_at, counterparty_rut, counterparty_name, description,
             reference_folio, ruts, folios, invoice_folios, reversed, recorded_at)
           VALUES ($1, $2, $3, $4, $5, 'CLP', $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18::jsonb, $19::text[], $20::text[], $21, $22)
           ON CONFLICT (tenant_id, legal_entity_id, account_key, currency, dedup_key) DO NOTHING
           RETURNING id`,
          [
            scope.tenantId,
            scope.legalEntityId,
            candidateMovId,
            snapshotId,
            movementAccountKey,
            txFitId,
            movDedupKey,
            record?.rawHash ?? null,
            record?.occurrenceIndex ?? null,
            tx.direction,
            movKind,
            tx.amountClp,
            tx.postedAt,
            tx.counterpartyRut ?? null,
            tx.counterpartyName ?? '',
            tx.description ?? '',
            tx.referenceFolio ?? null,
            tx.ruts ? JSON.stringify(tx.ruts) : null,
            tx.folios ?? [],
            tx.invoiceFolios ?? [],
            Boolean(tx.reversed),
            now,
          ],
        );
        let canonicalMovId = insRes.rows[0]?.id;
        if (!canonicalMovId) {
          const existingMov = await client.query<{ id: string }>(
            `SELECT id FROM bank_statement_movements
              WHERE account_key = $1 AND currency = 'CLP' AND dedup_key = $2`,
            [movementAccountKey, movDedupKey],
          );
          canonicalMovId = existingMov.rows[0]?.id ?? candidateMovId;
        }
        movementIdByTxId.set(tx.id, canonicalMovId);
      }

      let insertedEvidenceCount = 0;
      let deduplicatedEvidenceCount = 0;

      for (const match of matchResult.matches) {
        const record = incomingById.get(match.transactionId);
        if (!record) continue;
        const tx = record.input;
        const txFitId = tx.fitId ?? tx.id;
        const dKey = dedupKeyForTx({
          fitId: txFitId,
          ...(record.rawHash ? { rawHash: record.rawHash } : {}),
          id: tx.id,
        });

        const keySet = existingDedupByObligation.get(match.obligationId) ?? new Set<string>();
        const occKey = occurrenceKeyFor(record);
        const alreadyPersisted =
          occKey !== null ? persistedOccurrenceKeys.has(occKey) : keySet.has(dKey);
        if (alreadyPersisted) {
          deduplicatedEvidenceCount += 1;
          continue;
        }

        const canonicalMovId = movementIdByTxId.get(tx.id);
        const evidenceId =
          canonicalMovId && !ctx.validEvidenceIds.has(canonicalMovId)
            ? canonicalMovId
            : crypto.randomUUID();
        const payload: BankTxEvidencePayload = {
          txId: txFitId,
          fitId: txFitId,
          ...(record.rawHash ? { rawHash: record.rawHash } : {}),
          ...(record.occurrenceIndex !== undefined
            ? { occurrenceIndex: record.occurrenceIndex }
            : {}),
          ...(snapshotAccountKey !== null ? { accountKey: snapshotAccountKey } : {}),
          ...(tx.ruts ? { ruts: tx.ruts } : {}),
          ...(tx.folios ? { folios: tx.folios } : {}),
          ...(tx.invoiceFolios ? { invoiceFolios: tx.invoiceFolios } : {}),
          direction: tx.direction,
          amountClp: tx.amountClp,
          postedAt: tx.postedAt.toISOString(),
          counterpartyRut: tx.counterpartyRut ?? null,
          counterpartyName: tx.counterpartyName ?? '',
          description: tx.description ?? '',
          referenceFolio: tx.referenceFolio ?? null,
          matchStrategy: match.matchStrategy,
          ...(tx.reversed ? { reversed: true } : {}),
        };

        await client.query(
          `INSERT INTO evidence
            (tenant_id, legal_entity_id, id, obligation_id, source_snapshot_id, kind, payload, effective_at, recorded_at)
           VALUES ($1, $2, $3, $4, $5, 'bank_tx', $6::jsonb, $7, $8)`,
          [
            scope.tenantId,
            scope.legalEntityId,
            evidenceId,
            match.obligationId,
            snapshotId,
            JSON.stringify(payload),
            tx.postedAt,
            now,
          ],
        );

        keySet.add(dKey);
        existingDedupByObligation.set(match.obligationId, keySet);
        persistedFitIds.add(txFitId);
        if (occKey !== null) persistedOccurrenceKeys.add(occKey);
        ctx.validEvidenceIds.add(evidenceId);
        insertedEvidenceCount += 1;

        rawBankTxInputs.push({
          ...tx,
          id: evidenceId,
          sourceSnapshotId: snapshotId,
          matchedObligationId: match.obligationId,
          recordedAt: now,
        });
      }

      // Recompute refund attribution & installment backing AFTER inserting incoming payments
      // so mixed-importer installments (e.g. 40k via batch reconciliation + 60k via legacy
      // `/api/ingest/bank-statement`) are coalesced cleanly without phantom DUPLICATE_PAYMENT_DETECTED.
      const effectiveInstallmentBackedOblIds =
        insertedEvidenceCount > 0
          ? await loadInstallmentBackedObligationIdsInTx(client, { cutoff: now })
          : ctx.installmentBackedOblIds;
      const effectiveRefundAttribution =
        insertedEvidenceCount > 0
          ? await loadEffectiveRefundAttributionInTx(client, { cutoff: now })
          : ctx.refundAttribution;
      const persistedBankTxInputs: BankTransactionInput[] = coalesceVerifiedInstallmentOutflows(
        applyConfirmedRefundOffsetsToBankTxInputs(rawBankTxInputs, effectiveRefundAttribution),
        ctx.netPayableByObl,
        effectiveInstallmentBackedOblIds,
      );

      // Persist unmatched & ambiguous outflows into append-only `unmatched_bank_outflows`
      // (deduplicated against existing `evidence` and `unmatched_bank_outflows`) so:
      // 1. Outflows arriving before purchases match automatically once purchases are uploaded.
      // 2. Ambiguous outflows hold every candidate invoice until a human assigns them.
      const existingPending = await loadPendingBankOutflowsInTx(client, now, ctx.bankEvidenceRows);
      const pendingFitIds = new Set(existingPending.map((p) => p.fitId));
      const pendingOccKeys = new Set(
        existingPending
          .filter((p) => isSyntheticFitId(p.fitId) && p.rawHash && p.occurrenceIndex !== null)
          .map((p) => occurrenceDedupKey(p.rawHash!, p.occurrenceIndex!)),
      );

      // Include unmatched & ambiguous outflows from this batch (with matchedObligationId = null)
      // so duplicate-payment detection by (counterpartyRut, amountClp, window) catches them too.
      const matchedTxIdSet = new Set(matchResult.matches.map((m) => m.transactionId));
      const unmatchedForEval: BankTransactionInput[] = [];
      for (const tx of normalizedIncoming) {
        if (matchedTxIdSet.has(tx.id)) continue;
        const txFitId = (tx.fitId ?? tx.id).trim();
        const record = incomingById.get(tx.id);
        const occKey = record ? occurrenceKeyFor(record) : null;
        const alreadyInEvidence =
          occKey !== null ? persistedOccurrenceKeys.has(occKey) : persistedFitIds.has(txFitId);
        if (alreadyInEvidence) continue;

        if (tx.direction === 'outflow' && !tx.reversed) {
          const alreadyPending =
            occKey !== null ? pendingOccKeys.has(occKey) : pendingFitIds.has(txFitId);
          if (!alreadyPending) {
            await client.query(
              `INSERT INTO unmatched_bank_outflows
                (tenant_id, legal_entity_id, id, source_snapshot_id, fit_id, raw_hash, occurrence_index,
                 amount_clp, posted_at, counterparty_rut, counterparty_name, description, reference_folio, recorded_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
              [
                scope.tenantId,
                scope.legalEntityId,
                crypto.randomUUID(),
                snapshotId,
                txFitId,
                record?.rawHash ?? null,
                record?.occurrenceIndex ?? null,
                tx.amountClp,
                tx.postedAt,
                tx.counterpartyRut ?? null,
                tx.counterpartyName ?? '',
                tx.description ?? '',
                tx.referenceFolio ?? null,
                now,
              ],
            );
            pendingFitIds.add(txFitId);
            if (occKey !== null) pendingOccKeys.add(occKey);
          }
        }
        unmatchedForEval.push({ ...tx, matchedObligationId: null });
      }

      const allBankTxForEval = [...persistedBankTxInputs, ...unmatchedForEval];

      const assessments: PersistedReconciliationAssessment[] = [];
      for (const obligation of ctx.obligations) {
        const assessment = evaluateReconciliationControl({
          companyRut: ctx.companyRut,
          obligation,
          asOfRecordedAt: now,
          evaluatedAt: now,
          snapshots: ctx.bankSnapshots,
          bankTransactions: allBankTxForEval,
          creditNotes: ctx.creditNotes,
          cessions: ctx.cessions,
          priorDecisions: ctx.priorDecisionsByObligation.get(obligation.id) ?? [],
        });

        const persisted = await persistReconciliationAssessmentInTx(
          client,
          scope,
          now,
          obligation,
          assessment,
          ctx.validSnapshotIds,
          ctx.validEvidenceIds,
        );
        assessments.push(persisted);
      }

      const unmatchedTransactions: UnmatchedBankTransactionSummary[] =
        matchResult.unmatchedTransactionIds
          .map((txId) => incomingById.get(txId)?.input)
          .filter((tx): tx is BankTransactionInput => Boolean(tx))
          .map((tx) => ({
            id: movementIdByTxId.get(tx.id) ?? tx.id,
            txId: tx.fitId ?? tx.id,
            transactionId: tx.id,
            amountClp: tx.amountClp,
            postedAt: tx.postedAt,
            counterpartyRut: tx.counterpartyRut ?? null,
            description: tx.description ?? '',
            direction: tx.direction,
          }));

      const ambiguousTransactions: AmbiguousBankTransactionSummary[] =
        matchResult.ambiguous.map((amb) => {
          const tx = incomingById.get(amb.transactionId)?.input;
          return {
            txId: tx?.fitId ?? amb.transactionId,
            transactionId: amb.transactionId,
            candidateObligationIds: amb.candidateObligationIds,
            reason: amb.reason,
            amountClp: tx?.amountClp ?? 0,
            postedAt: tx?.postedAt ?? now,
            counterpartyRut: tx?.counterpartyRut ?? null,
            description: tx?.description ?? '',
          };
        });

      return {
        snapshotId,
        status: input.status,
        validUntil: input.validUntil,
        recordedAt: now,
        totalTransactions: normalizedIncoming.length,
        matchedCount: matchResult.matches.length,
        insertedEvidenceCount,
        deduplicatedEvidenceCount,
        unmatchedTransactions,
        ambiguousTransactions,
        assessments,
      };
    },
    { serializeEntityWrites: true },
  );
}

function sortReconciliationItems(items: ReconciliationItem[]): ReconciliationItem[] {
  const rank = (result: ControlResult | null): number => {
    switch (result) {
      case 'exception':
        return 1;
      case 'missing_evidence':
      case null:
        return 2;
      case 'clean':
        return 3;
      case 'not_applicable':
        return 4;
    }
  };

  return [...items].sort((a, b) => {
    const rDiff =
      rank(a.latestAssessment?.result ?? null) - rank(b.latestAssessment?.result ?? null);
    if (rDiff !== 0) return rDiff;
    const tDiff = b.issuedAt.getTime() - a.issuedAt.getTime();
    if (tDiff !== 0) return tDiff;
    return a.folio.localeCompare(b.folio);
  });
}

async function queryReconciliationItemsInTx(
  client: pg.PoolClient,
  obligationIdFilter?: string,
): Promise<ReconciliationStatusList> {
  const snapRes = await client.query<{
    id: string;
    status: SourceCoverageStatus;
    effective_at: Date;
    valid_until: Date;
    recorded_at: Date;
  }>(
    `SELECT DISTINCT ON (COALESCE(NULLIF(btrim(account_key), ''), 'default'))
        id, status, effective_at, valid_until, recorded_at
       FROM source_snapshots
      WHERE source = 'bank_feed'
        AND currency = 'CLP'
      ORDER BY COALESCE(NULLIF(btrim(account_key), ''), 'default'), recorded_at DESC, id DESC`,
  );

  let latestBankSnapshot: LatestBankSnapshotSummary | null = null;
  if (snapRes.rows.length > 0) {
    const bankRows = [...snapRes.rows].sort(
      (a, b) => b.recorded_at.getTime() - a.recorded_at.getTime() || b.id.localeCompare(a.id),
    );
    const latest = bankRows[0]!;
    const status: SourceCoverageStatus = bankRows.some((r) => r.status === 'failed')
      ? 'failed'
      : bankRows.some((r) => r.status === 'partial')
        ? 'partial'
        : 'complete';
    const earliestValidUntil = bankRows.reduce(
      (min, r) => (r.valid_until.getTime() < min.getTime() ? r.valid_until : min),
      latest.valid_until,
    );
    latestBankSnapshot = {
      id: latest.id,
      status,
      effectiveAt: latest.effective_at,
      validUntil: earliestValidUntil,
      recordedAt: latest.recorded_at,
    };
  }

  const oblRes = obligationIdFilter
    ? await client.query<ObligationRow>(
        `SELECT id, issuer_rut, folio, document_type, amount_clp, issued_at, effective_at, recorded_at
           FROM obligations
          WHERE id = $1`,
        [obligationIdFilter],
      )
    : await client.query<ObligationRow>(
        `SELECT id, issuer_rut, folio, document_type, amount_clp, issued_at, effective_at, recorded_at
           FROM obligations
          ORDER BY recorded_at DESC, id ASC`,
      );

  if (oblRes.rows.length === 0) {
    return { latestBankSnapshot, items: [] };
  }

  const obligationIds = oblRes.rows.map((r) => r.id);

  const cnRes = await client.query<{
    to_obligation_id: string;
    from_obligation_id: string;
    folio: string;
    amount_clp: string;
  }>(
    `SELECT
        ol.to_obligation_id,
        ol.from_obligation_id,
        cn.folio,
        cn.amount_clp
       FROM obligation_links ol
       JOIN obligations cn
         ON cn.tenant_id = ol.tenant_id
        AND cn.legal_entity_id = ol.legal_entity_id
        AND cn.id = ol.from_obligation_id
      WHERE ol.link_type = 'credit_note'
        AND ol.to_obligation_id = ANY($1::uuid[])
      ORDER BY ol.recorded_at ASC, cn.folio ASC`,
    [obligationIds],
  );
  const bankEvRes = await client.query<BankTxEvidenceRow>(
    `SELECT id, obligation_id, source_snapshot_id, payload, effective_at, recorded_at
       FROM evidence
      WHERE kind = 'bank_tx'
        AND obligation_id = ANY($1::uuid[])
      ORDER BY effective_at ASC, recorded_at ASC, id ASC`,
    [obligationIds],
  );
  const assRes = await client.query<{
    id: string;
    obligation_id: string;
    result: ControlResult;
    reason_code: string;
    summary: string;
    clean_valid_until: Date | null;
    recorded_at: Date;
  }>(
    `SELECT DISTINCT ON (obligation_id)
        id, obligation_id, result, reason_code, summary, clean_valid_until, recorded_at
       FROM assessments
      WHERE control_key = $1
        AND obligation_id = ANY($2::uuid[])
      ORDER BY obligation_id, recorded_at DESC`,
    [BANK_RECONCILIATION_CONTROL_KEY, obligationIds],
  );

  const cnByTarget = new Map<string, ReconciliationLinkedCreditNote[]>();
  for (const row of cnRes.rows) {
    const list = cnByTarget.get(row.to_obligation_id) ?? [];
    list.push({
      obligationId: row.from_obligation_id,
      folio: row.folio,
      amountClp: Number(row.amount_clp),
    });
    cnByTarget.set(row.to_obligation_id, list);
  }

  const assByObligation = new Map<string, ReconciliationLatestAssessment>();
  for (const row of assRes.rows) {
    assByObligation.set(row.obligation_id, {
      id: row.id,
      result: row.result,
      reasonCode: row.reason_code,
      summary: row.summary,
      cleanValidUntil: row.clean_valid_until,
      recordedAt: row.recorded_at,
    });
  }

  const paymentsByObligation = new Map<string, ReconciliationMatchedPayment[]>();
  for (const row of bankEvRes.rows) {
    const list = paymentsByObligation.get(row.obligation_id) ?? [];
    const bookedAt =
      row.payload.postedAt && !Number.isNaN(Date.parse(row.payload.postedAt))
        ? new Date(row.payload.postedAt)
        : row.effective_at;
    const reference =
      row.payload.referenceFolio ?? row.payload.description ?? '';
    list.push({
      evidenceId: row.id,
      txId: row.payload.txId || row.payload.fitId || row.id,
      amountClp: Number(row.payload.amountClp),
      bookedAt,
      counterpartyRut: row.payload.counterpartyRut ?? null,
      reference,
    });
    paymentsByObligation.set(row.obligation_id, list);
  }

  const items: ReconciliationItem[] = oblRes.rows.map((row) => {
    const amountClp = Number(row.amount_clp);
    const linkedCreditNotes = cnByTarget.get(row.id) ?? [];
    const creditNotesTotalClp = linkedCreditNotes.reduce((sum, cn) => sum + cn.amountClp, 0);
    const netPayableClp =
      row.document_type === 'dte_61' ? 0 : Math.max(0, amountClp - creditNotesTotalClp);
    const latestAssessment = assByObligation.get(row.id) ?? null;
    const rawPayments = paymentsByObligation.get(row.id) ?? [];
    const isDuplicate =
      latestAssessment?.reasonCode === 'DUPLICATE_PAYMENT_DETECTED' ||
      rawPayments.length >= 2;
    const matchedPayments = rawPayments.map((p) => ({
      ...p,
      isDuplicateFlag: isDuplicate,
    }));

    return {
      obligationId: row.id,
      issuerRut: row.issuer_rut,
      folio: row.folio,
      documentType: row.document_type,
      amountClp,
      issuedAt: row.issued_at,
      creditNotesTotalClp,
      netPayableClp,
      linkedCreditNotes,
      matchedPayments,
      latestAssessment,
    };
  });

  return {
    latestBankSnapshot,
    items: sortReconciliationItems(items),
  };
}

/**
 * Lists Control #2 (`cl.bank.reconciliation`) status for obligations in the current
 * tenant/legal-entity scope, ordered exception-first.
 */
export async function listReconciliationStatus(
  pool: pg.Pool,
  scope: TenantScope,
  options: {
    results?: ControlResult[];
    limit?: number;
  } = {},
): Promise<ReconciliationStatusList> {
  return withTenantTx(pool, scope, async (client) => {
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
    const status = await queryReconciliationItemsInTx(client);

    let filtered = status.items;
    if (options.results && options.results.length > 0) {
      const allowed = new Set(options.results);
      filtered = filtered.filter((item) =>
        item.latestAssessment
          ? allowed.has(item.latestAssessment.result)
          : allowed.has('missing_evidence'),
      );
    }

    return {
      latestBankSnapshot: status.latestBankSnapshot,
      items: filtered.slice(0, limit),
    };
  });
}

/**
 * Returns Control #2 (`cl.bank.reconciliation`) status for a single obligation in scope,
 * or `null` if the obligation does not exist in this tenant/legal-entity scope.
 */
export async function getObligationReconciliation(
  pool: pg.Pool,
  scope: TenantScope,
  obligationId: string,
): Promise<ObligationReconciliationDetail | null> {
  return withTenantTx(pool, scope, async (client) => {
    const status = await queryReconciliationItemsInTx(client, obligationId);
    const item = status.items[0];
    if (!item) return null;
    return {
      latestBankSnapshot: status.latestBankSnapshot,
      item,
    };
  });
}
