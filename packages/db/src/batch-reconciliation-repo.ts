import crypto from 'node:crypto';
import type pg from 'pg';
import {
  classifyBankMovementKind,
  evaluateBatchReconciliationDossiers,
  evaluateReconciliationControl,
  matchStatementMovementsToBatchesAndObligations,
  type AccountCurrencyControlTotals,
  type BankMovementKind,
  type BankTransactionInput,
  type CessionEvidence,
  type CreditNoteAdjustment,
  type DocumentType,
  type ExportedBatchForReconciliation,
  type Obligation,
  type ObligationReconciliationDossier,
  type PersistedAllocationRecord,
  type PriorDecision,
  type ReconciliationAllocationKind,
  type ReconciliationMatchRule,
  type ReconciliationResolutionType,
  type SourceCoverageStatus,
  type SourceSnapshot,
  type StatementMovementRecord,
  type StatementScopeSnapshot,
} from '@cotejo/core';
import { invalidateActiveApprovalBindingsInTx } from './approval-binding-repo.js';
import { RECORDED_BY_MAX_LENGTH, normalizeOptionalText } from './bitemporal-repo.js';
import { withTenantTx, type TenantScope } from './client.js';
import {
  applyConfirmedRefundOffsetsToBankTxInputs,
  BANK_RECONCILIATION_CONTROL_KEY,
  coalesceVerifiedInstallmentOutflows,
  isSyntheticFitId,
  loadEffectiveRefundAttributionInTx,
  loadEffectiveRefundOffsetsInTx,
  loadInstallmentBackedObligationIdsInTx,
  type BankTxEvidencePayload,
  type IngestBankTransactionRecord,
} from './reconciliation-repo.js';

const SUPERSEDING_RECONCILIATION_REASONS: ReadonlySet<string> = new Set([
  'DUPLICATE_PAYMENT_DETECTED',
  'OVERPAYMENT_IGNORING_CREDIT_NOTE',
  'OVERPAYMENT_DETECTED',
  'CREDIT_NOTE_INOPONIBLE_POST_CESSION',
  'CREDIT_NOTE_EXCEEDS_OBLIGATION',
]);

export interface ImportBatchReconciliationStatementInput {
  accountKey?: string | undefined;
  currency?: string | undefined;
  windowStart?: Date | null | undefined;
  windowEnd?: Date | null | undefined;
  status: SourceCoverageStatus;
  effectiveAt: Date;
  validUntil: Date;
  payloadSha256: string;
  recordedBy?: string | null | undefined;
  transactions: readonly IngestBankTransactionRecord[];
}

export interface ImportBatchReconciliationStatementResult {
  runId: string;
  snapshotId: string;
  accountKey: string;
  currency: string;
  insertedMovements: number;
  deduplicatedMovements: number;
  autoAllocationsCount: number;
  ambiguousHoldsCount: number;
  reevaluatedObligationIds: string[];
  dossiers: ObligationReconciliationDossier[];
  controlTotalsByAccount: AccountCurrencyControlTotals[];
  unresolvedAmbiguities: PersistedAllocationRecord[];
  paymentInstructionsEmitted: 0;
}

export interface ResolveAmbiguousMovementInput {
  movementId: string;
  resolutionType: ReconciliationResolutionType;
  allocations: ReadonlyArray<{ obligationId: string; amountClp: number }>;
  causeCode: string;
  rationale: string;
  actorId: string;
}

export interface ResolveAmbiguousMovementResult {
  runId: string;
  movementId: string;
  resolutionType: ReconciliationResolutionType;
  insertedAllocationIds: string[];
  reevaluatedObligationIds: string[];
  dossiers: ObligationReconciliationDossier[];
  controlTotalsByAccount: AccountCurrencyControlTotals[];
  unresolvedAmbiguities: PersistedAllocationRecord[];
  paymentInstructionsEmitted: 0;
}

export interface BatchReconciliationOverview {
  evaluatedAt: string;
  dossiers: ObligationReconciliationDossier[];
  controlTotalsByAccount: AccountCurrencyControlTotals[];
  unresolvedAmbiguities: PersistedAllocationRecord[];
  paymentInstructionsEmitted: 0;
}

async function dbNow(client: pg.PoolClient): Promise<Date> {
  const res = await client.query<{ ts: Date }>('SELECT clock_timestamp() AS ts');
  return res.rows[0]!.ts;
}

function buildMovementDedupKey(
  tx: IngestBankTransactionRecord,
  occurrenceIndex: number,
): string {
  const fitId = (tx.fitId ?? tx.id).trim();
  if (!isSyntheticFitId(fitId) && fitId.length > 0) {
    return `fitId:${fitId}`;
  }
  if (tx.rawHash && tx.rawHash.trim().length > 0) {
    return `rawHash:${tx.rawHash.trim()}#${occurrenceIndex}`;
  }
  return `id:${tx.id}`;
}

