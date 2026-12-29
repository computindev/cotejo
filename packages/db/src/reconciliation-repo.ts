import crypto from 'node:crypto';
import type pg from 'pg';
import {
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
  type ReconciliationAssessment,
  type SourceCoverageStatus,
  type SourceSnapshot,
} from '@cotejo/core';
import { withTenantTx, type TenantScope } from './client.js';
import { invalidateActiveApprovalBindingsInTx } from './approval-binding-repo.js';
import { RECORDED_BY_MAX_LENGTH, normalizeOptionalText } from './bitemporal-repo.js';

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
  const snapRes = await client.query<SnapshotRow>(
    `SELECT id, source, status, effective_at, recorded_at, valid_until
       FROM source_snapshots
      WHERE source = 'bank_feed'
        AND recorded_at <= $1
      ORDER BY recorded_at DESC, id ASC`,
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
  const bankSnapshots: SourceSnapshot[] = snapRes.rows.map((s) => ({
    id: s.id,
    source: s.source,
    status: s.status,
    effectiveAt: s.effective_at,
    recordedAt: s.recorded_at,
    validUntil: s.valid_until,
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

  return {
    obligations,
    creditNotes,
    bankEvidenceRows,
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
      const bankTxInputs = ctx.bankEvidenceRows.map(mapBankTxEvidenceToInput);

      const assessment = evaluateReconciliationControl({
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

      await client.query(
        `INSERT INTO source_snapshots
          (tenant_id, legal_entity_id, id, source, status, effective_at, recorded_at, valid_until, payload_sha256, recorded_by)
         VALUES ($1, $2, $3, 'bank_feed', $4, $5, $6, $7, $8, $9)`,
        [
          scope.tenantId,
          scope.legalEntityId,
          snapshotId,
          input.status,
          input.effectiveAt,
          now,
          input.validUntil,
          input.payloadSha256,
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

      const persistedBankTxInputs: BankTransactionInput[] =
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

        const evidenceId = crypto.randomUUID();
        const payload: BankTxEvidencePayload = {
          txId: txFitId,
          fitId: txFitId,
          ...(record.rawHash ? { rawHash: record.rawHash } : {}),
          ...(record.occurrenceIndex !== undefined
            ? { occurrenceIndex: record.occurrenceIndex }
            : {}),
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

        persistedBankTxInputs.push({
          ...tx,
          id: evidenceId,
          sourceSnapshotId: snapshotId,
          matchedObligationId: match.obligationId,
          recordedAt: now,
        });
      }

      // Include unmatched & ambiguous outflows from this batch (with matchedObligationId = null)
      // so duplicate-payment detection by (counterpartyRut, amountClp, window) catches them too.
      const matchedTxIdSet = new Set(matchResult.matches.map((m) => m.transactionId));
      const unmatchedForEval: BankTransactionInput[] = [];
      for (const tx of normalizedIncoming) {
        if (matchedTxIdSet.has(tx.id)) continue;
        const txFitId = tx.fitId ?? tx.id;
        if (persistedFitIds.has(txFitId)) continue;
        const record = incomingById.get(tx.id);
        const occKey = record ? occurrenceKeyFor(record) : null;
        if (occKey !== null && persistedOccurrenceKeys.has(occKey)) continue;
        unmatchedForEval.push({ ...tx, matchedObligationId: null });
      }

      const allBankTxForEval = [...persistedBankTxInputs, ...unmatchedForEval];

      const assessments: PersistedReconciliationAssessment[] = [];
      for (const obligation of ctx.obligations) {
        const assessment = evaluateReconciliationControl({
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
    `SELECT id, status, effective_at, valid_until, recorded_at
       FROM source_snapshots
      WHERE source = 'bank_feed'
      ORDER BY recorded_at DESC
      LIMIT 1`,
  );

  const latestBankSnapshot: LatestBankSnapshotSummary | null = snapRes.rows[0]
    ? {
        id: snapRes.rows[0].id,
        status: snapRes.rows[0].status,
        effectiveAt: snapRes.rows[0].effective_at,
        validUntil: snapRes.rows[0].valid_until,
        recordedAt: snapRes.rows[0].recorded_at,
      }
    : null;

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
