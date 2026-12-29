import type pg from 'pg';
import {
  bankCoverageGap,
  CEDIBLE_DOCUMENT_TYPES,
  evaluatePaymentReadiness,
  formatCoveredPeriodFromWindow,
  isClosedRcvMonthSnapshot,
  matchBankTransactionsToObligations,
  planRpetcPeriods,
  purchasesCoverageGap,
  resolveRpetcCoverage,
  rpetcCoveredDays,
  summarizeReadiness,
  toReadinessSummaryItem,
  type BankTransactionInput,
  type ControlResult,
  type CreditNoteAdjustment,
  type DocumentType,
  type Obligation,
  type PaymentReadinessFacts,
  type PaymentReadinessResult,
  type ReadinessControlFact,
  type ReadinessDecisionFact,
  type ReadinessLight,
  type ReadinessSummary,
  type RpetcPeriod,
  type SourceCoverageStatus,
  type SourceSnapshot,
} from '@cotejo/core';
import { loadRpetcSnapshotsInTx } from './bitemporal-repo.js';
import { withTenantTx, type TenantScope } from './client.js';
import { evaluateBoundDecisionsStatusInTx } from './approval-binding-repo.js';
import {
  computeBatchRevisionFromItems,
  computeEntityRevisionFromItems,
  findBankSettledBatchesForObligationsInTx,
  findUnreconciledSupersededBatchesForObligationsInTx,
  resolveEntityRutInTx,
} from './batch-revalidation-repo.js';
import {
  countUnresolvedBatchAmbiguitiesByObligationInTx,
  loadConfirmedRefundsByObligationInTx,
} from './batch-reconciliation-repo.js';
import { selectActiveClpBankAccountSnapshots } from './bank-evidence-projection.js';
import { loadPendingBankOutflowsInTx } from './reconciliation-repo.js';

/**
 * M10 Semáforo read model. Loads every fact needed by the pure
 * `evaluatePaymentReadiness` engine in ONE consistent snapshot and evaluates the WHOLE
 * entity (counts and net CLP totals are computed before pagination, D5).
 */

export const READINESS_CONTROL_KEYS = {
  cession: 'cl.sii.rpetc_cession',
  reconciliation: 'cl.bank.reconciliation',
  duplicate: 'cl.duplicate_obligation',
  claimWindow: 'cl.sii_8day_claim_window',
} as const;

export type CoverageSource = 'sii_rcv' | 'sii_rpetc' | 'bank_feed';

export const COVERAGE_SOURCES: readonly CoverageSource[] = ['sii_rcv', 'sii_rpetc', 'bank_feed'];

export interface SourceCoverageSnapshot {
  snapshotId: string;
  status: SourceCoverageStatus;
  effectiveAt: Date;
  recordedAt: Date;
  validUntil: Date;
  recordedBy: string | null;
  /** `status === 'complete' && validUntil > evaluatedAt`. */
  fresh: boolean;
  /** Inclusive covered calendar period (`YYYY-MM-DD`) declared by the source file, or null. */
  coveredPeriod: { from: string; to: string } | null;
}

/** Latest snapshot per source (null when never ingested). */
export type SourceCoverageSummary = Record<CoverageSource, SourceCoverageSnapshot | null>;

/** An RPETC file the latest cession check relied on. */
export interface CessionSource {
  snapshotId: string;
  /** Days covered, inclusive (`YYYY-MM-DD`). */
  from: string | null;
  to: string | null;
  downloadedAt: Date;
  recordedBy: string | null;
}

export interface LoadedReadinessItem {
  obligationId: string;
  issuerRut: string;
  issuerName: string | null;
  folio: string;
  documentType: DocumentType;
  grossAmountClp: number;
  issuedAt: Date;
  siiReceivedAt: Date | null;
  cessionSources: CessionSource[];
  facts: PaymentReadinessFacts;
}

export interface LoadedReadinessFacts {
  evaluatedAt: Date;
  coverage: SourceCoverageSummary;
  rpetcSnapshots: SourceSnapshot[];
  items: LoadedReadinessItem[];
}

export interface SemaforoItem {
  obligationId: string;
  issuerRut: string;
  issuerName: string | null;
  folio: string;
  documentType: DocumentType;
  issuedAt: Date;
  grossAmountClp: number;
  creditNoteDeductionClp: number;
  /** Latest Control #1 assessment id (needed to record/propose decisions). */
  cessionAssessmentId: string | null;
  cessionReasonCode: string | null;
  cessionSources: CessionSource[];
  latestDecisionId: string | null;
  latestDecisionAction: ReadinessDecisionFact['action'] | null;
  latestDecisionStatus: ReadinessDecisionFact['status'] | null;
  latestBatchId: string | null;
  latestBatchRecordedAt: Date | null;
  readiness: PaymentReadinessResult;
}

export interface SemaforoReviewRevision {
  entityRevisionId: string;
  readyBatchRevisionId: string | null;
  readyCount: number;
  readyTotalClp: number;
  evaluatedAt: Date;
}

export interface SemaforoResponse {
  evaluatedAt: Date;
  coverage: SourceCoverageSummary;
  /** Monthly cession files needed for every unpaid invoice, newest first. */
  rpetcPeriods: RpetcPeriod[];
  /** Whole-entity summary computed BEFORE filtering/pagination. */
  summary: ReadinessSummary;
  /** Consistent entity & exportable-batch revision shared across Semáforo, MCP, digest, preview & export. */
  reviewRevision: SemaforoReviewRevision;
  filter: { light: ReadinessLight | null; limit: number; offset: number };
  /** Number of items matching every filter (before offset/limit). */
  totalFiltered: number;
  items: SemaforoItem[];
}

