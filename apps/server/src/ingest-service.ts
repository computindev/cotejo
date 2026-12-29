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
import {
  computeDayRangeWindow,
  computeRcvMonthWindow,
  formatCoveredPeriodFromWindow,
  resolveSourceDownloadTime,
  SOURCE_CLOCK_SKEW_MS,
  SOURCE_SNAPSHOT_TTL_MS,
  type DownloadTimestampOrigin,
  type SourceCoverageStatus,
} from '@cotejo/core';
import {
  evaluateAndPersistClaimWindows,
  evaluateAndPersistDuplicates,
  getEntityProfile,
  ingestBankStatementAndReconcile,
  ingestObligationsBatchAtomic,
  recordRpetcBatchAtomic,
  type TenantScope,
} from '@cotejo/db';

export const SNAPSHOT_TTL_MS = SOURCE_SNAPSHOT_TTL_MS;
export const RPETC_CLOCK_SKEW_MS = SOURCE_CLOCK_SKEW_MS;
export { resolveSourceDownloadTime };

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
  const resolved = resolveSourceDownloadTime('sii_rpetc', rawDownloadedAt, now);
  if (!resolved.ok) {
    return {
      ok: false,
      error: resolved.error as 'RPETC_DOWNLOAD_TIME_REQUIRED' | 'RPETC_DOWNLOAD_TIME_IN_FUTURE',
    };
  }
  return { ok: true, downloadedAt: resolved.effectiveAt };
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
    effectiveAt?: Date;
    validUntil?: Date;
    attestFreshDownload?: boolean;
    downloadTimestampOrigin?: DownloadTimestampOrigin;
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
  const effectiveAt = input.effectiveAt ?? now;
  const maxValidUntil = new Date(effectiveAt.getTime() + SNAPSHOT_TTL_MS);
  const requestedValidUntil =
    input.validUntil && input.validUntil.getTime() < maxValidUntil.getTime()
      ? input.validUntil
      : maxValidUntil;
  const requestedStatus: 'complete' | 'partial' =
    input.forcePartial || parsed.warnings.length > 0 ? 'partial' : 'complete';
  const monthWindow =
    parsed.scope?.section === 'REGISTRO' && parsed.scope.documentType === null
      ? computeRcvMonthWindow(parsed.scope.month)
      : null;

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
      status: requestedStatus,
      effectiveAt,
      validUntil: requestedValidUntil,
      payloadSha256: parsed.payloadSha256,
      ...(monthWindow ?? {}),
      recordedBy: input.recordedBy,
      attestFreshDownload: input.attestFreshDownload ?? false,
    },
  });

  await evaluateAndPersistDuplicates(pool, scope);
  await evaluateAndPersistClaimWindows(pool, scope);

  const warnings = [...parsed.warnings];
  if (batch.rcvReimportedFromEffectiveAt) {
    warnings.push(
      `RCV_REIMPORTED_PAYLOAD: identical bytes were previously recorded for download ${batch.rcvReimportedFromEffectiveAt.toISOString()}; re-importing an expired file cannot renew coverage`,
    );
  }
  const finalEffectiveAt = batch.rcvEffectiveAt ?? effectiveAt;
  const finalValidUntil = batch.rcvValidUntil ?? requestedValidUntil;
  const snapshotStatus = batch.rcvEffectiveStatus ?? requestedStatus;

  return {
    snapshotId: batch.rcvSnapshotId,
    snapshotStatus,
    effectiveAt: finalEffectiveAt,
    validUntil: finalValidUntil,
    recordedAt: batch.recordedAt,
    coveredPeriod: monthWindow
      ? formatCoveredPeriodFromWindow('sii_rcv', {
          effectiveAt: finalEffectiveAt,
          ...monthWindow,
        })
      : null,
    downloadTimestampOrigin:
      input.downloadTimestampOrigin ??
      (input.effectiveAt ? 'attested_download' : 'server_received_fallback'),
    warnings,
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

  const window = parsed.query && !problem ? rpetcQueryWindow(parsed.query) : null;
  const batch = await recordRpetcBatchAtomic(pool, scope, {
    status: requestedStatus,
    effectiveAt: input.effectiveAt,
    validUntil: input.validUntil,
    payloadSha256: parsed.payloadSha256,
    recordedBy: input.recordedBy,
    attestFreshDownload: input.attestFreshDownload ?? false,
    ...(window ?? {}),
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

  return {
    batch,
    status,
    effectiveAt: batch.effectiveAt,
    validUntil: batch.effectiveValidUntil,
    coveredPeriod: window
      ? formatCoveredPeriodFromWindow('sii_rpetc', {
          effectiveAt: batch.effectiveAt,
          ...window,
        })
      : null,
    downloadTimestampOrigin: 'attested_download' as DownloadTimestampOrigin,
    warnings,
    reevaluated,
  };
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
    attestFreshDownload?: boolean;
    downloadTimestampOrigin?: DownloadTimestampOrigin;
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
  const accountKeyById = new Map(parsed.transactions.map((tx) => [tx.id, tx.accountKey ?? null]));
  const accountKeys = parsed.accountKey
    ? Array.from(new Set(parsed.accountKey.split(',').map((part) => part.trim() || null)))
    : [null];
  const periodWindow = parsed.period
    ? computeDayRangeWindow(parsed.period.from, parsed.period.to)
    : null;
  const maxValidUntil = new Date(input.effectiveAt.getTime() + SNAPSHOT_TTL_MS);
  const cappedValidUntil =
    input.validUntil.getTime() < maxValidUntil.getTime() ? input.validUntil : maxValidUntil;

  const reconciled = await ingestBankStatementAndReconcile(pool, scope, {
    transactions: toBankTransactionInputs(parsed.transactions, {
      sourceSnapshotId: 'pending',
      recordedAt: input.effectiveAt,
    }).map((tx) => ({
      ...tx,
      rawHash: rawHashById.get(tx.id),
      accountKey: accountKeyById.get(tx.id) ?? null,
    })),
    status: input.status === 'complete' && hasRealWarnings ? 'partial' : input.status,
    validUntil: cappedValidUntil,
    payloadSha256: parsed.payloadSha256,
    effectiveAt: input.effectiveAt,
    ...(periodWindow ?? {}),
    accountKey: accountKeys.length === 1 ? (accountKeys[0] ?? null) : null,
    accountKeys,
    attestFreshDownload: input.attestFreshDownload ?? false,
    recordedBy: input.recordedBy,
  });

  const warnings = [...parsed.warnings];
  if (reconciled.reimportedFromEffectiveAt) {
    warnings.push(
      `BANK_REIMPORTED_PAYLOAD: identical bytes were previously recorded for download ${reconciled.reimportedFromEffectiveAt.toISOString()}; re-importing an expired file cannot renew coverage`,
    );
  }

  return {
    ...reconciled,
    warnings,
    coveredPeriod: periodWindow
      ? formatCoveredPeriodFromWindow('bank_feed', {
          effectiveAt: reconciled.effectiveAt,
          ...periodWindow,
        })
      : null,
    downloadTimestampOrigin:
      input.downloadTimestampOrigin ?? ('server_received_fallback' as DownloadTimestampOrigin),
  };
}