async function loadLedgerStateInTx(
  client: pg.PoolClient,
  cutoff: Date,
  snapshotCurrencyOverrides?: ReadonlyMap<string, string>,
) {
  // Run sequentially on the single transaction client (pg@9 deprecates concurrent queries per client)
  const oblRes = await client.query<{
    id: string;
    issuer_rut: string;
    folio: string;
    document_type: DocumentType;
    amount_clp: string;
    issued_at: Date;
    effective_at: Date;
    recorded_at: Date;
  }>(
    `SELECT id, issuer_rut, folio, document_type, amount_clp, issued_at, effective_at, recorded_at
       FROM obligations
      WHERE recorded_at <= $1
      ORDER BY id ASC`,
    [cutoff],
  );
  const cnRes = await client.query<{
    from_obligation_id: string;
    to_obligation_id: string;
    link_recorded_at: Date;
    cn_folio: string;
    cn_issuer_rut: string;
    cn_amount_clp: string;
    cn_issued_at: Date;
    cn_effective_at: Date;
    cn_recorded_at: Date;
  }>(
    `SELECT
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
        AND cn.recorded_at <= $1`,
    [cutoff],
  );
  const batchRes = await client.query<{
    id: string;
    total_amount_clp: string;
    recorded_at: Date;
  }>(
    `SELECT id, total_amount_clp, recorded_at
       FROM payment_batches
      WHERE recorded_at <= $1
      ORDER BY recorded_at DESC, id ASC`,
    [cutoff],
  );
  const batchItemRes = await client.query<{
    batch_id: string;
    obligation_id: string;
    net_amount_clp: string;
  }>(
    `SELECT batch_id, obligation_id, net_amount_clp
       FROM payment_batch_items
      WHERE recorded_at <= $1
      ORDER BY obligation_id ASC`,
    [cutoff],
  );
  const snapRes = await client.query<{
    id: string;
    status: SourceCoverageStatus;
    account_key: string | null;
    currency: string;
    window_start: Date | null;
    window_end: Date | null;
    effective_at: Date;
    valid_until: Date;
    recorded_at: Date;
  }>(
    `SELECT id, status, account_key, currency, window_start, window_end, effective_at, valid_until, recorded_at
       FROM source_snapshots
      WHERE source = 'bank_feed'
        AND recorded_at <= $1
      ORDER BY recorded_at DESC, id ASC`,
    [cutoff],
  );
  const movRes = await client.query<{
    id: string;
    source_snapshot_id: string;
    account_key: string;
    currency: string;
    fit_id: string;
    dedup_key: string;
    raw_hash: string | null;
    occurrence_index: number | null;
    direction: 'outflow' | 'inflow';
    movement_kind: BankMovementKind;
    amount_clp: string;
    posted_at: Date;
    counterparty_rut: string | null;
    counterparty_name: string;
    description: string;
    reference_folio: string | null;
    recorded_at: Date;
  }>(
    `SELECT id, source_snapshot_id, account_key, currency, fit_id, dedup_key,
            raw_hash, occurrence_index,
            direction, movement_kind, amount_clp, posted_at,
            counterparty_rut, counterparty_name, description, reference_folio, recorded_at
       FROM bank_statement_movements
      WHERE recorded_at <= $1
      ORDER BY posted_at ASC, id ASC`,
    [cutoff],
  );
  const allocRes = await client.query<{
    id: string;
    movement_id: string | null;
    obligation_id: string | null;
    batch_id: string | null;
    allocation_kind: ReconciliationAllocationKind;
    match_rule: ReconciliationMatchRule;
    allocated_amount_clp: string;
    candidate_obligation_ids: string[];
    ambiguity_reason: string | null;
    resolution_type: ReconciliationResolutionType | null;
    cause_code: string;
    rationale: string | null;
    actor_id: string;
    supersedes_allocation_id: string | null;
    recorded_at: Date;
  }>(
    `SELECT id, movement_id, obligation_id, batch_id, allocation_kind, match_rule,
            allocated_amount_clp, candidate_obligation_ids, ambiguity_reason,
            resolution_type, cause_code, rationale, actor_id, supersedes_allocation_id, recorded_at
       FROM reconciliation_allocations
      WHERE recorded_at <= $1
      ORDER BY recorded_at ASC, id ASC`,
    [cutoff],
  );
  const runCurRes = await client.query<{ source_snapshot_id: string; currency: string }>(
    `SELECT DISTINCT ON (source_snapshot_id) source_snapshot_id, currency
       FROM reconciliation_runs
      WHERE source_snapshot_id IS NOT NULL
        AND recorded_at <= $1
      ORDER BY source_snapshot_id, recorded_at DESC, id DESC`,
    [cutoff],
  );

  const obligations: Obligation[] = oblRes.rows.map((r) => ({
    id: r.id,
    issuerRut: r.issuer_rut,
    folio: r.folio,
    documentType: r.document_type,
    amountClp: Number(r.amount_clp),
    issuedAt: r.issued_at,
    effectiveAt: r.effective_at,
    recordedAt: r.recorded_at,
  }));

  const creditNotes: CreditNoteAdjustment[] = cnRes.rows.map((r) => ({
    id: r.from_obligation_id,
    obligationId: r.to_obligation_id,
    folio: r.cn_folio,
    issuerRut: r.cn_issuer_rut,
    amountClp: Number(r.cn_amount_clp),
    issuedAt: r.cn_issued_at,
    effectiveAt: r.cn_effective_at,
    recordedAt:
      r.link_recorded_at.getTime() >= r.cn_recorded_at.getTime()
        ? r.link_recorded_at
        : r.cn_recorded_at,
  }));

  const itemsByBatch = new Map<string, Array<{ obligationId: string; netAmountClp: number }>>();
  for (const bi of batchItemRes.rows) {
    const list = itemsByBatch.get(bi.batch_id) ?? [];
    list.push({ obligationId: bi.obligation_id, netAmountClp: Number(bi.net_amount_clp) });
    itemsByBatch.set(bi.batch_id, list);
  }
  const exportedBatches: ExportedBatchForReconciliation[] = batchRes.rows.map((b) => ({
    batchId: b.id,
    totalAmountClp: Number(b.total_amount_clp),
    recordedAt: b.recorded_at,
    currency: 'CLP',
    items: itemsByBatch.get(b.id) ?? [],
  }));

  const snapshotCurrencyBySnap = new Map<string, string>();
  for (const r of runCurRes.rows) {
    snapshotCurrencyBySnap.set(r.source_snapshot_id, r.currency.toUpperCase());
  }
  for (const m of movRes.rows) {
    if (!snapshotCurrencyBySnap.has(m.source_snapshot_id)) {
      snapshotCurrencyBySnap.set(m.source_snapshot_id, m.currency.toUpperCase());
    }
  }
  if (snapshotCurrencyOverrides) {
    for (const [sid, cur] of snapshotCurrencyOverrides.entries()) {
      snapshotCurrencyBySnap.set(sid, cur.toUpperCase());
    }
  }

  const snapshots: StatementScopeSnapshot[] = snapRes.rows.map((s) => ({
    id: s.id,
    accountKey: s.account_key?.trim() || 'default',
    currency: snapshotCurrencyBySnap.get(s.id) ?? (s.currency?.trim().toUpperCase() || 'CLP'),
    status: s.status,
    windowStart: s.window_start,
    windowEnd: s.window_end,
    effectiveAt: s.effective_at,
    validUntil: s.valid_until,
    recordedAt: s.recorded_at,
  }));

  const movementMetaById = new Map<
    string,
    { rawHash: string | null; occurrenceIndex: number | null }
  >();
  const movements: StatementMovementRecord[] = movRes.rows.map((m) => {
    movementMetaById.set(m.id, {
      rawHash: m.raw_hash,
      occurrenceIndex: m.occurrence_index,
    });
    return {
      id: m.id,
      sourceSnapshotId: m.source_snapshot_id,
      accountKey: m.account_key,
      currency: m.currency,
      fitId: m.fit_id,
      dedupKey: m.dedup_key,
      direction: m.direction,
      movementKind: m.movement_kind,
      amountClp: Number(m.amount_clp),
      postedAt: m.posted_at,
      counterpartyRut: m.counterparty_rut,
      counterpartyName: m.counterparty_name,
      description: m.description,
      referenceFolio: m.reference_folio,
      recordedAt: m.recorded_at,
    };
  });

  const allocations: PersistedAllocationRecord[] = allocRes.rows.map((a) => ({
    id: a.id,
    movementId: a.movement_id,
    obligationId: a.obligation_id,
    batchId: a.batch_id,
    allocationKind: a.allocation_kind,
    matchRule: a.match_rule,
    allocatedAmountClp: Number(a.allocated_amount_clp),
    candidateObligationIds: a.candidate_obligation_ids ?? [],
    ambiguityReason: a.ambiguity_reason,
    resolutionType: a.resolution_type,
    causeCode: a.cause_code,
    rationale: a.rationale,
    actorId: a.actor_id,
    supersedesAllocationId: a.supersedes_allocation_id,
    recordedAt: a.recorded_at,
  }));

  // Load legacy-only `evidence` (`kind = 'bank_tx'`) outflows (imported via `/api/ingest/bank-statement`
  // without a corresponding payment row in `reconciliation_allocations`) so the matcher starts with
  // accurate opening balances and never masks competing subsets or causes overpayments.
  const legacyEvRes = await client.query<{
    id: string;
    obligation_id: string;
    payload: BankTxEvidencePayload;
    effective_at: Date;
    recorded_at: Date;
  }>(
    `SELECT id, obligation_id, payload, effective_at, recorded_at
       FROM evidence
      WHERE kind = 'bank_tx'
        AND obligation_id IS NOT NULL
        AND COALESCE(payload->>'direction', 'outflow') = 'outflow'
        AND COALESCE(payload->>'reversed', 'false') <> 'true'
        AND (payload->>'amountClp') ~ '^[0-9]+$'
        AND recorded_at <= $1
      ORDER BY effective_at ASC, recorded_at ASC, id ASC`,
    [cutoff],
  );

  const movByIdForDedup = new Map(movements.map((m) => [m.id, m]));
  const legacyEvByObl = new Map<string, typeof legacyEvRes.rows>();
  for (const ev of legacyEvRes.rows) {
    const list = legacyEvByObl.get(ev.obligation_id) ?? [];
    list.push(ev);
    legacyEvByObl.set(ev.obligation_id, list);
  }
  const representedEvidenceIds = new Set<string>();
  for (const a of allocations) {
    if (!a.obligationId || !a.movementId) continue;
    const isPay =
      a.allocationKind === 'payment_match' ||
      a.allocationKind === 'grouped_payment_split' ||
      (a.allocationKind === 'human_resolution' && a.resolutionType === 'assign_obligations');
    if (!isPay) continue;
    const mov = movByIdForDedup.get(a.movementId);
    if (!mov || (mov.currency || 'CLP').toUpperCase() !== 'CLP') continue;
    const oblEvs = legacyEvByObl.get(a.obligationId);
    if (!oblEvs || oblEvs.length === 0) continue;

    const meta = movementMetaById.get(mov.id);
    const movFit = mov.fitId.trim();
    const movAcct = mov.accountKey.trim() || null;
    const movHash = meta?.rawHash?.trim() || null;
    const movOcc = meta?.occurrenceIndex ?? null;
    const synthetic = isSyntheticFitId(movFit);

    const matchesIdentity = (ev: (typeof oblEvs)[number]): boolean => {
      if (representedEvidenceIds.has(ev.id)) return false;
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

    const matchedEv =
      oblEvs.find(
        (ev) =>
          matchesIdentity(ev) &&
          movAcct !== null &&
          (ev.payload.accountKey?.trim() || null) === movAcct,
      ) ?? oblEvs.find(matchesIdentity);
    if (matchedEv) {
      representedEvidenceIds.add(matchedEv.id);
    }
  }

  const legacyOpeningAllocations: PersistedAllocationRecord[] = [];
  const legacyPostedAtById = new Map<string, Date>();
  const legacyUnrepresentedEvidence: Array<{
    evidenceId: string;
    syntheticAllocId: string;
    obligationId: string;
    amountClp: number;
    postedAt: Date;
    accountKey: string | null;
    fitId: string;
    rawHash: string | null;
    occurrenceIndex: number | null;
  }> = [];
  for (const ev of legacyEvRes.rows) {
    if (representedEvidenceIds.has(ev.id)) continue;
    const postedAt =
      ev.payload.postedAt && !Number.isNaN(Date.parse(ev.payload.postedAt))
        ? new Date(ev.payload.postedAt)
        : ev.effective_at;
    const syntheticMovId = `legacy-ev:${ev.id}`;
    legacyPostedAtById.set(syntheticMovId, postedAt);
    legacyUnrepresentedEvidence.push({
      evidenceId: ev.id,
      syntheticAllocId: syntheticMovId,
      obligationId: ev.obligation_id,
      amountClp: Number(ev.payload.amountClp),
      postedAt,
      accountKey: ev.payload.accountKey?.trim() || null,
      fitId: (ev.payload.fitId || ev.payload.txId || '').trim(),
      rawHash: ev.payload.rawHash?.trim() || null,
      occurrenceIndex: ev.payload.occurrenceIndex ?? null,
    });
    legacyOpeningAllocations.push({
      id: syntheticMovId,
      movementId: syntheticMovId,
      obligationId: ev.obligation_id,
      batchId: null,
      allocationKind: 'payment_match',
      matchRule: 'unique_exact_net_amount_and_rut',
      allocatedAmountClp: Number(ev.payload.amountClp),
      candidateObligationIds: [ev.obligation_id],
      ambiguityReason: null,
      resolutionType: null,
      causeCode: 'LEGACY_BANK_TX_OPENING_BALANCE',
      rationale: null,
      actorId: 'system',
      supersedesAllocationId: null,
      recordedAt: ev.recorded_at,
    });
  }

  return {
    obligations,
    creditNotes,
    exportedBatches,
    snapshots,
    movements,
    movementMetaById,
    allocations,
    legacyOpeningAllocations,
    legacyPostedAtById,
    legacyUnrepresentedEvidence,
  };
}

/**
 * Computes any in-memory live proposals for BOTH unresolved `ambiguous_hold` rows AND
 * entirely unallocated `bank_statement_movements` when newly eligible invoices/batches have
 * arrived after the statement was imported (fail-closed safety net even before persistence).
 */
function computeLiveUnpersistedProposals(
  ledger: Awaited<ReturnType<typeof loadLedgerStateInTx>>,
): {
  activeHoldById: Map<string, PersistedAllocationRecord>;
  refreshedHoldProposals: ReturnType<typeof matchStatementMovementsToBatchesAndObligations>;
  newUnallocatedProposals: ReturnType<typeof matchStatementMovementsToBatchesAndObligations>;
} {
  const supersededIds = new Set<string>();
  const resolvedMovementIds = new Set<string>();
  for (const a of ledger.allocations) {
    if (a.supersedesAllocationId) supersededIds.add(a.supersedesAllocationId);
    if (a.movementId && a.allocationKind !== 'ambiguous_hold') {
      resolvedMovementIds.add(a.movementId);
    }
  }
  const activeHoldById = new Map<string, PersistedAllocationRecord>();
  for (const a of ledger.allocations) {
    if (a.allocationKind === 'ambiguous_hold' && !supersededIds.has(a.id)) {
      activeHoldById.set(a.id, a);
    }
  }
  const candidateMovements = ledger.movements.filter((m) => !resolvedMovementIds.has(m.id));
  if (candidateMovements.length === 0) {
    return { activeHoldById, refreshedHoldProposals: [], newUnallocatedProposals: [] };
  }
  const proposals = matchStatementMovementsToBatchesAndObligations({
    obligations: ledger.obligations,
    creditNotes: ledger.creditNotes,
    exportedBatches: ledger.exportedBatches,
    existingAllocations: [...ledger.allocations, ...ledger.legacyOpeningAllocations],
    newMovements: candidateMovements,
    movementPostedAtById: new Map([
      ...ledger.movements.map((m) => [m.id, m.postedAt] as const),
      ...ledger.legacyPostedAtById.entries(),
    ]),
  });

  const refreshedHoldProposals = proposals.filter(
    (p) => p.allocationKind === 'ambiguous_hold' && Boolean(p.supersedesAllocationId),
  );
  const newUnallocatedProposals = proposals.filter((p) => !p.supersedesAllocationId);
  return { activeHoldById, refreshedHoldProposals, newUnallocatedProposals };
}

/**
 * Evaluates batch reconciliation dossiers and control totals including deduplicated legacy
 * `bank_tx` payments, their movement chronology, and live candidate-scope refreshes for
 * unresolved `ambiguous_hold` rows when new invoices arrive.
 */
function evaluateLedgerDossiers(
  ledger: Awaited<ReturnType<typeof loadLedgerStateInTx>>,
  evaluatedAt: Date,
  defaults: { defaultAccountKey?: string; defaultCurrency?: string } = {},
) {
  const { activeHoldById, refreshedHoldProposals, newUnallocatedProposals } =
    computeLiveUnpersistedProposals(ledger);
  const projectedRefreshedHolds: PersistedAllocationRecord[] = refreshedHoldProposals.map((p) => {
    const prior = p.supersedesAllocationId ? activeHoldById.get(p.supersedesAllocationId) : null;
    return {
      id: prior ? `${prior.id}:refreshed` : `refreshed:${p.movementId}`,
      movementId: p.movementId,
      obligationId: null,
      batchId: null,
      allocationKind: 'ambiguous_hold',
      matchRule: 'ambiguous_hold',
      allocatedAmountClp: p.allocatedAmountClp,
      candidateObligationIds: p.candidateObligationIds,
      ambiguityReason: p.ambiguityReason,
      resolutionType: null,
      causeCode: p.causeCode,
      rationale: null,
      actorId: prior?.actorId ?? 'system',
      supersedesAllocationId: p.supersedesAllocationId ?? null,
      recordedAt: prior?.recordedAt ?? evaluatedAt,
    };
  });
  const projectedNewUnallocated: PersistedAllocationRecord[] = newUnallocatedProposals.map(
    (p, idx) => ({
      id: `live-unallocated:${p.movementId}:${idx}`,
      movementId: p.movementId,
      obligationId: p.obligationId,
      batchId: p.batchId,
      allocationKind: p.allocationKind,
      matchRule: p.matchRule,
      allocatedAmountClp: p.allocatedAmountClp,
      candidateObligationIds: p.candidateObligationIds,
      ambiguityReason: p.ambiguityReason,
      resolutionType: null,
      causeCode: p.causeCode,
      rationale: null,
      actorId: 'system',
      supersedesAllocationId: null,
      recordedAt: evaluatedAt,
    }),
  );
  return evaluateBatchReconciliationDossiers({
    obligations: ledger.obligations,
    creditNotes: ledger.creditNotes,
    exportedBatches: ledger.exportedBatches,
    snapshots: ledger.snapshots,
    movements: ledger.movements,
    allocations: [
      ...ledger.allocations,
      ...projectedRefreshedHolds,
      ...projectedNewUnallocated,
      ...ledger.legacyOpeningAllocations,
    ],
    movementPostedAtById: ledger.legacyPostedAtById,
    evaluatedAt,
    ...defaults,
  });
}

/**
 * Re-evaluates Control #2 (`cl.bank.reconciliation`) for the affected obligations inside
 * the caller's serialized transaction, persisting immutable `assessments` + `assessment_evidence`
 * and superseding stale `approve_for_payment` decisions on payment conflicts without EVER
 * emitting payment instructions.
 */
async function reevaluateAffectedControl2InTx(
  client: pg.PoolClient,
  scope: TenantScope,
  now: Date,
  affectedObligationIds: readonly string[],
  actorId: string,
): Promise<string[]> {
  const uniqueIds = Array.from(new Set(affectedObligationIds)).sort();
  if (uniqueIds.length === 0) return [];

  const oblRes = await client.query<{
    id: string;
    issuer_rut: string;
    folio: string;
    document_type: DocumentType;
    amount_clp: string;
    issued_at: Date;
    effective_at: Date;
    recorded_at: Date;
  }>(
    `SELECT id, issuer_rut, folio, document_type, amount_clp, issued_at, effective_at, recorded_at
       FROM obligations
      WHERE id = ANY($1::uuid[])
      ORDER BY id ASC`,
    [uniqueIds],
  );
  const cnRes = await client.query<{
    from_obligation_id: string;
    to_obligation_id: string;
    link_recorded_at: Date;
    cn_folio: string;
    cn_issuer_rut: string;
    cn_amount_clp: string;
    cn_issued_at: Date;
    cn_effective_at: Date;
    cn_recorded_at: Date;
  }>(
    `SELECT ol.from_obligation_id, ol.to_obligation_id, ol.recorded_at AS link_recorded_at,
            cn.folio AS cn_folio, cn.issuer_rut AS cn_issuer_rut, cn.amount_clp AS cn_amount_clp,
            cn.issued_at AS cn_issued_at, cn.effective_at AS cn_effective_at, cn.recorded_at AS cn_recorded_at
       FROM obligation_links ol
       JOIN obligations cn
         ON cn.tenant_id = ol.tenant_id
        AND cn.legal_entity_id = ol.legal_entity_id
        AND cn.id = ol.from_obligation_id
      WHERE ol.link_type = 'credit_note'
        AND ol.to_obligation_id = ANY($1::uuid[])`,
    [uniqueIds],
  );
  const cesRes = await client.query<{
    id: string;
    obligation_id: string;
    source_snapshot_id: string;
    payload: { cessionaireRut: string; cessionaireName: string };
    effective_at: Date;
    recorded_at: Date;
  }>(
    `SELECT id, obligation_id, source_snapshot_id, payload, effective_at, recorded_at
       FROM evidence
      WHERE kind = 'sii_rpetc_cession'
        AND obligation_id = ANY($1::uuid[])`,
    [uniqueIds],
  );
  const snapRes = await client.query<{
    id: string;
    source: SourceSnapshot['source'];
    status: SourceSnapshot['status'];
    effective_at: Date;
    recorded_at: Date;
    valid_until: Date;
  }>(
    `SELECT id, source, status, effective_at, recorded_at, valid_until
       FROM source_snapshots
      WHERE source = 'bank_feed'
        AND currency = 'CLP'
      ORDER BY recorded_at DESC, id ASC`,
  );
  const evRes = await client.query<{
    id: string;
    obligation_id: string;
    source_snapshot_id: string;
    payload: BankTxEvidencePayload;
    effective_at: Date;
    recorded_at: Date;
  }>(
    `SELECT id, obligation_id, source_snapshot_id, payload, effective_at, recorded_at
       FROM evidence
      WHERE kind = 'bank_tx'
        AND obligation_id = ANY($1::uuid[])
      ORDER BY effective_at ASC, recorded_at ASC, id ASC`,
    [uniqueIds],
  );
  const decRes = await client.query<{
    id: string;
    obligation_id: string;
    assessment_id: string;
    assessment_result: PriorDecision['assessmentResult'];
    action: PriorDecision['action'];
    status: PriorDecision['status'];
    recorded_at: Date;
  }>(
    `SELECT
        d.id, d.obligation_id, d.assessment_id, a.result AS assessment_result,
        d.action, latest_ev.status, d.recorded_at
       FROM decisions d
       JOIN assessments a
         ON a.tenant_id = d.tenant_id
        AND a.legal_entity_id = d.legal_entity_id
        AND a.id = d.assessment_id
       JOIN LATERAL (
         SELECT de.status
           FROM decision_events de
          WHERE de.tenant_id = d.tenant_id
            AND de.legal_entity_id = d.legal_entity_id
            AND de.decision_id = d.id
          ORDER BY de.recorded_at DESC, de.id DESC
          LIMIT 1
       ) latest_ev ON TRUE
      WHERE d.obligation_id = ANY($1::uuid[])`,
    [uniqueIds],
  );
  const refundAttribution = await loadEffectiveRefundAttributionInTx(client, {
    obligationIds: uniqueIds,
  });
  const installmentBackedOblIds = await loadInstallmentBackedObligationIdsInTx(client, {
    obligationIds: uniqueIds,
  });

  const snapshots: SourceSnapshot[] = snapRes.rows.map((r) => ({
    id: r.id,
    source: r.source,
    status: r.status,
    effectiveAt: r.effective_at,
    recordedAt: r.recorded_at,
    validUntil: r.valid_until,
  }));
  const validSnapshotIds = new Set([
    ...snapshots.map((s) => s.id),
    ...evRes.rows.map((e) => e.source_snapshot_id),
    ...cesRes.rows.map((c) => c.source_snapshot_id),
  ]);

  const creditNotes: CreditNoteAdjustment[] = cnRes.rows.map((r) => ({
    id: r.from_obligation_id,
    obligationId: r.to_obligation_id,
    folio: r.cn_folio,
    issuerRut: r.cn_issuer_rut,
    amountClp: Number(r.cn_amount_clp),
    issuedAt: r.cn_issued_at,
    effectiveAt: r.cn_effective_at,
    recordedAt:
      r.link_recorded_at.getTime() >= r.cn_recorded_at.getTime()
        ? r.link_recorded_at
        : r.cn_recorded_at,
  }));

  const cessions: CessionEvidence[] = cesRes.rows.map((r) => ({
    id: r.id,
    obligationId: r.obligation_id,
    cessionaireRut: r.payload.cessionaireRut,
    cessionaireName: r.payload.cessionaireName,
    effectiveAt: r.effective_at,
    recordedAt: r.recorded_at,
    sourceSnapshotId: r.source_snapshot_id,
  }));

  // Apply confirmed refunds/rejections via the shared Control #2 projection helper
  const rawBankTxInputs: BankTransactionInput[] = evRes.rows.map((r) => ({
    id: r.id,
    sourceSnapshotId: r.source_snapshot_id,
    fitId: r.payload.fitId || r.payload.txId || r.id,
    direction: r.payload.direction ?? 'outflow',
    amountClp: Number(r.payload.amountClp),
    postedAt:
      r.payload.postedAt && !Number.isNaN(Date.parse(r.payload.postedAt))
        ? new Date(r.payload.postedAt)
        : r.effective_at,
    recordedAt: r.recorded_at,
    counterpartyRut: r.payload.counterpartyRut ?? null,
    counterpartyName: r.payload.counterpartyName ?? '',
    description: r.payload.description ?? '',
    referenceFolio: r.payload.referenceFolio ?? null,
    matchedObligationId: r.obligation_id,
    reversed: Boolean(r.payload.reversed),
  }));
  const cnTotalByObl = new Map<string, number>();
  for (const cn of creditNotes) {
    cnTotalByObl.set(cn.obligationId, (cnTotalByObl.get(cn.obligationId) ?? 0) + cn.amountClp);
  }
  const netPayableByObl = new Map<string, number>();
  for (const row of oblRes.rows) {
    netPayableByObl.set(
      row.id,
      Math.max(0, Number(row.amount_clp) - (cnTotalByObl.get(row.id) ?? 0)),
    );
  }

  const bankTxInputs = coalesceVerifiedInstallmentOutflows(
    applyConfirmedRefundOffsetsToBankTxInputs(rawBankTxInputs, refundAttribution),
    netPayableByObl,
    installmentBackedOblIds,
  );
  const validEvidenceIds = new Set([
    ...evRes.rows.map((e) => e.id),
    ...cesRes.rows.map((c) => c.id),
  ]);

  const priorByObl = new Map<string, PriorDecision[]>();
  for (const d of decRes.rows) {
    const list = priorByObl.get(d.obligation_id) ?? [];
    list.push({
      id: d.id,
      assessmentId: d.assessment_id,
      assessmentResult: d.assessment_result,
      action: d.action,
      status: d.status,
      recordedAt: d.recorded_at,
    });
    priorByObl.set(d.obligation_id, list);
  }

  const companyRutRes = await client.query<{ value: string }>(
    `SELECT value
       FROM tax_identifiers
      WHERE tenant_id = $1
        AND legal_entity_id = $2
        AND scheme = 'CL_RUT'
        AND recorded_at <= $3
      ORDER BY recorded_at DESC, id DESC
      LIMIT 1`,
    [scope.tenantId, scope.legalEntityId, now],
  );
  const companyRut = companyRutRes.rows[0]?.value ?? null;

  const reevaluated: string[] = [];
  for (const row of oblRes.rows) {
    const obligation: Obligation = {
      id: row.id,
      issuerRut: row.issuer_rut,
      folio: row.folio,
      documentType: row.document_type,
      amountClp: Number(row.amount_clp),
      issuedAt: row.issued_at,
      effectiveAt: row.effective_at,
      recordedAt: row.recorded_at,
    };

    const assessment = evaluateReconciliationControl({
      companyRut,
      obligation,
      asOfRecordedAt: now,
      evaluatedAt: now,
      snapshots,
      bankTransactions: bankTxInputs,
      creditNotes,
      cessions,
      priorDecisions: priorByObl.get(obligation.id) ?? [],
    });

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
        BANK_RECONCILIATION_CONTROL_KEY,
        assessment.result,
        assessment.reasonCode,
        assessment.summary,
        assessment.cleanValidUntil,
        now,
        now,
      ],
    );

    const linkedSnaps = assessment.snapshotIds.filter((id) => validSnapshotIds.has(id));
    const linkedEvs = assessment.evidenceIds.filter((id) => validEvidenceIds.has(id));
    for (const sid of linkedSnaps) {
      await client.query(
        `INSERT INTO assessment_evidence
          (tenant_id, legal_entity_id, assessment_id, source_snapshot_id, evidence_id)
         VALUES ($1, $2, $3, $4, NULL)`,
        [scope.tenantId, scope.legalEntityId, assessmentId, sid],
      );
    }
    for (const eid of linkedEvs) {
      await client.query(
        `INSERT INTO assessment_evidence
          (tenant_id, legal_entity_id, assessment_id, source_snapshot_id, evidence_id)
         VALUES ($1, $2, $3, NULL, $4)`,
        [scope.tenantId, scope.legalEntityId, assessmentId, eid],
      );
    }

    if (
      assessment.result === 'exception' &&
      SUPERSEDING_RECONCILIATION_REASONS.has(assessment.reasonCode) &&
      assessment.invalidatesPriorDecisionIds.length > 0
    ) {
      for (const decId of assessment.invalidatesPriorDecisionIds) {
        await client.query(
          `INSERT INTO decision_events
            (tenant_id, legal_entity_id, id, decision_id, status, caused_by_assessment_id, reason, recorded_at)
           VALUES ($1, $2, $3, $4, 'superseded_by_recheck', $5, $6, $7)`,
          [
            scope.tenantId,
            scope.legalEntityId,
            crypto.randomUUID(),
            decId,
            assessmentId,
            `Auto-superseded by batch reconciliation control (${assessment.reasonCode})`,
            now,
          ],
        );
      }
      await invalidateActiveApprovalBindingsInTx(client, scope, {
        obligationId: obligation.id,
        reasonCode: assessment.reasonCode,
        changeCodes: ['EVIDENCE_CHANGED'],
        causedByAssessmentId: assessmentId,
        actorId,
        now,
      });
    }

    reevaluated.push(obligation.id);
  }

  return reevaluated;
}

