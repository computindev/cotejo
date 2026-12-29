import { createHash } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import {
  accountKey,
  describeNotRead,
  detectBankStatementEntityMismatch,
  detectRcvEntityMismatch,
  normalizeRut,
  rpetcQueryWindow,
  storableText,
  summarizeBankReading,
  toBankTransactionInputs,
  type BankStatementParseResult,
  type EntityRutMismatch,
  type RcvParseResult,
  type RpetcParseResult,
  type SniffedFinancialFile,
} from '@cotejo/adapters';
import {
  chileDayMs,
  computeDayRangeWindow,
  computeRcvMonthWindow,
  formatCoveredPeriodFromWindow,
  isoDay,
  purchasesDeadlineMs,
  RcvReadingSchema,
  resolvePurchasesHold,
  resolveSourceDownloadTime,
  SOURCE_CLOCK_SKEW_MS,
  SOURCE_SNAPSHOT_TTL_MS,
  type DownloadTimestampOrigin,
  type RcvReading,
  type SourceCoverageStatus,
} from '@cotejo/core';
import {
  evaluateAndPersistClaimWindows,
  evaluateAndPersistDuplicates,
  getEntityProfile,
  ingestBankStatementAndReconcile,
  ingestObligationsBatchAtomic,
  listBankAccounts,
  recordRpetcBatchAtomic,
  recordSourceSnapshot,
  type TenantScope,
} from '@cotejo/db';

export const SNAPSHOT_TTL_MS = SOURCE_SNAPSHOT_TTL_MS;
export const RPETC_CLOCK_SKEW_MS = SOURCE_CLOCK_SKEW_MS;
export { resolveSourceDownloadTime };

const DEDUP_WARNING_RE = /duplicate (?:bank operation ID|FITID) .+ deduplicated$/i;
const nonNegInt = z.number().int().nonnegative();

export const RpetcConfirmationSchema = z.object({
  downloadedAt: z
    .string()
    .datetime({ offset: true })
    .refine((s) => Number.isFinite(Date.parse(s)))
    .optional(),
  attestComplete: z.boolean().default(false),
});

export const BankReadingSchema = z
  .object({
    sha256: z.string(),
    outflowCount: nonNegInt,
    outflowTotalClp: nonNegInt,
    inflowCount: nonNegInt,
    inflowTotalClp: nonNegInt,
    notReadCount: nonNegInt,
  })
  .strict();

export const BankConfirmationSchema = RpetcConfirmationSchema.extend({
  periodFrom: z.string().date().optional(),
  periodTo: z.string().date().optional(),
  confirmedReading: BankReadingSchema.optional(),
  notReadAreNotPayments: z.boolean().default(false),
  account: z
    .union([
      z.object({ number: z.string().trim().min(1).max(60), isNew: z.boolean() }),
      z.object({ unnumbered: z.literal(true) }),
    ])
    .optional(),
});

export const PurchasesAnswerSchema = z.object({
  notReadAreNotCreditNotes: z.object({ sha256: z.string(), notReadCount: nonNegInt }).optional(),
});

export class UploadValidationError extends Error {
  readonly code: string;
  readonly status: 400 | 409 | 422;

  constructor(code: string, status: 400 | 409 | 422, message?: string) {
    super(message ?? code);
    this.name = 'UploadValidationError';
    this.code = code;
    this.status = status;
  }
}

export function bankErrorStatus(code: string): 400 | 409 {
  return code === 'BANK_READING_CHANGED' ? 409 : 400;
}

export async function describeBankFile(
  pool: pg.Pool,
  scope: TenantScope,
  file: SniffedFinancialFile,
) {
  if (!file.bank) return null;
  const accountMissing = file.bank.accountKey.split(',').includes('');
  return {
    reading: { sha256: file.payloadSha256, ...summarizeBankReading(file.bank) },
    notRead: file.bank.notRead,
    problems: file.bank.problems,
    accountMissing,
    hasUnnumberedAccount: accountMissing && (await listBankAccounts(pool, scope)).includes(''),
  };
}

function rcvReadingOf(
  purchases: RcvParseResult,
  filename: string | null,
  answered: boolean,
  downloadedAt?: Date,
): RcvReading {
  return RcvReadingSchema.parse({
    documentCount: purchases.rows.length + purchases.notRead.length,
    ...(downloadedAt ? { downloadedAt: downloadedAt.toISOString() } : {}),
    filename: filename ? storableText(filename, 120) : null,
    contentSha256: purchases.contentSha256,
    scope: purchases.scope,
    notReadCount: purchases.notRead.length,
    answered,
    creditNotes: purchases.creditNotes,
  });
}

