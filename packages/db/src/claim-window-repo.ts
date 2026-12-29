import crypto from 'node:crypto';
import type pg from 'pg';
import {
  DEFAULT_CLAIM_URGENT_THRESHOLD_DAYS,
  evaluateClaimWindowControl,
  type CessionEvidence,
  type ClaimWindowAssessment,
  type ControlResult,
  type CreditNoteAdjustment,
  type DocumentType,
  type Obligation,
  type PriorDecision,
  type SourceSnapshot,
} from '@cotejo/core';
import { withTenantTx, type TenantScope } from './client.js';
import type { LatestRcvSnapshotSummary } from './duplicate-repo.js';

export const CLAIM_WINDOW_CONTROL_KEY = 'cl.sii_8day_claim_window' as const;

export interface ClaimWindowLatestAssessment {
  id: string;
  result: ControlResult;
  reasonCode: string;
  summary: string;
  cleanValidUntil: Date | null;
  recordedAt: Date;
}

export interface ClaimWindowItem {
  obligationId: string;
  issuerRut: string;
  folio: string;
  documentType: DocumentType;
  amountClp: number;
  issuedAt: Date;
  siiReceivedAt: Date | null;
  claimDeadlineAt: Date | null;
  daysElapsed: number | null;
  daysRemaining: number | null;
  irrevocablyAccepted: boolean;
  isCeded: boolean;
  linkedCreditNoteCount: number;
  latestAssessment: ClaimWindowLatestAssessment | null;
  /** Verdict recalculated now; `latestAssessment` is the one last recorded. */
  live: Pick<ClaimWindowAssessment, 'result' | 'reasonCode' | 'summary'>;
}

export interface ClaimWindowStatusList {
  latestRcvSnapshot: LatestRcvSnapshotSummary | null;
  items: ClaimWindowItem[];
}

export interface ObligationClaimWindowDetail {
  latestRcvSnapshot: LatestRcvSnapshotSummary | null;
  item: ClaimWindowItem;
}

export interface PersistedClaimWindowAssessment {
  id: string;
  obligationId: string;
  folio: string;
  assessment: ClaimWindowAssessment;
  recordedAt: Date;
}

export interface EvaluateClaimWindowsResult {
  urgentThresholdDays: number;
  scannedCount: number;
  latestRcvSnapshot: LatestRcvSnapshotSummary | null;
  exceptionCount: number;
  cleanCount: number;
  missingEvidenceCount: number;
  notApplicableCount: number;
  assessments: PersistedClaimWindowAssessment[];
  evaluatedAt: Date;
}

