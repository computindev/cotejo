import crypto from 'node:crypto';
import type pg from 'pg';
import {
  DEFAULT_MAX_SNAPSHOT_AGE_MS,
  RcvReadingSchema,
  evaluateCessionControl,
  isClosedRcvMonthSnapshot,
  resolvePurchasesHold,
  type CessionAssessment,
  type CessionEvidence,
  type DocumentType,
  type Obligation,
  type PriorDecision,
  type RcvReading,
  type RecordedRcvReading,
  type SourceCoverageStatus,
  type SourceSnapshot,
} from '@cotejo/core';
import {
  ISSUER_NAME_MAX_LENGTH,
  RECORDED_BY_MAX_LENGTH,
  normalizeOptionalText,
} from './provenance.js';
export { ISSUER_NAME_MAX_LENGTH, RECORDED_BY_MAX_LENGTH, normalizeOptionalText };
import { withTenantTx, type TenantScope } from './client.js';
import {
  evaluateBoundDecisionsStatusInTx,
  invalidateActiveApprovalBindingsInTx,
} from './approval-binding-repo.js';
import { rematchBatchStatementMovementsInTx } from './batch-reconciliation-repo.js';
import { markExportedBatchesSupersededInTx } from './batch-revalidation-repo.js';
import { loadReadinessFactsInTx } from './readiness-repo.js';
import { rematchPendingBankOutflowsInTx } from './reconciliation-repo.js';

export interface RecordSnapshotInput {
  id?: string;
  source: 'sii_rpetc' | 'sii_rcv' | 'bank_feed' | 'erp_po';
  status: SourceCoverageStatus;
  effectiveAt: Date;
  validUntil: Date;
  payloadSha256: string;
  windowStart?: Date | null;
  windowEnd?: Date | null;
  accountKey?: string | null;
  /** M10: optional provenance (user email, `cli`, connector id) persisted to `source_snapshots.recorded_by`. */
  recordedBy?: string | null;
  /** Optional SII RCV monthly reading / empty-month attestation persisted to `source_snapshots.rcv_reading`. */
  rcvReading?: RcvReading | null;
}

export interface RecordObligationInput {
  id?: string;
  issuerRut: string;
  folio: string;
  documentType: DocumentType;
  amountClp: number;
  issuedAt: Date;
  effectiveAt: Date;
  siiReceivedAt?: Date | null;
  source: string;
  rawHash: string;
  /** M10: optional supplier "Razón Social" persisted to `obligation_ingestions.issuer_name`. */
  issuerName?: string | null;
}

export interface RecordCessionEvidenceInput {
  id?: string;
  obligationId: string;
  sourceSnapshotId: string;
  cessionaireRut: string;
  cessionaireName: string;
  effectiveAt: Date;
}

export interface RecordRpetcCessionItem {
  issuerRut: string;
  documentType: DocumentType;
  folio: string;
  cessionaireRut: string;
  cessionaireName: string;
  effectiveAt: Date;
}

export interface RecordRpetcBatchAtomicInput {
  snapshotId?: string;
  status: SourceCoverageStatus;
  effectiveAt: Date;
  validUntil: Date;
  payloadSha256: string;
  windowStart?: Date | null;
  windowEnd?: Date | null;
  accountKey?: string | null;
  /** M10: optional provenance persisted to `source_snapshots.recorded_by`. */
  recordedBy?: string | null;
  cessions: readonly RecordRpetcCessionItem[];
  /**
   * When true, re-evaluates EVERY obligation in the entity inside the same serialized
   * transaction so no invoice keeps a stale green verdict while new RPETC evidence is applied.
   */
  reevaluateAll?: boolean;
  /**
   * When false (default for programmatic API calls), re-importing identical `payloadSha256`
   * bytes that were already recorded with an earlier `effectiveAt` downgrades `complete` -> `partial`
   * so re-uploading an old file can never renew validity.
   */
  attestFreshDownload?: boolean;
}

export interface RecordRpetcBatchAtomicResult {
  snapshotId: string;
  recordedAt: Date;
  effectiveAt: Date;
  effectiveValidUntil: Date;
  effectiveStatus: SourceCoverageStatus;
  reimportedFromEffectiveAt?: Date;
  matchedCount: number;
  unmatchedCount: number;
  matchedObligationIds: string[];
  unmatchedCessionIds: string[];
  reevaluatedMatched?: Array<{
    obligationId: string;
    assessmentId: string;
    result: CessionAssessment['result'];
    reasonCode: CessionAssessment['reasonCode'];
    supersededDecisionIds: string[];
  }>;
  reevaluatedAll?: Array<{
    obligationId: string;
    assessmentId: string;
    result: CessionAssessment['result'];
    reasonCode: CessionAssessment['reasonCode'];
    supersededDecisionIds: string[];
  }>;
}

export interface RecordDecisionInput {
  id?: string;
  obligationId: string;
  expectedAssessmentId: string;
  actorId: string;
  action:
    | 'approve_for_payment'
    | 'hold_payment'
    | 'redirect_to_cessionaire'
    | 'mark_duplicate'
    | 'escalate';
  idempotencyKey: string;
  rationale: string;
}

export interface PersistedAssessment {
  id: string;
  assessment: CessionAssessment;
  recordedAt: Date;
  supersededDecisionIds: string[];
}

export interface AsOfObligationState {
  asOfRecordedAt: Date;
  latestAssessment: {
    id: string;
    result: string;
    reasonCode: string;
    cleanValidUntil: Date | null;
    recordedAt: Date;
  } | null;
  decisions: Array<{
    id: string;
    action: string;
    status: string;
    recordedAt: Date;
  }>;
}

function canonicalizeFolio(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return '';
  const stripped = trimmed.replace(/^0+/, '');
  return stripped.length > 0 ? stripped : '0';
}

async function dbNow(client: pg.PoolClient): Promise<Date> {
  const res = await client.query<{ ts: Date }>('SELECT clock_timestamp() AS ts');
  return res.rows[0]!.ts;
}

export interface LoadedPurchases {
  readings: RecordedRcvReading[];
  hold: string | null;
}

function statedMonth(reading: RcvReading | null): string | null {
  if (!reading || reading.documentCount !== 0) return null;
  return reading.scope?.section === 'REGISTRO' && reading.scope.documentType === null
    ? reading.scope.month
    : null;
}

async function monthsWithDocumentsInTx(
  client: pg.PoolClient,
  months: readonly string[],
  asOf: Date,
): Promise<Set<string>> {
  if (months.length === 0) return new Set();
  const { rows } = await client.query<{ month: string }>(
    `SELECT DISTINCT to_char(issued_at AT TIME ZONE 'UTC', 'YYYYMM') AS month
       FROM obligations
      WHERE recorded_at <= $2
        AND to_char(issued_at AT TIME ZONE 'UTC', 'YYYYMM') = ANY($1::text[])
     UNION
     SELECT DISTINCT rcv_reading->'scope'->>'month' AS month
       FROM source_snapshots
      WHERE source = 'sii_rcv'
        AND rcv_reading IS NOT NULL
        AND recorded_at <= $2
        AND rcv_reading->'scope'->>'section' = 'REGISTRO'
        AND COALESCE((rcv_reading->>'documentCount')::int, 1) > 0
        AND rcv_reading->'scope'->>'month' = ANY($1::text[])`,
    [months, asOf],
  );
  return new Set(rows.map((r) => r.month));
}

async function assertMonthIsEmptyInTx(
  client: pg.PoolClient,
  rcvReading: RcvReading | null | undefined,
  asOf: Date,
): Promise<void> {
  const month = statedMonth(rcvReading ?? null);
  if (!month) return;
  const occupied = await monthsWithDocumentsInTx(client, [month], asOf);
  if (occupied.has(month)) {
    throw new Error('PURCHASES_MONTH_NOT_EMPTY');
  }
}

export async function loadPurchasesInTx(
  client: pg.PoolClient,
  asOf: Date,
): Promise<LoadedPurchases> {
  const { rows } = await client.query<{ recorded_at: Date; rcv_reading: unknown }>(
    `SELECT recorded_at, rcv_reading
       FROM source_snapshots
      WHERE source = 'sii_rcv'
        AND rcv_reading IS NOT NULL
        AND recorded_at <= $1
      ORDER BY recorded_at ASC, id ASC`,
    [asOf],
  );
  const stored: RecordedRcvReading[] = rows.map((row) => ({
    recordedAt: row.recorded_at,
    reading: RcvReadingSchema.safeParse(row.rcv_reading).data ?? null,
  }));
  const stated = stored.flatMap(({ reading }) => {
    const m = statedMonth(reading);
    return m ? [m] : [];
  });
  const denied = stated.length > 0 ? await monthsWithDocumentsInTx(client, stated, asOf) : new Set<string>();
  const readings = stored.filter(({ reading }) => {
    const m = statedMonth(reading);
    return !m || !denied.has(m);
  });
  if (!readings.some(({ reading }) => !reading || (reading.notReadCount > 0 && !reading.answered))) {
    return { readings, hold: null };
  }
  const notes = await client.query<{ issuer_rut: string; folio: string; loaded_at: Date }>(
    `SELECT o.issuer_rut, o.folio, max(i.recorded_at) AS loaded_at
       FROM obligations o
       JOIN obligation_ingestions i
         ON i.tenant_id = o.tenant_id
        AND i.legal_entity_id = o.legal_entity_id
        AND i.obligation_id = o.id
      WHERE o.document_type = 'dte_61'
        AND i.recorded_at <= $1
      GROUP BY o.issuer_rut, o.folio`,
    [asOf],
  );
  const loadedAt = new Map(notes.rows.map((n) => [`${n.issuer_rut}|${n.folio}`, n.loaded_at]));
  return {
    readings,
    hold: resolvePurchasesHold(readings, (rut, folio) => loadedAt.get(`${rut}|${folio}`)),
  };
}

export async function recordSourceSnapshot(
  pool: pg.Pool,
  scope: TenantScope,
  input: RecordSnapshotInput,
): Promise<{ id: string; recordedAt: Date }> {
  const validatedRcvReading =
    input.rcvReading !== undefined && input.rcvReading !== null
      ? RcvReadingSchema.parse(input.rcvReading)
      : null;
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const id = input.id ?? crypto.randomUUID();
      const recordedAt = await dbNow(client);
      await assertMonthIsEmptyInTx(client, validatedRcvReading, recordedAt);
      await client.query(
        `INSERT INTO source_snapshots
          (tenant_id, legal_entity_id, id, source, status, effective_at, recorded_at, valid_until, payload_sha256, window_start, window_end, account_key, recorded_by, rcv_reading)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb)`,
        [
          scope.tenantId,
          scope.legalEntityId,
          id,
          input.source,
          input.status,
          input.effectiveAt,
          recordedAt,
          input.validUntil,
          input.payloadSha256,
          input.windowStart ?? null,
          input.windowEnd ?? null,
          input.accountKey ?? null,
          normalizeOptionalText(input.recordedBy, RECORDED_BY_MAX_LENGTH),
          validatedRcvReading ? JSON.stringify(validatedRcvReading) : null,
        ],
      );
      return { id, recordedAt };
    },
    { serializeEntityWrites: true },
  );
}