export interface LoadReadinessOptions {
  obligationIds?: readonly string[];
}

export interface LoadSemaforoOptions {
  light?: ReadinessLight;
  obligationId?: string;
  /** Canonical folio (no leading zeros). */
  folio?: string;
  /** Normalized RUT (`12345678-K`). */
  issuerRut?: string;
  limit?: number;
  offset?: number;
}

export const SEMAFORO_DEFAULT_LIMIT = 100;
export const SEMAFORO_MAX_LIMIT = 500;

const LIGHT_SORT_RANK: Record<ReadinessLight, number> = {
  rojo: 0,
  amarillo: 1,
  verde: 2,
  gris: 3,
};

interface ObligationRow {
  id: string;
  issuer_rut: string;
  folio: string;
  document_type: DocumentType;
  amount_clp: string;
  issued_at: Date;
  sii_received_at: Date | null;
  issuer_name: string | null;
}

interface AssessmentRow {
  id: string;
  obligation_id: string;
  control_key: string;
  result: ControlResult;
  reason_code: string;
  clean_valid_until: Date | null;
  recorded_at: Date;
}

function toControlFact(row: AssessmentRow | undefined): ReadinessControlFact | null {
  if (!row) return null;
  return {
    assessmentId: row.id,
    result: row.result,
    reasonCode: row.reason_code,
    cleanValidUntil: row.clean_valid_until,
    recordedAt: row.recorded_at,
  };
}

