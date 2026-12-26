import crypto from 'node:crypto';
import type pg from 'pg';
import {
  DEFAULT_ECONOMIC_DUPLICATE_WINDOW_DAYS,
  evaluateDuplicateControl,
  type ControlResult,
  type CreditNoteAdjustment,
  type DocumentType,
  type DuplicateAssessment,
  type IngestionOccurrence,
  type Obligation,
  type PeerObligationSummary,
  type SourceCoverageStatus,
  type SourceSnapshot,
} from '@cotejo/core';
import { withTenantTx, type TenantScope } from './client.js';

export const DUPLICATE_OBLIGATION_CONTROL_KEY = 'cl.duplicate_obligation' as const;

export interface LatestRcvSnapshotSummary {
  id: string;
  status: SourceCoverageStatus;
  effectiveAt: Date;
  validUntil: Date;
  recordedAt: Date;
}

export interface DuplicateLatestAssessment {
  id: string;
  result: ControlResult;
  reasonCode: string;
  summary: string;
  cleanValidUntil: Date | null;
  recordedAt: Date;
}

export interface DuplicateItem {
  obligationId: string;
  issuerRut: string;
  folio: string;
  documentType: DocumentType;
  amountClp: number;
  issuedAt: Date;
  ingestionCount: number;
  matchedPeerObligationIds: string[];
  minDayDelta: number | null;
  annulledPeerObligationIds: string[];
  latestAssessment: DuplicateLatestAssessment | null;
}

export interface DuplicateStatusList {
  windowDays: number;
  latestRcvSnapshot: LatestRcvSnapshotSummary | null;
  items: DuplicateItem[];
}

export interface ObligationDuplicateDetail {
  windowDays: number;
  latestRcvSnapshot: LatestRcvSnapshotSummary | null;
  item: DuplicateItem;
}

export interface PersistedDuplicateAssessment {
  id: string;
  obligationId: string;
  folio: string;
  assessment: DuplicateAssessment;
  recordedAt: Date;
}

export interface EvaluateDuplicatesResult {
  windowDays: number;
  scannedCount: number;
  latestRcvSnapshot: LatestRcvSnapshotSummary | null;
  exceptionCount: number;
  cleanCount: number;
  missingEvidenceCount: number;
  notApplicableCount: number;
  assessments: PersistedDuplicateAssessment[];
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
  recorded_at: Date;
}

