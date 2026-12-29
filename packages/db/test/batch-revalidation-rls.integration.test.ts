import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { buildReplacementBatchProposal } from '@cotejo/core';
import {
  approveReplacementBatchProposalInTx,
  assertRuntimeRole,
  computeBatchRevisionFromItems,
  confirmPostExportBatchReconciliation,
  createPool,
  evaluateAndPersistCession,
  findBankSettledBatchesForObligationsInTx,
  findPendingUnapprovedProposalInTx,
  getExportedBatchReceiptAndLifecycle,
  ingestObligation,
  listBatchProposals,
  listPostExportBatchAlerts,
  loadSemaforo,
  recordCessionEvidence,
  recordDecision,
  recordExportedBatchReceiptInTx,
  recordPaymentBatch,
  recordReplacementBatchProposalInTx,
  reproposeStaleReplacementBatchInTx,
  recordSourceSnapshot,
  semaforoItemsToRevisionMembers,
  withTenantTx,
} from '../src/index.js';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';

describe('PostgreSQL 17 Full Batch Revalidation, Receipts & Post-Export Alerts (018 FORCE RLS)', () => {
  let adminPool: pg.Pool;
  let runtimePool: pg.Pool;

  const tenantA = crypto.randomUUID();
  const entityA1 = crypto.randomUUID();
  const entityA2 = crypto.randomUUID();
  const scopeA1 = { tenantId: tenantA, legalEntityId: entityA1 };
  const scopeA2 = { tenantId: tenantA, legalEntityId: entityA2 };

  const entityRutA1 = '77310001-9';
  const entityRutA2 = '77310002-7';
  const supplierRut = '76999111-4';

  beforeAll(async () => {
    adminPool = createPool(ADMIN_URL);
    runtimePool = createPool(RUNTIME_URL);
    await assertRuntimeRole(runtimePool);

    await adminPool.query(`INSERT INTO tenants (id, name) VALUES ($1, 'Batch Reval Org A')`, [
      tenantA,
    ]);
    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES ($1, $2, 'Taller del Lago Sintético SpA', 'CL'),
              ($1, $3, 'Otra Entidad Sintética Ltda', 'CL')`,
      [tenantA, entityA1, entityA2],
    );
    await adminPool.query(
      `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
       VALUES ($1, $2, $3, 'CL_RUT', $4), ($1, $5, $6, 'CL_RUT', $7)`,
      [
        tenantA, entityA1, crypto.randomUUID(), entityRutA1,
        entityA2, crypto.randomUUID(), entityRutA2,
      ],
    );
  });

  afterAll(async () => {
    await runtimePool?.end();
    await adminPool?.end();
  });

  it('enforces append-only immutability (zero UPDATE, zero DELETE) for app_runtime on all 5 tables', async () => {
    const tables = [
      'payment_batch_receipts',
      'payment_batch_lifecycle_events',
      'payment_batch_alerts',
      'payment_batch_proposals',
      'payment_batch_proposal_events',
    ];
    for (const tbl of tables) {
      await expect(
        withTenantTx(runtimePool, scopeA1, async (client) => {
          await client.query(`DELETE FROM ${tbl}`);
        }),
      ).rejects.toThrow(/permission denied/i);

      await expect(
        withTenantTx(runtimePool, scopeA1, async (client) => {
          await client.query(`UPDATE ${tbl} SET recorded_at = clock_timestamp()`);
        }),
      ).rejects.toThrow(/permission denied/i);
    }
  });

  it('records export receipts distinct from bank confirmation, marks superseded on post-export cession with privacy-safe alerts, and enforces RLS isolation', async () => {
    const now = new Date();
    const ing1 = await ingestObligation(runtimePool, scopeA1, {
      issuerRut: supplierRut,
      folio: `BR-${Date.now()}-1`,
      documentType: 'dte_33',
      amountClp: 1_250_000,
      issuedAt: new Date(now.getTime() - 24 * 60 * 60 * 1000),
      effectiveAt: new Date(now.getTime() - 24 * 60 * 60 * 1000),
      source: 'sii_rcv_csv',
      rawHash: crypto.randomBytes(32).toString('hex'),
    });
    const ing2 = await ingestObligation(runtimePool, scopeA1, {
      issuerRut: supplierRut,
      folio: `BR-${Date.now()}-2`,
      documentType: 'dte_33',
      amountClp: 550_000,
      issuedAt: new Date(now.getTime() - 24 * 60 * 60 * 1000),
      effectiveAt: new Date(now.getTime() - 24 * 60 * 60 * 1000),
      source: 'sii_rcv_csv',
      rawHash: crypto.randomBytes(32).toString('hex'),
    });
    await recordSourceSnapshot(runtimePool, scopeA1, {
      source: 'sii_rpetc',
      status: 'complete',
      windowStart: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000),
      windowEnd: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      effectiveAt: new Date(now.getTime() - 60_000),
      validUntil: new Date(now.getTime() + 6 * 60 * 60 * 1000),
      payloadSha256: crypto.randomBytes(32).toString('hex'),
    });
    const a1 = await evaluateAndPersistCession(runtimePool, scopeA1, ing1.obligationId);
    const a2 = await evaluateAndPersistCession(runtimePool, scopeA1, ing2.obligationId);
    const d1 = await recordDecision(runtimePool, scopeA1, {
      obligationId: ing1.obligationId,
      expectedAssessmentId: a1.id,
      actorId: 'cfo-a1',
      action: 'approve_for_payment',
      idempotencyKey: `br-d1-${crypto.randomUUID()}`,
      rationale: 'Aprobación sintética 1',
    });
    const d2 = await recordDecision(runtimePool, scopeA1, {
      obligationId: ing2.obligationId,
      expectedAssessmentId: a2.id,
      actorId: 'cfo-a1',
      action: 'approve_for_payment',
      idempotencyKey: `br-d2-${crypto.randomUUID()}`,
      rationale: 'Aprobación sintética 2',
    });

    const sem = await loadSemaforo(runtimePool, scopeA1);
    expect(sem.reviewRevision.readyBatchRevisionId).toMatch(/^batch_[0-9a-f]{64}$/);
    const computedRev = computeBatchRevisionFromItems({
      scope: scopeA1,
      entityRut: entityRutA1,
      items: sem.items.filter((i) => i.readiness.exportable),
    });
    expect(computedRev).toBe(sem.reviewRevision.readyBatchRevisionId);

    // Export batch + immutable receipt
    const { batch, receipt } = await withTenantTx(
      runtimePool,
      scopeA1,
      async (client) => {
        const csvSha = crypto.randomBytes(32).toString('hex');
        const b = await recordPaymentBatch(client, scopeA1, {
          bankFormat: 'cl_standard_csv_v1',
          csvSha256: csvSha,
          exportedByUserId: 'user-owner-a1',
          exportedByEmail: 'owner-a1@synthetic.invalid',
          items: [
            {
              obligationId: ing1.obligationId,
              decisionId: d1.id,
              assessmentId: a1.id,
              grossAmountClp: 1_250_000,
              creditNoteDeductionClp: 0,
              netAmountClp: 1_250_000,
            },
            {
              obligationId: ing2.obligationId,
              decisionId: d2.id,
              assessmentId: a2.id,
              grossAmountClp: 550_000,
              creditNoteDeductionClp: 0,
              netAmountClp: 550_000,
            },
          ],
        });
        const r = await recordExportedBatchReceiptInTx(client, scopeA1, {
          batchId: b.id,
          batchRevisionId: computedRev,
          entityRut: entityRutA1,
          bankFormat: 'cl_standard_csv_v1',
          rowCount: 2,
          totalAmountClp: 1_800_000,
          csvSha256: csvSha,
          exportedAtIso: b.recordedAt,
          exportedByActorRef: 'user-owner-a1',
        });
        return { batch: b, receipt: r };
      },
      { serializeEntityWrites: true },
    );

    expect(receipt.receiptKind).toBe('export_file_generated');
    expect(receipt.isBankConfirmation).toBe(false);
    expect(receipt.bankConfirmationStatus).toBe('not_confirmed_by_bank');

    // Post-export cession arrives on ing1 -> batch is automatically marked superseded + privacy-safe alert
    const snap2 = await recordSourceSnapshot(runtimePool, scopeA1, {
      source: 'sii_rpetc',
      status: 'complete',
      windowStart: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000),
      windowEnd: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      effectiveAt: new Date(),
      validUntil: new Date(Date.now() + 6 * 60 * 60 * 1000),
      payloadSha256: crypto.randomBytes(32).toString('hex'),
    });
    await recordCessionEvidence(runtimePool, scopeA1, {
      obligationId: ing1.obligationId,
      sourceSnapshotId: snap2.id,
      cessionaireRut: '96888777-K',
      cessionaireName: 'Factoring PostExport S.A.',
      effectiveAt: new Date(),
    });
    await evaluateAndPersistCession(runtimePool, scopeA1, ing1.obligationId);

    const lifecycle = await getExportedBatchReceiptAndLifecycle(runtimePool, scopeA1, batch.id);
    expect(lifecycle.lifecycleStatus).toBe('superseded_post_export');
    expect(lifecycle.reconciliationRequired).toBe(true);
    expect(lifecycle.cannotRecallFromBank).toBe(true);
    expect(lifecycle.alerts).toHaveLength(1);

    // Privacy check: alert payload contains ZERO RUT, email, folio, supplier, or amount
    const payloadStr = JSON.stringify(lifecycle.alerts[0]!.payload);
    expect(payloadStr).not.toContain(supplierRut);
    expect(payloadStr).not.toContain(entityRutA1);
    expect(payloadStr).not.toContain('96888777-K');
    expect(payloadStr).not.toContain('1250000');
    expect(payloadStr).not.toContain('@');
    expect(payloadStr).not.toContain(batch.id);

    // FORCE RLS isolation: Entity A2 sees zero alerts & zero receipts of Entity A1
    expect(await listPostExportBatchAlerts(runtimePool, scopeA2)).toEqual([]);
    const crossLife = await getExportedBatchReceiptAndLifecycle(runtimePool, scopeA2, batch.id);
    expect(crossLife.receipt).toBeNull();
    expect(crossLife.alerts).toEqual([]);

    // Confirm post-export reconciliation (append-only)
    const reconciled = await confirmPostExportBatchReconciliation(runtimePool, scopeA1, {
      batchId: batch.id,
      outcome: 'not_submitted_to_bank',
      rationale: 'Archivo retenido antes de subir al portal bancario',
      actorId: 'cfo-a1',
    });
    expect(reconciled!.lifecycleStatus).toBe('reconciliation_confirmed');
    expect(reconciled!.reconciliationRequired).toBe(false);
    expect(reconciled!.lifecycleEvents.map((e) => e.eventType)).toEqual([
      'exported',
      'superseded_post_export',
      'reconciliation_confirmed',
    ]);

    // Re-evaluating the same already-ceded obligation must neither emit a duplicate alert nor reopen reconciliation
    await evaluateAndPersistCession(runtimePool, scopeA1, ing1.obligationId);
    const afterReeval = await getExportedBatchReceiptAndLifecycle(runtimePool, scopeA1, batch.id);
    expect(afterReeval.lifecycleStatus).toBe('reconciliation_confirmed');
    expect(afterReeval.reconciliationRequired).toBe(false);
    expect(afterReeval.alerts).toHaveLength(1);
  });

  it('persists replacement batch proposals and requires explicit approval before export', async () => {
    const sem = await loadSemaforo(runtimePool, scopeA1);
    const members = semaforoItemsToRevisionMembers(sem.items);
    const blockedId = members[0]!.obligationId;
    const plan = buildReplacementBatchProposal({
      tenantId: scopeA1.tenantId,
      legalEntityId: scopeA1.legalEntityId,
      entityRut: entityRutA1,
      bankFormat: 'cl_standard_csv_v1',
      previousBatchRevisionId: computeBatchRevisionFromItems({
        scope: scopeA1,
        entityRut: entityRutA1,
        items: sem.items,
      }),
      requestedMembers: members,
      blockedObligationIds: new Set([blockedId]),
    });
    expect(plan).not.toBeNull();

    const proposal = await withTenantTx(
      runtimePool,
      scopeA1,
      async (client) =>
        recordReplacementBatchProposalInTx(client, scopeA1, {
          plan: plan!,
          bankFormat: 'cl_standard_csv_v1',
          blockingCauses: [{ obligationId: blockedId, reason: 'CESSION_DETECTED' }],
          actorId: 'cfo-a1',
          actorRole: 'cfo',
          now: new Date(),
        }),
      { serializeEntityWrites: true },
    );
    expect(proposal.status).toBe('proposed');

    // Pending unapproved proposal is detected prior to approval
    const pendingBefore = await withTenantTx(
      runtimePool,
      scopeA1,
      (client) =>
        findPendingUnapprovedProposalInTx(
          client,
          scopeA1,
          plan!.proposedBatchRevisionId,
          plan!.proposedObligationIds,
        ),
      { readOnly: true },
    );
    expect(pendingBefore?.id).toBe(proposal.id);

    // Approving updates event stream append-only and clears pending gate
    const approved = await withTenantTx(
      runtimePool,
      scopeA1,
      (client) =>
        approveReplacementBatchProposalInTx(client, scopeA1, {
          proposalId: proposal.id,
          expectedBatchRevisionId: plan!.proposedBatchRevisionId,
          liveBatchRevisionId: plan!.proposedBatchRevisionId,
          actorId: 'cfo-a1',
          actorRole: 'cfo',
          rationale: 'Confirmo nueva versión sin la factura cedida',
          now: new Date(),
        }),
      { serializeEntityWrites: true },
    );
    expect(approved.status).toBe('approved');
    expect(approved.events.map((e) => e.eventType)).toEqual(['proposed', 'approved']);

    const pendingAfter = await withTenantTx(
      runtimePool,
      scopeA1,
      (client) =>
        findPendingUnapprovedProposalInTx(
          client,
          scopeA1,
          plan!.proposedBatchRevisionId,
          plan!.proposedObligationIds,
        ),
      { readOnly: true },
    );
    expect(pendingAfter).toBeNull();

    // Regression (PR #45 Codex P2): if the replacement's live revision changes BEFORE export,
    // the prior exact-revision approval must NOT permit exporting the new live revision.
    const changedLiveRev = `batch_${'a'.repeat(64)}` as const;
    const staleGate = await withTenantTx(
      runtimePool,
      scopeA1,
      (client) =>
        findPendingUnapprovedProposalInTx(
          client,
          scopeA1,
          changedLiveRev,
          plan!.proposedObligationIds,
        ),
      { readOnly: true },
    );
    expect(staleGate?.id).toBe(proposal.id);

    // Re-proposing supersedes the stale approved proposal and binds a fresh proposal to the new live revision
    const reproposed = await withTenantTx(
      runtimePool,
      scopeA1,
      (client) =>
        reproposeStaleReplacementBatchInTx(client, scopeA1, {
          priorProposal: staleGate!,
          liveBatchRevisionId: changedLiveRev,
          liveTotalAmountClp: plan!.totalAmountClp,
          bankFormat: 'cl_standard_csv_v1',
          actorId: 'cfo-a1',
          actorRole: 'cfo',
          now: new Date(),
        }),
      { serializeEntityWrites: true },
    );
    expect(reproposed.id).not.toBe(proposal.id);
    expect(reproposed.proposedBatchRevisionId).toBe(changedLiveRev);
    expect(reproposed.status).toBe('proposed');

    // Renewed approval for the exact new live revision clears the gate
    await withTenantTx(
      runtimePool,
      scopeA1,
      (client) =>
        approveReplacementBatchProposalInTx(client, scopeA1, {
          proposalId: reproposed.id,
          expectedBatchRevisionId: changedLiveRev,
          liveBatchRevisionId: changedLiveRev,
          actorId: 'cfo-a1',
          actorRole: 'cfo',
          rationale: 'Re-apruebo la nueva revisión vigente de la nómina de reemplazo',
          now: new Date(),
        }),
      { serializeEntityWrites: true },
    );
    const pendingAfterRenewedApproval = await withTenantTx(
      runtimePool,
      scopeA1,
      (client) =>
        findPendingUnapprovedProposalInTx(
          client,
          scopeA1,
          changedLiveRev,
          plan!.proposedObligationIds,
        ),
      { readOnly: true },
    );
    expect(pendingAfterRenewedApproval).toBeNull();

    // Set-based listBatchProposals returns both proposals with their full event trails
    const listed = await listBatchProposals(runtimePool, scopeA1, 20);
    expect(listed.length).toBeGreaterThanOrEqual(2);
    const listedReproposed = listed.find((p) => p.id === reproposed.id);
    expect(listedReproposed?.status).toBe('approved');
    expect(listedReproposed?.events.map((e) => e.eventType)).toEqual(['proposed', 'approved']);
    const listedOriginal = listed.find((p) => p.id === proposal.id);
    expect(listedOriginal?.status).toBe('superseded');
  });

  it('detects bank-settled batches via findBankSettledBatchesForObligationsInTx after settled_at_bank_confirmed reconciliation', async () => {
    const now = new Date();
    const issuedAt = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    const oSettled1 = await ingestObligation(runtimePool, scopeA1, {
      issuerRut: supplierRut,
      folio: `SET1-${crypto.randomUUID().slice(0, 6)}`,
      documentType: 'dte_33',
      amountClp: 800_000,
      issuedAt,
      effectiveAt: issuedAt,
      source: 'sii_rcv_csv',
      rawHash: crypto.randomBytes(32).toString('hex'),
    });
    const oSettled2 = await ingestObligation(runtimePool, scopeA1, {
      issuerRut: supplierRut,
      folio: `SET2-${crypto.randomUUID().slice(0, 6)}`,
      documentType: 'dte_33',
      amountClp: 400_000,
      issuedAt,
      effectiveAt: issuedAt,
      source: 'sii_rcv_csv',
      rawHash: crypto.randomBytes(32).toString('hex'),
    });
    await recordSourceSnapshot(runtimePool, scopeA1, {
      source: 'sii_rpetc',
      status: 'complete',
      windowStart: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000),
      windowEnd: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      effectiveAt: new Date(now.getTime() - 60_000),
      validUntil: new Date(now.getTime() + 6 * 60 * 60 * 1000),
      payloadSha256: crypto.randomBytes(32).toString('hex'),
    });
    const a1 = await evaluateAndPersistCession(runtimePool, scopeA1, oSettled1.obligationId);
    const a2 = await evaluateAndPersistCession(runtimePool, scopeA1, oSettled2.obligationId);
    const d1 = await recordDecision(runtimePool, scopeA1, {
      obligationId: oSettled1.obligationId,
      expectedAssessmentId: a1.id,
      actorId: 'cfo-a1',
      action: 'approve_for_payment',
      idempotencyKey: `set-d1-${crypto.randomUUID()}`,
      rationale: 'Aprobación para prueba settled_at_bank_confirmed',
    });
    const d2 = await recordDecision(runtimePool, scopeA1, {
      obligationId: oSettled2.obligationId,
      expectedAssessmentId: a2.id,
      actorId: 'cfo-a1',
      action: 'approve_for_payment',
      idempotencyKey: `set-d2-${crypto.randomUUID()}`,
      rationale: 'Aprobación para prueba settled_at_bank_confirmed',
    });

    const batch = await withTenantTx(
      runtimePool,
      scopeA1,
      async (client) => {
        const b = await recordPaymentBatch(client, scopeA1, {
          idempotencyKey: `set-batch-${crypto.randomUUID()}`,
          bankFormat: 'cl_standard_csv_v1',
          rowCount: 2,
          totalAmountClp: 1_200_000,
          csvSha256: crypto.randomBytes(32).toString('hex'),
          exportedByUserId: 'user-owner-a1',
          exportedByEmail: 'owner@a1.invalid',
          items: [
            {
              obligationId: oSettled1.obligationId,
              decisionId: d1.id,
              assessmentId: a1.id,
              grossAmountClp: 800_000,
              creditNoteDeductionClp: 0,
              netAmountClp: 800_000,
            },
            {
              obligationId: oSettled2.obligationId,
              decisionId: d2.id,
              assessmentId: a2.id,
              grossAmountClp: 400_000,
              creditNoteDeductionClp: 0,
              netAmountClp: 400_000,
            },
          ],
        });
        await recordExportedBatchReceiptInTx(client, scopeA1, {
          batchId: b.id,
          batchRevisionId: `batch_${'b'.repeat(64)}`,
          entityRut: entityRutA1,
          bankFormat: 'cl_standard_csv_v1',
          rowCount: 2,
          totalAmountClp: 1_200_000,
          csvSha256: b.csvSha256,
          exportedAtIso: b.recordedAt,
          exportedByActorRef: 'user-owner-a1',
        });
        return b;
      },
      { serializeEntityWrites: true },
    );

    // Post-export cession on oSettled1 -> reconcile as settled_at_bank_confirmed
    const snapCede = await recordSourceSnapshot(runtimePool, scopeA1, {
      source: 'sii_rpetc',
      status: 'complete',
      windowStart: new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000),
      windowEnd: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      effectiveAt: new Date(),
      validUntil: new Date(Date.now() + 6 * 60 * 60 * 1000),
      payloadSha256: crypto.randomBytes(32).toString('hex'),
    });
    await recordCessionEvidence(runtimePool, scopeA1, {
      obligationId: oSettled1.obligationId,
      sourceSnapshotId: snapCede.id,
      cessionaireRut: '96444333-1',
      cessionaireName: 'Factoring Settled S.A.',
      effectiveAt: new Date(),
    });
    await evaluateAndPersistCession(runtimePool, scopeA1, oSettled1.obligationId);

    await confirmPostExportBatchReconciliation(runtimePool, scopeA1, {
      batchId: batch.id,
      outcome: 'settled_at_bank_confirmed',
      rationale: 'Banco confirmó ejecución total de la nómina antes de la cartola',
      actorId: 'cfo-a1',
    });

    // Unaffected member oSettled2 is still detected as bank-settled!
    const settled = await withTenantTx(
      runtimePool,
      scopeA1,
      (client) =>
        findBankSettledBatchesForObligationsInTx(client, scopeA1, [oSettled2.obligationId]),
      { readOnly: true },
    );
    expect(settled).toEqual([{ batchId: batch.id, obligationIds: [oSettled2.obligationId] }]);
  });
});