export async function ingestObligation(
  pool: pg.Pool,
  scope: TenantScope,
  input: RecordObligationInput,
): Promise<{
  obligationId: string;
  ingestionId: string;
  isDuplicate: boolean;
  recordedAt: Date;
  linkedUnmatchedCessionCount: number;
}> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const recordedAt = await dbNow(client);
      const canonicalFolio = canonicalizeFolio(input.folio);
      const existing = await client.query<{ id: string }>(
        `SELECT id FROM obligations
          WHERE issuer_rut = $1 AND document_type = $2 AND folio = $3`,
        [input.issuerRut, input.documentType, canonicalFolio],
      );

      let obligationId: string;
      let isDuplicate = false;

      if (existing.rows[0]) {
        obligationId = existing.rows[0].id;
        isDuplicate = true;
      } else {
        obligationId = input.id ?? crypto.randomUUID();
        await client.query(
          `INSERT INTO obligations
            (tenant_id, legal_entity_id, id, issuer_rut, folio, document_type, amount_clp, issued_at, effective_at, sii_received_at, recorded_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
          [
            scope.tenantId,
            scope.legalEntityId,
            obligationId,
            input.issuerRut,
            canonicalFolio,
            input.documentType,
            input.amountClp,
            input.issuedAt,
            input.effectiveAt,
            input.siiReceivedAt ?? null,
            recordedAt,
          ],
        );
      }

      const ingestionId = crypto.randomUUID();
      await client.query(
        `INSERT INTO obligation_ingestions
          (tenant_id, legal_entity_id, id, obligation_id, source, raw_hash, is_duplicate, amount_clp, recorded_at, issuer_name)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          scope.tenantId,
          scope.legalEntityId,
          ingestionId,
          obligationId,
          input.source,
          input.rawHash,
          isDuplicate,
          input.amountClp,
          recordedAt,
          normalizeOptionalText(input.issuerName, ISSUER_NAME_MAX_LENGTH),
        ],
      );

      // Link any previously-ingested unmatched RPETC cessions for (issuer_rut, document_type, folio)
      // atomically inside this serialized transaction so a late-arriving RCV obligation can NEVER
      // evaluate as false `clean`.
      const unmatchedRes = await client.query<{
        id: string;
        source_snapshot_id: string;
        cessionaire_rut: string;
        cessionaire_name: string;
        effective_at: Date;
      }>(
        `SELECT id, source_snapshot_id, cessionaire_rut, cessionaire_name, effective_at
           FROM unmatched_cessions
          WHERE issuer_rut = $1
            AND document_type = $2
            AND folio = $3
          ORDER BY recorded_at ASC, id ASC`,
        [input.issuerRut, input.documentType, canonicalFolio],
      );

      let linkedUnmatchedCessionCount = 0;
      for (const uc of unmatchedRes.rows) {
        const alreadyLinked = await client.query<{ id: string }>(
          `SELECT id
             FROM evidence
            WHERE obligation_id = $1
              AND source_snapshot_id = $2
              AND kind = 'sii_rpetc_cession'
              AND payload->>'cessionaireRut' = $3
              AND payload->>'cessionaireName' = $4
            LIMIT 1`,
          [
            obligationId,
            uc.source_snapshot_id,
            uc.cessionaire_rut,
            uc.cessionaire_name,
          ],
        );
        if (alreadyLinked.rows[0]) continue;

        await client.query(
          `INSERT INTO evidence
            (tenant_id, legal_entity_id, id, obligation_id, source_snapshot_id, kind, payload, effective_at, recorded_at)
           VALUES ($1, $2, $3, $4, $5, 'sii_rpetc_cession', $6::jsonb, $7, $8)`,
          [
            scope.tenantId,
            scope.legalEntityId,
            crypto.randomUUID(),
            obligationId,
            uc.source_snapshot_id,
            JSON.stringify({
              cessionaireRut: uc.cessionaire_rut,
              cessionaireName: uc.cessionaire_name,
              linkedFromUnmatchedCessionId: uc.id,
            }),
            uc.effective_at,
            recordedAt,
          ],
        );
        linkedUnmatchedCessionCount += 1;
      }

      await rematchPendingBankOutflowsInTx(client, scope, recordedAt);
      await rematchBatchStatementMovementsInTx(client, scope, recordedAt);

      return {
        obligationId,
        ingestionId,
        isDuplicate,
        recordedAt,
        linkedUnmatchedCessionCount,
      };
    },
    { serializeEntityWrites: true },
  );
}

/**
 * Atomically records an `sii_rpetc` snapshot together with all matched `evidence`
 * rows and all unmatched `unmatched_cessions` rows inside ONE serialized per-entity
 * transaction (preventing race windows and dropped out-of-order cessions).
 */
