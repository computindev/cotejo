import crypto from 'node:crypto';
import type pg from 'pg';
import {
  evaluateReconciliationControl,
  matchBankTransactionsToObligations,
  type AmbiguousMatchReason,
  type BankTransactionInput,
  type CessionEvidence,
  type ControlResult,
  type CreditNoteAdjustment,
  type DocumentType,
  type Obligation,
  type PriorDecision,
  type SourceCoverageStatus,
} from '@cotejo/core';
import { withTenantTx, type TenantScope } from './client.js';
import { invalidateActiveApprovalBindingsInTx } from './approval-binding-repo.js';
import { RECORDED_BY_MAX_LENGTH, normalizeOptionalText } from './provenance.js';
import {
  BANK_RECONCILIATION_CONTROL_KEY,
  applyConfirmedRefundOffsetsToBankTxInputs,
  buildPersistedOccurrenceKeys,
  coalesceVerifiedInstallmentOutflows,
  isSyntheticFitId,
  loadClpBankSnapshotsInTx,
  loadEffectiveRefundAttributionInTx,
  loadEffectiveRefundOffsetsInTx,
  loadInstallmentBackedObligationIdsInTx,
  mapBankTxEvidenceToInput,
  matchMovementIdentityToEvidence,
  movementContentDisagrees,
  movementDayKey,
  normalizeAccountKey,
  normalizeRutComparable,
  occurrenceDedupKey,
  persistReconciliationAssessmentInTx,
  projectEffectiveBankTxInputsInTx,
  resolveOrInsertBankMovementInTx,
  type BankTxEvidencePayload,
  type BankTxEvidenceRow,
  type EffectiveRefundAttribution,
  type IngestBankTransactionRecord,
  type LatestBankSnapshotSummary,
  type PersistedReconciliationAssessment,
} from './bank-evidence-projection.js';

export {
  BANK_RECONCILIATION_CONTROL_KEY,
  applyConfirmedRefundOffsetsToBankTxInputs,
  coalesceVerifiedInstallmentOutflows,
  isSyntheticFitId,
  loadEffectiveRefundAttributionInTx,
  loadEffectiveRefundOffsetsInTx,
  loadInstallmentBackedObligationIdsInTx,
  type BankTxEvidencePayload,
  type EffectiveRefundAttribution,
  type IngestBankTransactionRecord,
  type LatestBankSnapshotSummary,
  type PersistedReconciliationAssessment,
};

function normalizeRecordedBy(raw: string | null | undefined): string | null {
  return normalizeOptionalText(raw, RECORDED_BY_MAX_LENGTH);
}

/**
 * Splits a single or comma-separated multi-account bank key string into distinct
 * individual account keys (preserving `''` for explicitly confirmed unnumbered accounts
 * and `null` for legacy/unspecified accounts) so multi-account statements persist
 * coverage per constituent account rather than as a synthetic combined key.
 */
export function splitBankAccountKeys(raw: string | null | undefined): Array<string | null> {
  if (raw === undefined || raw === null) return [null];
  if (raw === '') return [''];
  if (raw.trim() === '') return [null];
  const seen = new Set<string | null>();
  const keys: Array<string | null> = [];
  for (const part of raw.split(',')) {
    const normalized = normalizeOptionalText(part, 160);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      keys.push(normalized);
    }
  }
  return keys.length > 0 ? keys : [null];
}

/**
 * Mirrors an automatic or explicit legacy bank-outflow match onto `019`'s canonical
 * `reconciliation_allocations` table whenever a matching `bank_statement_movements` row exists,
 * keeping `016`, `019`, and `ui-v1` bank-payment review state strictly unified without
 * leaving already-matched movements looking unallocated to read-side ambiguity guards.
 */
