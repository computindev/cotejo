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
  type PriorDecision,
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
  amount_clp: string;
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

function normalizeIssuerRutKey(raw: string): string {
  const trimmed = raw.trim().toUpperCase();
  if (/^\d[\d.\s]*-?[\dK]$/.test(trimmed)) {
    const cleaned = trimmed.replace(/[^0-9K]/g, '');
    if (cleaned.length >= 2) {
      const body = cleaned.slice(0, -1).replace(/^0+/, '') || '0';
      const dv = cleaned.slice(-1);
      if (/^\d{1,9}$/.test(body) && /^[0-9K]$/.test(dv)) {
        return `${body}-${dv}`;
      }
    }
  }
  return trimmed.replace(/\s+/g, '');
}

function normalizeFolioKey(raw: string): string {
  const trimmed = raw.trim().replace(/^0+/, '');
  return (trimmed.length > 0 ? trimmed : '0').toUpperCase();
}

function economicBucketKey(issuerRut: string, amountClp: number): string {
  return `${normalizeIssuerRutKey(issuerRut)}|${amountClp}`;
}

function documentaryBucketKey(
  issuerRut: string,
  documentType: DocumentType,
  folio: string,
): string {
  return `${normalizeIssuerRutKey(issuerRut)}|${documentType}|${normalizeFolioKey(folio)}`;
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
    `SELECT oi.id,
            oi.obligation_id,
            oi.source,
            oi.raw_hash,
            oi.is_duplicate,
            COALESCE(oi.amount_clp, o.amount_clp) AS amount_clp,
            oi.recorded_at
       FROM obligation_ingestions oi
       JOIN obligations o
         ON o.tenant_id = oi.tenant_id
        AND o.legal_entity_id = oi.legal_entity_id
        AND o.id = oi.obligation_id
      WHERE oi.recorded_at <= $1
      ORDER BY oi.recorded_at ASC, oi.id ASC`,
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

  // O(N) bucketing by (issuerRut, amountClp) and documentary key to avoid O(N^2) peer scans
  const peersByEconomicBucket = new Map<string, PeerObligationSummary[]>();
  const peersByDocKey = new Map<string, PeerObligationSummary[]>();
  for (const obl of obligations) {
    const peer: PeerObligationSummary = {
      id: obl.id,
      issuerRut: obl.issuerRut,
      documentType: obl.documentType,
      folio: obl.folio,
      amountClp: obl.amountClp,
      issuedAt: obl.issuedAt,
      effectiveAt: obl.effectiveAt,
      recordedAt: obl.recordedAt,
    };
    const ecoKey = economicBucketKey(obl.issuerRut, obl.amountClp);
    const ecoList = peersByEconomicBucket.get(ecoKey);
    if (ecoList) ecoList.push(peer);
    else peersByEconomicBucket.set(ecoKey, [peer]);

    const docKey = documentaryBucketKey(obl.issuerRut, obl.documentType, obl.folio);
    const docList = peersByDocKey.get(docKey);
    if (docList) docList.push(peer);
    else peersByDocKey.set(docKey, [peer]);
  }

  const ingestionCountByObligation = new Map<string, number>();
  const ingestionsByObligation = new Map<string, IngestionOccurrence[]>();
  const ingestionsByDocKey = new Map<string, IngestionOccurrence[]>();
  for (const row of ingRes.rows) {
    const obl = obligationById.get(row.obligation_id);
    if (!obl) continue;
    ingestionCountByObligation.set(
      row.obligation_id,
      (ingestionCountByObligation.get(row.obligation_id) ?? 0) + 1,
    );
    const occ: IngestionOccurrence = {
      id: row.id,
      obligationId: row.obligation_id,
      issuerRut: obl.issuerRut,
      documentType: obl.documentType,
      folio: obl.folio,
      amountClp: Number(row.amount_clp),
      contentDigest: row.raw_hash,
      recordedAt: row.recorded_at,
    };
    const byObl = ingestionsByObligation.get(row.obligation_id);
    if (byObl) byObl.push(occ);
    else ingestionsByObligation.set(row.obligation_id, [occ]);

    const docKey = documentaryBucketKey(obl.issuerRut, obl.documentType, obl.folio);
    const byDoc = ingestionsByDocKey.get(docKey);
    if (byDoc) byDoc.push(occ);
    else ingestionsByDocKey.set(docKey, [occ]);
  }

  const creditNotesByObligation = new Map<string, CreditNoteAdjustment[]>();
  for (const row of cnRes.rows) {
    const cn = mapCreditNoteRow(row);
    const list = creditNotesByObligation.get(cn.obligationId);
    if (list) list.push(cn);
    else creditNotesByObligation.set(cn.obligationId, [cn]);
  }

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

  const validSnapshotIds = new Set<string>(rcvSnapshots.map((s) => s.id));

  const getBucketForObligation = (obl: Obligation) => {
    const ecoKey = economicBucketKey(obl.issuerRut, obl.amountClp);
    const docKey = documentaryBucketKey(obl.issuerRut, obl.documentType, obl.folio);
    const ecoPeers = peersByEconomicBucket.get(ecoKey) ?? [];
    const docPeers = peersByDocKey.get(docKey) ?? [];

    const peerMap = new Map<string, PeerObligationSummary>();
    for (const p of ecoPeers) peerMap.set(p.id, p);
    for (const p of docPeers) peerMap.set(p.id, p);
    const peers = Array.from(peerMap.values());

    const ingMap = new Map<string, IngestionOccurrence>();
    for (const ing of ingestionsByObligation.get(obl.id) ?? []) ingMap.set(ing.id, ing);
    for (const ing of ingestionsByDocKey.get(docKey) ?? []) ingMap.set(ing.id, ing);
    const ingestions = Array.from(ingMap.values());

    const creditNotes: CreditNoteAdjustment[] = [];
    const seenOblIds = new Set<string>([obl.id]);
    for (const cn of creditNotesByObligation.get(obl.id) ?? []) {
      creditNotes.push(cn);
    }
    for (const p of peers) {
      if (seenOblIds.has(p.id)) continue;
      seenOblIds.add(p.id);
      for (const cn of creditNotesByObligation.get(p.id) ?? []) {
        creditNotes.push(cn);
      }
    }

    return { peers, ingestions, creditNotes };
  };

  return {
    rcvSnapshots,
    latestRcvSnapshot,
    obligations,
    obligationById,
    ingestionCountByObligation,
    priorDecisionsByObligation,
    validSnapshotIds,
    getBucketForObligation,
  };
}

