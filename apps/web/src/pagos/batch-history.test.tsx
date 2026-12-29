import { QueryClient } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, setActiveEntityGuardScope } from '../api';
import {
  BatchHistoryDetailSchema,
  downloadHistoryBatchCsv,
  fetchBatchHistoryDetail,
  reconcileSupersededBatch,
  type BatchAlertRecord,
  type BatchHistoryDetail,
  type HistoryBatchRevisionId,
  type PostExportReconciliationOutcome,
} from './batch-history-api';
import {
  buildBatchHistoryCardModel,
  buildCompanySwitchHistoryNotice,
  buildSupersededDownloadNotice,
  canSubmitReconciliation,
  classifyHistoryError,
  createHistorySingleFlightGuard,
  mergeReconciliationIntoDetail,
} from './batch-history-model';
import { BatchHistoryView, type BatchHistoryCardState } from './BatchHistoryView';

const BATCH_A_ID = '11111111-1111-4111-8111-111111111111';
const BATCH_B_ID = '22222222-2222-4222-8222-222222222222';
const RECEIPT_A_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const RECEIPT_B_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const OBL_8001_ID = '00000000-0000-4000-8000-000000008001';
const OBL_8002_ID = '00000000-0000-4000-8000-000000008002';
const OBL_9001_ID = '00000000-0000-4000-8000-000000009001';
const REV_A = `batch_${'a'.repeat(64)}` as HistoryBatchRevisionId;
const REV_B = `batch_${'b'.repeat(64)}` as HistoryBatchRevisionId;
const CSV_SHA_A = 'c'.repeat(64);
const CSV_SHA_B = 'd'.repeat(64);
const REC_SHA_A = 'e'.repeat(64);
const REC_SHA_B = 'f'.repeat(64);

const T_EXPORT = '2026-12-28T14:00:00.000Z';
const T_CESSION = '2026-12-28T15:10:00.000Z';
const T_RECONCILE = '2026-12-28T16:00:00.000Z';

function makeAlert(batchId = BATCH_A_ID): BatchAlertRecord {
  return {
    id: '33333333-3333-4333-8333-333333333333',
    batchId,
    correlationId: `alrt_${'1'.repeat(24)}`,
    recipientActorRef: 'usr-cfo-lago',
    alertKind: 'POST_EXPORT_CESSION_DETECTED',
    severity: 'critical',
    affectedObligationCount: 1,
    cannotRecallFromBank: true,
    reconciliationRequired: true,
    payload: {
      schemaVersion: 1,
      channel: 'external_alerts',
      correlationId: `alrt_${'1'.repeat(24)}`,
      alertKind: 'POST_EXPORT_CESSION_DETECTED',
      severity: 'critical',
      batchRef: `batch_${'2'.repeat(16)}`,
      affectedObligationCount: 1,
      cannotRecallFromBank: true,
      reconciliationRequired: true,
      recommendedAction: 'VERIFY_BANK_EXECUTION_AND_RECONCILE',
      messageEs:
        'Se detectó una cesión posterior a la exportación (1 documento). Cotejo no puede retirar el archivo del banco: la nómina quedó superada y exige conciliación antes de continuar.',
      recordedAt: T_CESSION,
    },
    recordedAt: T_CESSION,
  };
}

