import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { evaluateReconciliationControl, type BankTransactionInput } from '@cotejo/core';
import {
  aggregateClpBankSnapshots,
  applyConfirmedRefundOffsetsToBankTxInputs,
  assertRuntimeRole,
  buildCombinedLegacyEvidenceProjection,
  coalesceVerifiedInstallmentOutflows,
  createPool,
  evaluateAndPersistCession,
  getObligationReconciliation,
  ingestBankStatementAndReconcile,
  ingestObligation,
  linkCreditNoteToObligation,
  listPendingBankOutflows,
  listReconciliationStatus,
  loadClpBankSnapshotsInTx,
  loadEffectiveRefundAttributionInTx,
  loadInstallmentBackedObligationIdsInTx,
  loadSemaforo,
  matchMovementIdentityToEvidence,
  queryObligationAsOf,
  recordCessionEvidence,
  recordDecision,
  recordSourceSnapshot,
  withTenantTx,
} from '../src/index.js';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';

describe('PostgreSQL 17 Control #2 Bank Reconciliation & FORCE RLS Integration', () => {
  let adminPool: pg.Pool;
  let runtimePool: pg.Pool;

  const tenantA = crypto.randomUUID();
  const entityA1 = crypto.randomUUID();
  const entityA2 = crypto.randomUUID();
  const tenantB = crypto.randomUUID();
  const entityB1 = crypto.randomUUID();

  beforeAll(async () => {
    adminPool = createPool(ADMIN_URL);
    runtimePool = createPool(RUNTIME_URL);

    await assertRuntimeRole(runtimePool, 'app_runtime');

    await adminPool.query(
      `INSERT INTO tenants (id, name) VALUES ($1, 'Recon Alfa'), ($2, 'Recon Beta')`,
      [tenantA, tenantB],
    );
    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES
         ($1, $2, 'Recon Alfa SpA', 'CL'),
         ($1, $3, 'Recon Alfa Sur Ltda', 'CL'),
         ($4, $5, 'Recon Beta S.A.', 'CL')`,
      [tenantA, entityA1, entityA2, tenantB, entityB1],
    );
  });

  afterAll(async () => {
    await runtimePool.end();
    await adminPool.end();
  });

  it('enforces No False Clean on partial snapshot, exact match -> clean, idempotent re-ingest, partial CN net payable, overpayment, duplicate payment, post-cession CN guard, and FORCE RLS isolation', async () => {
    const scopeA1 = { tenantId: tenantA, legalEntityId: entityA1 };
    const scopeA2 = { tenantId: tenantA, legalEntityId: entityA2 };
    const scopeB1 = { tenantId: tenantB, legalEntityId: entityB1 };

    // 1. Seed obligations in Entity A1 under app_runtime
    const oblExact = await ingestObligation(runtimePool, scopeA1, {
      issuerRut: '76086428-5',
      folio: '1001',
      documentType: 'dte_33',
      amountClp: 4_500_000,
      issuedAt: new Date('2026-11-01T12:00:00Z'),
      effectiveAt: new Date('2026-11-01T12:00:00Z'),
      source: 'sii_rcv',
      rawHash: `recon-1001-${tenantA}`,
    });

    const oblNetTarget = await ingestObligation(runtimePool, scopeA1, {
      issuerRut: '76555444-3',
      folio: '1002',
      documentType: 'dte_33',
      amountClp: 1_000_000,
      issuedAt: new Date('2026-11-02T12:00:00Z'),
      effectiveAt: new Date('2026-11-02T12:00:00Z'),
      source: 'sii_rcv',
      rawHash: `recon-1002-${tenantA}`,
    });

    const cnPartial = await ingestObligation(runtimePool, scopeA1, {
      issuerRut: '76555444-3',
      folio: '6102',
      documentType: 'dte_61',
      amountClp: 300_000,
      issuedAt: new Date('2026-11-03T12:00:00Z'),
      effectiveAt: new Date('2026-11-03T12:00:00Z'),
      source: 'sii_rcv',
      rawHash: `recon-6102-${tenantA}`,
    });

    const oblOverpayTarget = await ingestObligation(runtimePool, scopeA1, {
      issuerRut: '77234567-6',
      folio: '1003',
      documentType: 'dte_33',
      amountClp: 2_000_000,
      issuedAt: new Date('2026-11-02T12:00:00Z'),
      effectiveAt: new Date('2026-11-02T12:00:00Z'),
      source: 'sii_rcv',
      rawHash: `recon-1003-${tenantA}`,
    });

    const cnOverpay = await ingestObligation(runtimePool, scopeA1, {
      issuerRut: '77234567-6',
      folio: '6103',
      documentType: 'dte_61',
      amountClp: 500_000,
      issuedAt: new Date('2026-11-03T12:00:00Z'),
      effectiveAt: new Date('2026-11-03T12:00:00Z'),
      source: 'sii_rcv',
      rawHash: `recon-6103-${tenantA}`,
    });

    const oblDup = await ingestObligation(runtimePool, scopeA1, {
      issuerRut: '77890123-4',
      folio: '1004',
      documentType: 'dte_33',
      amountClp: 1_500_000,
      issuedAt: new Date('2026-11-02T12:00:00Z'),
      effectiveAt: new Date('2026-11-02T12:00:00Z'),
      source: 'sii_rcv',
      rawHash: `recon-1004-${tenantA}`,
    });

    const oblCeded = await ingestObligation(runtimePool, scopeA1, {
      issuerRut: '76999888-5',
      folio: '1005',
      documentType: 'dte_33',
      amountClp: 3_000_000,
      issuedAt: new Date('2026-11-01T12:00:00Z'),
      effectiveAt: new Date('2026-11-01T12:00:00Z'),
      source: 'sii_rcv',
      rawHash: `recon-1005-${tenantA}`,
    });

    const cnPostCession = await ingestObligation(runtimePool, scopeA1, {
      issuerRut: '76999888-5',
      folio: '6105',
      documentType: 'dte_61',
      amountClp: 400_000,
      issuedAt: new Date('2026-11-05T12:00:00Z'),
      effectiveAt: new Date('2026-11-05T12:00:00Z'),
      source: 'sii_rcv',
      rawHash: `recon-6105-${tenantA}`,
    });

    // Record RPETC cession on oblCeded BEFORE linking cnPostCession
    const rpetcSnap = await recordSourceSnapshot(runtimePool, scopeA1, {
      source: 'sii_rpetc',
      status: 'complete',
      windowStart: new Date('2026-01-01T00:00:00Z'),
      windowEnd: new Date(Date.now() + 24 * 60 * 60 * 1000),
      effectiveAt: new Date(),
      validUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
      payloadSha256: `rpetc-snap-${tenantA}`,
    });
    await recordCessionEvidence(runtimePool, scopeA1, {
      obligationId: oblCeded.obligationId,
      sourceSnapshotId: rpetcSnap.id,
      cessionaireRut: '96888777-K',
      cessionaireName: 'Factoring Austral S.A.',
      effectiveAt: new Date('2026-11-02T10:00:00Z'),
    });

    // 2. Credit note validation checks
    await expect(
      linkCreditNoteToObligation(runtimePool, scopeA1, {
        creditNoteObligationId: oblExact.obligationId,
        targetObligationId: oblNetTarget.obligationId,
      }),
    ).rejects.toThrow(/INVALID_CREDIT_NOTE_TYPE/);

    await expect(
      linkCreditNoteToObligation(runtimePool, scopeA1, {
        creditNoteObligationId: cnPartial.obligationId,
        targetObligationId: cnOverpay.obligationId,
      }),
    ).rejects.toThrow(/INVALID_TARGET_OBLIGATION_TYPE/);

    await expect(
      linkCreditNoteToObligation(runtimePool, scopeA1, {
        creditNoteObligationId: cnPartial.obligationId,
        targetObligationId: cnPartial.obligationId,
      }),
    ).rejects.toThrow(/INVALID_CREDIT_NOTE_LINK/);

    await expect(
      linkCreditNoteToObligation(runtimePool, scopeA1, {
        creditNoteObligationId: crypto.randomUUID(),
        targetObligationId: oblNetTarget.obligationId,
      }),
    ).rejects.toThrow(/OBLIGATION_NOT_FOUND/);

    // 3. Link partial credit notes idempotently
    const link1 = await linkCreditNoteToObligation(runtimePool, scopeA1, {
      creditNoteObligationId: cnPartial.obligationId,
      targetObligationId: oblNetTarget.obligationId,
    });
    expect(link1.alreadyLinked).toBe(false);
    expect(link1.assessment.assessment.netPayableClp).toBe(700_000);
    expect(link1.assessment.assessment.result).toBe('missing_evidence');
    expect(link1.assessment.assessment.reasonCode).toBe('BANK_SNAPSHOT_MISSING');

    // Re-linking same credit note must be idempotent (same linkId, 0 duplicates)
    const link1Repeat = await linkCreditNoteToObligation(runtimePool, scopeA1, {
      creditNoteObligationId: cnPartial.obligationId,
      targetObligationId: oblNetTarget.obligationId,
    });
    expect(link1Repeat.alreadyLinked).toBe(true);
    expect(link1Repeat.linkId).toBe(link1.linkId);

    const linkOverpay = await linkCreditNoteToObligation(runtimePool, scopeA1, {
      creditNoteObligationId: cnOverpay.obligationId,
      targetObligationId: oblOverpayTarget.obligationId,
    });
    expect(linkOverpay.assessment.assessment.netPayableClp).toBe(1_500_000);

    // Post-cession credit note triggers Ley 19.983 inoponibilidad guard immediately
    const linkPostCession = await linkCreditNoteToObligation(runtimePool, scopeA1, {
      creditNoteObligationId: cnPostCession.obligationId,
      targetObligationId: oblCeded.obligationId,
    });
    expect(linkPostCession.assessment.assessment.result).toBe('exception');
    expect(linkPostCession.assessment.assessment.reasonCode).toBe(
      'CREDIT_NOTE_INOPONIBLE_POST_CESSION',
    );
    expect(linkPostCession.assessment.assessment.cleanValidUntil).toBeNull();

    // 4. Partial bank_feed snapshot MUST NEVER produce clean (even for exact payment)
    const now = new Date();
    const validUntil = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    const partialRes = await ingestBankStatementAndReconcile(runtimePool, scopeA1, {
      status: 'partial',
      effectiveAt: now,
      validUntil,
      payloadSha256: `bank-partial-${tenantA}`,
      transactions: [
        {
          id: 'fit-exact-1001',
          fitId: 'fit-exact-1001',
          direction: 'outflow',
          amountClp: 4_500_000,
          postedAt: new Date('2026-11-04T15:00:00Z'),
          counterpartyRut: '76086428-5',
          description: 'Pago Factura Folio 1001',
          referenceFolio: '1001',
        },
      ],
    });
    const exactAfterPartial = partialRes.assessments.find(
      (a) => a.obligationId === oblExact.obligationId,
    )!;
    expect(exactAfterPartial.assessment.result).toBe('missing_evidence');
    expect(exactAfterPartial.assessment.reasonCode).toBe('BANK_SNAPSHOT_INCOMPLETE');
    expect(exactAfterPartial.assessment.cleanValidUntil).toBeNull();

    // 5. Complete fresh bank_feed snapshot covering exact, net-CN, gross overpayment, and duplicate payment
    const fullTxBatch = [
      {
        id: 'fit-exact-1001',
        fitId: 'fit-exact-1001',
        direction: 'outflow' as const,
        amountClp: 4_500_000,
        postedAt: new Date('2026-11-04T15:00:00Z'),
        counterpartyRut: '76086428-5',
        description: 'Pago Factura Folio 1001',
        referenceFolio: '1001',
      },
      {
        id: 'fit-net-1002',
        fitId: 'fit-net-1002',
        direction: 'outflow' as const,
        amountClp: 700_000,
        postedAt: new Date('2026-11-04T16:00:00Z'),
        counterpartyRut: '76555444-3',
        description: 'Pago Neto Factura Folio 1002',
        referenceFolio: '1002',
      },
      {
        id: 'fit-overpay-1003',
        fitId: 'fit-overpay-1003',
        direction: 'outflow' as const,
        amountClp: 2_000_000,
        postedAt: new Date('2026-11-04T17:00:00Z'),
        counterpartyRut: '77234567-6',
        description: 'Pago Bruto Factura Folio 1003',
        referenceFolio: '1003',
      },
      {
        id: 'fit-dup-1004-a',
        fitId: 'fit-dup-1004-a',
        direction: 'outflow' as const,
        amountClp: 1_500_000,
        postedAt: new Date('2026-11-04T18:00:00Z'),
        counterpartyRut: '77890123-4',
        description: 'Pago 1 Factura Folio 1004',
        referenceFolio: '1004',
      },
      {
        id: 'fit-dup-1004-b',
        fitId: 'fit-dup-1004-b',
        direction: 'outflow' as const,
        amountClp: 1_500_000,
        postedAt: new Date('2026-11-05T09:00:00Z'),
        counterpartyRut: '77890123-4',
        description: 'Pago 2 Factura Folio 1004',
        referenceFolio: '1004',
      },
    ];

    const completeRes = await ingestBankStatementAndReconcile(runtimePool, scopeA1, {
      status: 'complete',
      effectiveAt: new Date(),
      validUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
      payloadSha256: `bank-complete-${tenantA}`,
      transactions: fullTxBatch,
    });

    // fit-exact-1001 was already persisted during partial snapshot -> deduplicated!
    expect(completeRes.matchedCount).toBe(5);
    expect(completeRes.deduplicatedEvidenceCount).toBe(1);
    expect(completeRes.insertedEvidenceCount).toBe(4);

    const byId = new Map(completeRes.assessments.map((a) => [a.obligationId, a.assessment]));
    expect(byId.get(oblExact.obligationId)?.result).toBe('clean');
    expect(byId.get(oblExact.obligationId)?.reasonCode).toBe('RECONCILED_EXACT');
    expect(byId.get(oblExact.obligationId)?.cleanValidUntil).not.toBeNull();

    expect(byId.get(oblNetTarget.obligationId)?.result).toBe('clean');
    expect(byId.get(oblNetTarget.obligationId)?.reasonCode).toBe(
      'RECONCILED_WITH_PARTIAL_CREDIT_NOTE',
    );
    expect(byId.get(oblNetTarget.obligationId)?.cleanValidUntil).not.toBeNull();

    expect(byId.get(oblOverpayTarget.obligationId)?.result).toBe('exception');
    expect(byId.get(oblOverpayTarget.obligationId)?.reasonCode).toBe(
      'OVERPAYMENT_IGNORING_CREDIT_NOTE',
    );
    expect(byId.get(oblOverpayTarget.obligationId)?.cleanValidUntil).toBeNull();

    expect(byId.get(oblDup.obligationId)?.result).toBe('exception');
    expect(byId.get(oblDup.obligationId)?.reasonCode).toBe('DUPLICATE_PAYMENT_DETECTED');
    expect(byId.get(oblDup.obligationId)?.cleanValidUntil).toBeNull();

    expect(byId.get(oblCeded.obligationId)?.result).toBe('exception');
    expect(byId.get(oblCeded.obligationId)?.reasonCode).toBe(
      'CREDIT_NOTE_INOPONIBLE_POST_CESSION',
    );

    expect(byId.get(cnPartial.obligationId)?.result).toBe('not_applicable');

    // 6. Re-uploading exact same batch is strictly idempotent (0 new evidence rows, exact stays clean!)
    const reuploadRes = await ingestBankStatementAndReconcile(runtimePool, scopeA1, {
      status: 'complete',
      effectiveAt: new Date(),
      validUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
      payloadSha256: `bank-complete-${tenantA}`,
      transactions: fullTxBatch,
    });
    expect(reuploadRes.insertedEvidenceCount).toBe(0);
    expect(reuploadRes.deduplicatedEvidenceCount).toBe(5);
    const reuploadExact = reuploadRes.assessments.find(
      (a) => a.obligationId === oblExact.obligationId,
    )!;
    expect(reuploadExact.assessment.result).toBe('clean');

    // 7. Read models: listReconciliationStatus & getObligationReconciliation
    const allStatus = await listReconciliationStatus(runtimePool, scopeA1);
    expect(allStatus.latestBankSnapshot?.status).toBe('complete');
    expect(allStatus.items).toHaveLength(8);
    // Exception-first ordering: first items must be exceptions
    expect(allStatus.items[0]?.latestAssessment?.result).toBe('exception');

    const exceptionsOnly = await listReconciliationStatus(runtimePool, scopeA1, {
      results: ['exception'],
    });
    expect(exceptionsOnly.items.map((i) => i.folio).sort()).toEqual(['1003', '1004', '1005']);

    const singleDup = await getObligationReconciliation(
      runtimePool,
      scopeA1,
      oblDup.obligationId,
    );
    expect(singleDup).not.toBeNull();
    expect(singleDup?.item.matchedPayments).toHaveLength(2);
    expect(singleDup?.item.matchedPayments.every((p) => p.isDuplicateFlag)).toBe(true);

    const singleNet = await getObligationReconciliation(
      runtimePool,
      scopeA1,
      oblNetTarget.obligationId,
    );
    expect(singleNet?.item.creditNotesTotalClp).toBe(300_000);
    expect(singleNet?.item.netPayableClp).toBe(700_000);
    expect(singleNet?.item.linkedCreditNotes).toEqual([
      { obligationId: cnPartial.obligationId, folio: '6102', amountClp: 300_000 },
    ]);

    // 8. Append-only immutability: app_runtime CANNOT UPDATE or DELETE ledger tables
    await expect(
      withTenantTx(runtimePool, scopeA1, (client) =>
        client.query(`DELETE FROM obligation_links WHERE id = $1`, [link1.linkId]),
      ),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      withTenantTx(runtimePool, scopeA1, (client) =>
        client.query(`UPDATE evidence SET payload = '{}'::jsonb WHERE kind = 'bank_tx'`),
      ),
    ).rejects.toThrow(/permission denied/i);

    // 9. FORCE RLS isolation: Entity A2 & Tenant B see 0 snapshots, 0 items, and cannot link Tenant A's rows
    const statusA2 = await listReconciliationStatus(runtimePool, scopeA2);
    expect(statusA2.latestBankSnapshot).toBeNull();
    expect(statusA2.items).toEqual([]);
    expect(
      await getObligationReconciliation(runtimePool, scopeA2, oblExact.obligationId),
    ).toBeNull();

    const statusB1 = await listReconciliationStatus(runtimePool, scopeB1);
    expect(statusB1.latestBankSnapshot).toBeNull();
    expect(statusB1.items).toEqual([]);
    await expect(
      linkCreditNoteToObligation(runtimePool, scopeB1, {
        creditNoteObligationId: cnPartial.obligationId,
        targetObligationId: oblNetTarget.obligationId,
      }),
    ).rejects.toThrow(/OBLIGATION_NOT_FOUND/);
  }, 20_000);

  it('M8 Hardening: rejects cross-issuer credit notes, blocks double-allocation of a credit note across two invoices, and supersedes active approvals on DUPLICATE_PAYMENT_DETECTED / OVERPAYMENT_IGNORING_CREDIT_NOTE', async () => {
    const scopeA2 = { tenantId: tenantA, legalEntityId: entityA2 };

    const inv1 = await ingestObligation(runtimePool, scopeA2, {
      issuerRut: '76086428-5',
      folio: '8101',
      documentType: 'dte_33',
      amountClp: 1_000_000,
      issuedAt: new Date('2026-11-01T12:00:00Z'),
      effectiveAt: new Date('2026-11-01T12:00:00Z'),
      source: 'sii_rcv',
      rawHash: `recon-m8-8101-${tenantA}`,
    });
    const inv2 = await ingestObligation(runtimePool, scopeA2, {
      issuerRut: '76086428-5',
      folio: '8102',
      documentType: 'dte_33',
      amountClp: 1_000_000,
      issuedAt: new Date('2026-11-02T12:00:00Z'),
      effectiveAt: new Date('2026-11-02T12:00:00Z'),
      source: 'sii_rcv',
      rawHash: `recon-m8-8102-${tenantA}`,
    });
    const invOtherIssuer = await ingestObligation(runtimePool, scopeA2, {
      issuerRut: '77234567-6',
      folio: '8103',
      documentType: 'dte_33',
      amountClp: 1_000_000,
      issuedAt: new Date('2026-11-02T12:00:00Z'),
      effectiveAt: new Date('2026-11-02T12:00:00Z'),
      source: 'sii_rcv',
      rawHash: `recon-m8-8103-${tenantA}`,
    });
    const cnSameIssuer = await ingestObligation(runtimePool, scopeA2, {
      issuerRut: '76086428-5',
      folio: '68101',
      documentType: 'dte_61',
      amountClp: 200_000,
      issuedAt: new Date('2026-11-03T12:00:00Z'),
      effectiveAt: new Date('2026-11-03T12:00:00Z'),
      source: 'sii_rcv',
      rawHash: `recon-m8-68101-${tenantA}`,
    });

    // 1. Cross-issuer credit note MUST be rejected
    await expect(
      linkCreditNoteToObligation(runtimePool, scopeA2, {
        creditNoteObligationId: cnSameIssuer.obligationId,
        targetObligationId: invOtherIssuer.obligationId,
      }),
    ).rejects.toThrow(/CREDIT_NOTE_ISSUER_MISMATCH/);

    // 2. Link cnSameIssuer -> inv1 succeeds; double-allocating it to inv2 MUST fail!
    await linkCreditNoteToObligation(runtimePool, scopeA2, {
      creditNoteObligationId: cnSameIssuer.obligationId,
      targetObligationId: inv1.obligationId,
    });
    await expect(
      linkCreditNoteToObligation(runtimePool, scopeA2, {
        creditNoteObligationId: cnSameIssuer.obligationId,
        targetObligationId: inv2.obligationId,
      }),
    ).rejects.toThrow(/CREDIT_NOTE_ALREADY_ALLOCATED/);

    // 3. Approve both inv1 and inv2 on clean RPETC snapshot
    await recordSourceSnapshot(runtimePool, scopeA2, {
      source: 'sii_rpetc',
      status: 'complete',
      windowStart: new Date('2026-01-01T00:00:00Z'),
      windowEnd: new Date(Date.now() + 24 * 60 * 60 * 1000),
      effectiveAt: new Date(),
      validUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
      payloadSha256: `recon-m8-rpetc-${tenantA}`,
    });
    const a1 = await evaluateAndPersistCession(runtimePool, scopeA2, inv1.obligationId);
    const a2 = await evaluateAndPersistCession(runtimePool, scopeA2, inv2.obligationId);

    await recordDecision(runtimePool, scopeA2, {
      obligationId: inv1.obligationId,
      expectedAssessmentId: a1.id,
      actorId: 'cfo-m8',
      action: 'approve_for_payment',
      idempotencyKey: `approve-inv1-${inv1.obligationId}`,
      rationale: 'Clean RPETC',
    });
    await recordDecision(runtimePool, scopeA2, {
      obligationId: inv2.obligationId,
      expectedAssessmentId: a2.id,
      actorId: 'cfo-m8',
      action: 'approve_for_payment',
      idempotencyKey: `approve-inv2-${inv2.obligationId}`,
      rationale: 'Clean RPETC',
    });

    // 4. Ingest bank statement causing OVERPAYMENT_IGNORING_CREDIT_NOTE on inv1 (paid 1M instead of 800k)
    //    and DUPLICATE_PAYMENT_DETECTED on inv2 (paid 1M twice) -> both approvals MUST be superseded!
    const recon = await ingestBankStatementAndReconcile(runtimePool, scopeA2, {
      status: 'complete',
      effectiveAt: new Date(),
      validUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
      payloadSha256: `recon-m8-bank-${tenantA}`,
      transactions: [
        {
          id: 'fit-m8-overpay-inv1',
          fitId: 'fit-m8-overpay-inv1',
          direction: 'outflow',
          amountClp: 1_000_000,
          postedAt: new Date('2026-11-04T12:00:00Z'),
          counterpartyRut: '76086428-5',
          description: 'Pago bruto Folio 8101',
          referenceFolio: '8101',
        },
        {
          id: 'fit-m8-dup-inv2-a',
          fitId: 'fit-m8-dup-inv2-a',
          direction: 'outflow',
          amountClp: 1_000_000,
          postedAt: new Date('2026-11-04T13:00:00Z'),
          counterpartyRut: '76086428-5',
          description: 'Pago 1 Folio 8102',
          referenceFolio: '8102',
        },
        {
          id: 'fit-m8-dup-inv2-b',
          fitId: 'fit-m8-dup-inv2-b',
          direction: 'outflow',
          amountClp: 1_000_000,
          postedAt: new Date('2026-11-04T15:00:00Z'),
          counterpartyRut: '76086428-5',
          description: 'Pago 2 Folio 8102',
          referenceFolio: '8102',
        },
      ],
    });

    const stateInv1 = await queryObligationAsOf(
      runtimePool,
      scopeA2,
      inv1.obligationId,
      recon.recordedAt,
    );
    expect(stateInv1.decisions[0]?.status).toBe('superseded_by_recheck');

    const stateInv2 = await queryObligationAsOf(
      runtimePool,
      scopeA2,
      inv2.obligationId,
      recon.recordedAt,
    );
    expect(stateInv2.decisions[0]?.status).toBe('superseded_by_recheck');
  }, 20_000);

  it('checks duplicate amounts using original pre-refund debits before partial-refund offsets when coalescing installments', () => {
    const oblId = crypto.randomUUID();
    const snapId = crypto.randomUUID();
    const t0 = new Date('2026-11-01T12:00:00Z');
    const t1 = new Date('2026-11-02T12:00:00Z');
    const t2 = new Date('2026-11-03T12:00:00Z');
    const validUntil = new Date('2026-11-10T12:00:00Z');

    const obligation = {
      id: oblId,
      issuerRut: '76111222-8',
      folio: '9401',
      documentType: 'dte_33' as const,
      amountClp: 100_000,
      issuedAt: t0,
      effectiveAt: t0,
      recordedAt: t0,
    };
    const snapshots = [
      {
        id: snapId,
        source: 'bank_feed' as const,
        status: 'complete' as const,
        effectiveAt: t2,
        recordedAt: t2,
        validUntil,
      },
    ];

    // Case 1 (Codex P2): distinct 60k + 40k installments within 7 days, plus a 20k partial refund
    // reducing 60k -> 40k. Original debit amounts (60k vs 40k) differ, so they MUST coalesce to
    // 80k and NOT trigger phantom `DUPLICATE_PAYMENT_DETECTED`!
    const distinctRaw: BankTransactionInput[] = [
      {
        id: 'ev-inst-60',
        sourceSnapshotId: snapId,
        fitId: 'OP-INST-60',
        direction: 'outflow',
        amountClp: 60_000,
        postedAt: t1,
        recordedAt: t1,
        counterpartyRut: '76111222-8',
        counterpartyName: 'Proveedor Sintetico',
        description: 'Abono 1 Factura 9401',
        referenceFolio: '9401',
        matchedObligationId: oblId,
        reversed: false,
      },
      {
        id: 'ev-inst-40',
        sourceSnapshotId: snapId,
        fitId: 'OP-INST-40',
        direction: 'outflow',
        amountClp: 40_000,
        postedAt: t2,
        recordedAt: t2,
        counterpartyRut: '76111222-8',
        counterpartyName: 'Proveedor Sintetico',
        description: 'Abono 2 Factura 9401',
        referenceFolio: '9401',
        matchedObligationId: oblId,
        reversed: false,
      },
    ];

    const distinctAdjusted = applyConfirmedRefundOffsetsToBankTxInputs(distinctRaw, {
      reversedAmountByEvidenceId: new Map([['ev-inst-60', 20_000]]),
    });
    const distinctCoalesced = coalesceVerifiedInstallmentOutflows(
      distinctAdjusted,
      new Map([[oblId, 100_000]]),
      new Set([oblId]),
    );
    expect(distinctCoalesced).toHaveLength(1);
    expect(distinctCoalesced[0]!.amountClp).toBe(80_000);

    const priorDecisionId = crypto.randomUUID();
    const priorDecisions = [
      {
        id: priorDecisionId,
        assessmentId: crypto.randomUUID(),
        assessmentResult: 'clean' as const,
        action: 'approve_for_payment' as const,
        status: 'active' as const,
        recordedAt: t0,
      },
    ];

    const distinctAssessment = evaluateReconciliationControl({
      obligation,
      asOfRecordedAt: t2,
      evaluatedAt: t2,
      snapshots,
      bankTransactions: distinctCoalesced,
      creditNotes: [],
      cessions: [],
      priorDecisions,
    });
    expect(distinctAssessment.reasonCode).toBe('UNDERPAYMENT_OR_PARTIAL_PAYMENT');
    expect(distinctAssessment.reasonCode).not.toBe('DUPLICATE_PAYMENT_DETECTED');
    expect(distinctAssessment.totalPaidClp).toBe(80_000);

    // Case 1b: with a 3rd distinct 20k installment completing full 100k settlement after the
    // 20k partial refund on the 60k debit -> coalesces cleanly to 100k (`clean`, zero approval
    // supersession, zero phantom `DUPLICATE_PAYMENT_DETECTED`).
    const fullDistinctAdjusted = applyConfirmedRefundOffsetsToBankTxInputs(
      [
        ...distinctRaw,
        {
          ...distinctRaw[1]!,
          id: 'ev-inst-20',
          fitId: 'OP-INST-20',
          amountClp: 20_000,
        },
      ],
      { reversedAmountByEvidenceId: new Map([['ev-inst-60', 20_000]]) },
    );
    const fullDistinctCoalesced = coalesceVerifiedInstallmentOutflows(
      fullDistinctAdjusted,
      new Map([[oblId, 100_000]]),
      new Set([oblId]),
    );
    expect(fullDistinctCoalesced).toHaveLength(1);
    expect(fullDistinctCoalesced[0]!.amountClp).toBe(100_000);
    const fullDistinctAssessment = evaluateReconciliationControl({
      obligation,
      asOfRecordedAt: t2,
      evaluatedAt: t2,
      snapshots,
      bankTransactions: fullDistinctCoalesced,
      creditNotes: [],
      cessions: [],
      priorDecisions,
    });
    expect(fullDistinctAssessment.result).toBe('clean');
    expect(fullDistinctAssessment.invalidatesPriorDecisionIds).toEqual([]);

    // Case 2 (inverse safety check): genuine duplicate 60k + 60k debits within 7 days where a
    // 20k partial refund reduces the first 60k -> 40k (projected 40k + 60k = 100k <= netPayable).
    // Original debit amounts (60k vs 60k) ARE identical, so they MUST NOT coalesce and Control #2
    // MUST still flag `DUPLICATE_PAYMENT_DETECTED` and invalidate active approvals!
    const dupRaw: BankTransactionInput[] = [
      distinctRaw[0]!,
      {
        ...distinctRaw[1]!,
        id: 'ev-dup-60',
        fitId: 'OP-DUP-60',
        amountClp: 60_000,
      },
    ];
    const dupAdjusted = applyConfirmedRefundOffsetsToBankTxInputs(dupRaw, {
      reversedAmountByEvidenceId: new Map([['ev-inst-60', 20_000]]),
    });
    const dupCoalesced = coalesceVerifiedInstallmentOutflows(
      dupAdjusted,
      new Map([[oblId, 100_000]]),
      new Set([oblId]),
    );
    expect(dupCoalesced).toHaveLength(2);

    const dupAssessment = evaluateReconciliationControl({
      obligation,
      asOfRecordedAt: t2,
      evaluatedAt: t2,
      snapshots,
      bankTransactions: dupCoalesced,
      creditNotes: [],
      cessions: [],
      priorDecisions,
    });
    expect(dupAssessment.result).toBe('exception');
    expect(dupAssessment.reasonCode).toBe('DUPLICATE_PAYMENT_DETECTED');
    expect(dupAssessment.invalidatesPriorDecisionIds).toEqual([priorDecisionId]);
  });

  it('wires company CL_RUT from tax_identifiers into bank statement matching, pending outflows, and Semaforo holds under PG17 FORCE RLS isolation', async () => {
    const scopeA2 = { tenantId: tenantA, legalEntityId: entityA2 };
    const scopeB1 = { tenantId: tenantB, legalEntityId: entityB1 };
    const companyRut = '76111222-8';
    const otherEntityRut = '77999888-6';
    const supplierRut = '76086428-5';

    // Seed entityA2's CL_RUT, and seed entityB1 with a NEWER recorded_at so any RLS leak
    // in `ORDER BY recorded_at DESC LIMIT 1` would immediately bleed entityB1's RUT into scopeA2.
    await adminPool.query(
      `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value, recorded_at)
       VALUES
         ($1, $2, $3, 'CL_RUT', $4, now() - interval '1 minute'),
         ($5, $6, $7, 'CL_RUT', $8, now())`,
      [
        tenantA,
        entityA2,
        crypto.randomUUID(),
        companyRut,
        tenantB,
        entityB1,
        crypto.randomUUID(),
        otherEntityRut,
      ],
    );

    // Verify PostgreSQL 17+, non-superuser/non-bypassrls runtime role, effective FORCE RLS on all
    // touched ledger tables, and strict cross-entity isolation on tax_identifiers inside withTenantTx.
    await withTenantTx(
      runtimePool,
      scopeA2,
      async (client) => {
        const verRes = await client.query<{ version_num: number; rolsuper: boolean; rolbypassrls: boolean }>(
          `SELECT current_setting('server_version_num')::int AS version_num,
                  rolsuper,
                  rolbypassrls
             FROM pg_roles
            WHERE rolname = current_user`,
        );
        expect(verRes.rows[0]!.version_num).toBeGreaterThanOrEqual(170000);
        expect(verRes.rows[0]!.rolsuper).toBe(false);
        expect(verRes.rows[0]!.rolbypassrls).toBe(false);

        const rlsTables = [
          'tax_identifiers',
          'obligations',
          'evidence',
          'unmatched_bank_outflows',
          'assessments',
        ];
        const rlsRes = await client.query<{
          relname: string;
          relrowsecurity: boolean;
          relforcerowsecurity: boolean;
        }>(
          `SELECT relname, relrowsecurity, relforcerowsecurity
             FROM pg_class
            WHERE relname = ANY($1::text[])
              AND relnamespace = 'public'::regnamespace
            ORDER BY relname ASC`,
          [rlsTables],
        );
        expect(rlsRes.rows).toHaveLength(rlsTables.length);
        for (const row of rlsRes.rows) {
          expect(row.relrowsecurity, `${row.relname} relrowsecurity`).toBe(true);
          expect(row.relforcerowsecurity, `${row.relname} relforcerowsecurity`).toBe(true);
        }

        const visibleA2 = await client.query<{ legal_entity_id: string; value: string }>(
          `SELECT legal_entity_id, value FROM tax_identifiers WHERE scheme = 'CL_RUT'`,
        );
        expect(visibleA2.rows).toEqual([{ legal_entity_id: entityA2, value: companyRut }]);
      },
      { readOnly: true },
    );

    await withTenantTx(
      runtimePool,
      scopeB1,
      async (client) => {
        const visibleB1 = await client.query<{ legal_entity_id: string; value: string }>(
          `SELECT legal_entity_id, value FROM tax_identifiers WHERE scheme = 'CL_RUT'`,
        );
        expect(visibleB1.rows).toEqual([{ legal_entity_id: entityB1, value: otherEntityRut }]);
      },
      { readOnly: true },
    );

    const oblUnique = await ingestObligation(runtimePool, scopeA2, {
      issuerRut: supplierRut,
      folio: '2001',
      documentType: 'dte_33',
      amountClp: 850_000,
      issuedAt: new Date('2026-11-01T12:00:00Z'),
      effectiveAt: new Date('2026-11-01T12:00:00Z'),
      source: 'sii_rcv',
      rawHash: `recon-company-rut-2001-${tenantA}`,
    });
    const oblAmb1 = await ingestObligation(runtimePool, scopeA2, {
      issuerRut: supplierRut,
      folio: '2002',
      documentType: 'dte_33',
      amountClp: 400_000,
      issuedAt: new Date('2026-11-02T12:00:00Z'),
      effectiveAt: new Date('2026-11-02T12:00:00Z'),
      source: 'sii_rcv',
      rawHash: `recon-company-rut-2002-${tenantA}`,
    });
    const oblAmb2 = await ingestObligation(runtimePool, scopeA2, {
      issuerRut: supplierRut,
      folio: '2003',
      documentType: 'dte_33',
      amountClp: 400_000,
      issuedAt: new Date('2026-11-03T12:00:00Z'),
      effectiveAt: new Date('2026-11-03T12:00:00Z'),
      source: 'sii_rcv',
      rawHash: `recon-company-rut-2003-${tenantA}`,
    });
    const oblDupPartial = await ingestObligation(runtimePool, scopeA2, {
      issuerRut: supplierRut,
      folio: '2004',
      documentType: 'dte_33',
      amountClp: 100_000,
      issuedAt: new Date('2026-11-01T12:00:00Z'),
      effectiveAt: new Date('2026-11-01T12:00:00Z'),
      source: 'sii_rcv',
      rawHash: `recon-company-rut-2004-${tenantA}`,
    });
    const oblForeignRut = await ingestObligation(runtimePool, scopeA2, {
      issuerRut: supplierRut,
      folio: '2005',
      documentType: 'dte_33',
      amountClp: 320_000,
      issuedAt: new Date('2026-11-01T12:00:00Z'),
      effectiveAt: new Date('2026-11-01T12:00:00Z'),
      source: 'sii_rcv',
      rawHash: `recon-company-rut-2005-${tenantA}`,
    });

    const now = new Date();
    const ingestRes = await ingestBankStatementAndReconcile(runtimePool, scopeA2, {
      status: 'complete',
      payloadSha256: `bank-company-rut-${tenantA}`,
      effectiveAt: now,
      validUntil: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      transactions: [
        {
          id: 'tx-sender-in-desc-exact',
          fitId: `FIT-SENDER-EXACT-${tenantA}`,
          direction: 'outflow',
          amountClp: 850_000,
          postedAt: new Date('2026-11-04T15:00:00Z'),
          counterpartyRut: supplierRut,
          description: 'TEF origen 76.111.222-8 Pago Factura 2001',
        },
        {
          id: 'tx-sender-in-desc-ambig',
          fitId: `FIT-SENDER-AMBIG-${tenantA}`,
          direction: 'outflow',
          amountClp: 400_000,
          postedAt: new Date('2026-11-04T16:00:00Z'),
          counterpartyRut: supplierRut,
          description: 'TEF origen 76.111.222-8 pago sin referencia',
        },
        {
          id: 'tx-sender-dup-alloc-50',
          fitId: `FIT-SENDER-DUP-A-${tenantA}`,
          direction: 'outflow',
          amountClp: 50_000,
          postedAt: new Date('2026-11-03T15:00:00Z'),
          counterpartyRut: supplierRut,
          description: 'TEF origen 76.111.222-8 Pago Factura 2004',
        },
        {
          id: 'tx-sender-dup-unalloc-50',
          fitId: `FIT-SENDER-DUP-B-${tenantA}`,
          direction: 'outflow',
          amountClp: 50_000,
          postedAt: new Date('2026-11-04T15:00:00Z'),
          counterpartyRut: supplierRut,
          description: 'TEF origen 76.111.222-8 abono sin folio',
        },
        {
          // Mentions entityB1's RUT (77.999.888-6), which MUST NOT be stripped as entityA2's companyRut.
          id: 'tx-other-entity-rut-in-desc',
          fitId: `FIT-OTHER-ENTITY-RUT-${tenantA}`,
          direction: 'outflow',
          amountClp: 320_000,
          postedAt: new Date('2026-11-04T17:00:00Z'),
          counterpartyRut: supplierRut,
          description: 'TEF origen 77.999.888-6 Pago Factura 2005',
        },
      ],
    });

    expect(ingestRes.matchedCount).toBe(2);
    expect(ingestRes.ambiguousTransactions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          transactionId: 'tx-sender-in-desc-ambig',
          candidateObligationIds: [oblAmb1.obligationId, oblAmb2.obligationId].sort(),
          reason: 'MULTIPLE_OBLIGATIONS_MATCH_AMOUNT_AND_RUT',
        }),
        expect.objectContaining({
          transactionId: 'tx-other-entity-rut-in-desc',
          candidateObligationIds: [oblForeignRut.obligationId],
          reason: 'MULTIPLE_OBLIGATIONS_MATCH_FOLIO_AND_RUT',
        }),
      ]),
    );
    const exactAss = ingestRes.assessments.find((a) => a.obligationId === oblUnique.obligationId);
    expect(exactAss?.assessment.result).toBe('clean');
    expect(exactAss?.assessment.reasonCode).toBe('RECONCILED_EXACT');

    const dupPartialAss = ingestRes.assessments.find(
      (a) => a.obligationId === oblDupPartial.obligationId,
    );
    expect(dupPartialAss?.assessment.result).toBe('exception');
    expect(dupPartialAss?.assessment.reasonCode).toBe('DUPLICATE_PAYMENT_DETECTED');

    const pending = await listPendingBankOutflows(runtimePool, scopeA2);
    const pendingAmbig = pending.find((p) => p.fitId === `FIT-SENDER-AMBIG-${tenantA}`);
    expect(pendingAmbig?.candidateObligationIds).toEqual(
      [oblAmb1.obligationId, oblAmb2.obligationId].sort(),
    );
    const pendingForeignRut = pending.find((p) => p.fitId === `FIT-OTHER-ENTITY-RUT-${tenantA}`);
    expect(pendingForeignRut?.candidateObligationIds).toEqual([oblForeignRut.obligationId]);

    const semaforo = await loadSemaforo(runtimePool, scopeA2, { limit: 10 });
    const byId = new Map(semaforo.items.map((item) => [item.obligationId, item]));
    expect(byId.get(oblUnique.obligationId)?.readiness.state).toBe('pagada');
    expect(byId.get(oblDupPartial.obligationId)?.readiness.state).toBe('duplicada');
    expect(byId.get(oblAmb1.obligationId)?.readiness.blockers).toContain('AMBIGUOUS_BANK_PAYMENT');
    expect(byId.get(oblAmb2.obligationId)?.readiness.blockers).toContain('AMBIGUOUS_BANK_PAYMENT');
    expect(byId.get(oblForeignRut.obligationId)?.readiness.state).toBe('retenida');
    expect(byId.get(oblForeignRut.obligationId)?.readiness.blockers).toContain('AMBIGUOUS_BANK_PAYMENT');
  });

  it('enforces unified canonical bank-evidence projection: currency-isolated FITID matching, exact accountKey preference, combined legacy+batch refund/installment queries, and per-account CLP snapshot completeness under PG17 FORCE RLS', async () => {
    const scopeIso = { tenantId: tenantA, legalEntityId: entityA2 };
    const t0 = new Date('2026-12-01T10:00:00Z');
    const t1 = new Date('2026-12-02T10:00:00Z');
    const t2 = new Date('2026-12-03T10:00:00Z');
    const t3 = new Date('2026-12-04T10:00:00Z');

    // 1. Canonical helper unit invariants: currency isolation + accountKey preference
    const legacyEv = {
      id: 'ev-legacy-clp',
      obligation_id: 'obl-1',
      payload: {
        txId: 'OP-UNIFY-1',
        fitId: 'OP-UNIFY-1',
        direction: 'outflow' as const,
        amountClp: 50_000,
        postedAt: t1.toISOString(),
        counterpartyRut: '76111222-8',
        counterpartyName: 'Proveedor Sintetico',
        description: 'Legacy CLP payment',
        referenceFolio: '1',
        matchStrategy: 'folio_and_rut' as const,
      },
      effective_at: t1,
      recorded_at: t1,
    };
    const acctBEv = {
      ...legacyEv,
      id: 'ev-acct-b-clp',
      payload: { ...legacyEv.payload, accountKey: 'cta-clp-b' },
    };

    // USD movement with identical FITID MUST NEVER match CLP legacy evidence
    expect(
      matchMovementIdentityToEvidence(
        {
          fitId: 'OP-UNIFY-1',
          accountKey: 'cta-usd-1',
          currency: 'USD',
          rawHash: null,
          occurrenceIndex: null,
        },
        [legacyEv, acctBEv],
      ),
    ).toBeNull();

    // CLP movement for cta-clp-b MUST prefer exact accountKey match over legacy null accountKey
    expect(
      matchMovementIdentityToEvidence(
        {
          fitId: 'OP-UNIFY-1',
          accountKey: 'cta-clp-b',
          currency: 'CLP',
          rawHash: null,
          occurrenceIndex: null,
        },
        [legacyEv, acctBEv],
      )?.id,
    ).toBe('ev-acct-b-clp');

    // buildCombinedLegacyEvidenceProjection keeps USD allocation from hiding legacy CLP payment
    const combinedWithUsd = buildCombinedLegacyEvidenceProjection(
      [
        {
          id: 'alloc-usd',
          movementId: 'mov-usd',
          obligationId: 'obl-1',
          batchId: null,
          allocationKind: 'payment_match',
          matchRule: 'unique_exact_net_amount_and_rut',
          allocatedAmountClp: 50_000,
          candidateObligationIds: ['obl-1'],
          ambiguityReason: null,
          resolutionType: null,
          causeCode: 'TEST',
          rationale: null,
          actorId: 'system',
          supersedesAllocationId: null,
          recordedAt: t2,
        },
      ],
      new Map([
        [
          'mov-usd',
          {
            fitId: 'OP-UNIFY-1',
            accountKey: 'cta-usd-1',
            currency: 'USD',
            rawHash: null,
            occurrenceIndex: null,
          },
        ],
      ]),
      [legacyEv],
    );
    expect(combinedWithUsd.representedEvidenceIds.size).toBe(0);
    expect(combinedWithUsd.legacyOpeningAllocations).toHaveLength(1);
    expect(combinedWithUsd.legacyOpeningAllocations[0]!.allocatedAmountClp).toBe(50_000);

    // Per-account CLP snapshot aggregation preserves worst status & earliest validUntil
    const agg = aggregateClpBankSnapshots([
      {
        id: 'snap-b-complete',
        status: 'complete',
        account_key: 'cta-clp-b',
        effective_at: t3,
        recorded_at: t3,
        valid_until: new Date('2026-12-20T00:00:00Z'),
      },
      {
        id: 'snap-a-partial',
        status: 'partial',
        account_key: 'cta-clp-a',
        effective_at: t1,
        recorded_at: t1,
        valid_until: new Date('2026-12-05T00:00:00Z'),
      },
    ]);
    expect(agg.latestSummary?.status).toBe('partial');
    expect(agg.latestSummary?.validUntil.toISOString()).toBe('2026-12-05T00:00:00.000Z');
    expect(agg.snapshotsForControl2[0]?.status).toBe('partial');
    expect(agg.snapshotsForControl2[0]?.validUntil.toISOString()).toBe('2026-12-05T00:00:00.000Z');

    // 2. PG17 + FORCE RLS check: USD movement sharing FITID with legacy CLP payment MUST NOT
    //    collide inside loadEffectiveRefundAttributionInTx or loadInstallmentBackedObligationIdsInTx
    const oblIso = await ingestObligation(runtimePool, scopeIso, {
      issuerRut: '76222333-4',
      folio: '9910',
      documentType: 'dte_33',
      amountClp: 100_000,
      issuedAt: t0,
      effectiveAt: t0,
      source: 'sii_rcv',
      rawHash: `unify-iso-9910-${tenantA}`,
    });
    const sharedFitId = `OP-UNIFY-FX-COLLISION-${tenantA}`;
    const snapClp = await recordSourceSnapshot(runtimePool, scopeIso, {
      source: 'bank_feed',
      status: 'complete',
      effectiveAt: t1,
      validUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
      payloadSha256: `unify-clp-${tenantA}`,
    });

    await ingestBankStatementAndReconcile(runtimePool, scopeIso, {
      status: 'complete',
      payloadSha256: `unify-legacy-stmt-${tenantA}`,
      effectiveAt: t1,
      validUntil: new Date(Date.now() + 24 * 60 * 60 * 1000),
      transactions: [
        {
          id: 'tx-unify-legacy-clp',
          fitId: sharedFitId,
          direction: 'outflow',
          amountClp: 100_000,
          postedAt: t1,
          counterpartyRut: '76222333-4',
          description: 'Pago Factura 9910',
          referenceFolio: '9910',
        },
      ],
    });

    await withTenantTx(runtimePool, scopeIso, async (client) => {
      // Seed a USD statement snapshot + movement with identical FITID, plus a CLP refund
      const usdSnapId = crypto.randomUUID();
      const usdMovId = crypto.randomUUID();
      const clpRefMovId = crypto.randomUUID();

      await client.query(
        `INSERT INTO source_snapshots
          (tenant_id, legal_entity_id, id, source, status, account_key, currency, effective_at, recorded_at, valid_until, payload_sha256)
         VALUES ($1, $2, $3, 'bank_feed', 'complete', 'cta-usd-iso', 'USD', $4, $4, $5, $6)`,
        [
          scopeIso.tenantId,
          scopeIso.legalEntityId,
          usdSnapId,
          t2,
          new Date(Date.now() + 24 * 60 * 60 * 1000),
          `unify-usd-${tenantA}`,
        ],
      );
      await client.query(
        `INSERT INTO bank_statement_movements
          (tenant_id, legal_entity_id, id, source_snapshot_id, account_key, currency, fit_id, dedup_key,
           direction, movement_kind, amount_clp, posted_at, counterparty_rut, counterparty_name, description, recorded_at)
         VALUES
          ($1, $2, $3, $4, 'cta-usd-iso', 'USD', $5, $6, 'outflow', 'payment_outflow', 100000, $7, '76222333-4', 'USD Wire', 'FX wire same fitId', $7),
          ($1, $2, $8, $9, 'cta-clp-iso', 'CLP', $10, $11, 'inflow', 'refund_or_return_inflow', 100000, $12, '76222333-4', 'Refund', 'Devolucion 9910', $12)`,
        [
          scopeIso.tenantId,
          scopeIso.legalEntityId,
          usdMovId,
          usdSnapId,
          sharedFitId,
          `fitId:${sharedFitId}`,
          t3,
          clpRefMovId,
          snapClp.id,
          `OP-UNIFY-REF-${tenantA}`,
          `fitId:OP-UNIFY-REF-${tenantA}`,
          t2,
        ],
      );
      await client.query(
        `INSERT INTO reconciliation_allocations
          (tenant_id, legal_entity_id, id, movement_id, obligation_id, batch_id, allocation_kind, match_rule,
           allocated_amount_clp, candidate_obligation_ids, cause_code, actor_id, recorded_at)
         VALUES
          ($1, $2, $3, $4, $5, NULL, 'payment_match', 'unique_exact_net_amount_and_rut', 100000, $6::uuid[], 'TEST_USD_COLLISION', 'system', $7),
          ($1, $2, $8, $9, $5, NULL, 'refund_return', 'unique_folio_and_rut', 100000, $6::uuid[], 'TEST_CLP_REFUND', 'system', $7)`,
        [
          scopeIso.tenantId,
          scopeIso.legalEntityId,
          crypto.randomUUID(),
          usdMovId,
          oblIso.obligationId,
          [oblIso.obligationId],
          t3,
          crypto.randomUUID(),
          clpRefMovId,
        ],
      );

      // USD allocation MUST NOT count as installment backing for the CLP obligation
      const backed = await loadInstallmentBackedObligationIdsInTx(client, {
        obligationIds: [oblIso.obligationId],
      });
      expect(backed.has(oblIso.obligationId)).toBe(false);

      // CLP refund (t2) MUST reverse the legacy CLP payment (t1), NOT link to the USD movement (t3)
      const refundAttr = await loadEffectiveRefundAttributionInTx(client, {
        obligationIds: [oblIso.obligationId],
      });
      expect(refundAttr.refundedByObligation.get(oblIso.obligationId)).toBe(100_000);
      expect([...refundAttr.reversedAmountByEvidenceId.values()]).toEqual([100_000]);

      // Canonical CLP snapshot loader sees only CLP accounts (never USD)
      const clpSnaps = await loadClpBankSnapshotsInTx(client);
      expect(clpSnaps.snapshotsForControl2.every((s) => s.id !== usdSnapId)).toBe(true);
    });
  });
});
