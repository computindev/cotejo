import type pg from 'pg';
import { z } from 'zod';
import {
  describeNotRead,
  parseBankStatementCsv,
  parseBankStatementOfx,
  parseSiiRcvCsv,
  parseSiiRpetcCsv,
  parseSiiRpetcXml,
  SNIFFER_LIMITS,
  sniffFinancialFile,
  type SniffedFinancialFile,
} from '@cotejo/adapters';
import {
  chileMonth,
  diffReadiness,
  evaluatePaymentReadiness,
  toReadinessSummaryItem,
  type BankPaymentSummary,
} from '@cotejo/core';
import {
  evaluateLoadedReadiness,
  getEntityProfile,
  listPendingBankOutflows,
  loadReadinessFactsInTx,
  planLoadedRpetcPeriods,
  resolveLoadedBankCoverage,
  resolveLoadedCoverage,
  withTenantTx,
  type LoadedReadinessFacts,
  type TenantScope,
} from '@cotejo/db';
import {
  DOCUMENT_CONTRIBUTION_ROLES,
  FINANCIAL_MUTATION_ROLES,
  parseJsonBody,
  requireRoles,
  type CotejoHono,
} from './http.js';
import {
  BankConfirmationSchema,
  PurchasesAnswerSchema,
  UploadValidationError,
  commitBankStatement,
  commitRcv,
  commitRpetc,
  describeBankFile,
  describePurchasesFile,
  recordMonthWithoutPurchases,
  resolveSourceDownloadTime,
  SNAPSHOT_TTL_MS,
  WrongEntityUploadError,
} from './ingest-service.js';

const UploadPreviewBodySchema = z.object({
  filename: z.string().trim().min(1).max(255),
  contentBase64: z.string().min(1),
});

const UploadCommitBodySchema = UploadPreviewBodySchema.merge(BankConfirmationSchema)
  .merge(PurchasesAnswerSchema)
  .extend({
    expectedSha256: z.string().regex(/^[0-9a-f]{64}$/),
    expectedKind: z.enum(['sii_rcv_csv', 'sii_rpetc_csv', 'sii_rpetc_xml', 'bank_csv', 'bank_ofx']),
    expectedTenantId: z.string().uuid(),
    expectedLegalEntityId: z.string().uuid(),
    /** Optional explicit override for fresh-download attestation on identical byte re-imports. */
    attestFreshDownload: z.boolean().optional(),
  });

const EmptyMonthBodySchema = z
  .object({
    expectedTenantId: z.string().uuid(),
    expectedLegalEntityId: z.string().uuid(),
    month: z
      .string()
      .regex(/^20\d{2}(0[1-9]|1[0-2])$/)
      .refine((m) => m <= chileMonth(new Date()), 'Future month cannot be declared empty'),
  })
  .strict();

function isRpetc(kind: SniffedFinancialFile['kind']): boolean {
  return kind === 'sii_rpetc_csv' || kind === 'sii_rpetc_xml';
}

function canCommit(file: SniffedFinancialFile): boolean {
  return (
    file.kind !== 'unsupported' &&
    file.kind !== 'unknown' &&
    file.reasonCode === null &&
    file.crossRutMismatch === null
  );
}

function loadFacts(pool: pg.Pool, scope: TenantScope): Promise<LoadedReadinessFacts> {
  return withTenantTx(pool, scope, (client) => loadReadinessFactsInTx(client, scope), {
    isolationLevel: 'REPEATABLE READ',
    readOnly: true,
  });
}

/** Both sides use the same instant, so a TTL lapse is never blamed on the uploaded file. */
function summarizeAt(loaded: LoadedReadinessFacts, evaluatedAt: Date) {
  return loaded.items.map((item) =>
    toReadinessSummaryItem(evaluatePaymentReadiness(item.facts, evaluatedAt), item),
  );
}