function makeCleanBatchDetail(overrides: Partial<BatchHistoryDetail> = {}): BatchHistoryDetail {
  const id = overrides.id ?? BATCH_A_ID;
  const rev = id === BATCH_B_ID ? REV_B : REV_A;
  const sha = id === BATCH_B_ID ? CSV_SHA_B : CSV_SHA_A;
  const recSha = id === BATCH_B_ID ? REC_SHA_B : REC_SHA_A;
  const recId = id === BATCH_B_ID ? RECEIPT_B_ID : RECEIPT_A_ID;
  return {
    id,
    rowCount: 2,
    totalAmountClp: 1_750_000,
    csvSha256: sha,
    bankFormat: 'cl_standard_csv_v1',
    exportedByEmail: 'cfo-lago@synthetic.invalid',
    recordedAt: T_EXPORT,
    items: [
      {
        obligationId: OBL_8001_ID,
        folio: '8001',
        issuerRut: '76555444-3',
        issuerName: 'Andino Logistica SpA',
        netAmountClp: 550_000,
      },
      {
        obligationId: OBL_8002_ID,
        folio: '8002',
        issuerRut: '76555444-3',
        issuerName: 'Andino Logistica SpA',
        netAmountClp: 1_200_000,
      },
    ],
    receipt: {
      receiptId: recId,
      batchId: id,
      batchRevisionId: rev,
      entityRut: '77410001-2',
      policyVersion: 1,
      bankFormat: 'cl_standard_csv_v1',
      rowCount: 2,
      totalAmountClp: 1_750_000,
      csvSha256: sha,
      exportedAt: T_EXPORT,
      exportedByActorRef: 'usr-cfo-lago',
      receiptKind: 'export_file_generated',
      isBankConfirmation: false,
      bankConfirmationStatus: 'not_confirmed_by_bank',
      disclaimerEs:
        'Comprobante de versión exportada por Cotejo. No constituye confirmación bancaria ni acredita pago ejecutado; la ejecución y confirmación ocurren en el banco.',
      receiptSha256: recSha,
    },
    lifecycleStatus: 'exported',
    reconciliationRequired: false,
    cannotRecallFromBank: true,
    lifecycleEvents: [
      {
        id: '44444444-4444-4444-8444-444444444441',
        eventSeq: 1,
        eventType: 'exported',
        reasonCode: 'EXPORT_FILE_GENERATED',
        affectedObligationIds: [],
        causedByAssessmentId: null,
        reconciliationRequired: false,
        reconciliationOutcome: null,
        cannotRecallFromBank: true,
        actorId: 'usr-cfo-lago',
        recordedAt: T_EXPORT,
      },
    ],
    alerts: [],
    ...overrides,
  };
}

function makeSupersededDetail(): BatchHistoryDetail {
  const base = makeCleanBatchDetail();
  return {
    ...base,
    lifecycleStatus: 'superseded_post_export',
    reconciliationRequired: true,
    cannotRecallFromBank: true,
    lifecycleEvents: [
      ...base.lifecycleEvents,
      {
        id: '44444444-4444-4444-8444-444444444442',
        eventSeq: 2,
        eventType: 'superseded_post_export',
        reasonCode: 'POST_EXPORT_CESSION_DETECTED',
        affectedObligationIds: [OBL_8001_ID],
        causedByAssessmentId: '55555555-5555-4555-8555-555555555555',
        reconciliationRequired: true,
        reconciliationOutcome: null,
        cannotRecallFromBank: true,
        actorId: 'cfo-lago@synthetic.invalid',
        recordedAt: T_CESSION,
      },
    ],
    alerts: [makeAlert(BATCH_A_ID)],
  };
}

function makeReconciledDetail(outcome: PostExportReconciliationOutcome, rationale: string): BatchHistoryDetail {
  const sup = makeSupersededDetail();
  return {
    ...sup,
    lifecycleStatus: 'reconciliation_confirmed',
    reconciliationRequired: false,
    cannotRecallFromBank: true,
    lifecycleEvents: [
      ...sup.lifecycleEvents,
      {
        id: '44444444-4444-4444-8444-444444444443',
        eventSeq: 3,
        eventType: 'reconciliation_confirmed',
        reasonCode: rationale,
        affectedObligationIds: [],
        causedByAssessmentId: null,
        reconciliationRequired: false,
        reconciliationOutcome: outcome,
        cannotRecallFromBank: true,
        actorId: 'cfo-lago@synthetic.invalid',
        recordedAt: T_RECONCILE,
      },
    ],
  };
}

function makeCardState(
  detail: BatchHistoryDetail,
  overrides: Partial<BatchHistoryCardState> = {},
): BatchHistoryCardState {
  return {
    summary: {
      id: detail.id,
      rowCount: detail.rowCount,
      totalAmountClp: detail.totalAmountClp,
      csvSha256: detail.csvSha256,
      exportedByEmail: detail.exportedByEmail,
      recordedAt: detail.recordedAt,
    },
    isLoading: false,
    loadError: null,
    model: buildBatchHistoryCardModel(detail),
    draft: { selection: 'still_uncertain', rationale: '' },
    isDownloading: false,
    isReconciling: false,
    feedback: null,
    ...overrides,
  };
}