interface ObligationRow {
  id: string;
  issuer_rut: string;
  folio: string;
  document_type: DocumentType;
  amount_clp: string;
  issued_at: Date;
  effective_at: Date;
  sii_received_at: Date | null;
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

interface CessionEvidenceRow {
  id: string;
  obligation_id: string;
  source_snapshot_id: string;
  payload: { cessionaireRut: string; cessionaireName: string };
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

interface LatestAssessmentRow {
  id: string;
  obligation_id: string;
  result: ControlResult;
  reason_code: string;
  summary: string;
  clean_valid_until: Date | null;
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

function normalizeUrgentThresholdDays(urgentThresholdDays?: number): number {
  if (urgentThresholdDays === undefined || !Number.isFinite(urgentThresholdDays)) {
    return DEFAULT_CLAIM_URGENT_THRESHOLD_DAYS;
  }
  return Math.max(0, Math.min(30, Math.floor(urgentThresholdDays)));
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

async function loadClaimWindowContextInTx(client: pg.PoolClient, cutoff: Date) {
  const snapRes = await client.query<SnapshotRow>(
    `SELECT id, source, status, effective_at, recorded_at, valid_until
       FROM source_snapshots
      WHERE source = 'sii_rcv'
        AND recorded_at <= $1
      ORDER BY recorded_at DESC, id ASC`,
    [cutoff],
  );

  const oblRes = await client.query<ObligationRow>(
    `SELECT id, issuer_rut, folio, document_type, amount_clp, issued_at, effective_at, sii_received_at, recorded_at
       FROM obligations
      WHERE recorded_at <= $1
      ORDER BY id ASC`,
    [cutoff],
  );

  const cesRes = await client.query<CessionEvidenceRow>(
    `SELECT id, obligation_id, source_snapshot_id, payload, effective_at, recorded_at
       FROM evidence
      WHERE kind = 'sii_rpetc_cession'
        AND recorded_at <= $1
      ORDER BY recorded_at ASC, id ASC`,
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

  const rcvSnapshots: SourceSnapshot[] = snapRes.rows.map((s) => ({
    id: s.id,
    source: s.source,
    status: s.status,
    effectiveAt: s.effective_at,
    recordedAt: s.recorded_at,
    validUntil: s.valid_until,
  }));

  const latestRcvSnapshot: LatestRcvSnapshotSummary | null = snapRes.rows[0]
    ? {
        id: snapRes.rows[0].id,
        status: snapRes.rows[0].status,
        effectiveAt: snapRes.rows[0].effective_at,
        validUntil: snapRes.rows[0].valid_until,
        recordedAt: snapRes.rows[0].recorded_at,
      }
    : null;

  const obligations = oblRes.rows.map(mapObligationRow);
  const siiReceivedAtByObligation = new Map<string, Date | null>(
    oblRes.rows.map((r) => [r.id, r.sii_received_at]),
  );

  const cessions: CessionEvidence[] = cesRes.rows.map((e) => ({
    id: e.id,
    obligationId: e.obligation_id,
    sourceSnapshotId: e.source_snapshot_id,
    cessionaireRut: e.payload.cessionaireRut,
    cessionaireName: e.payload.cessionaireName,
    effectiveAt: e.effective_at,
    recordedAt: e.recorded_at,
  }));

  const creditNotes = cnRes.rows.map(mapCreditNoteRow);

  const validSnapshotIds = new Set<string>([
    ...rcvSnapshots.map((s) => s.id),
    ...cessions.map((c) => c.sourceSnapshotId),
  ]);
  const validEvidenceIds = new Set<string>(cessions.map((c) => c.id));

  return {
    rcvSnapshots,
    latestRcvSnapshot,
    obligations,
    siiReceivedAtByObligation,
    cessions,
    creditNotes,
    priorDecisionsByObligation,
    validSnapshotIds,
    validEvidenceIds,
  };
}

function sortClaimWindowItems(
  items: Array<{ item: ClaimWindowItem; liveResult: ControlResult }>,
): Array<{ item: ClaimWindowItem; liveResult: ControlResult }> {
  const rank = (result: ControlResult): number => {
    switch (result) {
      case 'exception':
        return 1;
      case 'missing_evidence':
        return 2;
      case 'clean':
        return 3;
      case 'not_applicable':
        return 4;
    }
  };

  return [...items].sort((a, b) => {
    const rDiff = rank(a.liveResult) - rank(b.liveResult);
    if (rDiff !== 0) return rDiff;
    const tDiff = b.item.issuedAt.getTime() - a.item.issuedAt.getTime();
    if (tDiff !== 0) return tDiff;
    return a.item.folio.localeCompare(b.item.folio);
  });
}

/**
 * Evaluates Control #4 (`cl.sii_8day_claim_window` — Ley 19.983 Art. 3 & 9) across every
 * obligation in the active tenant/legal-entity scope under `app_runtime` + FORCE RLS, and
 * persists append-only `assessments` + `assessment_evidence`.
 *
 * Acquires per-entity `pg_advisory_xact_lock` BEFORE reading `clock_timestamp()`.
 */
export async function evaluateAndPersistClaimWindows(
  pool: pg.Pool,
  scope: TenantScope,
  options: { urgentThresholdDays?: number } = {},
): Promise<EvaluateClaimWindowsResult> {
  const urgentThresholdDays = normalizeUrgentThresholdDays(options.urgentThresholdDays);

  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const now = await dbNow(client);
      const ctx = await loadClaimWindowContextInTx(client, now);

      const assessments: PersistedClaimWindowAssessment[] = [];
      let exceptionCount = 0;
      let cleanCount = 0;
      let missingEvidenceCount = 0;
      let notApplicableCount = 0;

      for (const obligation of ctx.obligations) {
        const siiReceivedAt = ctx.siiReceivedAtByObligation.get(obligation.id) ?? null;
        const assessment = evaluateClaimWindowControl({
          obligation,
          asOfRecordedAt: now,
          evaluatedAt: now,
          siiReceivedAt,
          snapshots: ctx.rcvSnapshots,
          cessions: ctx.cessions,
          creditNotes: ctx.creditNotes,
          priorDecisions: ctx.priorDecisionsByObligation.get(obligation.id) ?? [],
          urgentThresholdDays,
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
            CLAIM_WINDOW_CONTROL_KEY,
            assessment.result,
            assessment.reasonCode,
            assessment.summary,
            assessment.cleanValidUntil,
            now,
            now,
          ],
        );

        for (const snapId of assessment.snapshotIds) {
          if (!ctx.validSnapshotIds.has(snapId)) continue;
          await client.query(
            `INSERT INTO assessment_evidence
              (tenant_id, legal_entity_id, assessment_id, source_snapshot_id, evidence_id)
             VALUES ($1, $2, $3, $4, NULL)`,
            [scope.tenantId, scope.legalEntityId, assessmentId, snapId],
          );
        }

        for (const evId of assessment.evidenceIds) {
          if (!ctx.validEvidenceIds.has(evId)) continue;
          await client.query(
            `INSERT INTO assessment_evidence
              (tenant_id, legal_entity_id, assessment_id, source_snapshot_id, evidence_id)
             VALUES ($1, $2, $3, NULL, $4)`,
            [scope.tenantId, scope.legalEntityId, assessmentId, evId],
          );
        }

        if (assessment.result === 'exception') {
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
                `Superseded by claim-window recheck (${assessment.reasonCode})`,
                now,
              ],
            );
          }
        }

        switch (assessment.result) {
          case 'exception':
            exceptionCount += 1;
            break;
          case 'clean':
            cleanCount += 1;
            break;
          case 'missing_evidence':
            missingEvidenceCount += 1;
            break;
          case 'not_applicable':
            notApplicableCount += 1;
            break;
        }

        assessments.push({
          id: assessmentId,
          obligationId: obligation.id,
          folio: obligation.folio,
          assessment,
          recordedAt: now,
        });
      }