/**
 * Mirrors an allocated outflow into `evidence` (`kind = 'bank_tx'`) using the EXACT same
 * movement identity (`fitId`, `rawHash`, `occurrenceIndex`) and deduplication semantics as
 * `ingestBankStatementAndReconcile` (`reconciliation-repo.ts`), so importing the same
 * statement through BOTH `/api/ingest/bank-statement` and `/api/reconciliation/statements/import`
 * never duplicates `bank_tx` evidence or produces phantom duplicate payments.
 */
async function mirrorBankTxEvidenceInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  now: Date,
  params: {
    obligationId: string;
    movement: StatementMovementRecord;
    rawHash?: string | null | undefined;
    occurrenceIndex?: number | null | undefined;
    allocatedAmountClp: number;
    matchStrategy: 'explicit_link' | 'folio_and_rut' | 'exact_net_amount_and_rut';
    reversed?: boolean;
  },
): Promise<void> {
  const fitId = params.movement.fitId.trim();
  const accountKey = params.movement.accountKey.trim() || 'default';
  const rawHash = params.rawHash?.trim() || null;
  const occurrenceIndex = params.occurrenceIndex ?? null;
  const synthetic = isSyntheticFitId(fitId);

  // Scope dedup by `accountKey` while remaining compatible with legacy `/api/ingest/bank-statement`
  // rows (which have `payload->>'accountKey' IS NULL`): same-account or legacy rows deduplicate,
  // whereas distinct bank accounts sharing the same operation ID (e.g. `OP-1`) are preserved.
  if (synthetic && rawHash && occurrenceIndex !== null) {
    const existingByOcc = await client.query<{ id: string }>(
      `SELECT id
         FROM evidence
        WHERE kind = 'bank_tx'
          AND obligation_id = $1
          AND payload->>'rawHash' = $2
          AND COALESCE(payload->>'occurrenceIndex', '0') = $3
          AND (payload->>'accountKey' IS NULL OR payload->>'accountKey' = $4)
        LIMIT 1`,
      [params.obligationId, rawHash, String(occurrenceIndex), accountKey],
    );
    if (existingByOcc.rows[0]) return;
  } else {
    const existingByFit = await client.query<{ id: string }>(
      `SELECT id
         FROM evidence
        WHERE kind = 'bank_tx'
          AND obligation_id = $1
          AND (payload->>'fitId' = $2 OR payload->>'txId' = $2)
          AND (payload->>'accountKey' IS NULL OR payload->>'accountKey' = $3)
        LIMIT 1`,
      [params.obligationId, fitId, accountKey],
    );
    if (existingByFit.rows[0]) return;
  }

  const payload: BankTxEvidencePayload = {
    txId: fitId,
    fitId,
    accountKey,
    ...(rawHash ? { rawHash } : {}),
    ...(occurrenceIndex !== null ? { occurrenceIndex } : {}),
    direction: params.movement.direction,
    amountClp: params.allocatedAmountClp,
    postedAt: params.movement.postedAt.toISOString(),
    counterpartyRut: params.movement.counterpartyRut,
    counterpartyName: params.movement.counterpartyName,
    description: params.movement.description,
    referenceFolio: params.movement.referenceFolio,
    matchStrategy: params.matchStrategy,
    ...(params.reversed ? { reversed: true } : {}),
  };

  await client.query(
    `INSERT INTO evidence
      (tenant_id, legal_entity_id, id, obligation_id, source_snapshot_id, kind, payload, effective_at, recorded_at)
     VALUES ($1, $2, $3, $4, $5, 'bank_tx', $6::jsonb, $7, $8)`,
    [
      scope.tenantId,
      scope.legalEntityId,
      crypto.randomUUID(),
      params.obligationId,
      params.movement.sourceSnapshotId,
      JSON.stringify(payload),
      params.movement.postedAt,
      now,
    ],
  );
}

async function reconcileUnallocatedAndHeldMovementsInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  now: Date,
  actorId: string,
  options: {
    snapshotCurrencyOverride?: ReadonlyMap<string, string>;
    insertedMetaById?: ReadonlyMap<string, { rawHash: string | null; occurrenceIndex: number | null }>;
  } = {},
): Promise<{
  ledgerBefore: Awaited<ReturnType<typeof loadLedgerStateInTx>>;
  autoAllocationsCount: number;
  ambiguousHoldsCount: number;
  affectedObligationIds: Set<string>;
}> {
  const ledgerBefore = await loadLedgerStateInTx(client, now, options.snapshotCurrencyOverride);

  const movById = new Map(ledgerBefore.movements.map((m) => [m.id, m]));
  let autoAllocationsCount = 0;
  let ambiguousHoldsCount = 0;
  const affectedObligationIds = new Set<string>();

  // Reconcile any unallocated outflow movement whose identity matches an existing legacy-only
  // `evidence` (`kind = 'bank_tx'`) payment BEFORE running the matcher, so replaying a
  // previously ingested legacy debit alongside new movements is counted EXACTLY ONCE (never
  // double-counted as both an opening balance and a fresh movement).
  const alreadyAllocatedMovIds = new Set(
    ledgerBefore.allocations.map((a) => a.movementId).filter((id): id is string => Boolean(id)),
  );
  const linkedLegacySyntheticIds = new Set<string>();
  const newlyLinkedLegacyAllocs: PersistedAllocationRecord[] = [];
  const consumedLegacyEvIds = new Set<string>();

  if (ledgerBefore.legacyUnrepresentedEvidence.length > 0) {
    for (const mov of ledgerBefore.movements) {
      if (
        mov.direction !== 'outflow' ||
        (mov.currency || 'CLP').toUpperCase() !== 'CLP' ||
        alreadyAllocatedMovIds.has(mov.id)
      ) {
        continue;
      }
      const meta = ledgerBefore.movementMetaById.get(mov.id);
      const movFit = mov.fitId.trim();
      const movAcct = mov.accountKey.trim() || null;
      const movHash = meta?.rawHash?.trim() || null;
      const movOcc = meta?.occurrenceIndex ?? null;
      const synthetic = isSyntheticFitId(movFit);

      const matchesLegacyEv = (
        ev: (typeof ledgerBefore.legacyUnrepresentedEvidence)[number],
      ): boolean => {
        if (consumedLegacyEvIds.has(ev.evidenceId)) return false;
        if (ev.amountClp !== mov.amountClp) return false;
        if (ev.accountKey && movAcct && ev.accountKey !== movAcct) return false;
        if (synthetic && movHash && movOcc !== null) {
          return ev.rawHash === movHash && (ev.occurrenceIndex ?? 0) === movOcc;
        }
        return movFit.length > 0 && ev.fitId === movFit;
      };

      const matchedEv =
        ledgerBefore.legacyUnrepresentedEvidence.find(
          (ev) => matchesLegacyEv(ev) && movAcct !== null && ev.accountKey === movAcct,
        ) ?? ledgerBefore.legacyUnrepresentedEvidence.find(matchesLegacyEv);
      if (!matchedEv) continue;

      consumedLegacyEvIds.add(matchedEv.evidenceId);
      linkedLegacySyntheticIds.add(matchedEv.syntheticAllocId);
      alreadyAllocatedMovIds.add(mov.id);

      const allocId = crypto.randomUUID();
      await client.query(
        `INSERT INTO reconciliation_allocations
          (tenant_id, legal_entity_id, id, movement_id, obligation_id, batch_id,
           allocation_kind, match_rule, allocated_amount_clp, candidate_obligation_ids,
           ambiguity_reason, resolution_type, cause_code, rationale, actor_id, supersedes_allocation_id, recorded_at)
         VALUES ($1, $2, $3, $4, $5, NULL, 'payment_match', 'unique_exact_net_amount_and_rut', $6, $7::uuid[],
                 NULL, NULL, 'LINKED_EXISTING_LEGACY_BANK_TX_EVIDENCE', NULL, $8, NULL, $9)`,
        [
          scope.tenantId,
          scope.legalEntityId,
          allocId,
          mov.id,
          matchedEv.obligationId,
          matchedEv.amountClp,
          [matchedEv.obligationId],
          actorId,
          now,
        ],
      );
      autoAllocationsCount += 1;
      affectedObligationIds.add(matchedEv.obligationId);
      newlyLinkedLegacyAllocs.push({
        id: allocId,
        movementId: mov.id,
        obligationId: matchedEv.obligationId,
        batchId: null,
        allocationKind: 'payment_match',
        matchRule: 'unique_exact_net_amount_and_rut',
        allocatedAmountClp: matchedEv.amountClp,
        candidateObligationIds: [matchedEv.obligationId],
        ambiguityReason: null,
        resolutionType: null,
        causeCode: 'LINKED_EXISTING_LEGACY_BANK_TX_EVIDENCE',
        rationale: null,
        actorId,
        supersedesAllocationId: null,
        recordedAt: now,
      });
    }
  }

  const remainingLegacyOpeningAllocs = ledgerBefore.legacyOpeningAllocations.filter(
    (a) => !linkedLegacySyntheticIds.has(a.id),
  );

  // Pass ALL persisted movements so both previously unallocated movements (e.g., statements
  // imported before their invoices arrived) AND unresolved `ambiguous_hold` movements are
  // reconsidered deterministically; `matchStatementMovementsToBatchesAndObligations` skips
  // movements that already have a binding allocation/resolution.
  const proposals = matchStatementMovementsToBatchesAndObligations({
    obligations: ledgerBefore.obligations,
    creditNotes: ledgerBefore.creditNotes,
    exportedBatches: ledgerBefore.exportedBatches,
    existingAllocations: [
      ...ledgerBefore.allocations,
      ...newlyLinkedLegacyAllocs,
      ...remainingLegacyOpeningAllocs,
    ],
    newMovements: ledgerBefore.movements,
    movementPostedAtById: new Map([
      ...ledgerBefore.movements.map((m) => [m.id, m.postedAt] as const),
      ...ledgerBefore.legacyPostedAtById.entries(),
    ]),
  });

  for (const prop of proposals) {
    const allocId = crypto.randomUUID();
    await client.query(
      `INSERT INTO reconciliation_allocations
        (tenant_id, legal_entity_id, id, movement_id, obligation_id, batch_id,
         allocation_kind, match_rule, allocated_amount_clp, candidate_obligation_ids,
         ambiguity_reason, resolution_type, cause_code, rationale, actor_id, supersedes_allocation_id, recorded_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::uuid[], $11, NULL, $12, NULL, $13, $14, $15)`,
      [
        scope.tenantId,
        scope.legalEntityId,
        allocId,
        prop.movementId,
        prop.obligationId,
        prop.batchId,
        prop.allocationKind,
        prop.matchRule,
        prop.allocatedAmountClp,
        prop.candidateObligationIds,
        prop.ambiguityReason,
        prop.causeCode,
        actorId,
        prop.supersedesAllocationId ?? null,
        now,
      ],
    );

    if (prop.allocationKind === 'ambiguous_hold') {
      ambiguousHoldsCount += 1;
      for (const cid of prop.candidateObligationIds) affectedObligationIds.add(cid);
    } else {
      autoAllocationsCount += 1;
      if (prop.obligationId) {
        affectedObligationIds.add(prop.obligationId);
        const mov = movById.get(prop.movementId);
        if (
          mov &&
          (prop.allocationKind === 'payment_match' ||
            prop.allocationKind === 'grouped_payment_split')
        ) {
          const meta =
            options.insertedMetaById?.get(mov.id) ?? ledgerBefore.movementMetaById.get(mov.id);
          await mirrorBankTxEvidenceInTx(client, scope, now, {
            obligationId: prop.obligationId,
            movement: mov,
            rawHash: meta?.rawHash ?? null,
            occurrenceIndex: meta?.occurrenceIndex ?? null,
            allocatedAmountClp: prop.allocatedAmountClp,
            matchStrategy:
              prop.matchRule === 'unique_folio_and_rut'
                ? 'folio_and_rut'
                : prop.matchRule === 'unique_exact_net_amount_and_rut'
                  ? 'exact_net_amount_and_rut'
                  : 'explicit_link',
          });
        }
      }
    }
  }

  return {
    ledgerBefore,
    autoAllocationsCount,
    ambiguousHoldsCount,
    affectedObligationIds,
  };
}