function toSafeInt(raw: string | number | null | undefined): number {
  if (raw === null || raw === undefined) return 0;
  const n = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

/**
 * Loads all readiness facts for the active scope inside the CALLER's transaction.
 * `evaluatedAt` is read from PostgreSQL `clock_timestamp()` (never the app clock).
 *
 * - latest snapshot per source (`sii_rcv`, `sii_rpetc`, `bank_feed`)
 * - all obligations (or `options.obligationIds`) + latest non-null `issuer_name`
 * - latest C1–C4 assessments
 * - DISTINCT linked `dte_61` credit-note deductions
 * - confirmed matched `bank_tx` OUTFLOW sum (direct from evidence, never the C2 verdict)
 * - cession evidence count + "unassessed" flag (evidence at/after latest C1, or C1 clean/missing)
 * - latest decision (+ its latest status event)
 * - latest `payment_batch_items` export per obligation
 */
export async function loadReadinessFactsInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  options: LoadReadinessOptions = {},
): Promise<LoadedReadinessFacts> {
  const tsRes = await client.query<{ ts: Date }>('SELECT clock_timestamp() AS ts');
  const evaluatedAt = tsRes.rows[0]!.ts;

  const snapRes = await client.query<{
    id: string;
    source: CoverageSource;
    status: SourceCoverageStatus;
    effective_at: Date;
    recorded_at: Date;
    valid_until: Date;
    window_start: Date | null;
    window_end: Date | null;
    recorded_by: string | null;
  }>(
    `SELECT DISTINCT ON (source)
        id, source, status, effective_at, recorded_at, valid_until, window_start, window_end, recorded_by
       FROM source_snapshots
      WHERE tenant_id = $1
        AND legal_entity_id = $2
        AND source = ANY($3::text[])
        AND source NOT IN ('bank_feed', 'sii_rcv')
      ORDER BY source, recorded_at DESC, id DESC`,
    [scope.tenantId, scope.legalEntityId, COVERAGE_SOURCES],
  );
  // Aggregate the latest `sii_rcv` snapshot per declared month (`YYYYMM`) or `'unscoped'`
  // so uploading a complete closed historical month NEVER clears an expired or partial
  // current-month RCV snapshot.
  const rcvByMonthRes = await client.query<{
    month_key: string;
    id: string;
    status: SourceCoverageStatus;
    effective_at: Date;
    recorded_at: Date;
    valid_until: Date;
    window_start: Date | null;
    window_end: Date | null;
    recorded_by: string | null;
  }>(
    `SELECT DISTINCT ON (COALESCE(to_char(window_start AT TIME ZONE 'UTC', 'YYYYMM'), 'unscoped'))
        COALESCE(to_char(window_start AT TIME ZONE 'UTC', 'YYYYMM'), 'unscoped') AS month_key,
        id, status, effective_at, recorded_at, valid_until, window_start, window_end, recorded_by
       FROM source_snapshots
      WHERE tenant_id = $1
        AND legal_entity_id = $2
        AND source = 'sii_rcv'
        AND recorded_at <= $3
      ORDER BY COALESCE(to_char(window_start AT TIME ZONE 'UTC', 'YYYYMM'), 'unscoped'), recorded_at DESC, id DESC`,
    [scope.tenantId, scope.legalEntityId, evaluatedAt],
  );
  // Aggregate the latest CLP `bank_feed` snapshot per account so uploading a `complete`
  // statement for CLP account B NEVER clears an incomplete/partial/expired statement on
  // CLP account A.
  const bankByAccountRes = await client.query<{
    id: string;
    status: SourceCoverageStatus;
    account_key: string | null;
    effective_at: Date;
    recorded_at: Date;
    valid_until: Date;
    window_start: Date | null;
    window_end: Date | null;
    recorded_by: string | null;
  }>(
    `SELECT DISTINCT ON (COALESCE(NULLIF(btrim(account_key), ''), 'default'))
        id, status, account_key, effective_at, recorded_at, valid_until, window_start, window_end, recorded_by
       FROM source_snapshots
      WHERE tenant_id = $1
        AND legal_entity_id = $2
        AND source = 'bank_feed'
        AND currency = 'CLP'
      ORDER BY COALESCE(NULLIF(btrim(account_key), ''), 'default'), recorded_at DESC, id DESC`,
    [scope.tenantId, scope.legalEntityId],
  );
  const coverage: SourceCoverageSummary = { sii_rcv: null, sii_rpetc: null, bank_feed: null };
  for (const row of snapRes.rows) {
    coverage[row.source] = {
      snapshotId: row.id,
      status: row.status,
      effectiveAt: row.effective_at,
      recordedAt: row.recorded_at,
      validUntil: row.valid_until,
      recordedBy: row.recorded_by,
      fresh: row.status === 'complete' && row.valid_until.getTime() > evaluatedAt.getTime(),
      coveredPeriod: formatCoveredPeriodFromWindow(row.source, {
        effectiveAt: row.effective_at,
        windowStart: row.window_start,
        windowEnd: row.window_end,
      }),
    };
  }
  const rcvBucketByKey = new Map<
    string,
    {
      monthKey: string;
      status: SourceCoverageStatus;
      isClosed: boolean;
      fresh: boolean;
      validUntil: Date;
      recordedAt: Date;
    }
  >();
  if (rcvByMonthRes.rows.length > 0) {
    const rcvRows = [...rcvByMonthRes.rows].sort(
      (a, b) => b.recorded_at.getTime() - a.recorded_at.getTime() || b.id.localeCompare(a.id),
    );
    for (const row of rcvRows) {
      const isClosed =
        row.status === 'complete' &&
        isClosedRcvMonthSnapshot({
          effectiveAt: row.effective_at,
          windowStart: row.window_start,
          windowEnd: row.window_end,
        });
      const fresh =
        row.status === 'complete' &&
        (row.valid_until.getTime() > evaluatedAt.getTime() || isClosed);
      rcvBucketByKey.set(row.month_key, {
        monthKey: row.month_key,
        status: row.status,
        isClosed,
        fresh,
        validUntil: row.valid_until,
        recordedAt: row.recorded_at,
      });
    }
    const latest = rcvRows[0]!;
    const openRows = rcvRows.filter((r) => !rcvBucketByKey.get(r.month_key)!.isClosed);
    const earliestValidUntil = (openRows.length > 0 ? openRows : rcvRows).reduce(
      (min, r) => (r.valid_until.getTime() < min.getTime() ? r.valid_until : min),
      (openRows[0] ?? latest).valid_until,
    );
    coverage.sii_rcv = {
      snapshotId: latest.id,
      status: latest.status,
      effectiveAt: latest.effective_at,
      recordedAt: latest.recorded_at,
      validUntil: earliestValidUntil,
      recordedBy: latest.recorded_by,
      fresh: rcvRows.every((r) => rcvBucketByKey.get(r.month_key)!.fresh),
      coveredPeriod: formatCoveredPeriodFromWindow('sii_rcv', {
        effectiveAt: latest.effective_at,
        windowStart: latest.window_start,
        windowEnd: latest.window_end,
      }),
    };
  }
  if (bankByAccountRes.rows.length > 0) {
    const latestByAccount = new Map<string, (typeof bankByAccountRes.rows)[number]>();
    for (const row of bankByAccountRes.rows) {
      const key = row.account_key?.trim() ? row.account_key.trim() : 'default';
      if (!latestByAccount.has(key)) latestByAccount.set(key, row);
    }
    const activeBankRows = selectActiveClpBankAccountSnapshots(latestByAccount);
    const bankRows = [...activeBankRows].sort(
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
    coverage.bank_feed = {
      snapshotId: latest.id,
      status,
      effectiveAt: latest.effective_at,
      recordedAt: latest.recorded_at,
      validUntil: earliestValidUntil,
      recordedBy: latest.recorded_by,
      fresh: bankRows.every(
        (r) => r.status === 'complete' && r.valid_until.getTime() > evaluatedAt.getTime(),
      ),
      coveredPeriod: formatCoveredPeriodFromWindow('bank_feed', {
        effectiveAt: latest.effective_at,
        windowStart: latest.window_start,
        windowEnd: latest.window_end,
      }),
    };
  }

  const rpetcSnapshots = await loadRpetcSnapshotsInTx(client, evaluatedAt);

  const filterIds =
    options.obligationIds !== undefined ? Array.from(new Set(options.obligationIds)) : null;
  if (filterIds !== null && filterIds.length === 0) {
    return { evaluatedAt, coverage, rpetcSnapshots, items: [] };
  }

  const oblRes = await client.query<ObligationRow>(
    `SELECT
        o.id,
        o.issuer_rut,
        o.folio,
        o.document_type,
        o.amount_clp,
        o.issued_at,
        o.sii_received_at,
        name_lookup.issuer_name
       FROM obligations o
       LEFT JOIN LATERAL (
         SELECT oi.issuer_name
           FROM obligation_ingestions oi
          WHERE oi.tenant_id = o.tenant_id
            AND oi.legal_entity_id = o.legal_entity_id
            AND oi.obligation_id = o.id
            AND oi.issuer_name IS NOT NULL
          ORDER BY oi.recorded_at DESC, oi.id DESC
          LIMIT 1
       ) AS name_lookup ON true
      WHERE o.tenant_id = $1
        AND o.legal_entity_id = $2
        AND ($3::uuid[] IS NULL OR o.id = ANY($3::uuid[]))
      ORDER BY o.issued_at DESC, o.folio ASC, o.id ASC`,
    [scope.tenantId, scope.legalEntityId, filterIds],
  );
  if (oblRes.rows.length === 0) {
    return { evaluatedAt, coverage, rpetcSnapshots, items: [] };
  }
  const ids = oblRes.rows.map((r) => r.id);
  const params = [scope.tenantId, scope.legalEntityId, ids];

  // One at a time: a single pg connection cannot run queries concurrently.
  const assRes = await client.query<AssessmentRow>(
    `SELECT DISTINCT ON (obligation_id, control_key)
        id, obligation_id, control_key, result, reason_code, clean_valid_until, recorded_at
       FROM assessments
      WHERE tenant_id = $1
        AND legal_entity_id = $2
        AND obligation_id = ANY($3::uuid[])
        AND control_key = ANY($4::text[])
      ORDER BY obligation_id, control_key, recorded_at DESC, id DESC`,
    [...params, Object.values(READINESS_CONTROL_KEYS)],
  );
  const cessionAssessmentIds = assRes.rows
    .filter((r) => r.control_key === READINESS_CONTROL_KEYS.cession)
    .map((r) => r.id);
  const srcRes = await client.query<{
    assessment_id: string;
    id: string;
    effective_at: Date;
    window_start: Date | null;
    window_end: Date | null;
    recorded_by: string | null;
  }>(
    `SELECT ae.assessment_id, s.id, s.effective_at, s.window_start, s.window_end, s.recorded_by
       FROM assessment_evidence ae
       JOIN source_snapshots s
         ON s.tenant_id = ae.tenant_id
        AND s.legal_entity_id = ae.legal_entity_id
        AND s.id = ae.source_snapshot_id
      WHERE ae.tenant_id = $1
        AND ae.legal_entity_id = $2
        AND ae.assessment_id = ANY($3::uuid[])
      ORDER BY s.window_start ASC, s.id ASC`,
    [scope.tenantId, scope.legalEntityId, cessionAssessmentIds],
  );
  const cnRes = await client.query<{ obligation_id: string; total_clp: string }>(
    `SELECT d.to_obligation_id AS obligation_id, sum(d.amount_clp)::text AS total_clp
       FROM (
         SELECT DISTINCT ol.to_obligation_id, cn.id, cn.amount_clp
           FROM obligation_links ol
           JOIN obligations cn
             ON cn.tenant_id = ol.tenant_id
            AND cn.legal_entity_id = ol.legal_entity_id
            AND cn.id = ol.from_obligation_id
          WHERE ol.tenant_id = $1
            AND ol.legal_entity_id = $2
            AND ol.link_type = 'credit_note'
            AND cn.document_type = 'dte_61'
            AND ol.to_obligation_id = ANY($3::uuid[])
       ) d
      GROUP BY d.to_obligation_id`,
    params,
  );
  const bankRes = await client.query<{ obligation_id: string; total_clp: string }>(
    `SELECT obligation_id, sum((payload->>'amountClp')::numeric)::text AS total_clp
       FROM evidence
      WHERE tenant_id = $1
        AND legal_entity_id = $2
        AND obligation_id = ANY($3::uuid[])
        AND kind = 'bank_tx'
        AND COALESCE(payload->>'direction', 'outflow') = 'outflow'
        AND COALESCE(payload->>'reversed', 'false') <> 'true'
        AND (payload->>'amountClp') ~ '^[0-9]+$'
      GROUP BY obligation_id`,
    params,
  );
  const cesRes = await client.query<{ obligation_id: string; evidence_count: string; latest_recorded_at: Date }>(
    `SELECT obligation_id, count(*)::text AS evidence_count, max(recorded_at) AS latest_recorded_at
       FROM evidence
      WHERE tenant_id = $1
        AND legal_entity_id = $2
        AND obligation_id = ANY($3::uuid[])
        AND kind = 'sii_rpetc_cession'
      GROUP BY obligation_id`,
    params,
  );
  const decRes = await client.query<{
    id: string;
    obligation_id: string;
    action: ReadinessDecisionFact['action'];
    status: ReadinessDecisionFact['status'];
    decision_recorded_at: Date;
  }>(
    `SELECT DISTINCT ON (d.obligation_id)
        d.id,
        d.obligation_id,
        d.action,
        de.status,
        d.recorded_at AS decision_recorded_at
       FROM decisions d
       JOIN decision_events de
         ON de.tenant_id = d.tenant_id
        AND de.legal_entity_id = d.legal_entity_id
        AND de.decision_id = d.id
      WHERE d.tenant_id = $1
        AND d.legal_entity_id = $2
        AND d.obligation_id = ANY($3::uuid[])
      ORDER BY d.obligation_id, d.recorded_at DESC, d.id DESC, de.recorded_at DESC, de.id DESC`,
    params,
  );
  const batchRes = await client.query<{ obligation_id: string; batch_id: string; recorded_at: Date }>(
    `SELECT DISTINCT ON (obligation_id) obligation_id, batch_id, recorded_at
       FROM payment_batch_items
      WHERE tenant_id = $1
        AND legal_entity_id = $2
        AND obligation_id = ANY($3::uuid[])
      ORDER BY obligation_id, recorded_at DESC, id DESC`,
    params,
  );

  // Unlinked supplier credit notes (dte_61 not referenced in obligation_links)
  const unlinkedCnRes = await client.query<{ issuer_rut: string; issued_at: Date }>(
    `SELECT cn.issuer_rut, cn.issued_at
       FROM obligations cn
      WHERE cn.tenant_id = $1
        AND cn.legal_entity_id = $2
        AND cn.document_type = 'dte_61'
        AND NOT EXISTS (
          SELECT 1
            FROM obligation_links ol
           WHERE ol.tenant_id = cn.tenant_id
             AND ol.legal_entity_id = cn.legal_entity_id
             AND ol.from_obligation_id = cn.id
             AND ol.link_type = 'credit_note'
        )`,
    [scope.tenantId, scope.legalEntityId],
  );
  const unlinkedCnDaysByRut = new Map<string, string[]>();
  for (const r of unlinkedCnRes.rows) {
    const list = unlinkedCnDaysByRut.get(r.issuer_rut) ?? [];
    list.push(r.issued_at.toISOString().slice(0, 10));
    unlinkedCnDaysByRut.set(r.issuer_rut, list);
  }

  // Pending (unmatched / ambiguous) bank outflows -> hold every ambiguous candidate invoice.
  // Always match against ALL payable obligations in scope so filtered queries still see peers.
  const ambiguousCountByObl = new Map<string, number>();
  const pendingOutflows = await loadPendingBankOutflowsInTx(client, evaluatedAt);
  if (pendingOutflows.length > 0) {
    const allPayableRes = await client.query<{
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
        WHERE tenant_id = $1
          AND legal_entity_id = $2
          AND document_type <> 'dte_61'
          AND recorded_at <= $3
        ORDER BY id ASC`,
      [scope.tenantId, scope.legalEntityId, evaluatedAt],
    );
    const allCnLinksRes = await client.query<{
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
        WHERE ol.tenant_id = $1
          AND ol.legal_entity_id = $2
          AND ol.link_type = 'credit_note'
          AND cn.document_type = 'dte_61'
          AND ol.recorded_at <= $3
          AND cn.recorded_at <= $3`,
      [scope.tenantId, scope.legalEntityId, evaluatedAt],
    );
    const allPayable: Obligation[] = allPayableRes.rows.map((r) => ({
      id: r.id,
      issuerRut: r.issuer_rut,
      folio: r.folio,
      documentType: r.document_type,
      amountClp: Number(r.amount_clp),
      issuedAt: r.issued_at,
      effectiveAt: r.effective_at,
      recordedAt: r.recorded_at,
    }));
    const allLinkedCns: CreditNoteAdjustment[] = allCnLinksRes.rows.map((r) => ({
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
    const pendingInputs: BankTransactionInput[] = pendingOutflows.map((p) => ({
      id: p.id,
      sourceSnapshotId: p.sourceSnapshotId,
      fitId: p.fitId,
      direction: 'outflow',
      amountClp: p.amountClp,
      postedAt: p.postedAt,
      recordedAt: p.recordedAt,
      counterpartyRut: p.counterpartyRut,
      counterpartyName: p.counterpartyName,
      description: p.description,
      referenceFolio: p.referenceFolio,
      matchedObligationId: null,
      reversed: false,
    }));
    const companyRutRes = await client.query<{ value: string }>(
      `SELECT value
         FROM tax_identifiers
        WHERE tenant_id = $1
          AND legal_entity_id = $2
          AND scheme = 'CL_RUT'
          AND recorded_at <= $3
        ORDER BY recorded_at DESC, id DESC
        LIMIT 1`,
      [scope.tenantId, scope.legalEntityId, evaluatedAt],
    );
    const companyRut = companyRutRes.rows[0]?.value ?? null;
    const matched = matchBankTransactionsToObligations({
      companyRut,
      obligations: allPayable,
      bankTransactions: pendingInputs,
      creditNotes: allLinkedCns,
      asOfRecordedAt: evaluatedAt,
    });
    for (const amb of matched.ambiguous) {
      for (const candId of amb.candidateObligationIds) {
        ambiguousCountByObl.set(candId, (ambiguousCountByObl.get(candId) ?? 0) + 1);
      }
    }
    for (const m of matched.matches) {
      ambiguousCountByObl.set(m.obligationId, (ambiguousCountByObl.get(m.obligationId) ?? 0) + 1);
    }
  }

  // Also include unresolved `ambiguous_hold` allocations from batch-statement reconciliation
  // so repeat payment export & approval stay blocked while any ambiguity remains open.
  const batchAmbiguities = await countUnresolvedBatchAmbiguitiesByObligationInTx(client, scope, ids);
  for (const [oblId, count] of batchAmbiguities.entries()) {
    ambiguousCountByObl.set(oblId, (ambiguousCountByObl.get(oblId) ?? 0) + count);
  }

  // Subtract confirmed refunds/rejections recorded in `reconciliation_allocations`
  // so refunded/rejected invoices do not stay stuck as `pagada`.
  const confirmedRefundsByObl = await loadConfirmedRefundsByObligationInTx(client, scope, ids);

  // Bank statement (`bank_feed`) completeness:
  // When an entity has uploaded a bank statement whose latest snapshot is partial/failed,
  // hold payable obligations until a complete statement replaces it.
  const latestBankPartial =
    coverage.bank_feed !== null && coverage.bank_feed.status !== 'complete';
  const latestBankExpired =
    coverage.bank_feed !== null &&
    coverage.bank_feed.status === 'complete' &&
    !coverage.bank_feed.fresh;

  // Purchases (sii_rcv) completeness per obligation:
  // Held if the obligation's covered month (or unscoped fallback) is partial/failed, OR if
  // the obligation's latest ingestion was followed by a partial/failed sii_rcv snapshot without
  // a clean re-upload.
  const latestRcvPartial = coverage.sii_rcv !== null && coverage.sii_rcv.status !== 'complete';
  const unscopedRcvBucket = rcvBucketByKey.get('unscoped') ?? null;
  const rcvPartialOblIds = new Set<string>();
  if (coverage.sii_rcv !== null && !latestRcvPartial) {
    const rcvSnapsRes = await client.query<{ status: SourceCoverageStatus; recorded_at: Date }>(
      `SELECT status, recorded_at
         FROM source_snapshots
        WHERE tenant_id = $1
          AND legal_entity_id = $2
          AND source = 'sii_rcv'
          AND recorded_at <= $3
        ORDER BY recorded_at ASC, id ASC`,
      [scope.tenantId, scope.legalEntityId, evaluatedAt],
    );
    const hasAnyNonCompleteRcv = rcvSnapsRes.rows.some((s) => s.status !== 'complete');
    if (hasAnyNonCompleteRcv) {
      const latestIngRes = await client.query<{ obligation_id: string; latest_recorded_at: Date }>(
        `SELECT obligation_id, max(recorded_at) AS latest_recorded_at
           FROM obligation_ingestions
          WHERE tenant_id = $1
            AND legal_entity_id = $2
            AND obligation_id = ANY($3::uuid[])
          GROUP BY obligation_id`,
        params,
      );
      for (const ing of latestIngRes.rows) {
        const ingMs = ing.latest_recorded_at.getTime();
        const followingSnap = rcvSnapsRes.rows.find((s) => s.recorded_at.getTime() >= ingMs);
        if (followingSnap && followingSnap.status !== 'complete') {
          rcvPartialOblIds.add(ing.obligation_id);
        }
      }
    }
  }

  const assByKey = new Map<string, AssessmentRow>();
  for (const row of assRes.rows) assByKey.set(`${row.obligation_id}|${row.control_key}`, row);
  const sourcesByAssessment = new Map<string, CessionSource[]>();
  for (const row of srcRes.rows) {
    const days = rpetcCoveredDays({
      effectiveAt: row.effective_at,
      windowStart: row.window_start,
      windowEnd: row.window_end,
    });
    const list = sourcesByAssessment.get(row.assessment_id) ?? [];
    list.push({
      snapshotId: row.id,
      from: days?.from ?? null,
      to: days?.to ?? null,
      downloadedAt: row.effective_at,
      recordedBy: row.recorded_by,
    });
    sourcesByAssessment.set(row.assessment_id, list);
  }
  const cnById = new Map(cnRes.rows.map((r) => [r.obligation_id, toSafeInt(r.total_clp)]));
  const bankById = new Map(
    bankRes.rows.map((r) => {
      const grossBankPaid = toSafeInt(r.total_clp);
      const refunded = confirmedRefundsByObl.get(r.obligation_id) ?? 0;
      return [r.obligation_id, Math.max(0, grossBankPaid - refunded)] as const;
    }),
  );
  const cesById = new Map(cesRes.rows.map((r) => [r.obligation_id, r]));
  const decById = new Map(decRes.rows.map((r) => [r.obligation_id, r]));
  const boundStatusByDecId = await evaluateBoundDecisionsStatusInTx(
    client,
    scope,
    decRes.rows.map((r) => r.id),
    evaluatedAt,
  );
  const batchById = new Map(batchRes.rows.map((r) => [r.obligation_id, r]));
  const unreconciledBatches = await findUnreconciledSupersededBatchesForObligationsInTx(
    client,
    scope,
    ids,
  );
  const unreconciledOblIds = new Set(unreconciledBatches.flatMap((b) => b.obligationIds));
  const bankSettledBatches = await findBankSettledBatchesForObligationsInTx(
    client,
    scope,
    ids,
  );
  const bankSettledOblIds = new Set(bankSettledBatches.flatMap((b) => b.obligationIds));

  const items: LoadedReadinessItem[] = oblRes.rows.map((row) => {
    const assessed = toControlFact(assByKey.get(`${row.id}|${READINESS_CONTROL_KEYS.cession}`));
    const cessionSources = assessed ? (sourcesByAssessment.get(assessed.assessmentId) ?? []) : [];
    // Verdicts recorded before files had to state their dates stay in the ledger, but prove nothing.
    const provesItsDates = cessionSources.length > 0 && cessionSources.every((s) => s.from !== null);
    let cession: typeof assessed =
      assessed?.result === 'clean' && !provesItsDates
        ? {
            ...assessed,
            result: 'missing_evidence',
            reasonCode: 'RPETC_PERIOD_NOT_COVERED',
            cleanValidUntil: null,
          }
        : assessed;
    // Also verify the clean verdict against the latest visible RPETC snapshots so a newer
    // partial/incomplete snapshot immediately blocks readiness/approval/export even before
    // any per-invoice re-evaluation finishes.
    if (cession?.result === 'clean') {
      const liveCoverage = resolveRpetcCoverage({
        from: row.issued_at,
        snapshots: rpetcSnapshots,
        asOfRecordedAt: evaluatedAt,
        evaluatedAt,
      });
      if (!liveCoverage.covered) {
        cession = {
          ...cession,
          result: 'missing_evidence',
          reasonCode: liveCoverage.gap,
          cleanValidUntil: null,
        };
      } else if (
        cession.cleanValidUntil &&
        liveCoverage.validUntil.getTime() < cession.cleanValidUntil.getTime()
      ) {
        cession = {
          ...cession,
          cleanValidUntil: liveCoverage.validUntil,
        };
      }
    }
    const ces = cesById.get(row.id);
    const cessionCount = ces ? toSafeInt(ces.evidence_count) : 0;
    const hasUnassessedCessionEvidence =
      cessionCount > 0 &&
      (cession === null ||
        cession.result === 'clean' ||
        ces!.latest_recorded_at.getTime() >= cession.recordedAt.getTime());
    const dec = decById.get(row.id);
    const boundStatus = dec ? boundStatusByDecId.get(dec.id) : undefined;
    const effectiveDecStatus =
      dec && dec.status === 'active' && boundStatus && !boundStatus.valid
        ? boundStatus.effectiveStatus
        : dec?.status;
    const batch = batchById.get(row.id);
    const rowDay = row.issued_at.toISOString().slice(0, 10);
    const unlinkedCreditNoteCount =
      row.document_type === 'dte_61'
        ? 0
        : (unlinkedCnDaysByRut.get(row.issuer_rut) ?? []).filter((cnDay) => cnDay >= rowDay).length;
    const ambiguousBankPaymentCount =
      row.document_type === 'dte_61' ? 0 : (ambiguousCountByObl.get(row.id) ?? 0);
    const oblMonth = row.issued_at.toISOString().slice(0, 7).replace('-', '');
    const receivedMonth = row.sii_received_at
      ? row.sii_received_at.toISOString().slice(0, 7).replace('-', '')
      : null;
    // Resolve the RCV freshness bucket independently for each relevant month:
    // if a month lacks a scoped monthly snapshot, fall back to `unscopedRcvBucket`
    // for THAT month so uploading a closed historical month never masks an expired
    // unscoped snapshot for another month (e.g. cross-month emitted vs received).
    const relevantMonths =
      receivedMonth && receivedMonth !== oblMonth ? [oblMonth, receivedMonth] : [oblMonth];
    const rcvEntriesForObl = relevantMonths
      .map((month) => ({
        month,
        bucket: rcvBucketByKey.get(month) ?? unscopedRcvBucket,
      }))
      .filter(
        (entry): entry is { month: string; bucket: NonNullable<typeof unscopedRcvBucket> } =>
          entry.bucket !== null,
      );
    const rcvSnapshotPartial =
      row.document_type === 'dte_61' ? false : latestRcvPartial || rcvPartialOblIds.has(row.id);
    const bankSnapshotPartial = row.document_type === 'dte_61' ? false : latestBankPartial;
    const bankCoverage =
      row.document_type !== 'dte_61' && latestBankExpired
        ? bankCoverageGap('BANK_STATEMENT_EXPIRED', coverage.bank_feed?.coveredPeriod ?? null)
        : undefined;
    const expiredRcvEntriesForObl =
      row.document_type === 'dte_61'
        ? []
        : rcvEntriesForObl.filter(
            ({ bucket }) => !bucket.isClosed && bucket.validUntil.getTime() <= evaluatedAt.getTime(),
          );
    const expiredMonthsForObl = Array.from(
      new Set(
        expiredRcvEntriesForObl
          .map(({ month, bucket }) => (bucket.monthKey !== 'unscoped' ? bucket.monthKey : month))
          .filter((k) => k !== 'unscoped'),
      ),
    );
    const purchasesCoverage =
      expiredRcvEntriesForObl.length > 0
        ? purchasesCoverageGap([], expiredMonthsForObl)
        : undefined;
    const facts: PaymentReadinessFacts = {
      obligationId: row.id,
      documentType: row.document_type,
      grossAmountClp: toSafeInt(row.amount_clp),
      creditNoteDeductionClp: cnById.get(row.id) ?? 0,
      cession,
      reconciliation: toControlFact(
        assByKey.get(`${row.id}|${READINESS_CONTROL_KEYS.reconciliation}`),
      ),
      duplicate: toControlFact(assByKey.get(`${row.id}|${READINESS_CONTROL_KEYS.duplicate}`)),
      claimWindow: toControlFact(assByKey.get(`${row.id}|${READINESS_CONTROL_KEYS.claimWindow}`)),
      confirmedCessionEvidenceCount: cessionCount,
      hasUnassessedCessionEvidence,
      matchedBankOutflowClp: bankById.get(row.id) ?? 0,
      ...(bankCoverage ? { bankCoverage } : {}),
      ...(purchasesCoverage ? { purchasesCoverage } : {}),
      latestDecision: dec
        ? {
            id: dec.id,
            action: dec.action,
            status: effectiveDecStatus!,
            recordedAt: dec.decision_recorded_at,
          }
        : null,
      latestBatchRecordedAt: batch?.recorded_at ?? null,
      latestBatchId: batch?.batch_id ?? null,
      unlinkedCreditNoteCount,
      ambiguousBankPaymentCount,
      rcvSnapshotPartial,
      bankSnapshotPartial,
      settledAtBankConfirmed: bankSettledOblIds.has(row.id),
      postExportReconciliationRequired: unreconciledOblIds.has(row.id),
    };
    return {
      obligationId: row.id,
      issuerRut: row.issuer_rut,
      issuerName: row.issuer_name,
      folio: row.folio,
      documentType: row.document_type,
      grossAmountClp: toSafeInt(row.amount_clp),
      issuedAt: row.issued_at,
      siiReceivedAt: row.sii_received_at,
      cessionSources,
      facts,
    };
  });

  return { evaluatedAt, coverage, rpetcSnapshots, items };
}

/** Evaluates loaded facts into Semáforo items (pure; no I/O). */
export function evaluateLoadedReadiness(loaded: LoadedReadinessFacts): SemaforoItem[] {
  return loaded.items.map((item) => {
    const readiness = evaluatePaymentReadiness(item.facts, loaded.evaluatedAt);
    return {
      obligationId: item.obligationId,
      issuerRut: item.issuerRut,
      issuerName: item.issuerName,
      folio: item.folio,
      documentType: item.documentType,
      issuedAt: item.issuedAt,
      grossAmountClp: item.grossAmountClp,
      creditNoteDeductionClp: item.facts.creditNoteDeductionClp,
      cessionAssessmentId: item.facts.cession?.assessmentId ?? null,
      cessionReasonCode: item.facts.cession?.reasonCode ?? null,
      cessionSources: item.cessionSources,
      latestDecisionId: item.facts.latestDecision?.id ?? null,
      latestDecisionAction: item.facts.latestDecision?.action ?? null,
      latestDecisionStatus: item.facts.latestDecision?.status ?? null,
      latestBatchId: item.facts.latestBatchId ?? null,
      latestBatchRecordedAt: item.facts.latestBatchRecordedAt,
      readiness,
    };
  });
}

/** Which monthly cession files the unpaid invoices need, and which are already in place. */
export function planLoadedRpetcPeriods(
  loaded: LoadedReadinessFacts,
  items: readonly SemaforoItem[],
): RpetcPeriod[] {
  return planRpetcPeriods({
    issueDates: items
      .filter(
        ({ documentType, readiness }) =>
          CEDIBLE_DOCUMENT_TYPES.has(documentType) &&
          (readiness.light === 'verde' || readiness.light === 'amarillo'),
      )
      .map((item) => item.issuedAt),
    snapshots: loaded.rpetcSnapshots,
    evaluatedAt: loaded.evaluatedAt,
  });
}

/**
 * Deterministic Semáforo ordering:
 * - Lights: rojo → amarillo → verde → gris.
 * - Open lights (`rojo`, `amarillo`, `verde`): `readiness.rule` ASC, then `issuedAt` DESC, `folio`, `obligationId`.
 * - Settled (`gris`): `issuedAt` DESC first so recent `pagada`/`en_nomina`/`sin_saldo`/`no_aplica`
 *   invoices surface before any pagination cap (e.g. initial 20 settled rows), then `folio`, `obligationId`
 *   (matching client-side `selectRecentSettled` tie-breaking identically across page boundaries).
 */
export function sortSemaforoItems(items: readonly SemaforoItem[]): SemaforoItem[] {
  return [...items].sort((a, b) => {
    const l = LIGHT_SORT_RANK[a.readiness.light] - LIGHT_SORT_RANK[b.readiness.light];
    if (l !== 0) return l;
    if (a.readiness.light === 'gris') {
      const t = b.issuedAt.getTime() - a.issuedAt.getTime();
      if (t !== 0) return t;
    } else {
      const r = a.readiness.rule - b.readiness.rule;
      if (r !== 0) return r;
      const t = b.issuedAt.getTime() - a.issuedAt.getTime();
      if (t !== 0) return t;
    }
    if (a.folio !== b.folio) return a.folio < b.folio ? -1 : 1;
    return a.obligationId < b.obligationId ? -1 : a.obligationId > b.obligationId ? 1 : 0;
  });
}

function clampInt(raw: number | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || !Number.isFinite(raw)) return fallback;
  return Math.min(Math.max(Math.trunc(raw), min), max);
}

/**
 * Whole-entity Semáforo in ONE `REPEATABLE READ READ ONLY` snapshot: loads facts, evaluates
 * every obligation with `evaluatePaymentReadiness(..., evaluatedAt)`, summarizes ALL items,
 * then filters by `light` and slices by `offset`/`limit`.
 */
export async function loadSemaforo(
  pool: pg.Pool,
  scope: TenantScope,
  options: LoadSemaforoOptions = {},
): Promise<SemaforoResponse> {
  const limit = clampInt(options.limit, SEMAFORO_DEFAULT_LIMIT, 1, SEMAFORO_MAX_LIMIT);
  const offset = clampInt(options.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  const light = options.light ?? null;

  const { loaded, entityRut } = await withTenantTx(
    pool,
    scope,
    async (client) => {
      const facts = await loadReadinessFactsInTx(client, scope);
      const rut = await resolveEntityRutInTx(client, scope);
      return { loaded: facts, entityRut: rut };
    },
    {
      isolationLevel: 'REPEATABLE READ',
      readOnly: true,
    },
  );

  const all = sortSemaforoItems(evaluateLoadedReadiness(loaded));
  const readyItems = all.filter((item) => item.readiness.exportable);
  const summary = summarizeReadiness(
    all.map((item) =>
      toReadinessSummaryItem(item.readiness, {
        folio: item.folio,
        issuerRut: item.issuerRut,
        issuerName: item.issuerName,
      }),
    ),
  );
  const reviewRevision: SemaforoReviewRevision = {
    entityRevisionId: computeEntityRevisionFromItems({ scope, entityRut, items: all }),
    readyBatchRevisionId:
      readyItems.length > 0
        ? computeBatchRevisionFromItems({ scope, entityRut, items: readyItems })
        : null,
    readyCount: readyItems.length,
    readyTotalClp: readyItems.reduce((sum, item) => sum + item.readiness.netPayableClp, 0),
    evaluatedAt: loaded.evaluatedAt,
  };
  const filtered = all.filter(
    (item) =>
      (!light || item.readiness.light === light) &&
      (!options.obligationId || item.obligationId === options.obligationId) &&
      (!options.folio || item.folio === options.folio) &&
      (!options.issuerRut || item.issuerRut === options.issuerRut),
  );

  return {
    evaluatedAt: loaded.evaluatedAt,
    coverage: loaded.coverage,
    rpetcPeriods: planLoadedRpetcPeriods(loaded, all),
    summary,
    reviewRevision,
    filter: { light, limit, offset },
    totalFiltered: filtered.length,
    items: filtered.slice(offset, offset + limit),
  };
}