export async function recordRpetcBatchAtomic(
  pool: pg.Pool,
  scope: TenantScope,
  input: RecordRpetcBatchAtomicInput,
): Promise<RecordRpetcBatchAtomicResult> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const snapshotId = input.snapshotId ?? crypto.randomUUID();
      const recordedAt = await dbNow(client);

      let effectiveStatus: SourceCoverageStatus = input.status;
      let effectiveAt: Date = input.effectiveAt;
      let effectiveValidUntil: Date = input.validUntil;
      let reimportedFromEffectiveAt: Date | undefined;
      if (effectiveStatus === 'complete' && !input.attestFreshDownload) {
        const priorRes = await client.query<{
          status: SourceCoverageStatus;
          effective_at: Date;
          valid_until: Date;
        }>(
          `SELECT status, effective_at, valid_until
             FROM source_snapshots
            WHERE source = 'sii_rpetc'
              AND payload_sha256 = $1
            ORDER BY (status = 'complete') DESC, effective_at DESC, recorded_at DESC
            LIMIT 1`,
          [input.payloadSha256],
        );
        if (priorRes.rows[0]) {
          const prior = priorRes.rows[0];
          const attemptedExtension =
            prior.effective_at.getTime() < effectiveAt.getTime() ||
            prior.valid_until.getTime() < effectiveValidUntil.getTime();
          if (attemptedExtension) {
            effectiveStatus = 'partial';
            reimportedFromEffectiveAt = prior.effective_at;
            if (prior.effective_at.getTime() < effectiveAt.getTime()) {
              effectiveAt = prior.effective_at;
            }
            if (prior.valid_until.getTime() < effectiveValidUntil.getTime()) {
              effectiveValidUntil = prior.valid_until;
            }
          }
        }
      }

      await client.query(
        `INSERT INTO source_snapshots
          (tenant_id, legal_entity_id, id, source, status, effective_at, recorded_at, valid_until, payload_sha256, window_start, window_end, account_key, recorded_by)
         VALUES ($1, $2, $3, 'sii_rpetc', $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [
          scope.tenantId,
          scope.legalEntityId,
          snapshotId,
          effectiveStatus,
          effectiveAt,
          recordedAt,
          effectiveValidUntil,
          input.payloadSha256,
          input.windowStart ?? null,
          input.windowEnd ?? null,
          input.accountKey ?? null,
          normalizeOptionalText(input.recordedBy, RECORDED_BY_MAX_LENGTH),
        ],
      );

      const matchedObligationIds: string[] = [];
      const unmatchedCessionIds: string[] = [];

      for (const ces of input.cessions) {
        const canonicalFolio = canonicalizeFolio(ces.folio);
        const found = await client.query<{ id: string }>(
          `SELECT id FROM obligations
            WHERE issuer_rut = $1 AND document_type = $2 AND folio = $3
            LIMIT 1`,
          [ces.issuerRut, ces.documentType, canonicalFolio],
        );

        if (found.rows[0]) {
          const obligationId = found.rows[0].id;
          await client.query(
            `INSERT INTO evidence
              (tenant_id, legal_entity_id, id, obligation_id, source_snapshot_id, kind, payload, effective_at, recorded_at)
             VALUES ($1, $2, $3, $4, $5, 'sii_rpetc_cession', $6::jsonb, $7, $8)`,
            [
              scope.tenantId,
              scope.legalEntityId,
              crypto.randomUUID(),
              obligationId,
              snapshotId,
              JSON.stringify({
                cessionaireRut: ces.cessionaireRut,
                cessionaireName: ces.cessionaireName,
              }),
              ces.effectiveAt,
              recordedAt,
            ],
          );
          matchedObligationIds.push(obligationId);
        } else {
          const unmatchedId = crypto.randomUUID();
          await client.query(
            `INSERT INTO unmatched_cessions
              (tenant_id, legal_entity_id, id, source_snapshot_id, issuer_rut, document_type, folio, cessionaire_rut, cessionaire_name, effective_at, recorded_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`,
            [
              scope.tenantId,
              scope.legalEntityId,
              unmatchedId,
              snapshotId,
              ces.issuerRut,
              ces.documentType,
              canonicalFolio,
              ces.cessionaireRut,
              ces.cessionaireName,
              ces.effectiveAt,
              recordedAt,
            ],
          );
          unmatchedCessionIds.push(unmatchedId);
        }
      }

      // Immediately re-evaluate matched obligations (or ALL entity obligations when
      // `reevaluateAll` is set) INSIDE this serialized transaction so no invoice keeps
      // an outdated green verdict after the snapshot is committed.
      const uniqueMatchedIds = Array.from(new Set(matchedObligationIds));
      const matchedIdSet = new Set(uniqueMatchedIds);
      const reevaluatedMatched: NonNullable<
        RecordRpetcBatchAtomicResult['reevaluatedMatched']
      > = [];
      let reevaluatedAll:
        | NonNullable<RecordRpetcBatchAtomicResult['reevaluatedAll']>
        | undefined;

      if (input.reevaluateAll) {
        const evalNow = await dbNow(client);
        const allOblRes = await client.query<{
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
            ORDER BY id ASC`,
        );

        reevaluatedAll = [];
        if (allOblRes.rows.length > 0) {
          const allObligations: Obligation[] = allOblRes.rows.map((row) => ({
            id: row.id,
            issuerRut: row.issuer_rut,
            folio: row.folio,
            documentType: row.document_type,
            amountClp: Number(row.amount_clp),
            issuedAt: row.issued_at,
            effectiveAt: row.effective_at,
            recordedAt: row.recorded_at,
          }));
          const allIds = allObligations.map((o) => o.id);
          const snapshots = await loadRpetcSnapshotsInTx(client, evalNow);

          const evRes = await client.query<{
            id: string;
            obligation_id: string;
            source_snapshot_id: string;
            payload: { cessionaireRut: string; cessionaireName: string };
            effective_at: Date;
            recorded_at: Date;
          }>(
            `SELECT id, obligation_id, source_snapshot_id, payload, effective_at, recorded_at
               FROM evidence
              WHERE obligation_id = ANY($1::uuid[])
                AND kind = 'sii_rpetc_cession'
                AND recorded_at <= $2
              ORDER BY obligation_id ASC, recorded_at ASC`,
            [allIds, evalNow],
          );
          const cessionsByObl = new Map<string, CessionEvidence[]>();
          for (const e of evRes.rows) {
            const list = cessionsByObl.get(e.obligation_id) ?? [];
            list.push({
              id: e.id,
              obligationId: e.obligation_id,
              sourceSnapshotId: e.source_snapshot_id,
              cessionaireRut: e.payload.cessionaireRut,
              cessionaireName: e.payload.cessionaireName,
              effectiveAt: e.effective_at,
              recordedAt: e.recorded_at,
            });
            cessionsByObl.set(e.obligation_id, list);
          }

          const decRes = await client.query<{
            id: string;
            obligation_id: string;
            assessment_id: string;
            assessment_result: PriorDecision['assessmentResult'];
            action: PriorDecision['action'];
            status: PriorDecision['status'];
            recorded_at: Date;
          }>(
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
              WHERE d.obligation_id = ANY($1::uuid[])
                AND de.recorded_at <= $2
              ORDER BY d.id, de.recorded_at DESC, de.id DESC`,
            [allIds, evalNow],
          );
          const priorDecByObl = new Map<string, PriorDecision[]>();
          for (const d of decRes.rows) {
            const list = priorDecByObl.get(d.obligation_id) ?? [];
            list.push({
              id: d.id,
              assessmentId: d.assessment_id,
              assessmentResult: d.assessment_result,
              action: d.action,
              status: d.status,
              recordedAt: d.recorded_at,
            });
            priorDecByObl.set(d.obligation_id, list);
          }

          const assessmentRows: Array<{
            id: string;
            obligationId: string;
            assessment: CessionAssessment;
          }> = [];
          const assessmentEvidenceRows: Array<{
            assessmentId: string;
            sourceSnapshotId: string | null;
            evidenceId: string | null;
          }> = [];
          const supersededEventRows: Array<{
            id: string;
            decisionId: string;
            causedByAssessmentId: string;
            reason: string;
          }> = [];

          for (const obl of allObligations) {
            const assessment = evaluateCessionControl({
              obligation: obl,
              asOfRecordedAt: evalNow,
              evaluatedAt: evalNow,
              snapshots,
              cessions: cessionsByObl.get(obl.id) ?? [],
              priorDecisions: priorDecByObl.get(obl.id) ?? [],
            });
            const assessmentId = crypto.randomUUID();
            assessmentRows.push({ id: assessmentId, obligationId: obl.id, assessment });
            for (const snapId of assessment.snapshotIds) {
              assessmentEvidenceRows.push({
                assessmentId,
                sourceSnapshotId: snapId,
                evidenceId: null,
              });
            }
            for (const evId of assessment.evidenceIds) {
              assessmentEvidenceRows.push({
                assessmentId,
                sourceSnapshotId: null,
                evidenceId: evId,
              });
            }
            for (const invalidatedDecisionId of assessment.invalidatesPriorDecisionIds) {
              supersededEventRows.push({
                id: crypto.randomUUID(),
                decisionId: invalidatedDecisionId,
                causedByAssessmentId: assessmentId,
                reason: `Superseded by recheck (${assessment.reasonCode})`,
              });
            }
            const entry = {
              obligationId: obl.id,
              assessmentId,
              result: assessment.result,
              reasonCode: assessment.reasonCode,
              supersededDecisionIds: assessment.invalidatesPriorDecisionIds,
            };
            reevaluatedAll.push(entry);
            if (matchedIdSet.has(obl.id)) {
              reevaluatedMatched.push(entry);
            }
          }

          await client.query(
            `INSERT INTO assessments
               (tenant_id, legal_entity_id, id, obligation_id, control_key, result, reason_code, summary, clean_valid_until, effective_at, recorded_at)
             SELECT
               $1::uuid,
               $2::uuid,
               u.id,
               u.obligation_id,
               u.control_key,
               u.result,
               u.reason_code,
               u.summary,
               u.clean_valid_until,
               $3::timestamptz,
               $3::timestamptz
             FROM unnest(
               $4::uuid[],
               $5::uuid[],
               $6::text[],
               $7::text[],
               $8::text[],
               $9::text[],
               $10::timestamptz[]
             ) AS u(id, obligation_id, control_key, result, reason_code, summary, clean_valid_until)`,
            [
              scope.tenantId,
              scope.legalEntityId,
              evalNow,
              assessmentRows.map((r) => r.id),
              assessmentRows.map((r) => r.obligationId),
              assessmentRows.map((r) => r.assessment.controlKey),
              assessmentRows.map((r) => r.assessment.result),
              assessmentRows.map((r) => r.assessment.reasonCode),
              assessmentRows.map((r) => r.assessment.summary),
              assessmentRows.map((r) =>
                r.assessment.cleanValidUntil ? r.assessment.cleanValidUntil.toISOString() : null,
              ),
            ],
          );

          if (assessmentEvidenceRows.length > 0) {
            await client.query(
              `INSERT INTO assessment_evidence
                 (tenant_id, legal_entity_id, assessment_id, source_snapshot_id, evidence_id)
               SELECT
                 $1::uuid,
                 $2::uuid,
                 u.assessment_id,
                 u.source_snapshot_id,
                 u.evidence_id
               FROM unnest($3::uuid[], $4::uuid[], $5::uuid[])
                 AS u(assessment_id, source_snapshot_id, evidence_id)`,
              [
                scope.tenantId,
                scope.legalEntityId,
                assessmentEvidenceRows.map((r) => r.assessmentId),
                assessmentEvidenceRows.map((r) => r.sourceSnapshotId),
                assessmentEvidenceRows.map((r) => r.evidenceId),
              ],
            );
          }

          if (supersededEventRows.length > 0) {
            await client.query(
              `INSERT INTO decision_events
                 (tenant_id, legal_entity_id, id, decision_id, status, caused_by_assessment_id, reason, recorded_at)
               SELECT
                 $1::uuid,
                 $2::uuid,
                 u.id,
                 u.decision_id,
                 'superseded_by_recheck',
                 u.caused_by_assessment_id,
                 u.reason,
                 $3::timestamptz
               FROM unnest($4::uuid[], $5::uuid[], $6::uuid[], $7::text[])
                 AS u(id, decision_id, caused_by_assessment_id, reason)`,
              [
                scope.tenantId,
                scope.legalEntityId,
                evalNow,
                supersededEventRows.map((r) => r.id),
                supersededEventRows.map((r) => r.decisionId),
                supersededEventRows.map((r) => r.causedByAssessmentId),
                supersededEventRows.map((r) => r.reason),
              ],
            );
          }

          for (const row of assessmentRows) {
            await invalidateActiveApprovalBindingsInTx(client, scope, {
              obligationId: row.obligationId,
              reasonCode: row.assessment.reasonCode,
              changeCodes:
                row.assessment.result === 'exception'
                  ? ['CESSION_CHANGED', 'ASSESSMENT_CHANGED', 'EVIDENCE_CHANGED']
                  : ['ASSESSMENT_CHANGED', 'EVIDENCE_CHANGED'],
              actorId: 'system:cession-recheck',
              now: evalNow,
              causedByAssessmentId: row.id,
            });
          }

          const cededRows = assessmentRows
            .filter((row) => row.assessment.result === 'exception')
            .map((row) => ({
              obligationId: row.obligationId,
              assessmentId: row.id,
              reasonCode: row.assessment.reasonCode,
            }));
          if (cededRows.length > 0) {
            await markExportedBatchesSupersededInTx(client, scope, {
              affected: cededRows,
              actorId: 'system:cession-recheck',
              now: evalNow,
            });
          }
        }
      } else {
        for (const obligationId of uniqueMatchedIds) {
          const evalNow = await dbNow(client);
          const persisted = await evaluateAndPersistCessionInTx(
            client,
            scope,
            obligationId,
            evalNow,
          );
          reevaluatedMatched.push({
            obligationId,
            assessmentId: persisted.id,
            result: persisted.assessment.result,
            reasonCode: persisted.assessment.reasonCode,
            supersededDecisionIds: persisted.supersededDecisionIds,
          });
        }
      }

      return {
        snapshotId,
        recordedAt,
        effectiveAt,
        effectiveValidUntil,
        effectiveStatus,
        ...(reimportedFromEffectiveAt ? { reimportedFromEffectiveAt } : {}),
        matchedCount: matchedObligationIds.length,
        unmatchedCount: unmatchedCessionIds.length,
        matchedObligationIds,
        unmatchedCessionIds,
        reevaluatedMatched,
        ...(reevaluatedAll !== undefined ? { reevaluatedAll } : {}),
      };
    },
    { serializeEntityWrites: true },
  );
}

/**
 * Keyset-paginated listing of EVERY obligation ID in the active tenant/legal-entity scope.
 * Removes the 500-row cap on batch re-evaluation after RPETC ingestion.
 */
export async function listAllEntityObligationIds(
  pool: pg.Pool,
  scope: TenantScope,
  options: { pageSize?: number } = {},
): Promise<string[]> {
  const pageSize = Math.min(Math.max(options.pageSize ?? 500, 1), 2000);
  const ids: string[] = [];
  let lastId: string | null = null;

  while (true) {
    const batch = await withTenantTx(pool, scope, async (client) => {
      const res = lastId
        ? await client.query<{ id: string }>(
            `SELECT id FROM obligations
              WHERE id > $1::uuid
              ORDER BY id ASC
              LIMIT $2`,
            [lastId, pageSize],
          )
        : await client.query<{ id: string }>(
            `SELECT id FROM obligations
              ORDER BY id ASC
              LIMIT $1`,
            [pageSize],
          );
      return res.rows.map((r) => r.id);
    });

    ids.push(...batch);
    if (batch.length < pageSize) {
      break;
    }
    lastId = batch[batch.length - 1]!;
  }

  return ids;
}

export async function recordCessionEvidence(
  pool: pg.Pool,
  scope: TenantScope,
  input: RecordCessionEvidenceInput,
): Promise<{ id: string; recordedAt: Date }> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const id = input.id ?? crypto.randomUUID();
      const recordedAt = await dbNow(client);
      await client.query(
        `INSERT INTO evidence
          (tenant_id, legal_entity_id, id, obligation_id, source_snapshot_id, kind, payload, effective_at, recorded_at)
         VALUES ($1, $2, $3, $4, $5, 'sii_rpetc_cession', $6::jsonb, $7, $8)`,
        [
          scope.tenantId,
          scope.legalEntityId,
          id,
          input.obligationId,
          input.sourceSnapshotId,
          JSON.stringify({
            cessionaireRut: input.cessionaireRut,
            cessionaireName: input.cessionaireName,
          }),
          input.effectiveAt,
          recordedAt,
        ],
      );
      return { id, recordedAt };
    },
    { serializeEntityWrites: true },
  );
}

export async function loadCoverageSnapshotsInTx(
  client: pg.PoolClient,
  source: 'sii_rpetc' | 'bank_feed',
  asOf: Date,
): Promise<SourceSnapshot[]> {
  const isBank = source === 'bank_feed';
  const res = await client.query<{
    id: string;
    status: SourceSnapshot['status'];
    effective_at: Date;
    recorded_at: Date;
    valid_until: Date;
    window_start: Date | null;
    window_end: Date | null;
    account_key: string | null;
  }>(
    `SELECT id, status, effective_at, recorded_at, valid_until, window_start, window_end, account_key
       FROM source_snapshots
      WHERE source = $3
        ${isBank ? "AND currency = 'CLP'" : ''}
        AND recorded_at <= $1
        AND (recorded_at >= $2
             OR effective_at >= $2
             OR recorded_at = (SELECT max(recorded_at) FROM source_snapshots
                                WHERE source = $3 ${isBank ? "AND currency = 'CLP'" : ''} AND recorded_at <= $1))
      ORDER BY effective_at DESC, recorded_at DESC, id DESC`,
    [asOf, new Date(asOf.getTime() - DEFAULT_MAX_SNAPSHOT_AGE_MS), source],
  );
  return res.rows.map((s) => {
    const rawEnd = s.window_end;
    const normalizedEnd =
      isBank &&
      rawEnd &&
      ((rawEnd.getTime() % 86_400_000) + 86_400_000) % 86_400_000 === 86_399_999
        ? new Date(rawEnd.getTime() + 1)
        : rawEnd;
    return {
      id: s.id,
      source,
      status: s.status,
      effectiveAt: s.effective_at,
      recordedAt: s.recorded_at,
      validUntil: s.valid_until,
      windowStart: s.window_start,
      windowEnd: normalizedEnd,
      accountKey: isBank && s.account_key === 'default' ? '' : s.account_key,
    };
  });
}

export interface BankStatements {
  snapshots: SourceSnapshot[];
  /** Every CLP account ever uploaded; `''` represents an unnumbered account. */
  accounts: string[];
}

export async function loadBankStatementsInTx(
  client: pg.PoolClient,
  asOf: Date,
): Promise<BankStatements> {
  const snapshots = await loadCoverageSnapshotsInTx(client, 'bank_feed', asOf);
  const { rows } = await client.query<{ account_key: string }>(
    `SELECT CASE WHEN account_key = 'default' THEN '' ELSE account_key END AS account_key
       FROM source_snapshots
      WHERE source = 'bank_feed' AND currency = 'CLP' AND account_key IS NOT NULL AND recorded_at <= $1
     UNION
     SELECT CASE WHEN account_key = 'default' THEN '' ELSE account_key END AS account_key
       FROM bank_statement_movements
      WHERE currency = 'CLP' AND recorded_at <= $1
     UNION
     SELECT CASE WHEN payload->>'accountKey' = 'default' THEN '' ELSE payload->>'accountKey' END AS account_key
       FROM evidence
      WHERE kind = 'bank_tx' AND payload ? 'accountKey' AND recorded_at <= $1`,
    [asOf],
  );
  return {
    snapshots,
    accounts: [
      ...new Set(
        rows.flatMap((r) =>
          r.account_key.split(',').map((k) => (k === 'default' ? '' : k)),
        ),
      ),
    ],
  };
}

export function listBankAccounts(pool: pg.Pool, scope: TenantScope): Promise<string[]> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const now = await dbNow(client);
      return (await loadBankStatementsInTx(client, now)).accounts;
    },
    { readOnly: true },
  );
}

/**
 * RPETC files that can still matter: a file older than the maximum age can no longer prove
 * anything, and the newest one explains why evidence is missing.
 */
export async function loadRpetcSnapshotsInTx(
  client: pg.PoolClient,
  asOf: Date,
): Promise<SourceSnapshot[]> {
  return loadCoverageSnapshotsInTx(client, 'sii_rpetc', asOf);
}

async function evaluateAndPersistCessionInTx(
  client: pg.PoolClient,
  scope: TenantScope,
  obligationId: string,
  now: Date,
): Promise<PersistedAssessment> {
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
       FROM obligations WHERE id = $1`,
    [obligationId],
  );
  const row = oblRes.rows[0];
  if (!row) {
    throw new Error(`Obligation not found in tenant/entity scope: ${obligationId}`);
  }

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

  const snapshots = await loadRpetcSnapshotsInTx(client, now);

  const evRes = await client.query<{
    id: string;
    obligation_id: string;
    source_snapshot_id: string;
    payload: { cessionaireRut: string; cessionaireName: string };
    effective_at: Date;
    recorded_at: Date;
  }>(
    `SELECT id, obligation_id, source_snapshot_id, payload, effective_at, recorded_at
       FROM evidence
      WHERE obligation_id = $1 AND kind = 'sii_rpetc_cession' AND recorded_at <= $2
      ORDER BY recorded_at ASC`,
    [obligationId, now],
  );

  const cessions: CessionEvidence[] = evRes.rows.map((e) => ({
    id: e.id,
    obligationId: e.obligation_id,
    sourceSnapshotId: e.source_snapshot_id,
    cessionaireRut: e.payload.cessionaireRut,
    cessionaireName: e.payload.cessionaireName,
    effectiveAt: e.effective_at,
    recordedAt: e.recorded_at,
  }));

  const decRes = await client.query<{
    id: string;
    assessment_id: string;
    assessment_result: PriorDecision['assessmentResult'];
    action: PriorDecision['action'];
    status: PriorDecision['status'];
    recorded_at: Date;
  }>(
    `SELECT DISTINCT ON (d.id)
        d.id,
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
      WHERE d.obligation_id = $1 AND de.recorded_at <= $2
      ORDER BY d.id, de.recorded_at DESC`,
    [obligationId, now],
  );

  const priorDecisions: PriorDecision[] = decRes.rows.map((d) => ({
    id: d.id,
    assessmentId: d.assessment_id,
    assessmentResult: d.assessment_result,
    action: d.action,
    status: d.status,
    recordedAt: d.recorded_at,
  }));

  const assessment = evaluateCessionControl({
    obligation,
    asOfRecordedAt: now,
    evaluatedAt: now,
    snapshots,
    cessions,
    priorDecisions,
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
      obligationId,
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
    await client.query(
      `INSERT INTO assessment_evidence
        (tenant_id, legal_entity_id, assessment_id, source_snapshot_id, evidence_id)
       VALUES ($1, $2, $3, $4, NULL)`,
      [scope.tenantId, scope.legalEntityId, assessmentId, snapId],
    );
  }

  for (const evId of assessment.evidenceIds) {
    await client.query(
      `INSERT INTO assessment_evidence
        (tenant_id, legal_entity_id, assessment_id, source_snapshot_id, evidence_id)
       VALUES ($1, $2, $3, NULL, $4)`,
      [scope.tenantId, scope.legalEntityId, assessmentId, evId],
    );
  }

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
        `Superseded by recheck (${assessment.reasonCode})`,
        now,
      ],
    );
  }

  await invalidateActiveApprovalBindingsInTx(client, scope, {
    obligationId,
    reasonCode: assessment.reasonCode,
    changeCodes:
      assessment.result === 'exception'
        ? ['CESSION_CHANGED', 'ASSESSMENT_CHANGED', 'EVIDENCE_CHANGED']
        : ['ASSESSMENT_CHANGED', 'EVIDENCE_CHANGED'],
    actorId: 'system:cession-recheck',
    now,
    causedByAssessmentId: assessmentId,
  });

  if (assessment.result === 'exception') {
    await markExportedBatchesSupersededInTx(client, scope, {
      affected: [{ obligationId, assessmentId, reasonCode: assessment.reasonCode }],
      actorId: 'system:cession-recheck',
      now,
    });
  }

  return {
    id: assessmentId,
    assessment,
    recordedAt: now,
    supersededDecisionIds: assessment.invalidatesPriorDecisionIds,
  };
}