/**
 * Reconsiders unallocated and held `bank_statement_movements` inside the caller's serialized
 * transaction whenever new obligations arrive (e.g., bank statement imported BEFORE supplier
 * RCV invoices), persisting matched allocations, mirroring `bank_tx` evidence, refreshing
 * hold candidate scopes, and re-evaluating affected Control #2 assessments immediately.
 */
export async function rematchBatchStatementMovementsInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  now: Date,
  actorId = 'system',
): Promise<{ autoAllocationsCount: number; ambiguousHoldsCount: number }> {
  const hasCandidateMovRes = await client.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1
         FROM bank_statement_movements m
        WHERE m.tenant_id = $1
          AND m.legal_entity_id = $2
          AND m.recorded_at <= $3
          AND NOT EXISTS (
            SELECT 1
              FROM reconciliation_allocations a
             WHERE a.tenant_id = m.tenant_id
               AND a.legal_entity_id = m.legal_entity_id
               AND a.movement_id = m.id
               AND a.allocation_kind <> 'ambiguous_hold'
          )
     ) AS exists`,
    [scope.tenantId, scope.legalEntityId, now],
  );
  if (!hasCandidateMovRes.rows[0]?.exists) {
    return { autoAllocationsCount: 0, ambiguousHoldsCount: 0 };
  }

  const { autoAllocationsCount, ambiguousHoldsCount, affectedObligationIds } =
    await reconcileUnallocatedAndHeldMovementsInTx(client, scope, now, actorId);

  if (affectedObligationIds.size > 0) {
    await reevaluateAffectedControl2InTx(client, scope, now, [...affectedObligationIds], actorId);
  }
  return { autoAllocationsCount, ambiguousHoldsCount };
}

/**
 * Imports a bank statement for a specific `(accountKey, currency, windowStart..windowEnd)`
 * inside ONE serialized PG17 FORCE RLS transaction, deduplicating re-imports identically,
 * resolving unique matches, routing ambiguous movements to human review, recording control totals,
 * and re-evaluating affected controls — with ZERO payment instructions emitted.
 */
export async function importStatementForBatchReconciliation(
  pool: pg.Pool,
  scope: TenantScope,
  input: ImportBatchReconciliationStatementInput,
): Promise<ImportBatchReconciliationStatementResult> {
  const accountKey = input.accountKey?.trim() || 'default';
  const currency = (input.currency?.trim() || 'CLP').toUpperCase();
  const actorId = normalizeOptionalText(input.recordedBy, RECORDED_BY_MAX_LENGTH) ?? 'system';

  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const now = await dbNow(client);
      const snapshotId = crypto.randomUUID();

      await client.query(
        `INSERT INTO source_snapshots
          (tenant_id, legal_entity_id, id, source, status, effective_at, recorded_at, valid_until, payload_sha256, window_start, window_end, account_key, currency, recorded_by)
         VALUES ($1, $2, $3, 'bank_feed', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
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
          accountKey,
          currency,
          actorId,
        ],
      );

      // Deduplicate movements deterministically per (accountKey, currency, dedupKey)
      const rawHashCounts = new Map<string, number>();
      let insertedMovements = 0;
      let deduplicatedMovements = 0;
      const insertedMetaById = new Map<
        string,
        { rawHash: string | null; occurrenceIndex: number | null }
      >();

      for (const tx of input.transactions) {
        const rawHash = tx.rawHash?.trim() || null;
        const occIdx = rawHash ? (rawHashCounts.get(rawHash) ?? 0) : 0;
        if (rawHash) rawHashCounts.set(rawHash, occIdx + 1);

        const fitId = (tx.fitId ?? tx.id).trim();
        const dedupKey = buildMovementDedupKey(tx, occIdx);
        const movementKind = classifyBankMovementKind({
          direction: tx.direction,
          description: tx.description ?? '',
        });
        const movId = crypto.randomUUID();

        const ins = await client.query<{ id: string }>(
          `INSERT INTO bank_statement_movements
            (tenant_id, legal_entity_id, id, source_snapshot_id, account_key, currency,
             fit_id, dedup_key, raw_hash, occurrence_index, direction, movement_kind,
             amount_clp, posted_at, counterparty_rut, counterparty_name, description, reference_folio, recorded_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19)
           ON CONFLICT (tenant_id, legal_entity_id, account_key, currency, dedup_key) DO NOTHING
           RETURNING id`,
          [
            scope.tenantId,
            scope.legalEntityId,
            movId,
            snapshotId,
            accountKey,
            currency,
            fitId,
            dedupKey,
            rawHash,
            rawHash ? occIdx : null,
            tx.direction,
            movementKind,
            tx.amountClp,
            tx.postedAt,
            tx.counterpartyRut ?? null,
            tx.counterpartyName ?? '',
            tx.description ?? '',
            tx.referenceFolio ?? null,
            now,
          ],
        );

        if (ins.rows[0]) {
          insertedMovements += 1;
          insertedMetaById.set(movId, {
            rawHash,
            occurrenceIndex: rawHash ? occIdx : null,
          });
        } else {
          deduplicatedMovements += 1;
        }
      }

      const snapshotCurrencyOverride = new Map<string, string>([[snapshotId, currency]]);
      const {
        ledgerBefore,
        autoAllocationsCount,
        ambiguousHoldsCount,
        affectedObligationIds,
      } = await reconcileUnallocatedAndHeldMovementsInTx(client, scope, now, actorId, {
        snapshotCurrencyOverride,
        insertedMetaById,
      });

      // Re-evaluate Control #2 on obligations touched by new movements (and exported batch items)
      for (const batch of ledgerBefore.exportedBatches) {
        for (const item of batch.items) affectedObligationIds.add(item.obligationId);
      }
      const reevaluatedObligationIds = await reevaluateAffectedControl2InTx(
        client,
        scope,
        now,
        [...affectedObligationIds],
        actorId,
      );

      const ledgerAfter = await loadLedgerStateInTx(client, now, snapshotCurrencyOverride);
      const evaluated = evaluateLedgerDossiers(ledgerAfter, now, {
        defaultAccountKey: accountKey,
        defaultCurrency: 'CLP',
      });

      const runId = crypto.randomUUID();
      await client.query(
        `INSERT INTO reconciliation_runs
          (tenant_id, legal_entity_id, id, source_snapshot_id, account_key, currency,
           trigger_kind, inserted_movements, deduplicated_movements, auto_allocations_count,
           ambiguous_holds_count, control_totals, payment_instructions_emitted, actor_id, recorded_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'statement_import', $7, $8, $9, $10, $11::jsonb, 0, $12, $13)`,
        [
          scope.tenantId,
          scope.legalEntityId,
          runId,
          snapshotId,
          accountKey,
          currency,
          insertedMovements,
          deduplicatedMovements,
          autoAllocationsCount,
          ambiguousHoldsCount,
          JSON.stringify(evaluated.controlTotalsByAccount),
          actorId,
          now,
        ],
      );

      return {
        runId,
        snapshotId,
        accountKey,
        currency,
        insertedMovements,
        deduplicatedMovements,
        autoAllocationsCount,
        ambiguousHoldsCount,
        reevaluatedObligationIds,
        dossiers: evaluated.dossiers,
        controlTotalsByAccount: evaluated.controlTotalsByAccount,
        unresolvedAmbiguities: evaluated.unresolvedAmbiguities,
        paymentInstructionsEmitted: 0,
      };
    },
    { serializeEntityWrites: true },
  );
}