interface IngestionRow {
  id: string;
  obligation_id: string;
  source: string;
  raw_hash: string;
  is_duplicate: boolean;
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

interface SnapshotRow {
  id: string;
  source: SourceSnapshot['source'];
  status: SourceSnapshot['status'];
  effective_at: Date;
  recorded_at: Date;
  valid_until: Date;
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

async function dbNow(client: pg.PoolClient): Promise<Date> {
  const res = await client.query<{ ts: Date }>('SELECT clock_timestamp() AS ts');
  return res.rows[0]!.ts;
}

function normalizeWindowDays(windowDays?: number): number {
  if (windowDays === undefined || !Number.isFinite(windowDays)) {
    return DEFAULT_ECONOMIC_DUPLICATE_WINDOW_DAYS;
  }
  return Math.max(0, Math.min(365, Math.floor(windowDays)));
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

async function loadDuplicateContextInTx(client: pg.PoolClient, cutoff: Date) {
  const snapRes = await client.query<SnapshotRow>(
    `SELECT id, source, status, effective_at, recorded_at, valid_until
       FROM source_snapshots
      WHERE source = 'sii_rcv'
        AND recorded_at <= $1
      ORDER BY recorded_at DESC, id ASC`,
    [cutoff],
  );

  const oblRes = await client.query<ObligationRow>(
    `SELECT id, issuer_rut, folio, document_type, amount_clp, issued_at, effective_at, recorded_at
       FROM obligations
      WHERE recorded_at <= $1
      ORDER BY id ASC`,
    [cutoff],
  );

  const ingRes = await client.query<IngestionRow>(
    `SELECT id, obligation_id, source, raw_hash, is_duplicate, recorded_at
       FROM obligation_ingestions
      WHERE recorded_at <= $1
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
  const obligationById = new Map<string, Obligation>(
    obligations.map((obl) => [obl.id, obl]),
  );

  const peerObligations: PeerObligationSummary[] = obligations.map((obl) => ({
    id: obl.id,
    issuerRut: obl.issuerRut,
    documentType: obl.documentType,
    folio: obl.folio,
    amountClp: obl.amountClp,
    issuedAt: obl.issuedAt,
    effectiveAt: obl.effectiveAt,
    recordedAt: obl.recordedAt,
  }));

  const ingestionCountByObligation = new Map<string, number>();
  const ingestions: IngestionOccurrence[] = [];
  for (const row of ingRes.rows) {
    const obl = obligationById.get(row.obligation_id);
    if (!obl) continue;
    ingestionCountByObligation.set(
      row.obligation_id,
      (ingestionCountByObligation.get(row.obligation_id) ?? 0) + 1,
    );
    ingestions.push({
      id: row.id,
      obligationId: row.obligation_id,
      issuerRut: obl.issuerRut,
      documentType: obl.documentType,
      folio: obl.folio,
      amountClp: obl.amountClp,
      contentDigest: row.raw_hash,
      recordedAt: row.recorded_at,
    });
  }

  const creditNotes = cnRes.rows.map(mapCreditNoteRow);
  const validSnapshotIds = new Set<string>(rcvSnapshots.map((s) => s.id));

  return {
    rcvSnapshots,
    latestRcvSnapshot,
    obligations,
    obligationById,
    peerObligations,
    ingestions,
    ingestionCountByObligation,
    creditNotes,
    validSnapshotIds,
  };
}

function sortDuplicateItems(items: DuplicateItem[]): DuplicateItem[] {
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

/**
 * Evaluates Control #3 (`cl.duplicate_obligation`) across every obligation in the active
 * tenant/legal-entity scope under `app_runtime` + FORCE RLS, and persists append-only
 * `assessments` + `assessment_evidence` (linking `sii_rcv` snapshots when present).
 */
export async function evaluateAndPersistDuplicates(
  pool: pg.Pool,
  scope: TenantScope,
  options: { windowDays?: number } = {},
): Promise<EvaluateDuplicatesResult> {
  const windowDays = normalizeWindowDays(options.windowDays);

  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const now = await dbNow(client);
      const ctx = await loadDuplicateContextInTx(client, now);

      const assessments: PersistedDuplicateAssessment[] = [];
      let exceptionCount = 0;
      let cleanCount = 0;
      let missingEvidenceCount = 0;
      let notApplicableCount = 0;

      for (const obligation of ctx.obligations) {
        const assessment = evaluateDuplicateControl({
          obligation,
          asOfRecordedAt: now,
          evaluatedAt: now,
          snapshots: ctx.rcvSnapshots,
          peerObligations: ctx.peerObligations,
          ingestions: ctx.ingestions,
          creditNotes: ctx.creditNotes,
          windowDays,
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
            DUPLICATE_OBLIGATION_CONTROL_KEY,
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
        windowDays,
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

async function queryDuplicateItemsInTx(
  client: pg.PoolClient,
  windowDays: number,
  obligationIdFilter?: string,
): Promise<DuplicateStatusList> {
  const now = await dbNow(client);
  const ctx = await loadDuplicateContextInTx(client, now);

  const targetObligations = obligationIdFilter
    ? ctx.obligations.filter((o) => o.id === obligationIdFilter)
    : ctx.obligations;

  if (targetObligations.length === 0) {
    return {
      windowDays,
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
    [DUPLICATE_OBLIGATION_CONTROL_KEY, targetIds],
  );

  const assByObligation = new Map<string, DuplicateLatestAssessment>();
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

  const items: DuplicateItem[] = targetObligations.map((obligation) => {
    const evaluated = evaluateDuplicateControl({
      obligation,
      asOfRecordedAt: now,
      evaluatedAt: now,
      snapshots: ctx.rcvSnapshots,
      peerObligations: ctx.peerObligations,
      ingestions: ctx.ingestions,
      creditNotes: ctx.creditNotes,
      windowDays,
    });

    return {
      obligationId: obligation.id,
      issuerRut: obligation.issuerRut,
      folio: obligation.folio,
      documentType: obligation.documentType,
      amountClp: obligation.amountClp,
      issuedAt: obligation.issuedAt,
      ingestionCount: ctx.ingestionCountByObligation.get(obligation.id) ?? 0,
      matchedPeerObligationIds: evaluated.matchedPeerObligationIds,
      minDayDelta: evaluated.dayDelta,
      annulledPeerObligationIds: evaluated.annulledPeerObligationIds,
      latestAssessment: assByObligation.get(obligation.id) ?? null,
    };
  });

  return {
    windowDays,
    latestRcvSnapshot: ctx.latestRcvSnapshot,
    items: sortDuplicateItems(items),
  };
}

/**
 * Lists Control #3 (`cl.duplicate_obligation`) status for obligations in the current
 * tenant/legal-entity scope, ordered exception-first.
 */
export async function listDuplicateStatus(
  pool: pg.Pool,
  scope: TenantScope,
  options: {
    results?: ControlResult[];
    windowDays?: number;
    limit?: number;
  } = {},
): Promise<DuplicateStatusList> {
  const windowDays = normalizeWindowDays(options.windowDays);
  const limit = Math.min(Math.max(options.limit ?? 200, 1), 500);

  return withTenantTx(pool, scope, async (client) => {
    const status = await queryDuplicateItemsInTx(client, windowDays);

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
      windowDays: status.windowDays,
      latestRcvSnapshot: status.latestRcvSnapshot,
      items: filtered.slice(0, limit),
    };
  });
}

/**
 * Returns Control #3 (`cl.duplicate_obligation`) status for a single obligation in scope,
 * or `null` if the obligation does not exist in this tenant/legal-entity scope.
 */
export async function getObligationDuplicateStatus(
  pool: pg.Pool,
  scope: TenantScope,
  obligationId: string,
  options: { windowDays?: number } = {},
): Promise<ObligationDuplicateDetail | null> {
  const windowDays = normalizeWindowDays(options.windowDays);

  return withTenantTx(pool, scope, async (client) => {
    const status = await queryDuplicateItemsInTx(client, windowDays, obligationId);
    const item = status.items[0];
    if (!item) return null;
    return {
      windowDays: status.windowDays,
      latestRcvSnapshot: status.latestRcvSnapshot,
      item,
    };
  });
}