export async function evaluateAndPersistCession(
  pool: pg.Pool,
  scope: TenantScope,
  obligationId: string,
): Promise<PersistedAssessment> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const now = await dbNow(client);
      return evaluateAndPersistCessionInTx(client, scope, obligationId, now);
    },
    { serializeEntityWrites: true },
  );
}

export async function recordDecision(
  pool: pg.Pool,
  scope: TenantScope,
  input: RecordDecisionInput,
): Promise<{ id: string; recordedAt: Date }> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const now = await dbNow(client);

      // CAS check: expectedAssessmentId MUST still be the latest assessment for this obligation
      const latest = await client.query<{
        id: string;
        result: 'clean' | 'exception' | 'missing_evidence' | 'not_applicable';
        clean_valid_until: Date | null;
      }>(
        `SELECT id, result, clean_valid_until FROM assessments
          WHERE obligation_id = $1 AND control_key = 'cl.sii.rpetc_cession'
          ORDER BY recorded_at DESC
          LIMIT 1`,
        [input.obligationId],
      );

      const latestRow = latest.rows[0];
      if (!latestRow || latestRow.id !== input.expectedAssessmentId) {
        throw new Error(
          `STALE_ASSESSMENT_CAS: expected ${input.expectedAssessmentId}, latest is ${latestRow?.id ?? 'none'}`,
        );
      }

      // Hard invariant (mirrors bitemporal_coverage.tla.ts): approve_for_payment
      // strictly requires an unexpired `clean` assessment backed by current RPETC coverage,
      // with no unlinked supplier credit notes, ambiguous bank payments, or partial RCV evidence.
      if (input.action === 'approve_for_payment') {
        if (
          latestRow.result !== 'clean' ||
          !latestRow.clean_valid_until ||
          latestRow.clean_valid_until.getTime() <= now.getTime()
        ) {
          throw new Error(
            `APPROVAL_REQUIRES_FRESH_CLEAN: cannot approve_for_payment against assessment ${latestRow.id} (result=${latestRow.result}, cleanValidUntil=${latestRow.clean_valid_until?.toISOString() ?? 'null'})`,
          );
        }
        const loaded = await loadReadinessFactsInTx(client, scope, {
          obligationIds: [input.obligationId],
        });
        const facts = loaded.items[0]?.facts;
        if (facts) {
          if (
            facts.cession?.result !== 'clean' ||
            !facts.cession.cleanValidUntil ||
            facts.cession.cleanValidUntil.getTime() <= loaded.evaluatedAt.getTime()
          ) {
            throw new Error(
              `APPROVAL_REQUIRES_FRESH_CLEAN: latest visible RPETC evidence does not support clean (${facts.cession?.reasonCode ?? 'RPETC_SNAPSHOT_MISSING'})`,
            );
          }
          if (facts.purchasesHold) {
            throw new Error(`PURCHASES_INCOMPLETE: ${facts.purchasesHold}`);
          }
          if (facts.bankCoverage && !facts.bankCoverage.covered) {
            throw new Error(
              `APPROVAL_REQUIRES_BANK_STATEMENT: ${facts.bankCoverage.gap}`,
            );
          }
          if (facts.purchasesCoverage && !facts.purchasesCoverage.covered) {
            throw new Error(
              `APPROVAL_REQUIRES_PURCHASES: ${facts.purchasesCoverage.months.join(',')}`,
            );
          }
          if ((facts.unlinkedCreditNoteCount ?? 0) > 0 || facts.hasUnlinkedCreditNote) {
            throw new Error(
              'APPROVAL_BLOCKED:UNLINKED_CREDIT_NOTE: supplier has an unlinked credit note that may reduce this invoice',
            );
          }
          if (
            (facts.ambiguousBankPaymentCount ?? 0) > 0 ||
            (facts.ambiguousBankPayments?.length ?? 0) > 0
          ) {
            throw new Error(
              'APPROVAL_BLOCKED:AMBIGUOUS_BANK_PAYMENT: an unassigned bank payment may already settle this invoice',
            );
          }
          if (facts.rcvSnapshotPartial) {
            throw new Error(
              'APPROVAL_BLOCKED:RCV_SNAPSHOT_PARTIAL: purchases evidence for this invoice is partial/incomplete',
            );
          }
          if (facts.bankSnapshotPartial) {
            throw new Error(
              'APPROVAL_BLOCKED:BANK_STATEMENT_PARTIAL: latest bank statement evidence is partial/incomplete',
            );
          }
        }
      }

      const id = input.id ?? crypto.randomUUID();
      await client.query(
        `INSERT INTO decisions
          (tenant_id, legal_entity_id, id, obligation_id, assessment_id, actor_id, action, idempotency_key, rationale, recorded_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          scope.tenantId,
          scope.legalEntityId,
          id,
          input.obligationId,
          input.expectedAssessmentId,
          input.actorId,
          input.action,
          input.idempotencyKey,
          input.rationale,
          now,
        ],
      );

      await client.query(
        `INSERT INTO decision_events
          (tenant_id, legal_entity_id, id, decision_id, status, caused_by_assessment_id, reason, recorded_at)
         VALUES ($1, $2, $3, $4, 'active', NULL, 'Initial authenticated decision', $5)`,
        [scope.tenantId, scope.legalEntityId, crypto.randomUUID(), id, now],
      );

      return { id, recordedAt: now };
    },
    { serializeEntityWrites: true },
  );
}

/** Decision already recorded under an idempotency key, if any. */
export async function findDecisionByIdempotencyKey(
  pool: pg.Pool,
  scope: TenantScope,
  idempotencyKey: string,
): Promise<{ action: string; actorId: string; recordedAt: Date } | null> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const res = await client.query<{ action: string; actor_id: string; recorded_at: Date }>(
        `SELECT action, actor_id, recorded_at
           FROM decisions
          WHERE tenant_id = $1 AND legal_entity_id = $2 AND idempotency_key = $3`,
        [scope.tenantId, scope.legalEntityId, idempotencyKey],
      );
      const row = res.rows[0];
      return row
        ? { action: row.action, actorId: row.actor_id, recordedAt: row.recorded_at }
        : null;
    },
    { readOnly: true },
  );
}

export async function queryObligationAsOf(
  pool: pg.Pool,
  scope: TenantScope,
  obligationId: string,
  asOfRecordedAt: Date,
): Promise<AsOfObligationState> {
  return withTenantTx(pool, scope, async (client) => {
    const assRes = await client.query<{
      id: string;
      result: string;
      reason_code: string;
      clean_valid_until: Date | null;
      recorded_at: Date;
    }>(
      `SELECT id, result, reason_code, clean_valid_until, recorded_at
         FROM assessments
        WHERE obligation_id = $1
          AND control_key = 'cl.sii.rpetc_cession'
          AND recorded_at <= $2
        ORDER BY recorded_at DESC
        LIMIT 1`,
      [obligationId, asOfRecordedAt],
    );

    const decRes = await client.query<{
      id: string;
      action: string;
      status: string;
      recorded_at: Date;
    }>(
      `SELECT DISTINCT ON (d.id)
          d.id,
          d.action,
          de.status,
          de.recorded_at
         FROM decisions d
         JOIN decision_events de
           ON de.tenant_id = d.tenant_id
          AND de.legal_entity_id = d.legal_entity_id
          AND de.decision_id = d.id
        WHERE d.obligation_id = $1
          AND d.recorded_at <= $2
          AND de.recorded_at <= $2
        ORDER BY d.id, de.recorded_at DESC`,
      [obligationId, asOfRecordedAt],
    );

    const latestRow = assRes.rows[0];
    return {
      asOfRecordedAt,
      latestAssessment: latestRow
        ? {
            id: latestRow.id,
            result: latestRow.result,
            reasonCode: latestRow.reason_code,
            cleanValidUntil: latestRow.clean_valid_until,
            recordedAt: latestRow.recorded_at,
          }
        : null,
      decisions: decRes.rows.map((d) => ({
        id: d.id,
        action: d.action,
        status: d.status,
        recordedAt: d.recorded_at,
      })),
    };
  });
}

export interface QueueObligationItem {
  obligationId: string;
  issuerRut: string;
  folio: string;
  documentType: DocumentType;
  amountClp: number;
  issuedAt: Date;
  ingestionCount: number;
  hasDuplicateIngestion: boolean;
  latestAssessment: {
    id: string;
    result: 'clean' | 'exception' | 'missing_evidence' | 'not_applicable';
    reasonCode: string;
    summary: string;
    cleanValidUntil: Date | null;
    recordedAt: Date;
  } | null;
  latestDecision: {
    id: string;
    action: string;
    status: string;
    actorId: string;
    rationale: string;
    recordedAt: Date;
  } | null;
}

export async function findObligationByKey(
  pool: pg.Pool,
  scope: TenantScope,
  issuerRut: string,
  documentType: DocumentType,
  folio: string,
): Promise<{ id: string } | null> {
  const canonicalFolio = canonicalizeFolio(folio);
  return withTenantTx(pool, scope, async (client) => {
    const res = await client.query<{ id: string }>(
      `SELECT id FROM obligations
        WHERE issuer_rut = $1 AND document_type = $2 AND folio = $3
        LIMIT 1`,
      [issuerRut, documentType, canonicalFolio],
    );
    return res.rows[0] ?? null;
  });
}

export interface ObligationsQueueOptions {
  results?: Array<'clean' | 'exception' | 'missing_evidence' | 'not_applicable'>;
  obligationIds?: string[];
  limit?: number;
}

export async function listObligationsQueueInTx(
  client: pg.PoolClient,
  options: ObligationsQueueOptions = {},
): Promise<QueueObligationItem[]> {
  const now = await dbNow(client);
  const hasIdFilter = Boolean(options.obligationIds && options.obligationIds.length > 0);
  const hasResultsFilter = Boolean(options.results && options.results.length > 0);
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);

  const params: unknown[] = [limit, now];
  const whereClauses: string[] = [];

  if (hasIdFilter) {
    params.push(options.obligationIds);
    whereClauses.push(`o.id = ANY($${params.length}::uuid[])`);
  }
  if (hasResultsFilter) {
    params.push(options.results);
    whereClauses.push(
      `COALESCE(ea.result, 'missing_evidence') = ANY($${params.length}::text[])`,
    );
  }

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

  const res = await client.query<{
      obligation_id: string;
      issuer_rut: string;
      folio: string;
      document_type: DocumentType;
      amount_clp: string;
      issued_at: Date;
      ingestion_count: string;
      has_duplicate: boolean;
      assessment_id: string | null;
      assessment_result: 'clean' | 'exception' | 'missing_evidence' | 'not_applicable' | null;
      assessment_reason_code: string | null;
      assessment_summary: string | null;
      clean_valid_until: Date | null;
      assessment_recorded_at: Date | null;
      decision_id: string | null;
      decision_action: string | null;
      decision_status: string | null;
      decision_actor_id: string | null;
      decision_rationale: string | null;
      decision_recorded_at: Date | null;
    }>(
      `WITH latest_assessment AS (
         SELECT DISTINCT ON (obligation_id)
           id, obligation_id, result, reason_code, summary, clean_valid_until, recorded_at
         FROM assessments
         WHERE control_key = 'cl.sii.rpetc_cession'
         ORDER BY obligation_id, recorded_at DESC
       ),
       effective_assessment AS (
         SELECT
           la.id,
           la.obligation_id,
           CASE
             WHEN la.result = 'clean'
              AND (la.clean_valid_until IS NULL OR la.clean_valid_until <= $2)
             THEN 'missing_evidence'
             ELSE la.result
           END AS result,
           CASE
             WHEN la.result = 'clean'
              AND (la.clean_valid_until IS NULL OR la.clean_valid_until <= $2)
             THEN 'RPETC_SNAPSHOT_STALE'
             ELSE la.reason_code
           END AS reason_code,
           CASE
             WHEN la.result = 'clean'
              AND (la.clean_valid_until IS NULL OR la.clean_valid_until <= $2)
             THEN 'RPETC clean verdict has expired; fresh complete RPETC evidence is required.'
             ELSE la.summary
           END AS summary,
           CASE
             WHEN la.result = 'clean'
              AND (la.clean_valid_until IS NULL OR la.clean_valid_until <= $2)
             THEN NULL
             ELSE la.clean_valid_until
           END AS clean_valid_until,
           la.recorded_at
         FROM latest_assessment la
       ),
       latest_decision_event AS (
         SELECT DISTINCT ON (d.obligation_id)
           d.id,
           d.obligation_id,
           d.action,
           de.status,
           d.actor_id,
           d.rationale,
           de.recorded_at
         FROM decisions d
         JOIN decision_events de
           ON de.tenant_id = d.tenant_id
          AND de.legal_entity_id = d.legal_entity_id
          AND de.decision_id = d.id
         ORDER BY d.obligation_id, d.recorded_at DESC, de.recorded_at DESC
       ),
       ing_stats AS (
         SELECT obligation_id,
                count(*) AS ingestion_count,
                bool_or(is_duplicate) AS has_duplicate
         FROM obligation_ingestions
         GROUP BY obligation_id
       )
       SELECT
         o.id AS obligation_id,
         o.issuer_rut,
         o.folio,
         o.document_type,
         o.amount_clp,
         o.issued_at,
         COALESCE(i.ingestion_count, 0) AS ingestion_count,
         COALESCE(i.has_duplicate, false) AS has_duplicate,
         ea.id AS assessment_id,
         ea.result AS assessment_result,
         ea.reason_code AS assessment_reason_code,
         ea.summary AS assessment_summary,
         ea.clean_valid_until,
         ea.recorded_at AS assessment_recorded_at,
         ld.id AS decision_id,
         ld.action AS decision_action,
         ld.status AS decision_status,
         ld.actor_id AS decision_actor_id,
         ld.rationale AS decision_rationale,
         ld.recorded_at AS decision_recorded_at
       FROM obligations o
       LEFT JOIN ing_stats i ON i.obligation_id = o.id
       LEFT JOIN effective_assessment ea ON ea.obligation_id = o.id
       LEFT JOIN latest_decision_event ld ON ld.obligation_id = o.id
       ${whereSql}
       ORDER BY
         CASE ea.result
           WHEN 'exception' THEN 1
           WHEN 'missing_evidence' THEN 2
           WHEN 'clean' THEN 3
           WHEN 'not_applicable' THEN 4
           ELSE 2
         END,
         o.recorded_at DESC
       LIMIT $1`,
      params,
    );

    return res.rows.map((r) => ({
      obligationId: r.obligation_id,
      issuerRut: r.issuer_rut,
      folio: r.folio,
      documentType: r.document_type,
      amountClp: Number(r.amount_clp),
      issuedAt: r.issued_at,
      ingestionCount: Number(r.ingestion_count),
      hasDuplicateIngestion: r.has_duplicate,
      latestAssessment: r.assessment_id
        ? {
            id: r.assessment_id,
            result: r.assessment_result!,
            reasonCode: r.assessment_reason_code!,
            summary: r.assessment_summary!,
            cleanValidUntil: r.clean_valid_until,
            recordedAt: r.assessment_recorded_at!,
          }
        : null,
      latestDecision: r.decision_id
        ? {
            id: r.decision_id,
            action: r.decision_action!,
            status: r.decision_status!,
            actorId: r.decision_actor_id!,
            rationale: r.decision_rationale!,
            recordedAt: r.decision_recorded_at!,
          }
        : null,
    }));
}

export async function listObligationsQueue(
  pool: pg.Pool,
  scope: TenantScope,
  options: ObligationsQueueOptions = {},
): Promise<QueueObligationItem[]> {
  return withTenantTx(pool, scope, (client) => listObligationsQueueInTx(client, options));
}

export interface ExportCandidateAtomic {
  obligationId: string;
  issuerRut: string;
  documentType: DocumentType;
  folio: string;
  grossAmountClp: number;
  creditNotesTotalClp: number;
  netPayableClp: number;
  /** Net payable CLP (gross minus linked DTE 61 credit notes, clamped >= 0). */
  amountClp: number;
  linkedCreditNoteIds: string[];
  latestAssessment: {
    id: string;
    result: 'clean' | 'exception' | 'missing_evidence' | 'not_applicable';
    reasonCode: string;
    cleanValidUntil: Date | null;
    recordedAt: Date;
  } | null;
  latestDecision: {
    id: string;
    action: string;
    status: string;
    recordedAt: Date;
  } | null;
  duplicateAssessment: {
    id: string;
    result: 'clean' | 'exception' | 'missing_evidence' | 'not_applicable';
    reasonCode: string;
    recordedAt: Date;
  } | null;
  claimWindowAssessment: {
    id: string;
    result: 'clean' | 'exception' | 'missing_evidence' | 'not_applicable';
    reasonCode: string;
    recordedAt: Date;
  } | null;
  blockingControlExceptions: Array<{
    controlKey: 'cl.duplicate_obligation' | 'cl.sii_8day_claim_window';
    assessmentId: string;
    reasonCode: string;
  }>;
  reevaluatedOnExport: boolean;
}

export interface LoadExportCandidatesAtomicResult {
  evaluatedAt: Date;
  candidates: ExportCandidateAtomic[];
  missingObligationIds: string[];
  duplicateRequestedIds: string[];
}

/**
 * Atomically loads and verifies payment-batch export candidates inside ONE serialized
 * per-entity transaction (`pg_advisory_xact_lock`):
 * 1. Re-verifies latest RPETC cession evidence and immediately re-evaluates any obligation
 *    with cession evidence newer than (or contradicting) its latest Control #1 assessment.
 * 2. Loads linked DTE 61 credit notes to compute `netPayableClp = Math.max(0, amountClp - creditNotesTotal)`.
 * 3. Loads latest Control #3 (`cl.duplicate_obligation`) and Control #4 (`cl.sii_8day_claim_window`)
 *    verdicts so duplicate or Ley 19.983 inoponible exceptions can fail-close the export.
 * 4. Loads the latest decision + status (reflecting any `superseded_by_recheck` event just recorded).
 */
export async function loadExportCandidatesAtomic(
  pool: pg.Pool,
  scope: TenantScope,
  obligationIds: readonly string[],
): Promise<LoadExportCandidatesAtomicResult> {
  const seen = new Set<string>();
  const uniqueIds: string[] = [];
  const duplicateRequestedIds: string[] = [];
  for (const id of obligationIds) {
    if (seen.has(id)) {
      duplicateRequestedIds.push(id);
    } else {
      seen.add(id);
      uniqueIds.push(id);
    }
  }

  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const now = await dbNow(client);
      if (uniqueIds.length === 0) {
        return {
          evaluatedAt: now,
          candidates: [],
          missingObligationIds: [],
          duplicateRequestedIds,
        };
      }

      const oblRes = await client.query<{
        id: string;
        issuer_rut: string;
        folio: string;
        document_type: DocumentType;
        amount_clp: string;
      }>(
        `SELECT id, issuer_rut, folio, document_type, amount_clp
           FROM obligations
          WHERE id = ANY($1::uuid[])`,
        [uniqueIds],
      );

      const oblById = new Map(oblRes.rows.map((r) => [r.id, r]));
      const foundIds = uniqueIds.filter((id) => oblById.has(id));
      const missingObligationIds = uniqueIds.filter((id) => !oblById.has(id));

      if (foundIds.length === 0) {
        return {
          evaluatedAt: now,
          candidates: [],
          missingObligationIds,
          duplicateRequestedIds,
        };
      }

      // Check latest Control #1 assessment vs latest RPETC cession evidence for each obligation
      const latestC1Res = await client.query<{
        obligation_id: string;
        result: 'clean' | 'exception' | 'missing_evidence' | 'not_applicable';
        recorded_at: Date;
      }>(
        `SELECT DISTINCT ON (obligation_id)
            obligation_id, result, recorded_at
           FROM assessments
          WHERE control_key = 'cl.sii.rpetc_cession'
            AND obligation_id = ANY($1::uuid[])
          ORDER BY obligation_id, recorded_at DESC`,
        [foundIds],
      );
      const latestC1ByObl = new Map(
        latestC1Res.rows.map((r) => [r.obligation_id, r]),
      );

      const latestCesRes = await client.query<{
        obligation_id: string;
        latest_recorded_at: Date;
      }>(
        `SELECT obligation_id, max(recorded_at) AS latest_recorded_at
           FROM evidence
          WHERE kind = 'sii_rpetc_cession'
            AND obligation_id = ANY($1::uuid[])
          GROUP BY obligation_id`,
        [foundIds],
      );

      const reevaluatedIds = new Set<string>();
      for (const cesRow of latestCesRes.rows) {
        const c1 = latestC1ByObl.get(cesRow.obligation_id);
        const needsReeval =
          !c1 ||
          c1.result === 'clean' ||
          cesRow.latest_recorded_at.getTime() >= c1.recorded_at.getTime();
        if (needsReeval) {
          const evalNow = await dbNow(client);
          await evaluateAndPersistCessionInTx(
            client,
            scope,
            cesRow.obligation_id,
            evalNow,
          );
          reevaluatedIds.add(cesRow.obligation_id);
        }
      }

      // Reload latest assessments across Controls #1, #3, #4 after any re-evaluation
      const assRes = await client.query<{
        id: string;
        obligation_id: string;
        control_key: string;
        result: 'clean' | 'exception' | 'missing_evidence' | 'not_applicable';
        reason_code: string;
        clean_valid_until: Date | null;
        recorded_at: Date;
      }>(
        `SELECT DISTINCT ON (obligation_id, control_key)
            id, obligation_id, control_key, result, reason_code, clean_valid_until, recorded_at
           FROM assessments
          WHERE obligation_id = ANY($1::uuid[])
            AND control_key IN ('cl.sii.rpetc_cession', 'cl.duplicate_obligation', 'cl.sii_8day_claim_window')
          ORDER BY obligation_id, control_key, recorded_at DESC`,
        [foundIds],
      );

      const c1Map = new Map<string, ExportCandidateAtomic['latestAssessment']>();
      const c3Map = new Map<string, ExportCandidateAtomic['duplicateAssessment']>();
      const c4Map = new Map<string, ExportCandidateAtomic['claimWindowAssessment']>();
      for (const row of assRes.rows) {
        if (row.control_key === 'cl.sii.rpetc_cession') {
          c1Map.set(row.obligation_id, {
            id: row.id,
            result: row.result,
            reasonCode: row.reason_code,
            cleanValidUntil: row.clean_valid_until,
            recordedAt: row.recorded_at,
          });
        } else if (row.control_key === 'cl.duplicate_obligation') {
          c3Map.set(row.obligation_id, {
            id: row.id,
            result: row.result,
            reasonCode: row.reason_code,
            recordedAt: row.recorded_at,
          });
        } else if (row.control_key === 'cl.sii_8day_claim_window') {
          c4Map.set(row.obligation_id, {
            id: row.id,
            result: row.result,
            reasonCode: row.reason_code,
            recordedAt: row.recorded_at,
          });
        }
      }

      // Load linked DTE 61 credit notes
      const cnRes = await client.query<{
        to_obligation_id: string;
        from_obligation_id: string;
        amount_clp: string;
      }>(
        `SELECT ol.to_obligation_id, ol.from_obligation_id, cn.amount_clp
           FROM obligation_links ol
           JOIN obligations cn
             ON cn.tenant_id = ol.tenant_id
            AND cn.legal_entity_id = ol.legal_entity_id
            AND cn.id = ol.from_obligation_id
          WHERE ol.link_type = 'credit_note'
            AND cn.document_type = 'dte_61'
            AND ol.to_obligation_id = ANY($1::uuid[])
          ORDER BY ol.recorded_at ASC, ol.id ASC`,
        [foundIds],
      );

      const cnTotalByObl = new Map<string, number>();
      const cnIdsByObl = new Map<string, string[]>();
      for (const row of cnRes.rows) {
        cnTotalByObl.set(
          row.to_obligation_id,
          (cnTotalByObl.get(row.to_obligation_id) ?? 0) + Number(row.amount_clp),
        );
        const ids = cnIdsByObl.get(row.to_obligation_id) ?? [];
        ids.push(row.from_obligation_id);
        cnIdsByObl.set(row.to_obligation_id, ids);
      }

      // Load latest decision + latest decision event status
      const decRes = await client.query<{
        id: string;
        obligation_id: string;
        action: string;
        status: string;
        recorded_at: Date;
      }>(
        `SELECT DISTINCT ON (d.obligation_id)
            d.id,
            d.obligation_id,
            d.action,
            de.status,
            de.recorded_at
           FROM decisions d
           JOIN decision_events de
             ON de.tenant_id = d.tenant_id
            AND de.legal_entity_id = d.legal_entity_id
            AND de.decision_id = d.id
          WHERE d.obligation_id = ANY($1::uuid[])
          ORDER BY d.obligation_id, d.recorded_at DESC, de.recorded_at DESC`,
        [foundIds],
      );

      const finalNow = reevaluatedIds.size > 0 ? await dbNow(client) : now;
      const boundStatusByDecId = await evaluateBoundDecisionsStatusInTx(
        client,
        scope,
        decRes.rows.map((r) => r.id),
        finalNow,
      );

      const decMap = new Map<string, ExportCandidateAtomic['latestDecision']>();
      for (const row of decRes.rows) {
        const boundStatus = boundStatusByDecId.get(row.id);
        const effectiveStatus =
          row.status === 'active' && boundStatus && !boundStatus.valid
            ? boundStatus.effectiveStatus
            : row.status;
        decMap.set(row.obligation_id, {
          id: row.id,
          action: row.action,
          status: effectiveStatus,
          recordedAt: row.recorded_at,
        });
      }

      const candidates: ExportCandidateAtomic[] = foundIds.map((id) => {
        const obl = oblById.get(id)!;
        const grossAmountClp = Number(obl.amount_clp);
        const creditNotesTotalClp = cnTotalByObl.get(id) ?? 0;
        const netPayableClp = Math.max(0, grossAmountClp - creditNotesTotalClp);
        const duplicateAssessment = c3Map.get(id) ?? null;
        const claimWindowAssessment = c4Map.get(id) ?? null;
        const blockingControlExceptions: ExportCandidateAtomic['blockingControlExceptions'] =
          [];
        if (duplicateAssessment?.result === 'exception') {
          blockingControlExceptions.push({
            controlKey: 'cl.duplicate_obligation',
            assessmentId: duplicateAssessment.id,
            reasonCode: duplicateAssessment.reasonCode,
          });
        }
        if (claimWindowAssessment?.result === 'exception') {
          blockingControlExceptions.push({
            controlKey: 'cl.sii_8day_claim_window',
            assessmentId: claimWindowAssessment.id,
            reasonCode: claimWindowAssessment.reasonCode,
          });
        }

        return {
          obligationId: id,
          issuerRut: obl.issuer_rut,
          documentType: obl.document_type,
          folio: obl.folio,
          grossAmountClp,
          creditNotesTotalClp,
          netPayableClp,
          amountClp: netPayableClp,
          linkedCreditNoteIds: cnIdsByObl.get(id) ?? [],
          latestAssessment: c1Map.get(id) ?? null,
          latestDecision: decMap.get(id) ?? null,
          duplicateAssessment,
          claimWindowAssessment,
          blockingControlExceptions,
          reevaluatedOnExport: reevaluatedIds.has(id),
        };
      });

      return {
        evaluatedAt: finalNow,
        candidates,
        missingObligationIds,
        duplicateRequestedIds,
      };
    },
    { serializeEntityWrites: true },
  );
}

export interface ObligationAuditPack {
  obligation: {
    id: string;
    issuerRut: string;
    folio: string;
    documentType: DocumentType;
    amountClp: number;
    issuedAt: Date;
    recordedAt: Date;
  };
  asOfRecordedAt: Date;
  assessments: Array<{
    id: string;
    controlKey: string;
    result: string;
    reasonCode: string;
    summary: string;
    cleanValidUntil: Date | null;
    recordedAt: Date;
  }>;
  evidence: Array<{
    id: string;
    kind: string;
    sourceSnapshotId: string;
    payload: unknown;
    effectiveAt: Date;
    recordedAt: Date;
  }>;
  decisions: Array<{
    id: string;
    assessmentId: string;
    actorId: string;
    action: string;
    rationale: string;
    recordedAt: Date;
    events: Array<{
      id: string;
      status: string;
      causedByAssessmentId: string | null;
      reason: string;
      recordedAt: Date;
    }>;
  }>;
}

export async function getObligationAuditPackInTx(
  client: pg.PoolClient,
  obligationId: string,
  asOfRecordedAt?: Date,
): Promise<ObligationAuditPack | null> {
  const cutoff = asOfRecordedAt ?? (await dbNow(client));
  const oblRes = await client.query<{
      id: string;
      issuer_rut: string;
      folio: string;
      document_type: DocumentType;
      amount_clp: string;
      issued_at: Date;
      recorded_at: Date;
    }>(
      `SELECT id, issuer_rut, folio, document_type, amount_clp, issued_at, recorded_at
         FROM obligations
        WHERE id = $1 AND recorded_at <= $2`,
      [obligationId, cutoff],
    );
    const obl = oblRes.rows[0];
    if (!obl) return null;

    const assRes = await client.query<{
      id: string;
      control_key: string;
      result: string;
      reason_code: string;
      summary: string;
      clean_valid_until: Date | null;
      recorded_at: Date;
    }>(
      `SELECT id, control_key, result, reason_code, summary, clean_valid_until, recorded_at
         FROM assessments
        WHERE obligation_id = $1 AND recorded_at <= $2
        ORDER BY recorded_at ASC`,
      [obligationId, cutoff],
    );

    const evRes = await client.query<{
      id: string;
      kind: string;
      source_snapshot_id: string;
      payload: unknown;
      effective_at: Date;
      recorded_at: Date;
    }>(
      `SELECT id, kind, source_snapshot_id, payload, effective_at, recorded_at
         FROM evidence
        WHERE obligation_id = $1 AND recorded_at <= $2
        ORDER BY recorded_at ASC`,
      [obligationId, cutoff],
    );

    const decRes = await client.query<{
      id: string;
      assessment_id: string;
      actor_id: string;
      action: string;
      rationale: string;
      recorded_at: Date;
    }>(
      `SELECT id, assessment_id, actor_id, action, rationale, recorded_at
         FROM decisions
        WHERE obligation_id = $1 AND recorded_at <= $2
        ORDER BY recorded_at ASC`,
      [obligationId, cutoff],
    );

    const evDecRes = await client.query<{
      id: string;
      decision_id: string;
      status: string;
      caused_by_assessment_id: string | null;
      reason: string;
      recorded_at: Date;
    }>(
      `SELECT de.id, de.decision_id, de.status, de.caused_by_assessment_id, de.reason, de.recorded_at
         FROM decision_events de
         JOIN decisions d
           ON d.tenant_id = de.tenant_id
          AND d.legal_entity_id = de.legal_entity_id
          AND d.id = de.decision_id
        WHERE d.obligation_id = $1 AND de.recorded_at <= $2
        ORDER BY de.recorded_at ASC`,
      [obligationId, cutoff],
    );

    const eventsByDecision = new Map<
      string,
      Array<{
        id: string;
        status: string;
        causedByAssessmentId: string | null;
        reason: string;
        recordedAt: Date;
      }>
    >();
    for (const e of evDecRes.rows) {
      const list = eventsByDecision.get(e.decision_id) ?? [];
      list.push({
        id: e.id,
        status: e.status,
        causedByAssessmentId: e.caused_by_assessment_id,
        reason: e.reason,
        recordedAt: e.recorded_at,
      });
      eventsByDecision.set(e.decision_id, list);
    }

    return {
      obligation: {
        id: obl.id,
        issuerRut: obl.issuer_rut,
        folio: obl.folio,
        documentType: obl.document_type,
        amountClp: Number(obl.amount_clp),
        issuedAt: obl.issued_at,
        recordedAt: obl.recorded_at,
      },
      asOfRecordedAt: cutoff,
      assessments: assRes.rows.map((a) => ({
        id: a.id,
        controlKey: a.control_key,
        result: a.result,
        reasonCode: a.reason_code,
        summary: a.summary,
        cleanValidUntil: a.clean_valid_until,
        recordedAt: a.recorded_at,
      })),
      evidence: evRes.rows.map((e) => ({
        id: e.id,
        kind: e.kind,
        sourceSnapshotId: e.source_snapshot_id,
        payload: e.payload,
        effectiveAt: e.effective_at,
        recordedAt: e.recorded_at,
      })),
      decisions: decRes.rows.map((d) => ({
        id: d.id,
        assessmentId: d.assessment_id,
        actorId: d.actor_id,
        action: d.action,
        rationale: d.rationale,
        recordedAt: d.recorded_at,
        events: eventsByDecision.get(d.id) ?? [],
      })),
    };
}

export async function getObligationAuditPack(
  pool: pg.Pool,
  scope: TenantScope,
  obligationId: string,
  asOfRecordedAt?: Date,
): Promise<ObligationAuditPack | null> {
  return withTenantTx(pool, scope, (client) =>
    getObligationAuditPackInTx(client, obligationId, asOfRecordedAt),
  );
}

export interface IngestObligationsBatchItemInput {
  id?: string;
  issuerRut: string;
  folio: string;
  documentType: DocumentType;
  amountClp: number;
  issuedAt: Date;
  effectiveAt: Date;
  siiReceivedAt?: Date | null;
  /** Optional per-item source override; falls back to batch-level `source`. */
  source?: string;
  rawHash: string;
  /** M10: optional supplier "Razón Social" persisted to `obligation_ingestions.issuer_name`. */
  issuerName?: string | null;
}

export interface IngestObligationsBatchInput {
  /** Default ingestion source for items that omit `source` (e.g., 'sii_rcv'). */
  source?: string;
  items: readonly IngestObligationsBatchItemInput[];
  /**
   * Optional `sii_rcv` snapshot recorded atomically inside the same serialized entity lock
   * transaction as `obligation_ingestions` so concurrent RCV uploads never interleave.
   */
  rcvSnapshot?: {
    status: SourceCoverageStatus;
    effectiveAt: Date;
    validUntil: Date;
    payloadSha256: string;
    windowStart?: Date | null;
    windowEnd?: Date | null;
    recordedBy?: string | null;
    attestFreshDownload?: boolean;
    rcvReading?: RcvReading | null;
  };
  /** Optional alias for `rcvSnapshot` carrying full `RecordSnapshotInput` (including `rcvReading`). */
  snapshot?: RecordSnapshotInput;
}

export interface IngestObligationBatchItemResult {
  obligationId: string;
  ingestionId: string;
  issuerRut: string;
  documentType: DocumentType;
  folio: string;
  canonicalFolio: string;
  isDuplicate: boolean;
  linkedUnmatchedCessionCount: number;
  assessmentId: string;
  assessmentResult: CessionAssessment['result'];
  reasonCode: CessionAssessment['reasonCode'];
  cleanValidUntil: Date | null;
  supersededDecisionIds: string[];
}

export interface IngestObligationsBatchResult {
  recordedAt: Date;
  evaluatedAt: Date;
  ingestedCount: number;
  createdCount: number;
  duplicateCount: number;
  linkedUnmatchedCessionCount: number;
  supersededDecisionCount: number;
  rcvSnapshotId?: string;
  rcvEffectiveStatus?: SourceCoverageStatus;
  rcvEffectiveAt?: Date;
  rcvValidUntil?: Date;
  rcvReimportedFromEffectiveAt?: Date;
  results: IngestObligationBatchItemResult[];
}

function makeObligationNaturalKey(
  issuerRut: string,
  documentType: DocumentType,
  canonicalFolio: string,
): string {
  return `${issuerRut}\0${documentType}\0${canonicalFolio}`;
}

/**
 * O(1)-query bulk atomic obligation ingestion + Control #1 (RPETC cession) evaluation.
 *
 * Runs inside ONE serialized entity-locked transaction (`serializeEntityWrites: true`),
 * reading `clock_timestamp()` AFTER acquiring `pg_advisory_xact_lock`:
 * 1. Canonicalizes every folio via `canonicalizeFolio` and groups natural keys cleanly
 *    while persisting EVERY incoming `obligation_ingestions` row (preserving `amount_clp`).
 * 2. Bulk-inserts new `obligations` (`ON CONFLICT DO NOTHING` — zero UPDATE privilege needed)
 *    and bulk-inserts all `obligation_ingestions` via `unnest(...)`.
 * 3. Bulk-links any matching prior `unmatched_cessions` into `evidence` so late-arriving
 *    obligations can NEVER evaluate as false `clean`.
 * 4. Loads the usable `sii_rpetc` snapshots ONCE, plus cession evidence and prior
 *    decisions (with their prior assessment result) in bulk (`= ANY($3::uuid[])`) — ZERO N+1 loops.
 * 5. Evaluates Control #1 in-memory via `evaluateCessionControl` and bulk-inserts
 *    `assessments`, `assessment_evidence`, and any `superseded_by_recheck` `decision_events`.
 */
export async function ingestObligationsBatchAtomic(
  pool: pg.Pool,
  scope: TenantScope,
  input: IngestObligationsBatchInput,
): Promise<IngestObligationsBatchResult> {
  const normalizedItems = input.items.map((item, index) => {
    const resolvedSource = item.source ?? input.source;
    if (!resolvedSource || resolvedSource.trim().length === 0) {
      throw new Error(
        `INGEST_SOURCE_REQUIRED: item[${index}] must specify source or batch-level source`,
      );
    }
    const canonicalFolio = canonicalizeFolio(item.folio);
    const key = makeObligationNaturalKey(item.issuerRut, item.documentType, canonicalFolio);
    return {
      item,
      resolvedSource,
      canonicalFolio,
      key,
    };
  });

  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const recordedAt = await dbNow(client);

      let rcvSnapshotId: string | undefined;
      let rcvEffectiveStatus: SourceCoverageStatus | undefined;
      let rcvEffectiveAt: Date | undefined;
      let rcvValidUntil: Date | undefined;
      let rcvReimportedFromEffectiveAt: Date | undefined;
      const snapInput = input.snapshot ?? input.rcvSnapshot;
      if (snapInput) {
        const validatedRcvReading =
          'rcvReading' in snapInput && snapInput.rcvReading !== undefined && snapInput.rcvReading !== null
            ? RcvReadingSchema.parse(snapInput.rcvReading)
            : null;
        await assertMonthIsEmptyInTx(client, validatedRcvReading, recordedAt);
        rcvSnapshotId = crypto.randomUUID();
        const snapSource = 'source' in snapInput && snapInput.source ? snapInput.source : 'sii_rcv';
        rcvEffectiveStatus = snapInput.status;
        rcvEffectiveAt = snapInput.effectiveAt;
        rcvValidUntil = snapInput.validUntil;
        const attestFreshDownload =
          'attestFreshDownload' in snapInput ? Boolean(snapInput.attestFreshDownload) : false;

        if (snapSource === 'sii_rcv' && !attestFreshDownload) {
          const priorRes = await client.query<{
            status: SourceCoverageStatus;
            effective_at: Date;
            valid_until: Date;
            window_start: Date | null;
            window_end: Date | null;
          }>(
            `SELECT status, effective_at, valid_until, window_start, window_end
               FROM source_snapshots
              WHERE source = 'sii_rcv'
                AND payload_sha256 = $1
              ORDER BY (status = 'complete') DESC, effective_at DESC, recorded_at DESC
              LIMIT 1`,
            [snapInput.payloadSha256],
          );
          if (priorRes.rows[0]) {
            const prior = priorRes.rows[0];
            if (prior.effective_at.getTime() < rcvEffectiveAt.getTime()) {
              rcvEffectiveAt = prior.effective_at;
            }
            if (prior.valid_until.getTime() < rcvValidUntil.getTime()) {
              rcvValidUntil = prior.valid_until;
            }
            const priorClosedMonth = isClosedRcvMonthSnapshot({
              effectiveAt: prior.effective_at,
              windowStart: prior.window_start,
              windowEnd: prior.window_end,
            });
            if (!priorClosedMonth && prior.valid_until.getTime() <= recordedAt.getTime()) {
              rcvReimportedFromEffectiveAt = prior.effective_at;
              if (rcvEffectiveStatus === 'complete') {
                rcvEffectiveStatus = 'partial';
              }
            }
          }
        }

        const effectiveRcvReading =
          validatedRcvReading && validatedRcvReading.downloadedAt
            ? { ...validatedRcvReading, downloadedAt: rcvEffectiveAt.toISOString() }
            : validatedRcvReading;

        await client.query(
          `INSERT INTO source_snapshots
            (tenant_id, legal_entity_id, id, source, status, effective_at, recorded_at, valid_until, payload_sha256, window_start, window_end, account_key, recorded_by, rcv_reading)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb)`,
          [
            scope.tenantId,
            scope.legalEntityId,
            rcvSnapshotId,
            snapSource,
            rcvEffectiveStatus,
            rcvEffectiveAt,
            recordedAt,
            rcvValidUntil,
            snapInput.payloadSha256,
            'windowStart' in snapInput ? (snapInput.windowStart ?? null) : null,
            'windowEnd' in snapInput ? (snapInput.windowEnd ?? null) : null,
            'accountKey' in snapInput ? (snapInput.accountKey ?? null) : null,
            normalizeOptionalText(snapInput.recordedBy, RECORDED_BY_MAX_LENGTH),
            effectiveRcvReading ? JSON.stringify(effectiveRcvReading) : null,
          ],
        );
      }

      if (normalizedItems.length === 0) {
        return {
          recordedAt,
          evaluatedAt: recordedAt,
          ingestedCount: 0,
          createdCount: 0,
          duplicateCount: 0,
          linkedUnmatchedCessionCount: 0,
          supersededDecisionCount: 0,
          ...(rcvSnapshotId ? { rcvSnapshotId } : {}),
          ...(rcvEffectiveStatus ? { rcvEffectiveStatus } : {}),
          ...(rcvEffectiveAt ? { rcvEffectiveAt } : {}),
          ...(rcvValidUntil ? { rcvValidUntil } : {}),
          ...(rcvReimportedFromEffectiveAt ? { rcvReimportedFromEffectiveAt } : {}),
          results: [],
        };
      }

      // Collect unique natural keys in first-seen deterministic order
      const uniqueKeysOrder: string[] = [];
      const firstEntryByKey = new Map<string, (typeof normalizedItems)[number]>();
      for (const entry of normalizedItems) {
        if (!firstEntryByKey.has(entry.key)) {
          firstEntryByKey.set(entry.key, entry);
          uniqueKeysOrder.push(entry.key);
        }
      }

      const lookupIssuerRuts = uniqueKeysOrder.map((k) => firstEntryByKey.get(k)!.item.issuerRut);
      const lookupDocTypes = uniqueKeysOrder.map((k) => firstEntryByKey.get(k)!.item.documentType);
      const lookupFolios = uniqueKeysOrder.map((k) => firstEntryByKey.get(k)!.canonicalFolio);

      // 1. Bulk-load any pre-existing obligations for these natural keys
      const existingRes = await client.query<{
        id: string;
        issuer_rut: string;
        document_type: DocumentType;
        folio: string;
        amount_clp: string;
        issued_at: Date;
        effective_at: Date;
        recorded_at: Date;
      }>(
        `SELECT
            o.id,
            o.issuer_rut,
            o.document_type,
            o.folio,
            o.amount_clp,
            o.issued_at,
            o.effective_at,
            o.recorded_at
           FROM obligations o
           JOIN unnest($3::text[], $4::text[], $5::text[]) AS k(issuer_rut, document_type, folio)
             ON o.issuer_rut = k.issuer_rut
            AND o.document_type = k.document_type
            AND o.folio = k.folio
          WHERE o.tenant_id = $1
            AND o.legal_entity_id = $2`,
        [scope.tenantId, scope.legalEntityId, lookupIssuerRuts, lookupDocTypes, lookupFolios],
      );

      const existingByKey = new Map<string, Obligation>();
      for (const row of existingRes.rows) {
        const key = makeObligationNaturalKey(row.issuer_rut, row.document_type, row.folio);
        existingByKey.set(key, {
          id: row.id,
          issuerRut: row.issuer_rut,
          folio: row.folio,
          documentType: row.document_type,
          amountClp: Number(row.amount_clp),
          issuedAt: row.issued_at,
          effectiveAt: row.effective_at,
          recordedAt: row.recorded_at,
        });
      }

      // 2. Bulk-insert new obligations (first occurrence per unseen natural key)
      const obligationByKey = new Map<string, Obligation>(existingByKey);
      const newObligationRows: Array<{
        id: string;
        issuerRut: string;
        canonicalFolio: string;
        documentType: DocumentType;
        amountClp: number;
        issuedAt: Date;
        effectiveAt: Date;
        siiReceivedAt: Date | null;
      }> = [];

      for (const key of uniqueKeysOrder) {
        if (obligationByKey.has(key)) continue;
        const first = firstEntryByKey.get(key)!;
        const obligationId = first.item.id ?? crypto.randomUUID();
        const obl: Obligation = {
          id: obligationId,
          issuerRut: first.item.issuerRut,
          folio: first.canonicalFolio,
          documentType: first.item.documentType,
          amountClp: first.item.amountClp,
          issuedAt: first.item.issuedAt,
          effectiveAt: first.item.effectiveAt,
          recordedAt,
        };
        obligationByKey.set(key, obl);
        newObligationRows.push({
          id: obligationId,
          issuerRut: first.item.issuerRut,
          canonicalFolio: first.canonicalFolio,
          documentType: first.item.documentType,
          amountClp: first.item.amountClp,
          issuedAt: first.item.issuedAt,
          effectiveAt: first.item.effectiveAt,
          siiReceivedAt: first.item.siiReceivedAt ?? null,
        });
      }

      if (newObligationRows.length > 0) {
        await client.query(
          `INSERT INTO obligations
             (tenant_id, legal_entity_id, id, issuer_rut, folio, document_type, amount_clp, issued_at, effective_at, sii_received_at, recorded_at)
           SELECT
             $1::uuid,
             $2::uuid,
             u.id,
             u.issuer_rut,
             u.folio,
             u.document_type,
             u.amount_clp,
             u.issued_at,
             u.effective_at,
             u.sii_received_at,
             $3::timestamptz
           FROM unnest(
             $4::uuid[],
             $5::text[],
             $6::text[],
             $7::text[],
             $8::bigint[],
             $9::timestamptz[],
             $10::timestamptz[],
             $11::timestamptz[]
           ) AS u(
             id,
             issuer_rut,
             folio,
             document_type,
             amount_clp,
             issued_at,
             effective_at,
             sii_received_at
           )
           ON CONFLICT (tenant_id, legal_entity_id, issuer_rut, document_type, folio) DO NOTHING`,
          [
            scope.tenantId,
            scope.legalEntityId,
            recordedAt,
            newObligationRows.map((r) => r.id),
            newObligationRows.map((r) => r.issuerRut),
            newObligationRows.map((r) => r.canonicalFolio),
            newObligationRows.map((r) => r.documentType),
            newObligationRows.map((r) => String(r.amountClp)),
            newObligationRows.map((r) => r.issuedAt.toISOString()),
            newObligationRows.map((r) => r.effectiveAt.toISOString()),
            newObligationRows.map((r) => (r.siiReceivedAt ? r.siiReceivedAt.toISOString() : null)),
          ],
        );
      }

      // 3. Bulk-insert EVERY incoming obligation_ingestions row (preserving amount_clp)
      const seenKeysInBatch = new Set<string>();
      const ingestionRows = normalizedItems.map((entry) => {
        const obl = obligationByKey.get(entry.key)!;
        const isDuplicate = existingByKey.has(entry.key) || seenKeysInBatch.has(entry.key);
        seenKeysInBatch.add(entry.key);
        return {
          ingestionId: crypto.randomUUID(),
          obligationId: obl.id,
          key: entry.key,
          issuerRut: entry.item.issuerRut,
          documentType: entry.item.documentType,
          folio: entry.item.folio,
          canonicalFolio: entry.canonicalFolio,
          source: entry.resolvedSource,
          rawHash: entry.item.rawHash,
          isDuplicate,
          amountClp: entry.item.amountClp,
          issuerName: normalizeOptionalText(entry.item.issuerName, ISSUER_NAME_MAX_LENGTH),
        };
      });

      await client.query(
        `INSERT INTO obligation_ingestions
           (tenant_id, legal_entity_id, id, obligation_id, source, raw_hash, is_duplicate, amount_clp, recorded_at, issuer_name)
         SELECT
           $1::uuid,
           $2::uuid,
           u.id,
           u.obligation_id,
           u.source,
           u.raw_hash,
           u.is_duplicate,
           u.amount_clp,
           $3::timestamptz,
           u.issuer_name
         FROM unnest(
           $4::uuid[],
           $5::uuid[],
           $6::text[],
           $7::text[],
           $8::boolean[],
           $9::bigint[],
           $10::text[]
         ) AS u(id, obligation_id, source, raw_hash, is_duplicate, amount_clp, issuer_name)`,
        [
          scope.tenantId,
          scope.legalEntityId,
          recordedAt,
          ingestionRows.map((r) => r.ingestionId),
          ingestionRows.map((r) => r.obligationId),
          ingestionRows.map((r) => r.source),
          ingestionRows.map((r) => r.rawHash),
          ingestionRows.map((r) => r.isDuplicate),
          ingestionRows.map((r) => String(r.amountClp)),
          ingestionRows.map((r) => r.issuerName),
        ],
      );

      const uniqueObligations = uniqueKeysOrder.map((k) => obligationByKey.get(k)!);
      const uniqueObligationIds = uniqueObligations.map((o) => o.id);

      // 4. Bulk-load existing cession evidence for all touched obligations
      const existingEvRes = await client.query<{
        id: string;
        obligation_id: string;
        source_snapshot_id: string;
        payload: { cessionaireRut: string; cessionaireName: string };
        effective_at: Date;
        recorded_at: Date;
      }>(
        `SELECT id, obligation_id, source_snapshot_id, payload, effective_at, recorded_at
           FROM evidence
          WHERE tenant_id = $1
            AND legal_entity_id = $2
            AND obligation_id = ANY($3::uuid[])
            AND kind = 'sii_rpetc_cession'
          ORDER BY obligation_id ASC, recorded_at ASC`,
        [scope.tenantId, scope.legalEntityId, uniqueObligationIds],
      );

      const cessionsByObligation = new Map<string, CessionEvidence[]>();
      const existingEvidenceDedupKeys = new Set<string>();
      for (const e of existingEvRes.rows) {
        const ces: CessionEvidence = {
          id: e.id,
          obligationId: e.obligation_id,
          sourceSnapshotId: e.source_snapshot_id,
          cessionaireRut: e.payload.cessionaireRut,
          cessionaireName: e.payload.cessionaireName,
          effectiveAt: e.effective_at,
          recordedAt: e.recorded_at,
        };
        const list = cessionsByObligation.get(e.obligation_id) ?? [];
        list.push(ces);
        cessionsByObligation.set(e.obligation_id, list);
        existingEvidenceDedupKeys.add(
          `${e.obligation_id}\0${e.source_snapshot_id}\0${e.payload.cessionaireRut}\0${e.payload.cessionaireName}`,
        );
      }

      // 5. Bulk-link any previously-ingested unmatched RPETC cessions for these natural keys
      const unmatchedRes = await client.query<{
        id: string;
        source_snapshot_id: string;
        issuer_rut: string;
        document_type: DocumentType;
        folio: string;
        cessionaire_rut: string;
        cessionaire_name: string;
        effective_at: Date;
      }>(
        `SELECT
            uc.id,
            uc.source_snapshot_id,
            uc.issuer_rut,
            uc.document_type,
            uc.folio,
            uc.cessionaire_rut,
            uc.cessionaire_name,
            uc.effective_at
           FROM unmatched_cessions uc
           JOIN unnest($3::text[], $4::text[], $5::text[]) AS k(issuer_rut, document_type, folio)
             ON uc.issuer_rut = k.issuer_rut
            AND uc.document_type = k.document_type
            AND uc.folio = k.folio
          WHERE uc.tenant_id = $1
            AND uc.legal_entity_id = $2
          ORDER BY uc.recorded_at ASC, uc.id ASC`,
        [scope.tenantId, scope.legalEntityId, lookupIssuerRuts, lookupDocTypes, lookupFolios],
      );

      const newEvidenceRows: Array<{
        id: string;
        obligationId: string;
        sourceSnapshotId: string;
        payloadJson: string;
        effectiveAt: Date;
      }> = [];
      const linkedCountByObligation = new Map<string, number>();

      for (const uc of unmatchedRes.rows) {
        const key = makeObligationNaturalKey(uc.issuer_rut, uc.document_type, uc.folio);
        const obl = obligationByKey.get(key);
        if (!obl) continue;

        const dedupKey = `${obl.id}\0${uc.source_snapshot_id}\0${uc.cessionaire_rut}\0${uc.cessionaire_name}`;
        if (existingEvidenceDedupKeys.has(dedupKey)) continue;
        existingEvidenceDedupKeys.add(dedupKey);

        const evId = crypto.randomUUID();
        newEvidenceRows.push({
          id: evId,
          obligationId: obl.id,
          sourceSnapshotId: uc.source_snapshot_id,
          payloadJson: JSON.stringify({
            cessionaireRut: uc.cessionaire_rut,
            cessionaireName: uc.cessionaire_name,
            linkedFromUnmatchedCessionId: uc.id,
          }),
          effectiveAt: uc.effective_at,
        });

        const list = cessionsByObligation.get(obl.id) ?? [];
        list.push({
          id: evId,
          obligationId: obl.id,
          sourceSnapshotId: uc.source_snapshot_id,
          cessionaireRut: uc.cessionaire_rut,
          cessionaireName: uc.cessionaire_name,
          effectiveAt: uc.effective_at,
          recordedAt,
        });
        cessionsByObligation.set(obl.id, list);
        linkedCountByObligation.set(obl.id, (linkedCountByObligation.get(obl.id) ?? 0) + 1);
      }

      if (newEvidenceRows.length > 0) {
        await client.query(
          `INSERT INTO evidence
             (tenant_id, legal_entity_id, id, obligation_id, source_snapshot_id, kind, payload, effective_at, recorded_at)
           SELECT
             $1::uuid,
             $2::uuid,
             u.id,
             u.obligation_id,
             u.source_snapshot_id,
             'sii_rpetc_cession',
             u.payload_text::jsonb,
             u.effective_at,
             $3::timestamptz
           FROM unnest(
             $4::uuid[],
             $5::uuid[],
             $6::uuid[],
             $7::text[],
             $8::timestamptz[]
           ) AS u(id, obligation_id, source_snapshot_id, payload_text, effective_at)`,
          [
            scope.tenantId,
            scope.legalEntityId,
            recordedAt,
            newEvidenceRows.map((r) => r.id),
            newEvidenceRows.map((r) => r.obligationId),
            newEvidenceRows.map((r) => r.sourceSnapshotId),
            newEvidenceRows.map((r) => r.payloadJson),
            newEvidenceRows.map((r) => r.effectiveAt.toISOString()),
          ],
        );
      }

      // 6. Read evaluation timestamp AFTER lock & ingestion inserts
      const evaluatedAt = await dbNow(client);

      // 7. Load the usable sii_rpetc snapshots ONCE
      const snapshots = await loadRpetcSnapshotsInTx(client, evaluatedAt);

      // 8. Bulk-load prior decisions + their prior assessment results for all touched obligations
      const priorDecRes = await client.query<{
        id: string;
        obligation_id: string;
        assessment_id: string;
        assessment_result: PriorDecision['assessmentResult'];
        action: PriorDecision['action'];
        status: PriorDecision['status'];
        recorded_at: Date;
      }>(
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
          WHERE d.tenant_id = $1
            AND d.legal_entity_id = $2
            AND d.obligation_id = ANY($3::uuid[])
            AND de.recorded_at <= $4
          ORDER BY d.id, de.recorded_at DESC, de.id DESC`,
        [scope.tenantId, scope.legalEntityId, uniqueObligationIds, evaluatedAt],
      );

      const priorDecisionsByObligation = new Map<string, PriorDecision[]>();
      for (const d of priorDecRes.rows) {
        const list = priorDecisionsByObligation.get(d.obligation_id) ?? [];
        list.push({
          id: d.id,
          assessmentId: d.assessment_id,
          assessmentResult: d.assessment_result,
          action: d.action,
          status: d.status,
          recordedAt: d.recorded_at,
        });
        priorDecisionsByObligation.set(d.obligation_id, list);
      }

      // 9. Evaluate Control #1 in-memory for each unique obligation
      const assessmentRows: Array<{
        id: string;
        obligationId: string;
        assessment: CessionAssessment;
      }> = [];
      const assessmentEvidenceRows: Array<{
        assessmentId: string;
        sourceSnapshotId: string | null;
        evidenceId: string | null;
      }> = [];
      const supersededEventRows: Array<{
        id: string;
        decisionId: string;
        causedByAssessmentId: string;
        reason: string;
      }> = [];

      const assessmentByObligationId = new Map<
        string,
        { id: string; assessment: CessionAssessment }
      >();

      for (const obl of uniqueObligations) {
        const assessment = evaluateCessionControl({
          obligation: obl,
          asOfRecordedAt: evaluatedAt,
          evaluatedAt,
          snapshots,
          cessions: cessionsByObligation.get(obl.id) ?? [],
          priorDecisions: priorDecisionsByObligation.get(obl.id) ?? [],
        });

        const assessmentId = crypto.randomUUID();
        assessmentByObligationId.set(obl.id, { id: assessmentId, assessment });
        assessmentRows.push({
          id: assessmentId,
          obligationId: obl.id,
          assessment,
        });

        for (const snapId of assessment.snapshotIds) {
          assessmentEvidenceRows.push({
            assessmentId,
            sourceSnapshotId: snapId,
            evidenceId: null,
          });
        }
        for (const evId of assessment.evidenceIds) {
          assessmentEvidenceRows.push({
            assessmentId,
            sourceSnapshotId: null,
            evidenceId: evId,
          });
        }
        for (const invalidatedDecisionId of assessment.invalidatesPriorDecisionIds) {
          supersededEventRows.push({
            id: crypto.randomUUID(),
            decisionId: invalidatedDecisionId,
            causedByAssessmentId: assessmentId,
            reason: `Superseded by recheck (${assessment.reasonCode})`,
          });
        }
      }

      // 10. Bulk-insert assessments, assessment_evidence, and superseded_by_recheck decision_events
      await client.query(
        `INSERT INTO assessments
           (tenant_id, legal_entity_id, id, obligation_id, control_key, result, reason_code, summary, clean_valid_until, effective_at, recorded_at)
         SELECT
           $1::uuid,
           $2::uuid,
           u.id,
           u.obligation_id,
           u.control_key,
           u.result,
           u.reason_code,
           u.summary,
           u.clean_valid_until,
           $3::timestamptz,
           $3::timestamptz
         FROM unnest(
           $4::uuid[],
           $5::uuid[],
           $6::text[],
           $7::text[],
           $8::text[],
           $9::text[],
           $10::timestamptz[]
         ) AS u(
           id,
           obligation_id,
           control_key,
           result,
           reason_code,
           summary,
           clean_valid_until
         )`,
        [
          scope.tenantId,
          scope.legalEntityId,
          evaluatedAt,
          assessmentRows.map((r) => r.id),
          assessmentRows.map((r) => r.obligationId),
          assessmentRows.map((r) => r.assessment.controlKey),
          assessmentRows.map((r) => r.assessment.result),
          assessmentRows.map((r) => r.assessment.reasonCode),
          assessmentRows.map((r) => r.assessment.summary),
          assessmentRows.map((r) =>
            r.assessment.cleanValidUntil ? r.assessment.cleanValidUntil.toISOString() : null,
          ),
        ],
      );

      if (assessmentEvidenceRows.length > 0) {
        await client.query(
          `INSERT INTO assessment_evidence
             (tenant_id, legal_entity_id, assessment_id, source_snapshot_id, evidence_id)
           SELECT
             $1::uuid,
             $2::uuid,
             u.assessment_id,
             u.source_snapshot_id,
             u.evidence_id
           FROM unnest(
             $3::uuid[],
             $4::uuid[],
             $5::uuid[]
           ) AS u(assessment_id, source_snapshot_id, evidence_id)`,
          [
            scope.tenantId,
            scope.legalEntityId,
            assessmentEvidenceRows.map((r) => r.assessmentId),
            assessmentEvidenceRows.map((r) => r.sourceSnapshotId),
            assessmentEvidenceRows.map((r) => r.evidenceId),
          ],
        );
      }

      if (supersededEventRows.length > 0) {
        await client.query(
          `INSERT INTO decision_events
             (tenant_id, legal_entity_id, id, decision_id, status, caused_by_assessment_id, reason, recorded_at)
           SELECT
             $1::uuid,
             $2::uuid,
             u.id,
             u.decision_id,
             'superseded_by_recheck',
             u.caused_by_assessment_id,
             u.reason,
             $3::timestamptz
           FROM unnest(
             $4::uuid[],
             $5::uuid[],
             $6::uuid[],
             $7::text[]
           ) AS u(id, decision_id, caused_by_assessment_id, reason)`,
          [
            scope.tenantId,
            scope.legalEntityId,
            evaluatedAt,
            supersededEventRows.map((r) => r.id),
            supersededEventRows.map((r) => r.decisionId),
            supersededEventRows.map((r) => r.causedByAssessmentId),
            supersededEventRows.map((r) => r.reason),
          ],
        );
      }

      const reportedLinkedObligations = new Set<string>();
      const results: IngestObligationBatchItemResult[] = ingestionRows.map((row) => {
        const persisted = assessmentByObligationId.get(row.obligationId)!;
        const firstForObligation = !reportedLinkedObligations.has(row.obligationId);
        reportedLinkedObligations.add(row.obligationId);

        return {
          obligationId: row.obligationId,
          ingestionId: row.ingestionId,
          issuerRut: row.issuerRut,
          documentType: row.documentType,
          folio: row.folio,
          canonicalFolio: row.canonicalFolio,
          isDuplicate: row.isDuplicate,
          linkedUnmatchedCessionCount: firstForObligation
            ? (linkedCountByObligation.get(row.obligationId) ?? 0)
            : 0,
          assessmentId: persisted.id,
          assessmentResult: persisted.assessment.result,
          reasonCode: persisted.assessment.reasonCode,
          cleanValidUntil: persisted.assessment.cleanValidUntil,
          supersededDecisionIds: persisted.assessment.invalidatesPriorDecisionIds,
        };
      });

      await rematchPendingBankOutflowsInTx(client, scope, evaluatedAt);
      await rematchBatchStatementMovementsInTx(client, scope, evaluatedAt);

      const duplicateCount = results.filter((r) => r.isDuplicate).length;

      return {
        recordedAt,
        evaluatedAt,
        ingestedCount: results.length,
        createdCount: newObligationRows.length,
        duplicateCount,
        linkedUnmatchedCessionCount: newEvidenceRows.length,
        supersededDecisionCount: supersededEventRows.length,
        ...(rcvSnapshotId ? { rcvSnapshotId } : {}),
        ...(rcvEffectiveStatus ? { rcvEffectiveStatus } : {}),
        ...(rcvEffectiveAt ? { rcvEffectiveAt } : {}),
        ...(rcvValidUntil ? { rcvValidUntil } : {}),
        ...(rcvReimportedFromEffectiveAt ? { rcvReimportedFromEffectiveAt } : {}),
        results,
      };
    },
    { serializeEntityWrites: true },
  );
}
