import type pg from 'pg';
import {
  normalizeRut,
  rpetcQueryWindow,
  toBankTransactionInputs,
  type BankStatementParseResult,
  type RcvParseResult,
  type RpetcParseResult,
} from '@cotejo/adapters';
import type { SourceCoverageStatus } from '@cotejo/core';
import {
  evaluateAndPersistCession,
  evaluateAndPersistClaimWindows,
  evaluateAndPersistDuplicates,
  getEntityProfile,
  ingestBankStatementAndReconcile,
  ingestObligationsBatchAtomic,
  listAllEntityObligationIds,
  recordRpetcBatchAtomic,
  recordSourceSnapshot,
  type TenantScope,
} from '@cotejo/db';

export const SNAPSHOT_TTL_MS = 24 * 60 * 60 * 1000;

const DEDUP_WARNING_RE = /duplicate (?:bank operation ID|FITID) .+ deduplicated$/i;

export async function commitRcv(
  pool: pg.Pool,
  scope: TenantScope,
  input: { parsed: RcvParseResult; source: string; recordedBy: string; forcePartial?: boolean },
) {
  const { parsed, source } = input;
  const batch = await ingestObligationsBatchAtomic(pool, scope, {
    source,
    items: parsed.rows.map((row) => ({
      issuerRut: row.issuerRut,
      issuerName: row.issuerName,
      folio: row.folio,
      documentType: row.documentType,
      amountClp: row.amountClp,
      issuedAt: row.issuedAt,
      effectiveAt: row.effectiveAt,
      siiReceivedAt: row.siiReceivedAt,
      source,
      rawHash: row.rawHash,
    })),
  });

  const now = new Date();
  const snapshotStatus: 'complete' | 'partial' =
    input.forcePartial || parsed.warnings.length > 0 ? 'partial' : 'complete';
  await recordSourceSnapshot(pool, scope, {
    source: 'sii_rcv',
    status: snapshotStatus,
    effectiveAt: now,
    validUntil: new Date(now.getTime() + SNAPSHOT_TTL_MS),
    payloadSha256: parsed.payloadSha256,
    recordedBy: input.recordedBy,
  });
  await evaluateAndPersistDuplicates(pool, scope);
  await evaluateAndPersistClaimWindows(pool, scope);

  return {
    snapshotStatus,
    results: batch.results.map((item) => ({
      obligationId: item.obligationId,
      folio: item.folio,
      isDuplicate: item.isDuplicate,
      assessmentResult: item.assessmentResult,
      assessmentId: item.assessmentId,
    })),
  };
}

/**
 * A cessions file is complete evidence only when it says so itself: this company, asked as the
 * debtor, over known dates. Anything else is still recorded, but can never turn an invoice green.
 */
function findRpetcQueryProblem(parsed: RpetcParseResult, entityRut: string | null): string | null {
  if (!parsed.query) return 'RPETC_QUERY_MISSING: the file does not state its company and dates';
  if (parsed.query.role !== 'DEUDOR') {
    return `RPETC_NOT_DEBTOR_QUERY: the file was queried as ${parsed.query.role || 'unknown'}`;
  }
  if (!entityRut || parsed.query.holderRut !== normalizeRut(entityRut)) {
    return 'RPETC_ENTITY_UNVERIFIED: the file RUT does not match the active company';
  }
  return null;
}

export async function commitRpetc(
  pool: pg.Pool,
  scope: TenantScope,
  input: {
    parsed: RpetcParseResult;
    status: SourceCoverageStatus;
    effectiveAt: Date;
    validUntil: Date;
    recordedBy: string;
  },
) {
  const { parsed } = input;
  const entity = await getEntityProfile(pool, scope);
  const problem = findRpetcQueryProblem(parsed, entity?.rut ?? null);
  const warnings = problem ? [...parsed.warnings, problem] : parsed.warnings;
  const status: SourceCoverageStatus =
    input.status === 'complete' && warnings.length > 0 ? 'partial' : input.status;

  const batch = await recordRpetcBatchAtomic(pool, scope, {
    status,
    effectiveAt: input.effectiveAt,
    validUntil: input.validUntil,
    payloadSha256: parsed.payloadSha256,
    recordedBy: input.recordedBy,
    ...(parsed.query && !problem ? rpetcQueryWindow(parsed.query) : {}),
    cessions: parsed.cessions.map((ces) => ({
      issuerRut: ces.issuerRut,
      documentType: ces.documentType,
      folio: ces.folio,
      cessionaireRut: ces.cessionaireRut,
      cessionaireName: ces.cessionaireName,
      effectiveAt: ces.effectiveAt,
    })),
  });

  // Matched cessions were already re-evaluated atomically with the snapshot; keep those
  // results (and supersededDecisionIds) and re-evaluate every other obligation.
  const reevaluated = (batch.reevaluatedMatched ?? []).map((r) => ({
    obligationId: r.obligationId,
    result: r.result as string,
    supersededDecisionIds: r.supersededDecisionIds,
  }));
  const done = new Set(reevaluated.map((r) => r.obligationId));
  for (const obligationId of await listAllEntityObligationIds(pool, scope)) {
    if (done.has(obligationId)) continue;
    const ass = await evaluateAndPersistCession(pool, scope, obligationId);
    reevaluated.push({
      obligationId,
      result: ass.assessment.result,
      supersededDecisionIds: ass.supersededDecisionIds,
    });
  }

  return { batch, status, warnings, reevaluated };
}

export async function commitBankStatement(
  pool: pg.Pool,
  scope: TenantScope,
  input: {
    parsed: BankStatementParseResult;
    status: SourceCoverageStatus;
    effectiveAt: Date;
    validUntil: Date;
    recordedBy: string;
  },
) {
  const { parsed } = input;
  const hasRealWarnings =
    parsed.warnings.some((w) => !DEDUP_WARNING_RE.test(w)) ||
    (parsed.transactions.length === 0 && parsed.warnings.length > 0);
  const rawHashById = new Map(parsed.transactions.map((tx) => [tx.id, tx.rawHash]));

  return ingestBankStatementAndReconcile(pool, scope, {
    transactions: toBankTransactionInputs(parsed.transactions, {
      sourceSnapshotId: 'pending',
      recordedAt: input.effectiveAt,
    }).map((tx) => ({ ...tx, rawHash: rawHashById.get(tx.id) })),
    status: input.status === 'complete' && hasRealWarnings ? 'partial' : input.status,
    validUntil: input.validUntil,
    payloadSha256: parsed.payloadSha256,
    effectiveAt: input.effectiveAt,
    recordedBy: input.recordedBy,
  });
}