const noop = () => {};

afterEach(() => {
  setActiveEntityGuardScope(null);
  vi.restoreAllMocks();
});

describe('Batch History strict Zod validation & fail-closed CSV client (#75)', () => {
  it('validates clean, superseded, and reconciled details and rejects forged or contradictory payloads', async () => {
    const clean = makeCleanBatchDetail();
    const superseded = makeSupersededDetail();
    const reconciled = makeReconciledDetail('not_submitted_to_bank', 'No cargada al banco');

    expect(BatchHistoryDetailSchema.safeParse(clean).success).toBe(true);
    expect(BatchHistoryDetailSchema.safeParse(superseded).success).toBe(true);
    expect(BatchHistoryDetailSchema.safeParse(reconciled).success).toBe(true);

    // Forged bank confirmation in receipt MUST fail closed
    expect(
      BatchHistoryDetailSchema.safeParse({
        ...clean,
        receipt: { ...clean.receipt!, isBankConfirmation: true },
      }).success,
    ).toBe(false);

    // Contradictory superseded_post_export with reconciliationRequired=false MUST fail closed
    expect(
      BatchHistoryDetailSchema.safeParse({
        ...superseded,
        reconciliationRequired: false,
      }).success,
    ).toBe(false);

    // Contradictory reconciliation_confirmed with reconciliationRequired=true MUST fail closed
    expect(
      BatchHistoryDetailSchema.safeParse({
        ...reconciled,
        reconciliationRequired: true,
      }).success,
    ).toBe(false);

    // Mismatched receipt.batchId MUST fail closed
    expect(
      BatchHistoryDetailSchema.safeParse({
        ...clean,
        receipt: { ...clean.receipt!, batchId: BATCH_B_ID },
      }).success,
    ).toBe(false);

    // Client throws MALFORMED_HISTORY_RESPONSE on invalid server JSON
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response(JSON.stringify({ id: BATCH_A_ID, lifecycleStatus: 'unknown_magic' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );
    await expect(fetchBatchHistoryDetail(BATCH_A_ID)).rejects.toMatchObject({
      code: 'MALFORMED_HISTORY_RESPONSE',
    });
  });

  it('handles 409 superseded CSV download with zero bytes and rejects forged bank-confirmation headers', async () => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(
            JSON.stringify({
              error: 'PAYMENT_BATCH_BLOCKED',
              reason: 'PAYMENT_BATCH_SUPERSEDED_RECONCILIATION_REQUIRED',
              cannotRecallFromBank: true,
              reconciliationRequired: true,
              lifecycleStatus: 'superseded_post_export',
              alerts: [makeAlert(BATCH_A_ID)],
            }),
            { status: 409, headers: { 'content-type': 'application/json' } },
          ),
        )
        .mockResolvedValueOnce(
          new Response('RUT;Folio\n76555444-3;8001\n', {
            status: 200,
            headers: {
              'content-type': 'text/csv; charset=utf-8',
              'x-cotejo-receipt-kind': 'export_file_generated',
              'x-cotejo-bank-confirmation': 'confirmed_by_bank',
            },
          }),
        ),
    );

    const blocked = await downloadHistoryBatchCsv(BATCH_A_ID, T_EXPORT);
    expect(blocked).toEqual({
      ok: false,
      kind: 'superseded_reconciliation_required',
      lifecycleStatus: 'superseded_post_export',
    });

    await expect(downloadHistoryBatchCsv(BATCH_A_ID, T_EXPORT)).rejects.toMatchObject({
      code: 'MALFORMED_HISTORY_RESPONSE',
    });
  });
});