const holdOf = (reading: RcvReading) =>
  resolvePurchasesHold([{ recordedAt: new Date(), reading }], () => undefined);

function describeMonth({ scope, rows, notRead }: RcvParseResult): string | null {
  const whole =
    'Para que una factura pase a verde, descarga del SII el Registro de ese mes con todos los tipos de documento.';
  if (!scope) {
    return 'El nombre de este archivo no dice de qué mes es. Se carga, pero no cuenta como las compras de ningún mes. Sube el CSV con su nombre original del SII (RCV_COMPRA_REGISTRO_…).';
  }
  if (scope.section !== 'REGISTRO') {
    return `Este archivo no es de la sección Registro y no cuenta como las compras del mes. ${whole}`;
  }
  if (scope.documentType) {
    return `Este archivo trae solo documentos tipo ${scope.documentType} y no cuenta como las compras del mes. ${whole}`;
  }
  return rows.length + notRead.length === 0
    ? `Este archivo dice que no hubo compras en ${scope.month.slice(4)}-${scope.month.slice(0, 4)}. Cárgalo solo si el SII tampoco muestra documentos en ese mes.`
    : null;
}

export function describePurchasesFile(file: SniffedFinancialFile) {
  const { purchases, filename, reasonCode, payloadSha256: sha256 } = file;
  if (!purchases || reasonCode) return null;
  return {
    reading: { sha256, notReadCount: purchases.notRead.length },
    notRead: purchases.notRead,
    documentType: purchases.scope?.documentType ?? null,
    monthNote: describeMonth(purchases),
    canAnswer: purchases.creditNotes.length === 0,
    hold: holdOf(rcvReadingOf(purchases, filename, false)),
  };
}

function untilOf(reading: RcvReading): Date | null {
  const deadlineMs = purchasesDeadlineMs(reading);
  return deadlineMs === null || deadlineMs === Infinity ? null : new Date(deadlineMs);
}

function refuseNotEmpty(err: unknown): null {
  if (err instanceof Error && err.message === 'PURCHASES_MONTH_NOT_EMPTY') return null;
  throw err;
}