/**
 * Resolves an ambiguous (or unallocated) bank statement movement via human decision,
 * appending immutable `human_resolution` rows with explicit `causeCode` & `rationale`,
 * superseding the prior `ambiguous_hold` without overwriting history, and re-evaluating
 * all affected controls — emitting ZERO payment instructions.
 */
export async function resolveAmbiguousReconciliationMovement(
  pool: pg.Pool,
  scope: TenantScope,
  input: ResolveAmbiguousMovementInput,
): Promise<ResolveAmbiguousMovementResult> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const now = await dbNow(client);

      const movRes = await client.query<{
        id: string;
        source_snapshot_id: string;
        account_key: string;
        currency: string;
        fit_id: string;
        dedup_key: string;
        raw_hash: string | null;
        occurrence_index: number | null;
        direction: 'outflow' | 'inflow';
        movement_kind: BankMovementKind;
        amount_clp: string;
        posted_at: Date;
        counterparty_rut: string | null;
        counterparty_name: string;
        description: string;
        reference_folio: string | null;
        recorded_at: Date;
      }>(
        `SELECT id, source_snapshot_id, account_key, currency, fit_id, dedup_key,
                raw_hash, occurrence_index,
                direction, movement_kind, amount_clp, posted_at,
                counterparty_rut, counterparty_name, description, reference_folio, recorded_at
           FROM bank_statement_movements
          WHERE id = $1
          LIMIT 1`,
        [input.movementId],
      );
      const movRow = movRes.rows[0];
      if (!movRow) {
        throw new Error(`MOVEMENT_NOT_FOUND: bank movement ${input.movementId} not found in scope`);
      }

      const movement: StatementMovementRecord = {
        id: movRow.id,
        sourceSnapshotId: movRow.source_snapshot_id,
        accountKey: movRow.account_key,
        currency: movRow.currency,
        fitId: movRow.fit_id,
        dedupKey: movRow.dedup_key,
        direction: movRow.direction,
        movementKind: movRow.movement_kind,
        amountClp: Number(movRow.amount_clp),
        postedAt: movRow.posted_at,
        counterpartyRut: movRow.counterparty_rut,
        counterpartyName: movRow.counterparty_name,
        description: movRow.description,
        referenceFolio: movRow.reference_folio,
        recordedAt: movRow.recorded_at,
      };

      const priorRes = await client.query<{
        id: string;
        allocation_kind: ReconciliationAllocationKind;
        candidate_obligation_ids: string[];
        supersedes_allocation_id: string | null;
      }>(
        `SELECT id, allocation_kind, candidate_obligation_ids, supersedes_allocation_id
           FROM reconciliation_allocations
          WHERE movement_id = $1
          ORDER BY recorded_at ASC, id ASC`,
        [movement.id],
      );

      if (priorRes.rows.some((r) => r.allocation_kind === 'human_resolution')) {
        throw new Error(
          `MOVEMENT_ALREADY_RESOLVED: movement ${movement.id} already has a recorded human resolution`,
        );
      }
      if (
        priorRes.rows.some(
          (r) =>
            r.allocation_kind === 'payment_match' ||
            r.allocation_kind === 'grouped_payment_split' ||
            r.allocation_kind === 'refund_return' ||
            r.allocation_kind === 'confirmed_rejection',
        )
      ) {
        throw new Error(
          `MOVEMENT_ALREADY_ALLOCATED: movement ${movement.id} is already allocated to an obligation`,
        );
      }

      const priorSupersededIds = new Set(
        priorRes.rows
          .map((r) => r.supersedes_allocation_id)
          .filter((id): id is string => Boolean(id)),
      );
      const priorHold =
        priorRes.rows.find(
          (r) => r.allocation_kind === 'ambiguous_hold' && !priorSupersededIds.has(r.id),
        ) ?? null;

      // Reject duplicate obligationId entries in a single resolution payload
      const uniqueAllocOblIds = new Set(input.allocations.map((a) => a.obligationId));
      if (uniqueAllocOblIds.size !== input.allocations.length) {
        throw new Error(
          'INVALID_RESOLUTION: duplicate obligationId entries are not allowed in allocations',
        );
      }

      // Validate resolution semantics, currency compatibility & amounts
      if (input.resolutionType === 'mark_non_payable_expense') {
        if (input.allocations.length > 0) {
          throw new Error(
            'INVALID_RESOLUTION: mark_non_payable_expense must not include obligation allocations',
          );
        }
      } else {
        // Reject duplicate obligation IDs so a movement cannot be split into multiple rows for
        // the same obligation (which would deduplicate on bank_tx evidence mirroring and cause
        // dossier vs Control #2 divergence).
        if (
          new Set(input.allocations.map((a) => a.obligationId)).size !== input.allocations.length
        ) {
          throw new Error(
            'INVALID_RESOLUTION: duplicate obligationId in allocations; aggregate amounts per obligation',
          );
        }
        // SII RCV obligations in Cotejo are denominated in CLP; disallow allocating foreign-currency
        // movements directly onto CLP obligations without explicit FX conversion support.
        if (movement.currency.toUpperCase() !== 'CLP') {
          throw new Error(
            `INVALID_RESOLUTION: foreign-currency movement (${movement.currency}) cannot be allocated directly to CLP obligations`,
          );
        }
        if (input.resolutionType === 'assign_obligations') {
          if (movement.direction !== 'outflow') {
            throw new Error('INVALID_RESOLUTION: assign_obligations requires an outflow movement');
          }
          if (input.allocations.length === 0) {
            throw new Error(
              'INVALID_RESOLUTION: assign_obligations requires at least one allocation',
            );
          }
          const sum = input.allocations.reduce((acc, a) => acc + a.amountClp, 0);
          if (sum !== movement.amountClp) {
            throw new Error(
              `ALLOCATION_SUM_MISMATCH: sum of allocations (${sum}) must equal movement amount (${movement.amountClp})`,
            );
          }
        } else if (
          input.resolutionType === 'assign_refund' ||
          input.resolutionType === 'confirm_rejection'
        ) {
          if (movement.direction !== 'inflow') {
            throw new Error(
              `INVALID_RESOLUTION: ${input.resolutionType} requires an inflow/return movement`,
            );
          }
          if (input.allocations.length === 0) {
            throw new Error(
              `INVALID_RESOLUTION: ${input.resolutionType} requires at least one obligation allocation`,
            );
          }
          const sum = input.allocations.reduce((acc, a) => acc + a.amountClp, 0);
          if (sum <= 0 || sum > movement.amountClp) {
            throw new Error(
              `ALLOCATION_SUM_MISMATCH: refund/rejection sum (${sum}) must be > 0 and <= movement amount (${movement.amountClp})`,
            );
          }
        }
      }

      // Verify all target obligations exist in tenant/entity scope and are payable
      const targetOblIds = Array.from(new Set(input.allocations.map((a) => a.obligationId)));
      if (targetOblIds.length > 0) {
        const oblCheck = await client.query<{ id: string; document_type: DocumentType }>(
          `SELECT id, document_type FROM obligations WHERE id = ANY($1::uuid[])`,
          [targetOblIds],
        );
        const foundMap = new Map(oblCheck.rows.map((r) => [r.id, r.document_type]));
        for (const oid of targetOblIds) {
          const docType = foundMap.get(oid);
          if (!docType) {
            throw new Error(`OBLIGATION_NOT_FOUND: obligation ${oid} not found in scope`);
          }
          if (docType === 'dte_61') {
            throw new Error(
              `INVALID_OBLIGATION: credit note obligation ${oid} cannot receive direct payment allocation`,
            );
          }
        }
      }

      const insertedAllocationIds: string[] = [];
      const affectedObligationIds = new Set<string>(priorHold?.candidate_obligation_ids ?? []);

      if (input.resolutionType === 'mark_non_payable_expense') {
        const allocId = crypto.randomUUID();
        await client.query(
          `INSERT INTO reconciliation_allocations
            (tenant_id, legal_entity_id, id, movement_id, obligation_id, batch_id,
             allocation_kind, match_rule, allocated_amount_clp, candidate_obligation_ids,
             ambiguity_reason, resolution_type, cause_code, rationale, actor_id, supersedes_allocation_id, recorded_at)
           VALUES ($1, $2, $3, $4, NULL, NULL, 'human_resolution', 'human_assigned', $5, ARRAY[]::uuid[], NULL,
                   'mark_non_payable_expense', $6, $7, $8, $9, $10)`,
          [
            scope.tenantId,
            scope.legalEntityId,
            allocId,
            movement.id,
            movement.amountClp,
            input.causeCode,
            input.rationale,
            input.actorId,
            priorHold?.id ?? null,
            now,
          ],
        );
        insertedAllocationIds.push(allocId);
      } else {
        // Associate human-assigned allocations with the exported batch attempt chronologically
        // compatible with `movement.postedAt` (never attaching a historical rejection to a newer
        // retry exported after `movement.postedAt`).
        const allBatchesRes = await client.query<{
          obligation_id: string;
          batch_id: string;
          recorded_at: Date;
        }>(
          `SELECT obligation_id, batch_id, recorded_at
             FROM payment_batch_items
            WHERE obligation_id = ANY($1::uuid[])
              AND recorded_at <= $2
            ORDER BY obligation_id, recorded_at DESC, id DESC`,
          [targetOblIds, now],
        );
        const batchesByObl = new Map<string, Array<{ batchId: string; recordedAt: Date }>>();
        for (const r of allBatchesRes.rows) {
          const list = batchesByObl.get(r.obligation_id) ?? [];
          list.push({ batchId: r.batch_id, recordedAt: r.recorded_at });
          batchesByObl.set(r.obligation_id, list);
        }
        const resolveBatchForResolution = (obligationId: string): string | null => {
          const batches = batchesByObl.get(obligationId);
          if (!batches || batches.length === 0) return null;
          const cutoffMs = movement.postedAt.getTime() + 24 * 60 * 60 * 1000;
          return batches.find((b) => b.recordedAt.getTime() <= cutoffMs)?.batchId ?? null;
        };

        for (const alloc of input.allocations) {
          const allocId = crypto.randomUUID();
          const linkedBatchId = resolveBatchForResolution(alloc.obligationId);
          await client.query(
            `INSERT INTO reconciliation_allocations
              (tenant_id, legal_entity_id, id, movement_id, obligation_id, batch_id,
               allocation_kind, match_rule, allocated_amount_clp, candidate_obligation_ids,
               ambiguity_reason, resolution_type, cause_code, rationale, actor_id, supersedes_allocation_id, recorded_at)
             VALUES ($1, $2, $3, $4, $5, $6, 'human_resolution', 'human_assigned', $7, $8::uuid[], NULL,
                     $9, $10, $11, $12, $13, $14)`,
            [
              scope.tenantId,
              scope.legalEntityId,
              allocId,
              movement.id,
              alloc.obligationId,
              linkedBatchId,
              alloc.amountClp,
              [alloc.obligationId],
              input.resolutionType,
              input.causeCode,
              input.rationale,
              input.actorId,
              priorHold?.id ?? null,
              now,
            ],
          );
          insertedAllocationIds.push(allocId);
          affectedObligationIds.add(alloc.obligationId);

          if (input.resolutionType === 'assign_obligations') {
            await mirrorBankTxEvidenceInTx(client, scope, now, {
              obligationId: alloc.obligationId,
              movement,
              rawHash: movRow.raw_hash,
              occurrenceIndex: movRow.occurrence_index,
              allocatedAmountClp: alloc.amountClp,
              matchStrategy: 'explicit_link',
            });
          }
        }
      }

      const reevaluatedObligationIds = await reevaluateAffectedControl2InTx(
        client,
        scope,
        now,
        [...affectedObligationIds],
        input.actorId,
      );

      const ledgerAfter = await loadLedgerStateInTx(client, now);
      const evaluated = evaluateLedgerDossiers(ledgerAfter, now, {
        defaultAccountKey: movement.accountKey,
        defaultCurrency: 'CLP',
      });

      const runId = crypto.randomUUID();
      await client.query(
        `INSERT INTO reconciliation_runs
          (tenant_id, legal_entity_id, id, source_snapshot_id, account_key, currency,
           trigger_kind, inserted_movements, deduplicated_movements, auto_allocations_count,
           ambiguous_holds_count, control_totals, payment_instructions_emitted, actor_id, recorded_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'human_resolution', 0, 0, $7, 0, $8::jsonb, 0, $9, $10)`,
        [
          scope.tenantId,
          scope.legalEntityId,
          runId,
          movement.sourceSnapshotId,
          movement.accountKey,
          movement.currency,
          insertedAllocationIds.length,
          JSON.stringify(evaluated.controlTotalsByAccount),
          input.actorId,
          now,
        ],
      );

      return {
        runId,
        movementId: movement.id,
        resolutionType: input.resolutionType,
        insertedAllocationIds,
        reevaluatedObligationIds,
        dossiers: evaluated.dossiers,
        controlTotalsByAccount: evaluated.controlTotalsByAccount,
        unresolvedAmbiguities: evaluated.unresolvedAmbiguities,
        paymentInstructionsEmitted: 0,
      };
    },
    { serializeEntityWrites: true },
  );
}