describe('Post-export cession lifecycle, reconciliation outcomes, retry idempotency & company isolation (#75)', () => {
  it('distinguishes generated file, unknown bank submission, and bank confirmation, and suppresses downloads fail-closed', () => {
    // 1. Clean exported batch: generated file + unknown submission + no bank confirmation
    const cleanModel = buildBatchHistoryCardModel(makeCleanBatchDetail());
    expect(cleanModel.versionId).toBe(REV_A);
    expect(cleanModel.responsibleActor).toBe('cfo-lago@synthetic.invalid');
    expect(cleanModel.bankStages.generatedFileBadgeEs).toContain('Archivo generado');
    expect(cleanModel.bankStages.bankSubmissionBadgeEs).toBe('Envío desconocido');
    expect(cleanModel.bankStages.bankConfirmationBadgeEs).toContain('Sin confirmación bancaria');
    expect(cleanModel.canOperationalDownload).toBe(true);

    // 2. Missing server receipt -> fail-closed download suppression
    const noReceiptModel = buildBatchHistoryCardModel(makeCleanBatchDetail({ receipt: null }));
    expect(noReceiptModel.canOperationalDownload).toBe(false);
    expect(noReceiptModel.downloadBlockedReasonEs).toContain('falta el comprobante');

    // 3. Post-export late cession -> superseded, reconciliation required, ZERO download
    const supersededModel = buildBatchHistoryCardModel(makeSupersededDetail());
    expect(supersededModel.lifecycleStatus).toBe('superseded_post_export');
    expect(supersededModel.reconciliationRequired).toBe(true);
    expect(supersededModel.canOperationalDownload).toBe(false);
    expect(supersededModel.cannotRecallNoticeEs).toContain('no puede retirar un archivo ya entregado');
    expect(supersededModel.cannotRecallNoticeEs).toContain('ni emite instrucciones bancarias');
    expect(supersededModel.affectedItems.map((i) => i.folio)).toEqual(['8001']);
    expect(supersededModel.timeline.map((e) => e.eventType)).toEqual([
      'exported',
      'superseded_post_export',
    ]);

    // 4. Resolved (not_submitted_to_bank): immutable history preserved, superseded version STILL non-downloadable
    const resolvedModel = buildBatchHistoryCardModel(
      makeReconciledDetail('not_submitted_to_bank', 'Tesorería confirmó que no se subió al banco'),
    );
    expect(resolvedModel.lifecycleStatus).toBe('reconciliation_confirmed');
    expect(resolvedModel.reconciliationRequired).toBe(false);
    expect(resolvedModel.bankExecutionHoldActive).toBe(false);
    expect(resolvedModel.canOperationalDownload).toBe(false);
    expect(resolvedModel.bankStages.bankSubmissionBadgeEs).toBe('No se envió al banco');
    expect(resolvedModel.timeline.map((e) => e.eventType)).toEqual([
      'exported',
      'superseded_post_export',
      'reconciliation_confirmed',
    ]);

    // 5. Confirmed bank settlement (settled_at_bank_confirmed): remains blocked against re-export, ZERO download
    const settledModel = buildBatchHistoryCardModel(
      makeReconciledDetail('settled_at_bank_confirmed', 'Cartola confirma cargo ejecutado en banco'),
    );
    expect(settledModel.lifecycleStatus).toBe('reconciliation_confirmed');
    expect(settledModel.reconciliationRequired).toBe(false);
    expect(settledModel.bankExecutionHoldActive).toBe(true);
    expect(settledModel.canOperationalDownload).toBe(false);
    expect(settledModel.bankStages.bankConfirmationBadgeEs).toContain('Confirmación bancaria');
    expect(settledModel.nextStepEs).toContain('bloqueadas');
  });

  it('enforces authorization, rationale, and uncertainty hold gates before reconciliation submission', () => {
    // Uncertainty MUST NEVER submit or bypass the hold
    expect(
      canSubmitReconciliation({
        selection: 'still_uncertain',
        rationale: 'Aun esperando respuesta del ejecutivo',
        canReconcile: true,
        isPending: false,
        reconciliationRequired: true,
      }),
    ).toBe(false);

    // Unauthorized role cannot submit
    expect(
      canSubmitReconciliation({
        selection: 'not_submitted_to_bank',
        rationale: 'Confirmado en portal bancario',
        canReconcile: false,
        isPending: false,
        reconciliationRequired: true,
      }),
    ).toBe(false);

    // Rationale < 3 chars cannot submit
    expect(
      canSubmitReconciliation({
        selection: 'not_submitted_to_bank',
        rationale: 'no',
        canReconcile: true,
        isPending: false,
        reconciliationRequired: true,
      }),
    ).toBe(false);

    // Authorized user with explicit outcome + rationale CAN submit
    expect(
      canSubmitReconciliation({
        selection: 'not_submitted_to_bank',
        rationale: 'Verificado en portal bancario que no fue cargada',
        canReconcile: true,
        isPending: false,
        reconciliationRequired: true,
      }),
    ).toBe(true);

    // Authorized user recording confirmed bank payment CAN submit (to persist bank settlement hold)
    expect(
      canSubmitReconciliation({
        selection: 'settled_at_bank_confirmed',
        rationale: 'Cartola bancaria confirma cargo del lote',
        canReconcile: true,
        isPending: false,
        reconciliationRequired: true,
      }),
    ).toBe(true);
  });

  it('handles retry / idempotent repeat of reconciliation resolution and stale concurrent resolution cleanly', async () => {
    const reconciledSame = makeReconciledDetail(
      'not_submitted_to_bank',
      'Tesorería confirmó que no fue cargada al banco',
    );
    const reconciledDifferent = makeReconciledDetail(
      'settled_at_bank_confirmed',
      'Otro colega confirmó pago ejecutado en el banco',
    );

    // 1. Initial successful submission (200 OK)
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            batchId: BATCH_A_ID,
            receipt: reconciledSame.receipt,
            lifecycleStatus: reconciledSame.lifecycleStatus,
            reconciliationRequired: reconciledSame.reconciliationRequired,
            cannotRecallFromBank: reconciledSame.cannotRecallFromBank,
            lifecycleEvents: reconciledSame.lifecycleEvents,
            alerts: reconciledSame.alerts,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      )
      // 2. Retry hitting 409 BATCH_RECONCILIATION_NOT_REQUIRED -> refetches detail -> same outcome -> idempotent!
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: 'BATCH_RECONCILIATION_NOT_REQUIRED',
            detail: 'BATCH_RECONCILIATION_NOT_REQUIRED: batch is not awaiting reconciliation',
          }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(reconciledSame), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      )
      // 3. Stale submission hitting 409 where server already has DIFFERENT outcome -> stale_state_refetched
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: 'BATCH_RECONCILIATION_NOT_REQUIRED',
            detail: 'BATCH_RECONCILIATION_NOT_REQUIRED: batch is not awaiting reconciliation',
          }),
          { status: 409, headers: { 'content-type': 'application/json' } },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(reconciledDifferent), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      );
    vi.stubGlobal('fetch', fetchMock);

    const first = await reconcileSupersededBatch({
      batchId: BATCH_A_ID,
      outcome: 'not_submitted_to_bank',
      rationale: 'Tesorería confirmó que no fue cargada al banco',
    });
    expect(first.kind).toBe('confirmed');

    const retry = await reconcileSupersededBatch({
      batchId: BATCH_A_ID,
      outcome: 'not_submitted_to_bank',
      rationale: 'Tesorería confirmó que no fue cargada al banco',
    });
    expect(retry.kind).toBe('idempotent_already_confirmed');

    const stale = await reconcileSupersededBatch({
      batchId: BATCH_A_ID,
      outcome: 'not_submitted_to_bank',
      rationale: 'Intento tardio con resultado distinto',
    });
    expect(stale.kind).toBe('stale_state_refetched');
    if (stale.kind === 'stale_state_refetched') {
      expect(stale.existingOutcome).toBe('settled_at_bank_confirmed');
    }

    // Single-flight guard blocks synchronous double-click
    const guard = createHistorySingleFlightGuard();
    let count = 0;
    let release!: () => void;
    const p1 = guard.run(
      () =>
        new Promise<string>((resolve) => {
          count += 1;
          release = () => resolve('ok');
        }),
    );
    const p2 = guard.run(async () => {
      count += 1;
      return 'duplicate';
    });
    expect(await p2).toEqual({ skipped: true });
    release();
    expect(await p1).toEqual({ skipped: false, value: 'ok' });
    expect(count).toBe(1);
  });

  it('preserves independent history across company switch and classifies entity/permission/stale conflicts in Spanish', () => {
    // Company A has superseded batch; Company B (unaffected company) has its own clean exported batch
    const companyASuperseded = buildBatchHistoryCardModel(makeSupersededDetail());
    const companyBClean = buildBatchHistoryCardModel(
      makeCleanBatchDetail({
        id: BATCH_B_ID,
        exportedByEmail: 'finanzas-andino@synthetic.invalid',
        items: [
          {
            obligationId: OBL_9001_ID,
            folio: '9001',
            issuerRut: '76111222-4',
            issuerName: 'Proveedores del Norte SpA',
            netAmountClp: 1_750_000,
          },
        ],
      }),
    );

    expect(companyASuperseded.lifecycleStatus).toBe('superseded_post_export');
    expect(companyASuperseded.canOperationalDownload).toBe(false);
    expect(companyBClean.lifecycleStatus).toBe('exported');
    expect(companyBClean.canOperationalDownload).toBe(true);
    expect(companyBClean.reconciliationRequired).toBe(false);
    expect(companyBClean.alerts).toHaveLength(0);

    const entityMismatch = classifyHistoryError(
      new ApiError({ status: 409, code: 'ACTIVE_ENTITY_MISMATCH', message: 'mismatch' }),
    );
    expect(entityMismatch.kind).toBe('entity_changed');
    expect(entityMismatch.mustRefreshSession).toBe(true);
    expect(entityMismatch.mustRefetchHistory).toBe(true);

    const switchNotice = buildCompanySwitchHistoryNotice();
    expect(switchNotice.kind).toBe('entity_changed');
    expect(switchNotice.detailEs).toContain('historial independiente');

    const supersededDownloadNotice = buildSupersededDownloadNotice();
    expect(supersededDownloadNotice.mustRefetchHistory).toBe(true);
    expect(supersededDownloadNotice.detailEs).toContain('no puede retirar un archivo ya entregado');
  });
});