async function mirrorMovementAllocationInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  params: {
    movementId?: string | null;
    accountKey?: string | null;
    fitId?: string | null;
    rawHash?: string | null;
    occurrenceIndex?: number | null;
    postedAt?: Date | null;
    counterpartyRut?: string | null;
    description?: string | null;
    referenceFolio?: string | null;
    obligationId: string;
    amountClp: number;
    allocationKind: 'payment_match' | 'human_resolution';
    matchRule: string;
    resolutionType: 'assign_obligations' | null;
    causeCode: string;
    actorId: string;
    recordedAt: Date;
  },
): Promise<void> {
  let movementId = params.movementId ?? null;
  if (!movementId) {
    const fitId = params.fitId?.trim() ?? '';
    const acctKey = params.accountKey !== undefined ? normalizeAccountKey(params.accountKey) : null;
    const postedDay = params.postedAt ? movementDayKey(params.postedAt) : '';
    if (isSyntheticFitId(fitId) && params.rawHash && params.occurrenceIndex != null) {
      const res = await client.query<{
        id: string;
        account_key: string;
        claimed_account_key: string | null;
      }>(
        `SELECT m.id, m.account_key, c.claimed_account_key
           FROM bank_statement_movements m
           LEFT JOIN bank_movement_account_claims c
             ON c.tenant_id = m.tenant_id
            AND c.legal_entity_id = m.legal_entity_id
            AND c.movement_id = m.id
          WHERE m.currency = 'CLP'
            AND m.direction = 'outflow'
            AND m.raw_hash = $1
            AND m.occurrence_index = $2
            AND NOT EXISTS (
              SELECT 1 FROM reconciliation_allocations a
               WHERE a.tenant_id = m.tenant_id
                 AND a.legal_entity_id = m.legal_entity_id
                 AND a.movement_id = m.id
                 AND a.allocation_kind <> 'ambiguous_hold'
                 AND NOT EXISTS (
                   SELECT 1 FROM reconciliation_allocations s
                    WHERE s.tenant_id = a.tenant_id
                      AND s.legal_entity_id = a.legal_entity_id
                      AND s.supersedes_allocation_id = a.id
                 )
            )
          ORDER BY m.recorded_at ASC, m.id ASC`,
        [params.rawHash.trim(), params.occurrenceIndex],
      );
      const effectiveAcct = (r: { account_key: string; claimed_account_key: string | null }) =>
        normalizeAccountKey(r.claimed_account_key ?? r.account_key);
      const acctFiltered =
        acctKey && acctKey !== 'default'
          ? res.rows.filter(
              (r) => effectiveAcct(r) === acctKey || effectiveAcct(r) === 'default',
            )
          : res.rows;
      const exactAcct =
        acctKey && acctKey !== 'default'
          ? acctFiltered.filter((r) => effectiveAcct(r) === acctKey)
          : acctFiltered;
      const pool = exactAcct.length > 0 ? exactAcct : acctFiltered;
      if (pool.length === 1) {
        movementId = pool[0]!.id;
      }
    } else if (fitId) {
      const res = await client.query<{
        id: string;
        account_key: string;
        claimed_account_key: string | null;
        amount_clp: string;
        posted_at: Date;
        raw_hash: string | null;
        occurrence_index: number | null;
        counterparty_rut: string | null;
        description: string;
        reference_folio: string | null;
      }>(
        `SELECT m.id, m.account_key, c.claimed_account_key, m.amount_clp, m.posted_at,
                m.raw_hash, m.occurrence_index, m.counterparty_rut, m.description,
                m.reference_folio
           FROM bank_statement_movements m
           LEFT JOIN bank_movement_account_claims c
             ON c.tenant_id = m.tenant_id
            AND c.legal_entity_id = m.legal_entity_id
            AND c.movement_id = m.id
          WHERE m.currency = 'CLP'
            AND m.direction = 'outflow'
            AND m.fit_id = $1
            AND m.amount_clp = $2
            AND NOT EXISTS (
              SELECT 1 FROM reconciliation_allocations a
               WHERE a.tenant_id = m.tenant_id
                 AND a.legal_entity_id = m.legal_entity_id
                 AND a.movement_id = m.id
                 AND a.allocation_kind <> 'ambiguous_hold'
                 AND NOT EXISTS (
                   SELECT 1 FROM reconciliation_allocations s
                    WHERE s.tenant_id = a.tenant_id
                      AND s.legal_entity_id = a.legal_entity_id
                      AND s.supersedes_allocation_id = a.id
                 )
            )
          ORDER BY m.recorded_at ASC, m.id ASC`,
        [fitId, params.amountClp],
      );
      const candidates = res.rows.filter((r) => {
        if (postedDay && movementDayKey(r.posted_at) !== postedDay) return false;
        const rAcct = normalizeAccountKey(r.claimed_account_key ?? r.account_key);
        if (acctKey && acctKey !== 'default' && rAcct !== 'default' && rAcct !== acctKey) {
          return false;
        }
        return !movementContentDisagrees(
          {
            rawHash: r.raw_hash,
            occurrenceIndex: r.occurrence_index,
            counterpartyRut: r.counterparty_rut,
            description: r.description,
            referenceFolio: r.reference_folio,
          },
          {
            rawHash: params.rawHash ?? null,
            occurrenceIndex: params.occurrenceIndex ?? null,
            counterpartyRut: params.counterpartyRut ?? null,
            description: params.description ?? null,
            referenceFolio: params.referenceFolio ?? null,
          },
        );
      });
      const exactAcct =
        acctKey && acctKey !== 'default'
          ? candidates.filter(
              (r) => normalizeAccountKey(r.claimed_account_key ?? r.account_key) === acctKey,
            )
          : candidates;
      const pool = exactAcct.length > 0 ? exactAcct : candidates;
      // Fail closed: ONLY bind when exactly ONE unallocated movement matches unambiguously.
      if (pool.length === 1) {
        movementId = pool[0]!.id;
      }
    }
  }
  if (!movementId) return;

  const existing = await client.query<{ id: string; allocation_kind: string }>(
    `SELECT a.id, a.allocation_kind
       FROM reconciliation_allocations a
      WHERE a.movement_id = $1
        AND NOT EXISTS (
          SELECT 1
            FROM reconciliation_allocations s
           WHERE s.tenant_id = a.tenant_id
             AND s.legal_entity_id = a.legal_entity_id
             AND s.supersedes_allocation_id = a.id
        )
      ORDER BY a.recorded_at DESC, a.id DESC
      LIMIT 1`,
    [movementId],
  );
  const active = existing.rows[0];
  if (active && active.allocation_kind !== 'ambiguous_hold') {
    return;
  }

  await client.query(
    `INSERT INTO reconciliation_allocations
      (tenant_id, legal_entity_id, id, movement_id, obligation_id, batch_id,
       allocation_kind, match_rule, allocated_amount_clp, candidate_obligation_ids,
       ambiguity_reason, resolution_type, cause_code, rationale, actor_id,
       supersedes_allocation_id, recorded_at)
     VALUES ($1, $2, $3, $4, $5, NULL, $6, $7, $8, ARRAY[$5]::uuid[], NULL, $9, $10, NULL, $11, $12, $13)`,
    [
      scope.tenantId,
      scope.legalEntityId,
      crypto.randomUUID(),
      movementId,
      params.obligationId,
      params.allocationKind,
      params.matchRule,
      params.amountClp,
      params.resolutionType,
      params.causeCode,
      params.actorId,
      active ? active.id : null,
      params.recordedAt,
    ],
  );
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
  accountKeys?: readonly (string | null)[];
  attestFreshDownload?: boolean;
  /** M10: optional provenance persisted to `source_snapshots.recorded_by`. */
  recordedBy?: string | null;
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
  effectiveAt: Date;
  validUntil: Date;
  recordedAt: Date;
  reimportedFromEffectiveAt?: Date;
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

interface CessionEvidenceRow {
  id: string;
  obligation_id: string;
  source_snapshot_id: string;
  payload: { cessionaireRut: string; cessionaireName: string };
  effective_at: Date;
  recorded_at: Date;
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
  const { snapshotsForControl2: bankSnapshots } = await loadClpBankSnapshotsInTx(client, {
    cutoff,
  });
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

  const { effectiveBankTxInputs, refundAttribution, installmentBackedOblIds } =
    await projectEffectiveBankTxInputsInTx(
      client,
      bankEvidenceRows.map(mapBankTxEvidenceToInput),
      netPayableByObl,
      { cutoff },
    );
  const confirmedRefundsByObl = refundAttribution.refundedByObligation;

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
        // Also supersede any unbound active `approve_for_payment` decisions on the target
        // obligation so a net-amount reduction from a credit note NEVER exports under a
        // prior approval for a different amount.
        const activeDecisions = await client.query<{ id: string }>(
          `SELECT latest.id
             FROM (
               SELECT DISTINCT ON (d.id) d.id, de.status
                 FROM decisions d
                 JOIN decision_events de
                   ON de.tenant_id = d.tenant_id
                  AND de.legal_entity_id = d.legal_entity_id
                  AND de.decision_id = d.id
                WHERE d.tenant_id = $1
                  AND d.legal_entity_id = $2
                  AND d.obligation_id = $3
                  AND d.action = 'approve_for_payment'
                ORDER BY d.id, de.recorded_at DESC, de.id DESC
             ) latest
            WHERE latest.status = 'active'`,
          [scope.tenantId, scope.legalEntityId, input.targetObligationId],
        );
        for (const dec of activeDecisions.rows) {
          await client.query(
            `INSERT INTO decision_events
              (tenant_id, legal_entity_id, id, decision_id, status, caused_by_assessment_id, reason, recorded_at)
             VALUES ($1, $2, $3, $4, 'superseded_by_recheck', NULL, 'CREDIT_NOTE_LINKED_AMOUNT_CHANGED', $5)`,
            [scope.tenantId, scope.legalEntityId, crypto.randomUUID(), dec.id, now],
          );
        }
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
  accountKey: string;
  /** Canonical `bank_statement_movements.id` resolved 1-to-1 when uniquely identifiable. */
  movementId: string | null;
  /** True when multiple indistinguishable movements share the same identity (fail-closed hold). */
  movementAmbiguous?: boolean;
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
  account_key: string;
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
 * Resolves each `unmatched_bank_outflows` row 1-to-1 to its canonical `bank_statement_movements.id`
 * using exact `(accountKey, fitId, amountClp, postedDay, direction)` plus `(source_snapshot_id,
 * raw_hash, occurrence_index, counterparty_rut, description, reference_folio)` ranking.
 *
 * Fail-closed guarantee: if the highest-priority matching tier still contains >1 indistinguishable
 * candidate movement, sets `movementId = null` and `ambiguous = true` rather than guessing.
 */
async function resolveUnmatchedOutflowsToMovementsInTx(
  client: pg.PoolClient,
  rows: readonly UnmatchedBankOutflowRow[],
  cutoff: Date,
): Promise<Map<string, { movementId: string | null; ambiguous: boolean }>> {
  const result = new Map<string, { movementId: string | null; ambiguous: boolean }>();
  if (rows.length === 0) return result;

  const movRes = await client.query<{
    id: string;
    source_snapshot_id: string;
    account_key: string;
    claimed_account_key: string | null;
    fit_id: string;
    raw_hash: string | null;
    occurrence_index: number | null;
    amount_clp: string;
    posted_at: Date;
    counterparty_rut: string | null;
    description: string;
    reference_folio: string | null;
  }>(
    `SELECT m.id, m.source_snapshot_id, m.account_key, c.claimed_account_key,
            m.fit_id, m.raw_hash, m.occurrence_index,
            m.amount_clp, m.posted_at, m.counterparty_rut, m.description, m.reference_folio
       FROM bank_statement_movements m
       LEFT JOIN bank_movement_account_claims c
         ON c.tenant_id = m.tenant_id
        AND c.legal_entity_id = m.legal_entity_id
        AND c.movement_id = m.id
        AND c.recorded_at <= $1
      WHERE m.direction = 'outflow'
        AND m.currency = 'CLP'
        AND m.recorded_at <= $1
      ORDER BY m.posted_at ASC, m.recorded_at ASC, m.id ASC`,
    [cutoff],
  );

  const normSig = (input: {
    counterpartyRut: string | null;
    description: string;
    referenceFolio: string | null;
  }) => ({
    rut: input.counterpartyRut?.trim() ? normalizeRutComparable(input.counterpartyRut) : null,
    desc: input.description.trim().replace(/\s+/g, ' ').toLowerCase(),
    folio: input.referenceFolio?.trim().replace(/^0+/, '') || '',
  });

  const sigExactMatch = (
    a: ReturnType<typeof normSig>,
    b: ReturnType<typeof normSig>,
  ): boolean => {
    const anyField = Boolean(a.rut || a.desc || a.folio);
    return anyField && a.rut === b.rut && a.desc === b.desc && a.folio === b.folio;
  };

  const claimedMovIds = new Set<string>();
  for (const row of rows) {
    const rowAcct = normalizeAccountKey(row.account_key);
    const rowFit = row.fit_id.trim();
    const rowAmt = Number(row.amount_clp);
    const rowDay = movementDayKey(row.posted_at);
    const rowHash = row.raw_hash?.trim() || null;
    const rowOcc = row.occurrence_index;
    const rowSynthetic = isSyntheticFitId(rowFit) && rowHash !== null && rowOcc !== null;
    const rowSig = normSig({
      counterpartyRut: row.counterparty_rut,
      description: row.description,
      referenceFolio: row.reference_folio,
    });

    const candidates = movRes.rows.filter((m) => {
      if (claimedMovIds.has(m.id)) return false;
      if (Number(m.amount_clp) !== rowAmt) return false;
      if (movementDayKey(m.posted_at) !== rowDay) return false;
      const mAcct = normalizeAccountKey(m.claimed_account_key ?? m.account_key);
      if (rowAcct !== 'default' && mAcct !== 'default' && mAcct !== rowAcct) return false;
      if (rowSynthetic) {
        return (m.raw_hash?.trim() || null) === rowHash && (m.occurrence_index ?? 0) === rowOcc;
      }
      if (m.fit_id.trim() !== rowFit) return false;
      return !movementContentDisagrees(
        {
          rawHash: rowHash,
          occurrenceIndex: rowOcc,
          counterpartyRut: row.counterparty_rut,
          description: row.description,
          referenceFolio: row.reference_folio,
        },
        {
          rawHash: m.raw_hash,
          occurrenceIndex: m.occurrence_index,
          counterpartyRut: m.counterparty_rut,
          description: m.description,
          referenceFolio: m.reference_folio,
        },
      );
    });

    if (candidates.length === 0) {
      result.set(row.id, { movementId: null, ambiguous: false });
      continue;
    }

    const hashMatches = (m: (typeof movRes.rows)[number]): boolean =>
      rowHash !== null &&
      (m.raw_hash?.trim() || null) === rowHash &&
      (rowOcc === null || m.occurrence_index === null || m.occurrence_index === rowOcc);

    const tiers: Array<Array<(typeof movRes.rows)[number]>> = [
      candidates.filter((m) => m.source_snapshot_id === row.source_snapshot_id && hashMatches(m)),
      candidates.filter(
        (m) =>
          m.source_snapshot_id === row.source_snapshot_id &&
          sigExactMatch(
            rowSig,
            normSig({
              counterpartyRut: m.counterparty_rut,
              description: m.description,
              referenceFolio: m.reference_folio,
            }),
          ),
      ),
      candidates.filter(
        (m) =>
          (normalizeAccountKey(m.claimed_account_key ?? m.account_key) === rowAcct ||
            normalizeAccountKey(m.account_key) === rowAcct) &&
          hashMatches(m),
      ),
      candidates.filter(
        (m) =>
          (normalizeAccountKey(m.claimed_account_key ?? m.account_key) === rowAcct ||
            normalizeAccountKey(m.account_key) === rowAcct) &&
          sigExactMatch(
            rowSig,
            normSig({
              counterpartyRut: m.counterparty_rut,
              description: m.description,
              referenceFolio: m.reference_folio,
            }),
          ),
      ),
      candidates.filter(
        (m) =>
          normalizeAccountKey(m.claimed_account_key ?? m.account_key) === rowAcct ||
          normalizeAccountKey(m.account_key) === rowAcct,
      ),
      candidates,
    ];

    const bestTier = tiers.find((t) => t.length > 0) ?? [];
    if (bestTier.length === 1) {
      const hit = bestTier[0]!;
      claimedMovIds.add(hit.id);
      result.set(row.id, { movementId: hit.id, ambiguous: false });
    } else if (bestTier.length > 1) {
      result.set(row.id, { movementId: null, ambiguous: true });
    } else {
      result.set(row.id, { movementId: null, ambiguous: false });
    }
  }

  return result;
}

/**
 * Loads pending (still-unassigned) bank outflows from `unmatched_bank_outflows` as of `cutoff`,
 * filtering out any outflow already persisted as matched `bank_tx` evidence or reviewed via
 * `bank_payment_reviews` using exact 1-to-1 movement identity (never bare `fitId`).
 */
export async function loadPendingBankOutflowsInTx(
  client: pg.PoolClient,
  cutoff: Date,
  existingBankEvidence?: readonly BankTxEvidenceRow[],
): Promise<PendingBankOutflow[]> {
  const unmatchedRes = await client.query<UnmatchedBankOutflowRow>(
    `SELECT u.id, u.source_snapshot_id,
            COALESCE(NULLIF(btrim(ss.account_key), ''), 'default') AS account_key,
            u.fit_id, u.raw_hash, u.occurrence_index, u.amount_clp,
            u.posted_at, u.counterparty_rut, u.counterparty_name, u.description,
            u.reference_folio, u.recorded_at
       FROM unmatched_bank_outflows u
       LEFT JOIN source_snapshots ss
         ON ss.tenant_id = u.tenant_id
        AND ss.legal_entity_id = u.legal_entity_id
        AND ss.id = u.source_snapshot_id
      WHERE u.recorded_at <= $1
      ORDER BY u.posted_at ASC, u.recorded_at ASC, u.id ASC`,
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

  const resolvedMovByPendingId = await resolveUnmatchedOutflowsToMovementsInTx(
    client,
    unmatchedRes.rows,
    cutoff,
  );

  const persistedMovementIds = new Set<string>();
  const unindexedLegacyEvRows: BankTxEvidenceRow[] = [];
  for (const ev of bankRows) {
    const evDir = ev.payload.direction ?? 'outflow';
    if (evDir !== 'outflow' || ev.payload.reversed) continue;
    const evMovId = ev.payload.movementId?.trim() || null;
    if (evMovId) {
      persistedMovementIds.add(evMovId);
    } else {
      unindexedLegacyEvRows.push(ev);
    }
  }
  const consumedLegacyEvIds = new Set<string>();

  // Exclude outflows whose canonical `bank_statement_movements` row already has a human review
  // in `bank_payment_reviews` (as of `cutoff`), scoped strictly by `movement_id` when resolved.
  const reviewedMovRes = await client.query<{
    movement_id: string;
    account_key: string;
    claimed_account_key: string | null;
    fit_id: string;
    raw_hash: string | null;
    occurrence_index: number | null;
    amount_clp: string;
    posted_at: Date;
    counterparty_rut: string | null;
    description: string;
    reference_folio: string | null;
  }>(
    `SELECT DISTINCT m.id AS movement_id, m.account_key, c.claimed_account_key,
                     m.fit_id, m.raw_hash,
                     m.occurrence_index, m.amount_clp, m.posted_at,
                     m.counterparty_rut, m.description, m.reference_folio
       FROM bank_statement_movements m
       LEFT JOIN bank_movement_account_claims c
         ON c.tenant_id = m.tenant_id
        AND c.legal_entity_id = m.legal_entity_id
        AND c.movement_id = m.id
        AND c.recorded_at <= $1
       JOIN bank_payment_reviews r
         ON r.tenant_id = m.tenant_id
        AND r.legal_entity_id = m.legal_entity_id
        AND r.movement_id = m.id
      WHERE m.direction = 'outflow'
        AND m.currency = 'CLP'
        AND m.recorded_at <= $1
        AND r.recorded_at <= $1`,
    [cutoff],
  );
  const reviewedMovementIds = new Set(reviewedMovRes.rows.map((r) => r.movement_id));

  const pending: PendingBankOutflow[] = [];
  for (const row of unmatchedRes.rows) {
    const acctKey = normalizeAccountKey(row.account_key);
    const fitId = row.fit_id.trim();
    const amountClp = Number(row.amount_clp);
    const resolved = resolvedMovByPendingId.get(row.id) ?? {
      movementId: null,
      ambiguous: false,
    };
    const movId = resolved.movementId;

    if (movId && persistedMovementIds.has(movId)) continue;
    const legacyMatch = matchMovementIdentityToEvidence(
      {
        id: movId,
        fitId,
        accountKey: acctKey,
        currency: 'CLP',
        rawHash: row.raw_hash,
        occurrenceIndex: row.occurrence_index,
        postedAt: row.posted_at,
        direction: 'outflow',
        expectedAmountClp: amountClp,
        counterpartyRut: row.counterparty_rut,
        description: row.description,
        referenceFolio: row.reference_folio,
      },
      unindexedLegacyEvRows,
      consumedLegacyEvIds,
    );
    if (legacyMatch) {
      consumedLegacyEvIds.add(legacyMatch.id);
      continue;
    }

    if (movId && reviewedMovementIds.has(movId)) continue;
    if (!movId && reviewedMovRes.rows.length > 0) {
      const rowDay = movementDayKey(row.posted_at);
      const rowSynthetic =
        isSyntheticFitId(fitId) && row.raw_hash !== null && row.occurrence_index !== null;
      const legacyReviewed = reviewedMovRes.rows.some((rm) => {
        if (Number(rm.amount_clp) !== amountClp) return false;
        if (movementDayKey(rm.posted_at) !== rowDay) return false;
        const rAcct = normalizeAccountKey(rm.claimed_account_key ?? rm.account_key);
        if (acctKey !== 'default' && rAcct !== 'default' && rAcct !== acctKey) return false;
        if (rowSynthetic) {
          return rm.raw_hash === row.raw_hash && rm.occurrence_index === row.occurrence_index;
        }
        if (rm.fit_id.trim() !== fitId) return false;
        return !movementContentDisagrees(
          {
            rawHash: row.raw_hash,
            occurrenceIndex: row.occurrence_index,
            counterpartyRut: row.counterparty_rut,
            description: row.description,
            referenceFolio: row.reference_folio,
          },
          {
            rawHash: rm.raw_hash,
            occurrenceIndex: rm.occurrence_index,
            counterpartyRut: rm.counterparty_rut,
            description: rm.description,
            referenceFolio: rm.reference_folio,
          },
        );
      });
      if (legacyReviewed) continue;
    }

    pending.push({
      id: row.id,
      sourceSnapshotId: row.source_snapshot_id,
      accountKey: acctKey,
      movementId: movId,
      ...(resolved.ambiguous ? { movementAmbiguous: true } : {}),
      fitId,
      rawHash: row.raw_hash,
      occurrenceIndex: row.occurrence_index,
      amountClp,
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

  const persistedMovementIds = new Set<string>();
  const unindexedLegacyEvRows: BankTxEvidenceRow[] = [];
  for (const ev of ctx.bankEvidenceRows) {
    const evDir = ev.payload.direction ?? 'outflow';
    if (evDir !== 'outflow' || ev.payload.reversed) continue;
    const evMovId = ev.payload.movementId?.trim() || null;
    if (evMovId) {
      persistedMovementIds.add(evMovId);
    } else {
      unindexedLegacyEvRows.push(ev);
    }
  }
  const consumedLegacyEvIds = new Set<string>();
  const rawBankTxInputs: BankTransactionInput[] =
    ctx.bankEvidenceRows.map(mapBankTxEvidenceToInput);

  let matchedCount = 0;
  const touchedObligationIds = new Set<string>();
  const appliedMatchTxIds = new Set<string>();

  for (const match of matchResult.matches) {
    const row = pendingById.get(match.transactionId);
    if (!row) continue;
    // Fail closed: never guess when multiple indistinguishable movements share identity.
    if (row.movementAmbiguous) continue;
    if (row.movementId && persistedMovementIds.has(row.movementId)) continue;
    const legacyMatch = matchMovementIdentityToEvidence(
      {
        id: row.movementId,
        fitId: row.fitId,
        accountKey: row.accountKey,
        currency: 'CLP',
        rawHash: row.rawHash,
        occurrenceIndex: row.occurrenceIndex,
        postedAt: row.postedAt,
        direction: 'outflow',
        expectedAmountClp: row.amountClp,
        counterpartyRut: row.counterpartyRut,
        description: row.description,
        referenceFolio: row.referenceFolio,
      },
      unindexedLegacyEvRows.filter((ev) => ev.obligation_id === match.obligationId),
      consumedLegacyEvIds,
    );
    if (legacyMatch) {
      consumedLegacyEvIds.add(legacyMatch.id);
      continue;
    }

    const evidenceId = crypto.randomUUID();
    const payload: BankTxEvidencePayload = {
      txId: row.fitId,
      fitId: row.fitId,
      ...(row.movementId ? { movementId: row.movementId } : {}),
      ...(row.accountKey !== 'default' ? { accountKey: row.accountKey } : {}),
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
    await mirrorMovementAllocationInTx(client, scope, {
      movementId: row.movementId,
      accountKey: row.accountKey,
      fitId: row.fitId,
      rawHash: row.rawHash,
      occurrenceIndex: row.occurrenceIndex,
      postedAt: row.postedAt,
      counterpartyRut: row.counterpartyRut,
      description: row.description,
      referenceFolio: row.referenceFolio,
      obligationId: match.obligationId,
      amountClp: row.amountClp,
      allocationKind: 'payment_match',
      matchRule: match.matchStrategy,
      resolutionType: null,
      causeCode: 'PENDING_OUTFLOW_REMATCHED',
      actorId: 'system:pending-outflow-rematch',
      recordedAt: now,
    });

    if (row.movementId) persistedMovementIds.add(row.movementId);
    appliedMatchTxIds.add(match.transactionId);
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
    const { effectiveBankTxInputs: persistedBankTxInputs } = await projectEffectiveBankTxInputsInTx(
      client,
      rawBankTxInputs,
      ctx.netPayableByObl,
      { cutoff: now },
    );
    const stillPendingInputs = pendingInputs.filter((tx) => !appliedMatchTxIds.has(tx.id));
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
        { actorId: 'system:pending-outflow-rematch' },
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
      if (outflow.movementAmbiguous) {
        throw new Error(
          `AMBIGUOUS_MOVEMENT_IDENTITY:Pending bank outflow cannot be bound unambiguously to a single bank movement: ${input.unmatchedOutflowId}`,
        );
      }

      const evidenceId = crypto.randomUUID();
      const payload: BankTxEvidencePayload = {
        txId: outflow.fitId,
        fitId: outflow.fitId,
        ...(outflow.movementId ? { movementId: outflow.movementId } : {}),
        ...(outflow.accountKey !== 'default' ? { accountKey: outflow.accountKey } : {}),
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
      await mirrorMovementAllocationInTx(client, scope, {
        movementId: outflow.movementId,
        accountKey: outflow.accountKey,
        fitId: outflow.fitId,
        rawHash: outflow.rawHash,
        occurrenceIndex: outflow.occurrenceIndex,
        postedAt: outflow.postedAt,
        counterpartyRut: outflow.counterpartyRut,
        description: outflow.description,
        referenceFolio: outflow.referenceFolio,
        obligationId: targetObligation.id,
        amountClp: outflow.amountClp,
        allocationKind: 'human_resolution',
        matchRule: 'explicit_link',
        resolutionType: 'assign_obligations',
        causeCode: 'PENDING_OUTFLOW_ASSIGNED',
        actorId: 'system:pending-outflow-assign',
        recordedAt: now,
      });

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
      const { effectiveBankTxInputs: persistedBankTxInputs } =
        await projectEffectiveBankTxInputsInTx(client, rawBankTxInputs, ctx.netPayableByObl, {
          cutoff: now,
        });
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
        { actorId: 'system:pending-outflow-assign' },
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
      let effectiveStatus: SourceCoverageStatus = input.status;
      let effectiveAt: Date = input.effectiveAt;
      let effectiveValidUntil: Date = input.validUntil;
      let reimportedFromEffectiveAt: Date | undefined;

      if (!input.attestFreshDownload) {
        const priorRes = await client.query<{
          status: SourceCoverageStatus;
          effective_at: Date;
          valid_until: Date;
        }>(
          `SELECT status, effective_at, valid_until
             FROM source_snapshots
            WHERE source = 'bank_feed'
              AND payload_sha256 = $1
            ORDER BY (status = 'complete') DESC, effective_at DESC, recorded_at DESC
            LIMIT 1`,
          [input.payloadSha256],
        );
        if (priorRes.rows[0]) {
          const prior = priorRes.rows[0];
          if (prior.effective_at.getTime() < effectiveAt.getTime()) {
            effectiveAt = prior.effective_at;
          }
          if (prior.valid_until.getTime() < effectiveValidUntil.getTime()) {
            effectiveValidUntil = prior.valid_until;
          }
          if (prior.valid_until.getTime() <= now.getTime()) {
            reimportedFromEffectiveAt = prior.effective_at;
            if (effectiveStatus === 'complete') {
              effectiveStatus = 'partial';
            }
          }
        }
      }

      const resolvedAccountKeys: Array<string | null> =
        input.accountKeys && input.accountKeys.length > 0
          ? Array.from(
              new Set(
                input.accountKeys.map((k) =>
                  k === '' ? '' : normalizeOptionalText(k, 160),
                ),
              ),
            )
          : splitBankAccountKeys(input.accountKey);
      const primaryAccountKey = resolvedAccountKeys[0] ?? null;
      const movementAccountKey =
        primaryAccountKey !== null && primaryAccountKey.trim().length > 0
          ? primaryAccountKey.trim()
          : 'default';
      const snapshotIdByAccountKey = new Map<string | null, string>();
      const normalizedRecordedBy = normalizeRecordedBy(input.recordedBy);
      for (let idx = 0; idx < resolvedAccountKeys.length; idx += 1) {
        const acctKey = resolvedAccountKeys[idx] ?? null;
        const acctSnapshotId = idx === 0 ? snapshotId : crypto.randomUUID();
        snapshotIdByAccountKey.set(acctKey, acctSnapshotId);
        await client.query(
          `INSERT INTO source_snapshots
            (tenant_id, legal_entity_id, id, source, status, effective_at, recorded_at, valid_until,
             payload_sha256, window_start, window_end, account_key, recorded_by)
           VALUES ($1, $2, $3, 'bank_feed', $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
          [
            scope.tenantId,
            scope.legalEntityId,
            acctSnapshotId,
            effectiveStatus,
            effectiveAt,
            now,
            effectiveValidUntil,
            input.payloadSha256,
            input.windowStart ?? null,
            input.windowEnd ?? null,
            acctKey,
            normalizedRecordedBy,
          ],
        );
      }

      const ctx = await loadReconciliationContextInTx(client, now);

      const incomingById = new Map<
        string,
        {
          input: BankTransactionInput;
          rawHash?: string;
          occurrenceIndex?: number;
          snapshotAccountKey: string | null;
          movementAccountKey: string;
        }
      >();
      const rawHashOccurrences = new Map<string, number>();
      const normalizedIncoming: BankTransactionInput[] = input.transactions.map((tx) => {
        const txAccountKey =
          tx.accountKey !== undefined
            ? tx.accountKey === ''
              ? ''
              : normalizeOptionalText(tx.accountKey, 160)
            : primaryAccountKey;
        const txSnapshotId = snapshotIdByAccountKey.get(txAccountKey) ?? snapshotId;
        const txMovementAccountKey =
          txAccountKey !== null && txAccountKey.trim().length > 0
            ? txAccountKey.trim()
            : movementAccountKey;
        const stamped: BankTransactionInput = {
          id: tx.id,
          sourceSnapshotId: txSnapshotId,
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
          snapshotAccountKey: txAccountKey,
          movementAccountKey: txMovementAccountKey,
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

      // Build movement-scoped deduplication index from existing persisted bank_tx evidence
      // so two distinct payments sharing `(account, fitId, amount, date, direction)` NEVER
      // suppress each other while exact re-imports remain strictly idempotent.
      const persistedMovementIds = new Set<string>();
      const unindexedLegacyEvRows: BankTxEvidenceRow[] = [];
      for (const ev of ctx.bankEvidenceRows) {
        if (ev.payload.reversed) continue;
        const evMovId = ev.payload.movementId?.trim() || null;
        if (evMovId) {
          persistedMovementIds.add(evMovId);
        } else {
          unindexedLegacyEvRows.push(ev);
        }
      }
      const consumedLegacyEvIds = new Set<string>();

      const rawBankTxInputs: BankTransactionInput[] =
        ctx.bankEvidenceRows.map(mapBankTxEvidenceToInput);

      // M10 overlap-safe dedup: for pre-unification legacy rows lacking `movementId`, synthetic
      // (row-index) FITIDs fall back to `(rawHash, occurrence-within-statement)` dedup, while
      // unified movements are deduplicated strictly by canonical `movementId` so distinct
      // named accounts (`alpha` vs `beta`) never suppress each other even for synthetic FITIDs.
      const unindexedPersistedOccKeys = buildPersistedOccurrenceKeys(unindexedLegacyEvRows);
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
      // store with collision-safe identity `(account, fitId, amount, date, direction, content)` so
      // two distinct payments sharing one operation number are BOTH preserved.
      const movementResByTxId = new Map<string, { id: string; inserted: boolean }>();
      const batchUsedMovementIds = new Set<string>();
      for (const tx of normalizedIncoming) {
        const record = incomingById.get(tx.id);
        const txFitId = (tx.fitId ?? tx.id).trim();
        const txSnapshotAccountKey = record?.snapshotAccountKey ?? primaryAccountKey;
        const txMovAccountKey = record?.movementAccountKey ?? movementAccountKey;
        const resolved = await resolveOrInsertBankMovementInTx(client, scope, now, {
          snapshotId: tx.sourceSnapshotId ?? snapshotId,
          accountKey: txMovAccountKey,
          currency: 'CLP',
          fitId: txFitId,
          rawHash: record?.rawHash ?? null,
          occurrenceIndex: record?.occurrenceIndex ?? null,
          direction: tx.direction,
          movementKind: tx.direction === 'outflow' ? 'payment_outflow' : 'credit_inflow',
          amountClp: tx.amountClp,
          postedAt: tx.postedAt,
          counterpartyRut: tx.counterpartyRut ?? null,
          counterpartyName: tx.counterpartyName ?? '',
          description: tx.description ?? '',
          referenceFolio: tx.referenceFolio ?? null,
          ruts: tx.ruts ?? null,
          folios: tx.folios ?? [],
          invoiceFolios: tx.invoiceFolios ?? [],
          reversed: Boolean(tx.reversed),
          allowCrossAccountDefaultMatch: true,
          batchUsedMovementIds,
        });
        movementResByTxId.set(tx.id, { id: resolved.id, inserted: resolved.inserted });
      }

      let insertedEvidenceCount = 0;
      let deduplicatedEvidenceCount = 0;

      for (const match of matchResult.matches) {
        const record = incomingById.get(match.transactionId);
        if (!record) continue;
        const tx = record.input;
        const txFitId = (tx.fitId ?? tx.id).trim();
        const txAcct = normalizeAccountKey(record.movementAccountKey);
        const movRes = movementResByTxId.get(tx.id);
        const canonicalMovId = movRes?.id ?? null;

        const occKey = occurrenceKeyFor(record);
        let alreadyPersisted = Boolean(
          (canonicalMovId && persistedMovementIds.has(canonicalMovId)) ||
            (occKey !== null && unindexedPersistedOccKeys.has(occKey)),
        );
        if (!alreadyPersisted && unindexedLegacyEvRows.length > 0) {
          const legacyHit = matchMovementIdentityToEvidence(
            {
              id: canonicalMovId,
              fitId: txFitId,
              accountKey: txAcct,
              currency: 'CLP',
              rawHash: record.rawHash ?? null,
              occurrenceIndex: record.occurrenceIndex ?? null,
              postedAt: tx.postedAt,
              direction: tx.direction,
              expectedAmountClp: tx.amountClp,
              counterpartyRut: tx.counterpartyRut ?? null,
              description: tx.description ?? '',
              referenceFolio: tx.referenceFolio ?? null,
            },
            unindexedLegacyEvRows.filter((ev) => ev.obligation_id === match.obligationId),
            consumedLegacyEvIds,
          );
          if (legacyHit) {
            consumedLegacyEvIds.add(legacyHit.id);
            alreadyPersisted = true;
          }
        }
        if (alreadyPersisted) {
          deduplicatedEvidenceCount += 1;
          continue;
        }

        const evidenceId =
          canonicalMovId && !ctx.validEvidenceIds.has(canonicalMovId)
            ? canonicalMovId
            : crypto.randomUUID();
        const payload: BankTxEvidencePayload = {
          txId: txFitId,
          fitId: txFitId,
          ...(canonicalMovId ? { movementId: canonicalMovId } : {}),
          ...(record.rawHash ? { rawHash: record.rawHash } : {}),
          ...(record.occurrenceIndex !== undefined
            ? { occurrenceIndex: record.occurrenceIndex }
            : {}),
          ...(record.snapshotAccountKey !== null ? { accountKey: record.snapshotAccountKey } : {}),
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
            tx.sourceSnapshotId,
            JSON.stringify(payload),
            tx.postedAt,
            now,
          ],
        );
        await mirrorMovementAllocationInTx(client, scope, {
          movementId: canonicalMovId,
          accountKey: txAcct,
          fitId: txFitId,
          rawHash: record.rawHash ?? null,
          occurrenceIndex: record.occurrenceIndex ?? null,
          postedAt: tx.postedAt,
          counterpartyRut: tx.counterpartyRut ?? null,
          description: tx.description ?? '',
          referenceFolio: tx.referenceFolio ?? null,
          obligationId: match.obligationId,
          amountClp: tx.amountClp,
          allocationKind: 'payment_match',
          matchRule: match.matchStrategy,
          resolutionType: null,
          causeCode: 'LEGACY_STATEMENT_AUTO_MATCH',
          actorId: 'system:statement-reconcile',
          recordedAt: now,
        });

        if (canonicalMovId) persistedMovementIds.add(canonicalMovId);
        if (!canonicalMovId && occKey !== null) unindexedPersistedOccKeys.add(occKey);
        ctx.validEvidenceIds.add(evidenceId);
        insertedEvidenceCount += 1;

        rawBankTxInputs.push({
          ...tx,
          id: evidenceId,
          sourceSnapshotId: tx.sourceSnapshotId,
          matchedObligationId: match.obligationId,
          recordedAt: now,
        });
      }

      // Recompute refund attribution & installment backing AFTER inserting incoming payments
      // so mixed-importer installments (e.g. 40k via batch reconciliation + 60k via legacy
      // `/api/ingest/bank-statement`) are coalesced cleanly without phantom DUPLICATE_PAYMENT_DETECTED.
      const persistedBankTxInputs: BankTransactionInput[] =
        insertedEvidenceCount > 0
          ? (
              await projectEffectiveBankTxInputsInTx(client, rawBankTxInputs, ctx.netPayableByObl, {
                cutoff: now,
              })
            ).effectiveBankTxInputs
          : ctx.effectiveBankTxInputs;

      // Persist unmatched & ambiguous outflows into append-only `unmatched_bank_outflows`
      // deduplicated strictly by canonical `movementId` (plus 1-to-1 legacy evidence fallback)
      // so two distinct equal-amount/same-day rows sharing a bank operation number are BOTH
      // preserved while exact statement re-imports remain strictly idempotent.
      const existingPending = await loadPendingBankOutflowsInTx(client, now, ctx.bankEvidenceRows);
      const pendingMovementIds = new Set(
        existingPending
          .map((p) => p.movementId)
          .filter((id): id is string => typeof id === 'string' && id.length > 0),
      );
      const unlinkedPendingOccKeys = new Set(
        existingPending
          .filter(
            (p) => !p.movementId && isSyntheticFitId(p.fitId) && p.rawHash && p.occurrenceIndex !== null,
          )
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
        const txAcct = normalizeAccountKey(record?.movementAccountKey ?? movementAccountKey);
        const occKey = record ? occurrenceKeyFor(record) : null;
        const movRes = movementResByTxId.get(tx.id);
        const canonicalMovId = movRes?.id ?? null;

        let alreadyInEvidence = Boolean(
          (canonicalMovId && persistedMovementIds.has(canonicalMovId)) ||
            (occKey !== null && unindexedPersistedOccKeys.has(occKey)),
        );
        if (!alreadyInEvidence && unindexedLegacyEvRows.length > 0) {
          const legacyHit = matchMovementIdentityToEvidence(
            {
              id: canonicalMovId,
              fitId: txFitId,
              accountKey: txAcct,
              currency: 'CLP',
              rawHash: record?.rawHash ?? null,
              occurrenceIndex: record?.occurrenceIndex ?? null,
              postedAt: tx.postedAt,
              direction: tx.direction,
              expectedAmountClp: tx.amountClp,
              counterpartyRut: tx.counterpartyRut ?? null,
              description: tx.description ?? '',
              referenceFolio: tx.referenceFolio ?? null,
            },
            unindexedLegacyEvRows,
            consumedLegacyEvIds,
          );
          if (legacyHit) {
            consumedLegacyEvIds.add(legacyHit.id);
            alreadyInEvidence = true;
          }
        }
        if (alreadyInEvidence) continue;

        if (tx.direction === 'outflow' && !tx.reversed) {
          const alreadyPending = Boolean(
            (canonicalMovId && pendingMovementIds.has(canonicalMovId)) ||
              (occKey !== null && unlinkedPendingOccKeys.has(occKey)),
          );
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
                tx.sourceSnapshotId,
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
            if (canonicalMovId) pendingMovementIds.add(canonicalMovId);
            if (!canonicalMovId && occKey !== null) unlinkedPendingOccKeys.add(occKey);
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
          { actorId: normalizeRecordedBy(input.recordedBy) ?? 'system:bank-statement-ingest' },
        );
        assessments.push(persisted);
      }

      const unmatchedTransactions: UnmatchedBankTransactionSummary[] =
        matchResult.unmatchedTransactionIds
          .map((txId) => incomingById.get(txId)?.input)
          .filter((tx): tx is BankTransactionInput => Boolean(tx))
          .map((tx) => ({
            id: movementResByTxId.get(tx.id)?.id ?? tx.id,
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
        status: effectiveStatus,
        effectiveAt,
        validUntil: effectiveValidUntil,
        recordedAt: now,
        ...(reimportedFromEffectiveAt ? { reimportedFromEffectiveAt } : {}),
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
  const { latestSummary: latestBankSnapshot } = await loadClpBankSnapshotsInTx(client, {
    latestPerAccountOnly: true,
  });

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