/**
 * Returns the full batch reconciliation overview (obligation dossiers, control totals
 * per account & currency with date coverage scope, and unresolved ambiguities) inside
 * ONE `REPEATABLE READ` read-only transaction under `app_runtime` + FORCE RLS.
 */
export async function getBatchReconciliationOverview(
  pool: pg.Pool,
  scope: TenantScope,
  options: { asOf?: Date | undefined } = {},
): Promise<BatchReconciliationOverview> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const now = await dbNow(client);
      const cutoff = options.asOf ?? now;
      const ledger = await loadLedgerStateInTx(client, cutoff);
      const evaluated = evaluateLedgerDossiers(ledger, cutoff);
      return {
        evaluatedAt: cutoff.toISOString(),
        dossiers: evaluated.dossiers,
        controlTotalsByAccount: evaluated.controlTotalsByAccount,
        unresolvedAmbiguities: evaluated.unresolvedAmbiguities,
        paymentInstructionsEmitted: 0,
      };
    },
    { isolationLevel: 'REPEATABLE READ', readOnly: true },
  );
}

/**
 * Returns the complete immutable reconciliation dossier for a single obligation,
 * or `null` if the obligation is not in scope.
 */
export async function getObligationReconciliationDossier(
  pool: pg.Pool,
  scope: TenantScope,
  obligationId: string,
  options: { asOf?: Date | undefined } = {},
): Promise<ObligationReconciliationDossier | null> {
  const overview = await getBatchReconciliationOverview(pool, scope, options);
  return overview.dossiers.find((d) => d.obligationId === obligationId) ?? null;
}