      return {
        urgentThresholdDays,
        scannedCount: assessments.length,
        latestRcvSnapshot: ctx.latestRcvSnapshot,
        exceptionCount,
        cleanCount,
        missingEvidenceCount,
        notApplicableCount,
        assessments,
        evaluatedAt: now,
      };
    },
    { serializeEntityWrites: true },
  );
}

async function queryClaimWindowItemsInTx(
  client: pg.PoolClient,
  urgentThresholdDays: number,
  obligationIdFilter?: string,
): Promise<{
  latestRcvSnapshot: LatestRcvSnapshotSummary | null;
  items: Array<{ item: ClaimWindowItem; liveResult: ControlResult }>;
}> {
  const now = await dbNow(client);
  const ctx = await loadClaimWindowContextInTx(client, now);

  const targetObligations = obligationIdFilter
    ? ctx.obligations.filter((o) => o.id === obligationIdFilter)
    : ctx.obligations;

  if (targetObligations.length === 0) {
    return {
      latestRcvSnapshot: ctx.latestRcvSnapshot,
      items: [],
    };
  }

  const targetIds = targetObligations.map((o) => o.id);
  const assRes = await client.query<LatestAssessmentRow>(
    `SELECT DISTINCT ON (obligation_id)
        id, obligation_id, result, reason_code, summary, clean_valid_until, recorded_at
       FROM assessments
      WHERE control_key = $1
        AND obligation_id = ANY($2::uuid[])
      ORDER BY obligation_id, recorded_at DESC`,
    [CLAIM_WINDOW_CONTROL_KEY, targetIds],
  );

  const assByObligation = new Map<string, ClaimWindowLatestAssessment>();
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

  const items = targetObligations.map((obligation) => {
    const siiReceivedAt = ctx.siiReceivedAtByObligation.get(obligation.id) ?? null;
    const evaluated = evaluateClaimWindowControl({
      obligation,
      asOfRecordedAt: now,
      evaluatedAt: now,
      siiReceivedAt,
      snapshots: ctx.rcvSnapshots,
      cessions: ctx.cessions,
      creditNotes: ctx.creditNotes,
      urgentThresholdDays,
    });

    const item: ClaimWindowItem = {
      obligationId: obligation.id,
      issuerRut: obligation.issuerRut,
      folio: obligation.folio,
      documentType: obligation.documentType,
      amountClp: obligation.amountClp,
      issuedAt: obligation.issuedAt,
      siiReceivedAt: evaluated.siiReceivedAt,
      claimDeadlineAt: evaluated.claimDeadlineAt,
      daysElapsed: evaluated.daysElapsed,
      daysRemaining: evaluated.daysRemaining,
      irrevocablyAccepted: evaluated.irrevocablyAccepted,
      isCeded: evaluated.isCeded,
      linkedCreditNoteCount: evaluated.linkedCreditNoteIds.length,
      latestAssessment: assByObligation.get(obligation.id) ?? null,
      live: {
        result: evaluated.result,
        reasonCode: evaluated.reasonCode,
        summary: evaluated.summary,
      },
    };

    return { item, liveResult: evaluated.result };
  });

  return {
    latestRcvSnapshot: ctx.latestRcvSnapshot,
    items: sortClaimWindowItems(items),
  };
}