/** Records a human declaration that the SII shows zero purchases in a month; returns null if Cotejo already knows documents in that month. */
export async function recordMonthWithoutPurchases(
  pool: pg.Pool,
  scope: TenantScope,
  { month, recordedBy }: { month: string; recordedBy: string },
): Promise<{ validUntil: Date | null } | null> {
  const now = new Date();
  const contentSha256 = createHash('sha256').update(`sin compras ${month}`).digest('hex');
  const rcvReading: RcvReading = {
    filename: null,
    contentSha256,
    scope: { section: 'REGISTRO', month, documentType: null },
    notReadCount: 0,
    answered: false,
    creditNotes: [],
    documentCount: 0,
    downloadedAt: now.toISOString(),
  };
  const saved = await recordSourceSnapshot(pool, scope, {
    source: 'sii_rcv',
    status: 'complete',
    effectiveAt: now,
    validUntil: new Date(now.getTime() + SNAPSHOT_TTL_MS),
    payloadSha256: contentSha256,
    recordedBy,
    rcvReading,
  }).catch(refuseNotEmpty);
  return saved ? { validUntil: untilOf(rcvReading) } : null;
}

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
    sha256?: string;
    downloadedAt?: string | undefined;
    notReadAreNotCreditNotes?: { sha256: string; notReadCount: number } | undefined;
    forcePartial?: boolean;
    effectiveAt?: Date;
    validUntil?: Date;
    attestFreshDownload?: boolean;
    downloadTimestampOrigin?: DownloadTimestampOrigin;
  },
) {
  const { parsed, source, notReadAreNotCreditNotes: answer } = input;
  if (input.filename) {
    const entity = await getEntityProfile(pool, scope);
    const mismatch = detectRcvEntityMismatch({
      filename: input.filename,
      expectedEntityRut: entity?.rut ?? null,
    });
    if (mismatch) throw new WrongEntityUploadError(mismatch);
  }
  if (answer) {
    const expectedSha = input.sha256 ?? parsed.payloadSha256;
    if (answer.sha256 !== expectedSha || answer.notReadCount !== parsed.notRead.length) {
      throw new UploadValidationError('RCV_READING_CHANGED', 409);
    }
    if (parsed.creditNotes.length > 0) {
      throw new UploadValidationError('RCV_CREDIT_NOTE_UNREAD', 422);
    }
  }
  const now = new Date();
  let effectiveAt = input.effectiveAt ?? now;
  if (!input.effectiveAt && input.downloadedAt) {
    const resolved = resolveRpetcDownloadTime(input.downloadedAt, now);
    if (!resolved.ok) {
      throw new UploadValidationError(
        resolved.error.replace(/^RPETC_/, 'RCV_'),
        400,
      );
    }
    effectiveAt = resolved.downloadedAt;
  }
  const maxValidUntil = new Date(effectiveAt.getTime() + SNAPSHOT_TTL_MS);
  const requestedValidUntil =
    input.validUntil && input.validUntil.getTime() < maxValidUntil.getTime()
      ? input.validUntil
      : maxValidUntil;
  const hasPurchasesReadingContract = input.downloadedAt !== undefined || answer !== undefined;
  const rcvReading = hasPurchasesReadingContract
    ? rcvReadingOf(
        parsed,
        input.filename ?? null,
        answer !== undefined,
        input.downloadedAt ? effectiveAt : undefined,
      )
    : null;
  const answeredNotReadWarnings = answer
    ? new Set(parsed.notRead.map(describeNotRead))
    : new Set<string>();
  const remainingWarnings = parsed.warnings.filter((w) => !answeredNotReadWarnings.has(w));
  const requestedStatus: 'complete' | 'partial' =
    input.forcePartial || (parsed.notRead.length > 0 && !answer) || remainingWarnings.length > 0
      ? 'partial'
      : 'complete';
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
      rcvReading,
    },
  }).catch(refuseNotEmpty);
  if (!batch) {
    throw new UploadValidationError('RCV_MONTH_HAS_PURCHASES', 422);
  }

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
  const finalRcvReading =
    rcvReading && rcvReading.downloadedAt
      ? { ...rcvReading, downloadedAt: finalEffectiveAt.toISOString() }
      : rcvReading;

  return {
    snapshotId: batch.rcvSnapshotId,
    snapshotStatus,
    effectiveAt: finalEffectiveAt,
    validUntil: finalValidUntil,
    purchasesValidUntil: finalRcvReading ? untilOf(finalRcvReading) : null,
    purchasesHold: finalRcvReading ? holdOf(finalRcvReading) : null,
    recordedAt: batch.recordedAt,
    coveredPeriod: monthWindow
      ? formatCoveredPeriodFromWindow('sii_rcv', {
          effectiveAt: finalEffectiveAt,
          ...monthWindow,
        })
      : null,
    downloadTimestampOrigin:
      input.downloadTimestampOrigin ??
      (input.effectiveAt || input.downloadedAt ? 'attested_download' : 'server_received_fallback'),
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
    payloadSha256?: string;
    status: SourceCoverageStatus;
    effectiveAt: Date;
    validUntil: Date;
    recordedBy: string;
    attestFreshDownload?: boolean;
    downloadTimestampOrigin?: DownloadTimestampOrigin;
    periodFrom?: string | undefined;
    periodTo?: string | undefined;
    confirmedReading?: z.infer<typeof BankReadingSchema> | undefined;
    notReadAreNotPayments?: boolean | undefined;
    account?: z.infer<typeof BankConfirmationSchema>['account'] | undefined;
  },
) {
  const { parsed, confirmedReading } = input;
  const entity = await getEntityProfile(pool, scope);
  const mismatch = detectBankStatementEntityMismatch({
    contentText: input.rawContent,
    filename: input.filename,
    expectedEntityRut: entity?.rut ?? null,
  });
  if (mismatch) {
    throw new WrongEntityUploadError(mismatch);
  }

  if (confirmedReading) {
    const actual = {
      sha256: input.payloadSha256 ?? parsed.payloadSha256,
      ...summarizeBankReading(parsed),
    };
    const same =
      confirmedReading.sha256 === actual.sha256 &&
      confirmedReading.outflowCount === actual.outflowCount &&
      confirmedReading.outflowTotalClp === actual.outflowTotalClp &&
      confirmedReading.inflowCount === actual.inflowCount &&
      confirmedReading.inflowTotalClp === actual.inflowTotalClp &&
      confirmedReading.notReadCount === actual.notReadCount;
    if (!same) {
      throw new UploadValidationError('BANK_READING_CHANGED', 409);
    }
  }

  const hasBankConfirmation =
    input.periodFrom !== undefined ||
    input.periodTo !== undefined ||
    input.confirmedReading !== undefined ||
    input.account !== undefined;
  const ownPeriod = parsed.period;
  const from = input.periodFrom ?? ownPeriod?.from;
  const to = input.periodTo ?? ownPeriod?.to;
  if (from && to && from > to) {
    throw new UploadValidationError('BANK_PERIOD_INVALID', 400);
  }
  if (input.periodTo && input.periodTo > isoDay(chileDayMs(input.effectiveAt))) {
    throw new UploadValidationError('BANK_PERIOD_AFTER_DOWNLOAD', 400);
  }

  let resolvedAccountKeys: Array<string | null>;
  if (input.account) {
    if ('unnumbered' in input.account) {
      resolvedAccountKeys = [''];
    } else {
      const key = accountKey(input.account.number);
      if (key === undefined) {
        throw new UploadValidationError('BANK_ACCOUNT_INVALID', 400);
      }
      const isNew = input.account.isNew;
      const isKnown = (await listBankAccounts(pool, scope)).includes(key);
      if (isNew === isKnown) {
        throw new UploadValidationError(
          isNew ? 'BANK_ACCOUNT_KNOWN' : 'BANK_ACCOUNT_UNKNOWN',
          400,
        );
      }
      resolvedAccountKeys = [key];
    }
  } else {
    resolvedAccountKeys = parsed.accountKey
      ? Array.from(new Set(parsed.accountKey.split(',').map((part) => part.trim() || null)))
      : [null];
  }

  const hasUnreadRows = parsed.notRead.some((r) => r.needsAnswer) && !input.notReadAreNotPayments;
  const answeredNotReadWarnings = input.notReadAreNotPayments
    ? new Set(parsed.notRead.filter((r) => r.needsAnswer).map(describeNotRead))
    : new Set<string>();
  const remainingWarnings = parsed.warnings.filter(
    (w) => !DEDUP_WARNING_RE.test(w) && !answeredNotReadWarnings.has(w),
  );
  const hasRealWarnings =
    hasUnreadRows ||
    parsed.problems.length > 0 ||
    remainingWarnings.length > 0 ||
    (parsed.transactions.length === 0 && remainingWarnings.length > 0);
  const rawHashById = new Map(parsed.transactions.map((tx) => [tx.id, tx.rawHash]));
  const accountKeyById = new Map(parsed.transactions.map((tx) => [tx.id, tx.accountKey ?? null]));
  const rutsById = new Map(parsed.transactions.map((tx) => [tx.id, tx.ruts]));
  const foliosById = new Map(parsed.transactions.map((tx) => [tx.id, tx.folios]));
  const invoiceFoliosById = new Map(parsed.transactions.map((tx) => [tx.id, tx.invoiceFolios]));
  const periodWindow = from && to ? computeDayRangeWindow(from, to) : null;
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
      accountKey:
        resolvedAccountKeys.length === 1
          ? (resolvedAccountKeys[0] ?? null)
          : (accountKeyById.get(tx.id) ?? null),
      ...(rutsById.get(tx.id) ? { ruts: rutsById.get(tx.id) } : {}),
      ...(foliosById.get(tx.id) ? { folios: foliosById.get(tx.id) } : {}),
      ...(invoiceFoliosById.get(tx.id) ? { invoiceFolios: invoiceFoliosById.get(tx.id) } : {}),
    })),
    status: input.status === 'complete' && hasRealWarnings ? 'partial' : input.status,
    validUntil: cappedValidUntil,
    payloadSha256: parsed.payloadSha256,
    effectiveAt: input.effectiveAt,
    windowStart:
      hasBankConfirmation && periodWindow
        ? periodWindow.windowStart
        : hasBankConfirmation && from
          ? new Date(`${from}T00:00:00.000Z`)
          : null,
    windowEnd:
      hasBankConfirmation && periodWindow
        ? periodWindow.windowEnd
        : hasBankConfirmation && to
          ? new Date(Date.parse(`${to}T00:00:00.000Z`) + 86_400_000)
          : null,
    accountKey: resolvedAccountKeys.length === 1 ? (resolvedAccountKeys[0] ?? null) : null,
    accountKeys: resolvedAccountKeys,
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