export function registerUploadRoutes(app: CotejoHono, { pool }: { pool: pg.Pool }): void {
  app.post('/api/uploads/preview', requireRoles(DOCUMENT_CONTRIBUTION_ROLES), async (c) => {
    const { scope } = c.get('session');
    const rawJson = await parseJsonBody(c);
    if (!rawJson.ok) return c.json({ error: 'INVALID_JSON' }, 400);
    const body = UploadPreviewBodySchema.safeParse(rawJson.data);
    if (!body.success) return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);

    const entity = await getEntityProfile(pool, scope);
    const sniffed = sniffFinancialFile({
      ...body.data,
      ...(entity?.rut ? { expectedEntityRut: entity.rut } : {}),
    });
    const [bank, purchases] = [
      await describeBankFile(pool, scope, sniffed),
      describePurchasesFile(sniffed),
    ];
    const {
      decodedText: _text,
      parsedPayloadSha256: _sha,
      bank: _rawBank,
      purchases: _rawPurchases,
      ...file
    } = sniffed;
    return c.json({
      tenantId: scope.tenantId,
      legalEntityId: scope.legalEntityId,
      entity,
      bank,
      purchases,
      file,
      canCommit: canCommit(sniffed),
      requiresAttestation: isRpetc(file.kind),
    });
  });

  app.post('/api/uploads/commit', requireRoles(DOCUMENT_CONTRIBUTION_ROLES), async (c) => {
    const { scope, actorId } = c.get('session');
    const rawJson = await parseJsonBody(c);
    if (!rawJson.ok) return c.json({ error: 'INVALID_JSON' }, 400);
    const body = UploadCommitBodySchema.safeParse(rawJson.data);
    if (!body.success) return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);

    // The active company must match the one previewed (prevents cross-tab company switch writes).
    if (
      body.data.expectedTenantId !== scope.tenantId ||
      body.data.expectedLegalEntityId !== scope.legalEntityId
    ) {
      return c.json({ error: 'UPLOAD_ENTITY_MISMATCH' }, 409);
    }

    const entity = await getEntityProfile(pool, scope);
    const file = sniffFinancialFile({
      filename: body.data.filename,
      contentBase64: body.data.contentBase64,
      ...(entity?.rut ? { expectedEntityRut: entity.rut } : {}),
    });
    if (file.payloadSha256 !== body.data.expectedSha256 || file.kind !== body.data.expectedKind) {
      return c.json({ error: 'UPLOAD_PREVIEW_MISMATCH' }, 409);
    }
    if (file.crossRutMismatch) {
      return c.json({ error: 'UPLOAD_WRONG_ENTITY', ...file.crossRutMismatch }, 422);
    }
    if (!canCommit(file) || file.decodedText === null) {
      return c.json(
        { error: 'UPLOAD_NOT_SUPPORTED', reasonCode: file.reasonCode, guidance: file.guidance },
        422,
      );
    }

    const now = new Date();
    const source =
      file.kind === 'sii_rcv_csv'
        ? 'sii_rcv'
        : isRpetc(file.kind)
          ? 'sii_rpetc'
          : 'bank_feed';
    const resolvedTime = resolveSourceDownloadTime(source, body.data.downloadedAt, now);
    if (!resolvedTime.ok) return c.json({ error: resolvedTime.error }, 400);

    const before = await loadFacts(pool, scope);
    const text = file.decodedText;
    const common = {
      effectiveAt: resolvedTime.effectiveAt,
      validUntil: new Date(resolvedTime.effectiveAt.getTime() + SNAPSHOT_TTL_MS),
      recordedBy: actorId,
      downloadTimestampOrigin: resolvedTime.origin,
    };
    let status: string;
    let finalEffectiveAt: Date = common.effectiveAt;
    let finalValidUntil: Date | null = common.validUntil;
    let coveredPeriod: { from: string; to: string } | null = file.coveredPeriod;
    let commitWarnings: string[] = [];
    let unmatchedTransactions: BankPaymentSummary[] = [];
    try {
      if (file.kind === 'sii_rcv_csv') {
        const parsedRcv = file.purchases ?? parseSiiRcvCsv(text, { filename: body.data.filename });
        const answeredRcvNotRead = body.data.notReadAreNotCreditNotes
          ? new Set(parsedRcv.notRead.map(describeNotRead))
          : new Set<string>();
        const rcvForcePartial =
          file.crossRutMismatch !== null ||
          file.reasonCode !== null ||
          file.warnings.some((w) => !answeredRcvNotRead.has(w));
        const committed = await commitRcv(pool, scope, {
          parsed: parsedRcv,
          source: 'sii_rcv_csv',
          recordedBy: actorId,
          filename: body.data.filename,
          sha256: file.payloadSha256,
          downloadedAt: body.data.downloadedAt,
          notReadAreNotCreditNotes: body.data.notReadAreNotCreditNotes,
          forcePartial: rcvForcePartial,
          effectiveAt: common.effectiveAt,
          validUntil: common.validUntil,
          attestFreshDownload: body.data.attestFreshDownload ?? false,
          downloadTimestampOrigin: common.downloadTimestampOrigin,
        });
        status = committed.snapshotStatus;
        finalEffectiveAt = committed.effectiveAt;
        finalValidUntil = committed.validUntil;
        coveredPeriod = committed.coveredPeriod;
        commitWarnings = committed.warnings;
      } else if (isRpetc(file.kind)) {
        const committed = await commitRpetc(pool, scope, {
          ...common,
          parsed: file.kind === 'sii_rpetc_xml' ? parseSiiRpetcXml(text) : parseSiiRpetcCsv(text),
          status: body.data.attestComplete && !file.willDowngradeToPartial ? 'complete' : 'partial',
          attestFreshDownload: body.data.attestFreshDownload ?? body.data.attestComplete,
        });
        status = committed.status;
        finalEffectiveAt = committed.effectiveAt;
        finalValidUntil = committed.validUntil;
        coveredPeriod = committed.coveredPeriod;
        commitWarnings = committed.warnings;
      } else {
        const parsedBank =
          file.bank ??
          (file.kind === 'bank_ofx'
            ? parseBankStatementOfx(text)
            : parseBankStatementCsv(
                text,
                file.bankProfileId ? { profileId: file.bankProfileId } : {},
              ));
        const answeredBankNotRead = body.data.notReadAreNotPayments
          ? new Set(parsedBank.notRead.filter((r) => r.needsAnswer).map(describeNotRead))
          : new Set<string>();
        const bankForcePartial =
          file.crossRutMismatch !== null ||
          file.reasonCode !== null ||
          parsedBank.problems.length > 0 ||
          file.warnings.some((w) => !answeredBankNotRead.has(w));
        const committed = await commitBankStatement(pool, scope, {
          ...common,
          rawContent: text,
          filename: body.data.filename,
          payloadSha256: file.payloadSha256,
          parsed: parsedBank,
          status: bankForcePartial ? 'partial' : 'complete',
          attestFreshDownload: body.data.attestFreshDownload ?? false,
          periodFrom: body.data.periodFrom,
          periodTo: body.data.periodTo,
          confirmedReading: body.data.confirmedReading,
          notReadAreNotPayments: body.data.notReadAreNotPayments,
          account: body.data.account,
        });
        status = committed.status;
        finalEffectiveAt = committed.effectiveAt;
        finalValidUntil = committed.validUntil;
        coveredPeriod = committed.coveredPeriod;
        commitWarnings = committed.warnings;
        unmatchedTransactions = committed.unmatchedTransactions
          .filter((tx) => tx.direction === 'outflow')
          .map((tx) => ({
            id: tx.id,
            postedAt: tx.postedAt,
            amountClp: tx.amountClp,
            description: tx.description,
          }));
      }
    } catch (err) {
      if (err instanceof WrongEntityUploadError) {
        return c.json(
          {
            error: 'UPLOAD_WRONG_ENTITY',
            expectedRut: err.expectedRut,
            detectedRut: err.detectedRut,
          },
          422,
        );
      }
      if (err instanceof UploadValidationError) {
        return c.json({ error: err.code }, err.status);
      }
      throw err;
    }

    const after = await loadFacts(pool, scope);
    return c.json({
      kind: file.kind,
      status,
      recordCount: file.recordCount,
      effectiveAt: finalEffectiveAt,
      validUntil: finalValidUntil,
      coveredPeriod,
      downloadTimestampOrigin: resolvedTime.origin,
      warnings: Array.from(new Set([...file.warnings, ...commitWarnings])),
      unmatchedTransactions,
      delta: diffReadiness(
        summarizeAt(before, after.evaluatedAt),
        summarizeAt(after, after.evaluatedAt),
      ),
    });
  });

  app.post('/api/purchases-months/none', requireRoles(FINANCIAL_MUTATION_ROLES), async (c) => {
    const session = c.get('session');
    if (!session.userId || c.req.header('authorization')) {
      return c.json({ error: 'UNAUTHENTICATED' }, 401);
    }
    const rawJson = await parseJsonBody(c);
    if (!rawJson.ok) return c.json({ error: 'INVALID_JSON' }, 400);
    const body = EmptyMonthBodySchema.safeParse(rawJson.data);
    if (!body.success) return c.json({ error: 'INVALID_BODY', issues: body.error.issues }, 400);
    if (
      body.data.expectedTenantId !== session.scope.tenantId ||
      body.data.expectedLegalEntityId !== session.scope.legalEntityId
    ) {
      return c.json({ error: 'UPLOAD_COMPANY_CHANGED' }, 409);
    }
    const saved = await recordMonthWithoutPurchases(pool, session.scope, {
      month: body.data.month,
      recordedBy: session.actorId,
    });
    if (!saved) {
      return c.json({ error: 'PURCHASES_MONTH_NOT_EMPTY' }, 409);
    }
    return c.json(saved);
  });

  app.get('/api/connections', async (c) => {
    const { scope } = c.get('session');
    const [loaded, pendingOutflows] = await Promise.all([
      loadFacts(pool, scope),
      listPendingBankOutflows(pool, scope),
    ]);
    const evaluated = evaluateLoadedReadiness(loaded);
    return c.json({
      tenantId: scope.tenantId,
      legalEntityId: scope.legalEntityId,
      evaluatedAt: loaded.evaluatedAt,
      coverage: resolveLoadedCoverage(loaded, evaluated),
      rpetcPeriods: planLoadedRpetcPeriods(loaded, evaluated),
      bankCoverage: resolveLoadedBankCoverage(loaded, evaluated),
      purchasesHold: loaded.purchasesHold,
      pendingBankOutflowsCount: pendingOutflows.length,
      limits: SNIFFER_LIMITS,
      // Live adapters are fixture_only until M11: never offer them, never ask for credentials.
      connectors: [
        { id: 'files', availability: 'available' },
        { id: 'sii', availability: 'coming_soon' },
        { id: 'banco_chile', availability: 'coming_soon' },
      ],
    });
  });
}