/**
 * Lists Control #4 (`cl.sii_8day_claim_window`) status for obligations in the current
 * tenant/legal-entity scope, ordered exception-first and filtered by the live
 * recalculated verdict so invoices entering the urgent window (`<= 2 days`)
 * immediately appear under `results: ['exception']`.
 */
export async function listClaimWindowStatus(
  pool: pg.Pool,
  scope: TenantScope,
  options: {
    results?: ControlResult[];
    limit?: number;
    urgentThresholdDays?: number;
  } = {},
): Promise<ClaimWindowStatusList> {
  const urgentThresholdDays = normalizeUrgentThresholdDays(options.urgentThresholdDays);
  const limit = Math.min(Math.max(options.limit ?? 200, 1), 500);

  return withTenantTx(pool, scope, async (client) => {
    const status = await queryClaimWindowItemsInTx(client, urgentThresholdDays);

    let filtered = status.items;
    if (options.results && options.results.length > 0) {
      const allowed = new Set(options.results);
      filtered = filtered.filter((entry) => allowed.has(entry.liveResult));
    }

    return {
      latestRcvSnapshot: status.latestRcvSnapshot,
      items: filtered.slice(0, limit).map((entry) => entry.item),
    };
  });
}

/**
 * Returns Control #4 (`cl.sii_8day_claim_window`) status for a single obligation in scope,
 * or `null` if the obligation does not exist in this tenant/legal-entity scope.
 */
export async function getObligationClaimWindowStatus(
  pool: pg.Pool,
  scope: TenantScope,
  obligationId: string,
  options: { urgentThresholdDays?: number } = {},
): Promise<ObligationClaimWindowDetail | null> {
  const urgentThresholdDays = normalizeUrgentThresholdDays(options.urgentThresholdDays);

  return withTenantTx(pool, scope, async (client) => {
    const status = await queryClaimWindowItemsInTx(
      client,
      urgentThresholdDays,
      obligationId,
    );
    const entry = status.items[0];
    if (!entry) return null;
    return {
      latestRcvSnapshot: status.latestRcvSnapshot,
      item: entry.item,
    };
  });
}