function sortDuplicateItems(
  items: Array<{ item: DuplicateItem; effectiveResult: ControlResult }>,
): Array<{ item: DuplicateItem; effectiveResult: ControlResult }> {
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
    const rDiff = rank(a.effectiveResult) - rank(b.effectiveResult);
    if (rDiff !== 0) return rDiff;
    const tDiff = b.item.issuedAt.getTime() - a.item.issuedAt.getTime();
    if (tDiff !== 0) return tDiff;
    return a.item.folio.localeCompare(b.item.folio);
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
        const bucket = ctx.getBucketForObligation(obligation);
        const assessment = evaluateDuplicateControl({
          obligation,
          asOfRecordedAt: now,
          evaluatedAt: now,
          snapshots: ctx.rcvSnapshots,
          peerObligations: bucket.peers,
          ingestions: bucket.ingestions,
          creditNotes: bucket.creditNotes,
          priorDecisions: ctx.priorDecisionsByObligation.get(obligation.id) ?? [],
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
                `Superseded by duplicate recheck (${assessment.reasonCode})`,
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
): Promise<{
  windowDays: number;
  latestRcvSnapshot: LatestRcvSnapshotSummary | null;
  items: Array<{ item: DuplicateItem; effectiveResult: ControlResult }>;
}> {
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

  const items = targetObligations.map((obligation) => {
    const bucket = ctx.getBucketForObligation(obligation);
    const evaluated = evaluateDuplicateControl({
      obligation,
      asOfRecordedAt: now,
      evaluatedAt: now,
      snapshots: ctx.rcvSnapshots,
      peerObligations: bucket.peers,
      ingestions: bucket.ingestions,
      creditNotes: bucket.creditNotes,
      windowDays,
    });

    const item: DuplicateItem = {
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

    return { item, effectiveResult: evaluated.result };
  });

  return {
    windowDays,
    latestRcvSnapshot: ctx.latestRcvSnapshot,
    items: sortDuplicateItems(items),
  };
}

/**
 * Lists Control #3 (`cl.duplicate_obligation`) status for obligations in the current
 * tenant/legal-entity scope, ordered exception-first and filtered by the live
 * evaluation for the requested `windowDays`.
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
      filtered = filtered.filter((entry) => allowed.has(entry.effectiveResult));
    }

    return {
      windowDays: status.windowDays,
      latestRcvSnapshot: status.latestRcvSnapshot,
      items: filtered.slice(0, limit).map((entry) => entry.item),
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
    const entry = status.items[0];
    if (!entry) return null;
    return {
      windowDays: status.windowDays,
      latestRcvSnapshot: status.latestRcvSnapshot,
      item: entry.item,
    };
  });
}