describe('BatchHistoryView rendered JSX, zero superseded download controls & Playwright selectors (#75)', () => {
  it('renders superseded batch with ZERO download button, cannot-recall notice, 3-stage distinction, and reconciliation controls', () => {
    const supersededDetail = makeSupersededDetail();
    const card = makeCardState(supersededDetail, {
      draft: { selection: 'still_uncertain', rationale: '' },
    });

    const html = renderToStaticMarkup(
      <BatchHistoryView
        isListLoading={false}
        listError={null}
        globalNotice={null}
        alerts={[makeAlert(BATCH_A_ID)]}
        cards={[card]}
        canReconcile={true}
        onRefresh={noop}
        onDownloadCsv={noop}
        onSelectionChange={noop}
        onRationaleChange={noop}
        onSubmitReconcile={noop}
      />,
    );

    // ZERO operational download buttons for superseded batch!
    expect(html).not.toContain(`data-testid="batch-download-button-${BATCH_A_ID}"`);
    expect(html).toContain(`data-testid="batch-download-blocked-${BATCH_A_ID}"`);
    expect(html).toContain(`data-testid="batch-cannot-recall-${BATCH_A_ID}"`);
    expect(html).toContain('Cotejo no puede retirar un archivo ya entregado al banco');
    expect(html).toContain('ni emite instrucciones bancarias');
    expect(html).toContain(`data-testid="batch-version-${BATCH_A_ID}"`);
    expect(html).toContain(`data-revision-id="${REV_A}"`);
    expect(html).toContain('Archivo generado');
    expect(html).toContain('Envío desconocido');
    expect(html).toContain('Sin confirmación bancaria');
    expect(html).toContain('Factura 8001');
    expect(html).toContain(`data-testid="batch-reconcile-panel-${BATCH_A_ID}"`);
    expect(html).toContain(`data-testid="batch-reconcile-uncertainty-hold-${BATCH_A_ID}"`);
    expect(html).toContain('Bloqueo mantenido por incertidumbre');
    expect(html).toContain('data-testid="batch-history-alerts-banner"');
    // Zero submit button rendered while selection is still_uncertain
    expect(html).not.toContain(`data-testid="batch-reconcile-submit-${BATCH_A_ID}"`);
  });

  it('renders resolved (not_submitted_to_bank) and bank-settled (settled_at_bank_confirmed) cases with immutable timeline and ZERO superseded download', () => {
    const resolvedDetail = makeReconciledDetail(
      'not_submitted_to_bank',
      'Tesorería confirmó que la nómina no fue cargada al banco',
    );
    const resolvedHtml = renderToStaticMarkup(
      <BatchHistoryView
        isListLoading={false}
        listError={null}
        globalNotice={null}
        alerts={[makeAlert(BATCH_A_ID)]}
        cards={[makeCardState(resolvedDetail)]}
        canReconcile={true}
        onRefresh={noop}
        onDownloadCsv={noop}
        onSelectionChange={noop}
        onRationaleChange={noop}
        onSubmitReconcile={noop}
      />,
    );

    // Active unresolved alerts banner disappears once reconciled; immutable history & zero download stay
    expect(resolvedHtml).not.toContain('data-testid="batch-history-alerts-banner"');
    expect(resolvedHtml).not.toContain(`data-testid="batch-download-button-${BATCH_A_ID}"`);
    expect(resolvedHtml).not.toContain(`data-testid="batch-reconcile-panel-${BATCH_A_ID}"`);
    expect(resolvedHtml).toContain(`data-testid="batch-reconciled-summary-${BATCH_A_ID}"`);
    expect(resolvedHtml).toContain('No se envió al banco');
    expect(resolvedHtml).toContain(`data-testid="batch-timeline-event-exported-${BATCH_A_ID}"`);
    expect(resolvedHtml).toContain(
      `data-testid="batch-timeline-event-superseded_post_export-${BATCH_A_ID}"`,
    );
    expect(resolvedHtml).toContain(
      `data-testid="batch-timeline-event-reconciliation_confirmed-${BATCH_A_ID}"`,
    );

    // Confirmed bank settlement keeps re-export hold explicitly visible
    const settledDetail = makeReconciledDetail(
      'settled_at_bank_confirmed',
      'Cartola bancaria confirmó el cargo del lote',
    );
    const settledHtml = renderToStaticMarkup(
      <BatchHistoryView
        isListLoading={false}
        listError={null}
        globalNotice={null}
        alerts={[makeAlert(BATCH_A_ID)]}
        cards={[makeCardState(settledDetail)]}
        canReconcile={true}
        onRefresh={noop}
        onDownloadCsv={noop}
        onSelectionChange={noop}
        onRationaleChange={noop}
        onSubmitReconcile={noop}
      />,
    );

    expect(settledHtml).not.toContain(`data-testid="batch-download-button-${BATCH_A_ID}"`);
    expect(settledHtml).toContain(`data-testid="batch-settled-hold-${BATCH_A_ID}"`);
    expect(settledHtml).toContain('Pago confirmado en el banco');
    expect(settledHtml).toContain('Bloqueo de re-exportación mantenido');
  });

  it('renders unaffected company clean history independently and read-only guard for unauthorized roles', () => {
    const cleanB = makeCleanBatchDetail({ id: BATCH_B_ID });
    const cleanBHtml = renderToStaticMarkup(
      <BatchHistoryView
        isListLoading={false}
        listError={null}
        globalNotice={null}
        alerts={[]}
        cards={[makeCardState(cleanB)]}
        canReconcile={true}
        onRefresh={noop}
        onDownloadCsv={noop}
        onSelectionChange={noop}
        onRationaleChange={noop}
        onSubmitReconcile={noop}
      />,
    );
    expect(cleanBHtml).toContain(`data-testid="batch-download-button-${BATCH_B_ID}"`);
    expect(cleanBHtml).toContain('Descargar de nuevo');
    expect(cleanBHtml).not.toContain('data-testid="batch-history-alerts-banner"');
    expect(cleanBHtml).toContain('Envío desconocido');

    const readOnlyHtml = renderToStaticMarkup(
      <BatchHistoryView
        isListLoading={false}
        listError={null}
        globalNotice={null}
        alerts={[makeAlert(BATCH_A_ID)]}
        cards={[makeCardState(makeSupersededDetail())]}
        canReconcile={false}
        onRefresh={noop}
        onDownloadCsv={noop}
        onSelectionChange={noop}
        onRationaleChange={noop}
        onSubmitReconcile={noop}
      />,
    );
    expect(readOnlyHtml).toContain(`data-testid="batch-reconcile-readonly-${BATCH_A_ID}"`);
    expect(readOnlyHtml).not.toContain(`data-testid="batch-reconcile-submit-${BATCH_A_ID}"`);
  });

  it('merges confirmed reconciliation response into detail cache so updated settlement status renders even when post-reconciliation refetch rejects (PR #92 P2)', async () => {
    const superseded = makeSupersededDetail();
    const reconciled = makeReconciledDetail(
      'settled_at_bank_confirmed',
      'Cartola confirma cargo ejecutado en el banco',
    );
    const updatedPayload = {
      batchId: BATCH_A_ID,
      receipt: reconciled.receipt,
      lifecycleStatus: reconciled.lifecycleStatus,
      reconciliationRequired: reconciled.reconciliationRequired,
      cannotRecallFromBank: reconciled.cannotRecallFromBank,
      lifecycleEvents: reconciled.lifecycleEvents,
      alerts: reconciled.alerts,
    };

    // Guard against wrong batchId or missing previous cache entry
    expect(mergeReconciliationIntoDetail(undefined, updatedPayload)).toBeUndefined();
    const otherBatch = makeCleanBatchDetail({ id: BATCH_B_ID });
    expect(mergeReconciliationIntoDetail(otherBatch, updatedPayload)).toBe(otherBatch);

    // Seed TanStack QueryClient with superseded detail, apply confirmed reconciliation response,
    // then simulate a failing background refetch (503) — UI must still show the confirmed status!
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const detailKey = ['batchHistory', 'tenant:entity', 'detail', BATCH_A_ID] as const;
    queryClient.setQueryData<BatchHistoryDetail>(detailKey, superseded);

    queryClient.setQueryData<BatchHistoryDetail | undefined>(detailKey, (prev) =>
      mergeReconciliationIntoDetail(prev, updatedPayload),
    );

    // Background refetch rejects with transient 503
    await expect(
      queryClient.fetchQuery({
        queryKey: detailKey,
        queryFn: async () => {
          throw new ApiError({ status: 503, code: 'HTTP_503', message: 'upstream unavailable' });
        },
      }),
    ).rejects.toBeInstanceOf(ApiError);

    const cachedAfterFailedRefetch = queryClient.getQueryData<BatchHistoryDetail>(detailKey);
    expect(cachedAfterFailedRefetch).toBeDefined();
    expect(cachedAfterFailedRefetch?.lifecycleStatus).toBe('reconciliation_confirmed');
    expect(cachedAfterFailedRefetch?.reconciliationRequired).toBe(false);
    expect(cachedAfterFailedRefetch?.lifecycleEvents).toHaveLength(3);
    expect(cachedAfterFailedRefetch?.items).toEqual(superseded.items);

    const html = renderToStaticMarkup(
      <BatchHistoryView
        isListLoading={false}
        listError={null}
        globalNotice={null}
        alerts={cachedAfterFailedRefetch!.alerts}
        cards={[makeCardState(cachedAfterFailedRefetch!)]}
        canReconcile={true}
        onRefresh={noop}
        onDownloadCsv={noop}
        onSelectionChange={noop}
        onRationaleChange={noop}
        onSubmitReconcile={noop}
      />,
    );
    expect(html).not.toContain(`data-testid="batch-reconcile-panel-${BATCH_A_ID}"`);
    expect(html).toContain(`data-testid="batch-reconciled-summary-${BATCH_A_ID}"`);
    expect(html).toContain(`data-testid="batch-settled-hold-${BATCH_A_ID}"`);
    expect(html).toContain(
      `data-testid="batch-timeline-event-reconciliation_confirmed-${BATCH_A_ID}"`,
    );
    expect(html).toContain('Pago confirmado en el banco');
    queryClient.clear();
  });
});