/**
 * Counts unresolved `ambiguous_hold` allocations referencing each obligation inside an
 * active transaction, used by `readiness-repo.ts` to block approval and repeat batch export
 * while any ambiguity remains open.
 */
export async function countUnresolvedBatchAmbiguitiesByObligationInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  obligationIds: readonly string[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (obligationIds.length === 0) return counts;

  const res = await client.query<{ obligation_id: string; n: string }>(
    `SELECT cand.obligation_id, count(*)::text AS n
       FROM reconciliation_allocations hold
       CROSS JOIN LATERAL unnest(hold.candidate_obligation_ids) AS cand(obligation_id)
      WHERE hold.tenant_id = $1
        AND hold.legal_entity_id = $2
        AND hold.allocation_kind = 'ambiguous_hold'
        AND cand.obligation_id = ANY($3::uuid[])
        AND NOT EXISTS (
          SELECT 1
            FROM reconciliation_allocations res
           WHERE res.tenant_id = hold.tenant_id
             AND res.legal_entity_id = hold.legal_entity_id
             AND res.supersedes_allocation_id = hold.id
        )
      GROUP BY cand.obligation_id`,
    [scope.tenantId, scope.legalEntityId, [...obligationIds]],
  );
  for (const row of res.rows) {
    counts.set(row.obligation_id, Number(row.n));
  }

  // Fail-closed read-side safety net: check whether ANY unresolved `ambiguous_hold` OR
  // entirely unallocated `bank_statement_movements` row in this entity scope now matches or
  // expands onto any of `obligationIds` (even if an obligation/batch/CN arrived without
  // triggering statement re-import).
  const hasCandidateMovRes = await client.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1
         FROM bank_statement_movements m
        WHERE m.tenant_id = $1
          AND m.legal_entity_id = $2
          AND NOT EXISTS (
            SELECT 1
              FROM reconciliation_allocations a
             WHERE a.tenant_id = m.tenant_id
               AND a.legal_entity_id = m.legal_entity_id
               AND a.movement_id = m.id
               AND a.allocation_kind <> 'ambiguous_hold'
          )
     ) AS exists`,
    [scope.tenantId, scope.legalEntityId],
  );
  if (hasCandidateMovRes.rows[0]?.exists) {
    const tsRes = await client.query<{ ts: Date }>('SELECT clock_timestamp() AS ts');
    const ledger = await loadLedgerStateInTx(client, tsRes.rows[0]!.ts);
    const { activeHoldById, refreshedHoldProposals, newUnallocatedProposals } =
      computeLiveUnpersistedProposals(ledger);
    const targetSet = new Set(obligationIds);
    for (const prop of refreshedHoldProposals) {
      const prior = prop.supersedesAllocationId
        ? activeHoldById.get(prop.supersedesAllocationId)
        : null;
      const priorCands = new Set(prior?.candidateObligationIds ?? []);
      for (const candId of prop.candidateObligationIds) {
        if (targetSet.has(candId) && !priorCands.has(candId)) {
          counts.set(candId, (counts.get(candId) ?? 0) + 1);
        }
      }
    }
    for (const prop of newUnallocatedProposals) {
      const ids =
        prop.allocationKind === 'ambiguous_hold'
          ? prop.candidateObligationIds
          : prop.obligationId
            ? [prop.obligationId]
            : [];
      for (const candId of ids) {
        if (targetSet.has(candId)) {
          counts.set(candId, (counts.get(candId) ?? 0) + 1);
        }
      }
    }
  }

  return counts;
}

/**
 * Loads effective confirmed refund / bank rejection offsets (CLP) recorded in
 * `reconciliation_allocations` per obligation inside an active transaction, including
 * legacy-only `bank_tx` debits so refunds reverse payments imported via either path.
 */
export async function loadConfirmedRefundsByObligationInTx(
  client: pg.PoolClient,
  _scope: TenantScope,
  obligationIds: readonly string[],
): Promise<Map<string, number>> {
  return loadEffectiveRefundOffsetsInTx(client, { obligationIds });
}

/**
 * When the entity has imported bank statements via batch reconciliation (`reconciliation_runs`),
 * identifies already-exported obligations whose outcome is still uncertain (`unknown` or
 * `missing_evidence`, i.e., `mayRepeatPayment === false`), blocking repeat payment exports
 * even when `allowReexport: true`.
 */
export async function findUncertainExportedObligationsInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  obligationIds: readonly string[],
  evaluatedAt: Date,
): Promise<Map<string, { status: 'unknown' | 'missing_evidence'; reasonCode: string }>> {
  const blocked = new Map<string, { status: 'unknown' | 'missing_evidence'; reasonCode: string }>();
  if (obligationIds.length === 0) return blocked;

  const hasRunsRes = await client.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1
         FROM reconciliation_runs
        WHERE tenant_id = $1
          AND legal_entity_id = $2
          AND recorded_at <= $3
     ) AS exists`,
    [scope.tenantId, scope.legalEntityId, evaluatedAt],
  );
  if (!hasRunsRes.rows[0]?.exists) return blocked;

  const ledger = await loadLedgerStateInTx(client, evaluatedAt);
  const evaluated = evaluateLedgerDossiers(ledger, evaluatedAt);

  const targetSet = new Set(obligationIds);
  for (const d of evaluated.dossiers) {
    if (!targetSet.has(d.obligationId)) continue;
    if (d.exportedBatchIds.length === 0) continue;
    if ((d.status === 'unknown' || d.status === 'missing_evidence') && !d.mayRepeatPayment) {
      blocked.set(d.obligationId, { status: d.status, reasonCode: d.reasonCode });
    }
  }
  return blocked;
}
