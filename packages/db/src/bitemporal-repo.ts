import crypto from 'node:crypto';
import type pg from 'pg';
import {
  evaluateCessionControl,
  type CessionAssessment,
  type CessionEvidence,
  type DocumentType,
  type Obligation,
  type PriorDecision,
  type SourceCoverageStatus,
  type SourceSnapshot,
} from '@cotejo/core';
import { withTenantTx, type TenantScope } from './client.js';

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
  cessions: readonly RecordRpetcCessionItem[];
}

export interface RecordRpetcBatchAtomicResult {
  snapshotId: string;
  recordedAt: Date;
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

export async function recordSourceSnapshot(
  pool: pg.Pool,
  scope: TenantScope,
  input: RecordSnapshotInput,
): Promise<{ id: string; recordedAt: Date }> {
  return withTenantTx(
    pool,
    scope,
    async (client) => {
      const id = input.id ?? crypto.randomUUID();
      const recordedAt = await dbNow(client);
      await client.query(
        `INSERT INTO source_snapshots
          (tenant_id, legal_entity_id, id, source, status, effective_at, recorded_at, valid_until, payload_sha256, window_start, window_end, account_key)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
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
          (tenant_id, legal_entity_id, id, obligation_id, source, raw_hash, is_duplicate, amount_clp, recorded_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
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

      await client.query(
        `INSERT INTO source_snapshots
          (tenant_id, legal_entity_id, id, source, status, effective_at, recorded_at, valid_until, payload_sha256, window_start, window_end, account_key)
         VALUES ($1, $2, $3, 'sii_rpetc', $4, $5, $6, $7, $8, $9, $10, $11)`,
        [
          scope.tenantId,
          scope.legalEntityId,
          snapshotId,
          input.status,
          input.effectiveAt,
          recordedAt,
          input.validUntil,
          input.payloadSha256,
          input.windowStart ?? null,
          input.windowEnd ?? null,
          input.accountKey ?? null,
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

      // Immediately re-evaluate all matched obligations INSIDE this serialized transaction
      // so ceded obligations flip to `exception` and prior active approvals are superseded
      // atomically before commit (zero RPETC-ingest vs. payment-export race window).
      const uniqueMatchedIds = Array.from(new Set(matchedObligationIds));
      const reevaluatedMatched: NonNullable<
        RecordRpetcBatchAtomicResult['reevaluatedMatched']
      > = [];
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

      return {
        snapshotId,
        recordedAt,
        matchedCount: matchedObligationIds.length,
        unmatchedCount: unmatchedCessionIds.length,
        matchedObligationIds,
        unmatchedCessionIds,
        reevaluatedMatched,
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
      WHERE source = 'sii_rpetc' AND recorded_at <= $1
      ORDER BY recorded_at DESC
      LIMIT 1`,
    [now],
  );

  const snapshots: SourceSnapshot[] = snapRes.rows.map((s) => ({
    id: s.id,
    source: s.source,
    status: s.status,
    effectiveAt: s.effective_at,
    recordedAt: s.recorded_at,
    validUntil: s.valid_until,
  }));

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
      // strictly requires an unexpired `clean` assessment.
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

export async function listObligationsQueue(
  pool: pg.Pool,
  scope: TenantScope,
  options: {
    results?: Array<'clean' | 'exception' | 'missing_evidence' | 'not_applicable'>;
    obligationIds?: string[];
    limit?: number;
  } = {},
): Promise<QueueObligationItem[]> {
  return withTenantTx(pool, scope, async (client) => {
    const hasIdFilter = Boolean(options.obligationIds && options.obligationIds.length > 0);
    const hasResultsFilter = Boolean(options.results && options.results.length > 0);
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);

    const params: unknown[] = [limit];
    const whereClauses: string[] = [];

    if (hasIdFilter) {
      params.push(options.obligationIds);
      whereClauses.push(`o.id = ANY($${params.length}::uuid[])`);
    }
    if (hasResultsFilter) {
      params.push(options.results);
      whereClauses.push(
        `COALESCE(la.result, 'missing_evidence') = ANY($${params.length}::text[])`,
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
         la.id AS assessment_id,
         la.result AS assessment_result,
         la.reason_code AS assessment_reason_code,
         la.summary AS assessment_summary,
         la.clean_valid_until,
         la.recorded_at AS assessment_recorded_at,
         ld.id AS decision_id,
         ld.action AS decision_action,
         ld.status AS decision_status,
         ld.actor_id AS decision_actor_id,
         ld.rationale AS decision_rationale,
         ld.recorded_at AS decision_recorded_at
       FROM obligations o
       LEFT JOIN ing_stats i ON i.obligation_id = o.id
       LEFT JOIN latest_assessment la ON la.obligation_id = o.id
       LEFT JOIN latest_decision_event ld ON ld.obligation_id = o.id
       ${whereSql}
       ORDER BY
         CASE la.result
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
  });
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

      const decMap = new Map<string, ExportCandidateAtomic['latestDecision']>();
      for (const row of decRes.rows) {
        decMap.set(row.obligation_id, {
          id: row.id,
          action: row.action,
          status: row.status,
          recordedAt: row.recorded_at,
        });
      }

      const finalNow = reevaluatedIds.size > 0 ? await dbNow(client) : now;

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

export async function getObligationAuditPack(
  pool: pg.Pool,
  scope: TenantScope,
  obligationId: string,
  asOfRecordedAt?: Date,
): Promise<ObligationAuditPack | null> {
  return withTenantTx(pool, scope, async (client) => {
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
  });
}
