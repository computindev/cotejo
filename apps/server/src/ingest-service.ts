import type pg from 'pg';
import {
  detectBankStatementEntityMismatch,
  detectRcvEntityMismatch,
  normalizeRut,
  rpetcQueryWindow,
  toBankTransactionInputs,
  type BankStatementParseResult,
  type EntityRutMismatch,
  type RcvParseResult,
  type RpetcParseResult,
} from '@cotejo/adapters';
import type { SourceCoverageStatus } from '@cotejo/core';
import {
  evaluateAndPersistClaimWindows,
  evaluateAndPersistDuplicates,
  getEntityProfile,
  ingestBankStatementAndReconcile,
  ingestObligationsBatchAtomic,
  recordRpetcBatchAtomic,
  type TenantScope,
} from '@cotejo/db';

export const SNAPSHOT_TTL_MS = 24 * 60 * 60 * 1000;
export const RPETC_CLOCK_SKEW_MS = 5 * 60 * 1000;

const DEDUP_WARNING_RE = /duplicate (?:bank operation ID|FITID) .+ deduplicated$/i;

export class WrongEntityUploadError extends Error {
  readonly expectedRut: string;
  readonly detectedRut: string;

  constructor(mismatch: EntityRutMismatch) {
    super(`UPLOAD_WRONG_ENTITY: expected ${mismatch.expectedRut}, got ${mismatch.detectedRut}`);
    this.name = 'WrongEntityUploadError';
    this.expectedRut = mismatch.expectedRut;
    this.detectedRut = mismatch.detectedRut;
  }
}

export function resolveRpetcDownloadTime(
  rawDownloadedAt: string | undefined,
  now: Date,
):
  | { ok: true; downloadedAt: Date }
  | { ok: false; error: 'RPETC_DOWNLOAD_TIME_REQUIRED' | 'RPETC_DOWNLOAD_TIME_IN_FUTURE' } {
  if (!rawDownloadedAt) {
    return { ok: false, error: 'RPETC_DOWNLOAD_TIME_REQUIRED' };
  }
  const dt = new Date(rawDownloadedAt);
  if (Number.isNaN(dt.getTime())) {
    return { ok: false, error: 'RPETC_DOWNLOAD_TIME_REQUIRED' };
  }
  if (dt.getTime() > now.getTime() + RPETC_CLOCK_SKEW_MS) {
    return { ok: false, error: 'RPETC_DOWNLOAD_TIME_IN_FUTURE' };
  }
  // Tolerated skew must not extend the 24h validity.
  return { ok: true, downloadedAt: dt > now ? now : dt };
}

export async function commitRcv(
  pool: pg.Pool,
  scope: TenantScope,
  input: {
    parsed: RcvParseResult;
    source: string;
    recordedBy: string;
    filename?: string;
    forcePartial?: boolean;
  },
) {
  const { parsed, source } = input;
  if (input.filename) {
    const entity = await getEntityProfile(pool, scope);
    const mismatch = detectRcvEntityMismatch({
      filename: input.filename,
      expectedEntityRut: entity?.rut ?? null,
    });
    if (mismatch) throw new WrongEntityUploadError(mismatch);
  }
  const now = new Date();
  const snapshotStatus: 'complete' | 'partial' =
    input.forcePartial || parsed.warnings.length > 0 ? 'partial' : 'complete';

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
    rcvSnapshot: {
      status: snapshotStatus,
      effectiveAt: now,
      validUntil: new Date(now.getTime() + SNAPSHOT_TTL_MS),
      payloadSha256: parsed.payloadSha256,
      recordedBy: input.recordedBy,
    },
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
  if (parsed.query.partialFilters && parsed.query.partialFilters.length > 0) {
    return `RPETC_PARTIAL_FILTER: the file was queried with extra filters (${parsed.query.partialFilters.join(', ')})`;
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
    attestFreshDownload?: boolean;
  },
) {
  const { parsed } = input;
  const entity = await getEntityProfile(pool, scope);
  const problem = findRpetcQueryProblem(parsed, entity?.rut ?? null);
  const problemCode = problem?.split(':')[0] ?? '';
  const warnings =
    problem && (!problemCode || !parsed.warnings.some((w) => w.startsWith(problemCode)))
      ? [...parsed.warnings, problem]
      : [...parsed.warnings];
  const requestedStatus: SourceCoverageStatus =
    input.status === 'complete' && warnings.length > 0 ? 'partial' : input.status;

  const batch = await recordRpetcBatchAtomic(pool, scope, {
    status: requestedStatus,
    effectiveAt: input.effectiveAt,
    validUntil: input.validUntil,
    payloadSha256: parsed.payloadSha256,
    recordedBy: input.recordedBy,
    attestFreshDownload: input.attestFreshDownload ?? false,
    ...(parsed.query && !problem ? rpetcQueryWindow(parsed.query) : {}),
    cessions: parsed.cessions.map((ces) => ({
      issuerRut: ces.issuerRut,
      documentType: ces.documentType,
      folio: ces.folio,
      cessionaireRut: ces.cessionaireRut,
      cessionaireName: ces.cessionaireName,
      effectiveAt: ces.effectiveAt,
    })),
    // Store snapshot + cessions + re-evaluate EVERY entity obligation in ONE serialized tx
    // so no previously green invoice stays exportable while new evidence is applied.
    reevaluateAll: true,
  });

  if (batch.reimportedFromEffectiveAt) {
    warnings.push(
      `RPETC_REIMPORTED_PAYLOAD: identical bytes were previously recorded for download ${batch.reimportedFromEffectiveAt.toISOString()}; re-importing an old file cannot renew coverage`,
    );
  }
  const status = batch.effectiveStatus;

  const reevaluated = (batch.reevaluatedAll ?? batch.reevaluatedMatched ?? []).map((r) => ({
    obligationId: r.obligationId,
    result: r.result as string,
    supersededDecisionIds: r.supersededDecisionIds,
  }));

  return { batch, status, warnings, reevaluated };
}

export async function commitBankStatement(
  pool: pg.Pool,
  scope: TenantScope,
  input: {
    parsed: BankStatementParseResult;
    rawContent?: string;
    filename?: string;
    status: SourceCoverageStatus;
    effectiveAt: Date;
    validUntil: Date;
    recordedBy: string;
  },
) {
  const { parsed } = input;
  const entity = await getEntityProfile(pool, scope);
  const mismatch = detectBankStatementEntityMismatch({
    contentText: input.rawContent,
    filename: input.filename,
    expectedEntityRut: entity?.rut ?? null,
  });
  if (mismatch) {
    throw new WrongEntityUploadError(mismatch);
  }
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
