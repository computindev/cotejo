import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import {
  PORTABLE_EXPORT_FORMAT_MAJOR,
  PORTABLE_EXPORT_FORMAT_MINOR,
  compareInstallationSnapshots,
  type RcvReading,
} from '@cotejo/core';
import {
  assertRuntimeRole,
  createPool,
  dismissBankPayment,
  evaluateAndPersistCession,
  exportPortableEntityBundle,
  getBatchReconciliationOverview,
  importStatementForBatchReconciliation,
  ingestBankStatementAndReconcile,
  ingestObligation,
  loadReadinessFactsInTx,
  loadSemaforo,
  recordDecision,
  recordSourceSnapshot,
  restorePortableEntityBundle,
  reviewBankPayments,
  snapshotInstallationDomainState,
  withTenantTx,
  type TenantScope,
} from '../src/index.js';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';

describe('PostgreSQL 17 Unified Bank Payment Reviews, Dismissals, RCV Reading & Portable Export v1.2 (FORCE RLS app_runtime)', () => {
  let adminPool: pg.Pool;
  let runtimePool: pg.Pool;

  const companyRut = '77420001-0';
  const supplierARut = '76555444-6';
  const supplierBRut = '76888999-6';
  const unlistedRut = '76111999-0';

  beforeAll(async () => {
    adminPool = createPool(ADMIN_URL);
    runtimePool = createPool(RUNTIME_URL);
    await assertRuntimeRole(runtimePool, 'app_runtime');
  });

  afterAll(async () => {
    await runtimePool?.end();
    await adminPool?.end();
  });

  async function seedEntity(legalName = 'Comercial Unificada Sintetica SpA', rut: string | null = companyRut) {
    const tenantId = crypto.randomUUID();
    const legalEntityId = crypto.randomUUID();
    await adminPool.query(`INSERT INTO tenants (id, name) VALUES ($1, $2)`, [tenantId, `${legalName} Org`]);
    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES ($1, $2, $3, 'CL')`,
      [tenantId, legalEntityId, legalName],
    );
    if (rut) {
      await adminPool.query(
        `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
         VALUES ($1, $2, $3, 'CL_RUT', $4)`,
        [tenantId, legalEntityId, crypto.randomUUID(), rut],
      );
    }
    return { tenantId, legalEntityId };
  }

  it('enforces PG17 FORCE RLS cross-tenant isolation, active GUCs, and append-only immutability (zero UPDATE/DELETE) on bank_payment_reviews and bank_payment_dismissals', async () => {
    const scopeA = await seedEntity();
    const scopeB = await seedEntity('Otra Empresa Aislada SpA', '77429999-0');

    // Hard Invariant #3: verify PG 17, active tenant/entity GUCs, and effective FORCE RLS inside withTenantTx under app_runtime
    const rlsProof = await withTenantTx(runtimePool, scopeA, async (client) => {
      const envRes = await client.query<{
        ver_num: string;
        tenant_guc: string;
        entity_guc: string;
        current_usr: string;
      }>(
        `SELECT current_setting('server_version_num') AS ver_num,
                current_setting('app.tenant_id', true) AS tenant_guc,
                current_setting('app.legal_entity_id', true) AS entity_guc,
                current_user AS current_usr`,
      );
      const clsRes = await client.query<{
        relname: string;
        relrowsecurity: boolean;
        relforcerowsecurity: boolean;
      }>(
        `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
           FROM pg_class c
           JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public'
            AND c.relname = ANY($1::text[])
          ORDER BY c.relname`,
        [
          [
            'bank_payment_dismissals',
            'bank_payment_reviews',
            'bank_statement_movements',
            'reconciliation_allocations',
            'source_snapshots',
          ],
        ],
      );
      return { env: envRes.rows[0]!, tables: clsRes.rows };
    });
    const pgVersionNum = Number(rlsProof.env.ver_num);
    expect(pgVersionNum).toBeGreaterThanOrEqual(170000);
    expect(pgVersionNum).toBeLessThan(180000);
    expect(rlsProof.env.current_usr).toBe('app_runtime');
    expect(rlsProof.env.tenant_guc).toBe(scopeA.tenantId);
    expect(rlsProof.env.entity_guc).toBe(scopeA.legalEntityId);
    expect(rlsProof.tables).toHaveLength(5);
    for (const tbl of rlsProof.tables) {
      expect(tbl.relrowsecurity).toBe(true);
      expect(tbl.relforcerowsecurity).toBe(true);
    }

    const now = new Date();
    const issuedAt = new Date(now.getTime() - 10 * 86_400_000);
    const postedAt = new Date(now.getTime() - 2 * 86_400_000);

    const obl = await ingestObligation(runtimePool, scopeA, {
      issuerRut: supplierARut,
      folio: '9101',
      documentType: 'dte_33',
      amountClp: 500_000,
      issuedAt,
      effectiveAt: issuedAt,
      siiReceivedAt: issuedAt,
      source: 'sii_rcv',
      rawHash: '1'.repeat(64),
      issuerName: 'Proveedor A Sintetico SpA',
    });

    const stmt = await ingestBankStatementAndReconcile(runtimePool, scopeA, {
      status: 'complete',
      effectiveAt: now,
      validUntil: new Date(now.getTime() + 12 * 3_600_000),
      payloadSha256: '2'.repeat(64),
      windowStart: new Date(now.getTime() - 30 * 86_400_000),
      windowEnd: now,
      accountKey: 'acct-unified-clp',
      recordedBy: 'cfo@unificada.test',
      transactions: [
        {
          id: 'tx-unmatched-1',
          direction: 'outflow',
          amountClp: 500_000,
          postedAt,
          counterpartyRut: supplierARut,
          counterpartyName: 'Proveedor A Sintetico SpA',
          description: 'Transferencia sin folio claro',
          ruts: [{ rut: supplierARut, source: 'column' }],
        },
      ],
    });
    expect(stmt.matchedCount + stmt.unmatchedTransactions.length).toBeGreaterThan(0);

    const semaforo = await loadSemaforo(runtimePool, scopeA);
    const reviewable = [...semaforo.paymentReviews, ...semaforo.automaticPayments];
    expect(reviewable.length).toBe(1);
    const movementId = reviewable[0]!.id;

    // Review as supplier-only hold so we can also record a dismissal against seq > 0
    const rev = await reviewBankPayments(runtimePool, scopeA, {
      movementIds: [movementId],
      supplierRut: supplierARut,
      actorId: 'cfo@unificada.test',
      reason: 'Pago del proveedor pendiente de identificar factura',
      idempotencyKey: crypto.randomUUID(),
    });
    expect(rev).not.toBeNull();

    const dismissed = await dismissBankPayment(runtimePool, scopeA, {
      obligationId: obl.obligationId,
      movementId,
      actorId: 'cfo@unificada.test',
      reason: 'Corresponde a otra factura de este proveedor',
    });
    expect(dismissed).not.toBeNull();

    // Cross-tenant isolation: Tenant B sees 0 rows in both tables under FORCE RLS
    const tenantBCounts = await withTenantTx(runtimePool, scopeB, async (client) => {
      const r1 = await client.query<{ c: string }>('SELECT count(*)::text AS c FROM bank_payment_reviews');
      const r2 = await client.query<{ c: string }>('SELECT count(*)::text AS c FROM bank_payment_dismissals');
      return { reviews: Number(r1.rows[0]!.c), dismissals: Number(r2.rows[0]!.c) };
    });
    expect(tenantBCounts).toEqual({ reviews: 0, dismissals: 0 });

    // Append-only immutability: app_runtime MUST be denied UPDATE and DELETE on both tables
    for (const sql of [
      `UPDATE bank_payment_reviews SET reason = 'tampered'`,
      `DELETE FROM bank_payment_reviews`,
      `UPDATE bank_payment_dismissals SET reason = 'tampered'`,
      `DELETE FROM bank_payment_dismissals`,
    ]) {
      await expect(
        withTenantTx(runtimePool, scopeA, async (client) => {
          await client.query(sql);
        }),
      ).rejects.toMatchObject({ code: '42501' });
    }
  });

  it('supports all 5 reviewBankPayments modes, idempotency replay/conflict, dismissal review_seq scoping, and supersedes approvals on review change', async () => {
    const scope = await seedEntity();
    const now = new Date();
    const issuedAt = new Date(now.getTime() - 10 * 86_400_000);
    const postedAt = new Date(now.getTime() - 2 * 86_400_000);

    // Seed two invoices for Supplier A and one for Supplier B
    const oblA1 = await ingestObligation(runtimePool, scope, {
      issuerRut: supplierARut,
      folio: '9201',
      documentType: 'dte_33',
      amountClp: 400_000,
      issuedAt,
      effectiveAt: issuedAt,
      siiReceivedAt: issuedAt,
      source: 'sii_rcv',
      rawHash: 'a'.repeat(64),
      issuerName: 'Proveedor A Sintetico SpA',
    });
    const oblA2 = await ingestObligation(runtimePool, scope, {
      issuerRut: supplierARut,
      folio: '9202',
      documentType: 'dte_33',
      amountClp: 400_000,
      issuedAt,
      effectiveAt: issuedAt,
      siiReceivedAt: issuedAt,
      source: 'sii_rcv',
      rawHash: 'b'.repeat(64),
      issuerName: 'Proveedor A Sintetico SpA',
    });
    const oblB1 = await ingestObligation(runtimePool, scope, {
      issuerRut: supplierBRut,
      folio: '9301',
      documentType: 'dte_33',
      amountClp: 250_000,
      issuedAt,
      effectiveAt: issuedAt,
      siiReceivedAt: issuedAt,
      source: 'sii_rcv',
      rawHash: 'c'.repeat(64),
      issuerName: 'Proveedor B Sintetico SpA',
    });

    // Complete RPETC snapshot covering issuedAt so oblA1 can be approved before bank review
    await recordSourceSnapshot(runtimePool, scope, {
      source: 'sii_rpetc',
      status: 'complete',
      effectiveAt: now,
      validUntil: new Date(now.getTime() + 12 * 3_600_000),
      payloadSha256: 'd'.repeat(64),
      windowStart: new Date(now.getTime() - 30 * 86_400_000),
      windowEnd: now,
    });
    const c1A1 = await evaluateAndPersistCession(runtimePool, scope, oblA1.obligationId);
    expect(c1A1.assessment.result).toBe('clean');

    await recordDecision(runtimePool, scope, {
      obligationId: oblA1.obligationId,
      expectedAssessmentId: c1A1.id,
      actorId: 'cfo@unificada.test',
      action: 'approve_for_payment',
      idempotencyKey: `approve-${oblA1.obligationId}`,
      rationale: 'Aprobada antes de revisar movimiento bancario',
    });

    // Upload bank statement with 4 ambiguous / unallocated outflows
    await ingestBankStatementAndReconcile(runtimePool, scope, {
      status: 'complete',
      effectiveAt: now,
      validUntil: new Date(now.getTime() + 12 * 3_600_000),
      payloadSha256: 'e'.repeat(64),
      windowStart: new Date(now.getTime() - 30 * 86_400_000),
      windowEnd: now,
      accountKey: 'acct-modes',
      recordedBy: 'cfo@unificada.test',
      transactions: [
        {
          id: 'mov-expense',
          direction: 'outflow',
          amountClp: 85_000,
          postedAt,
          description: 'Pago arriendo oficina sintetica',
        },
        {
          id: 'mov-split',
          direction: 'outflow',
          amountClp: 650_000,
          postedAt,
          counterpartyRut: supplierARut,
          counterpartyName: 'Proveedor A Sintetico SpA',
          description: 'Abono combinado proveedor A',
          ruts: [{ rut: supplierARut, source: 'column' }],
        },
        {
          id: 'mov-supplier-hold',
          direction: 'outflow',
          amountClp: 400_000,
          postedAt,
          counterpartyRut: supplierARut,
          counterpartyName: 'Proveedor A Sintetico SpA',
          description: 'Transferencia ambigua proveedor A',
          ruts: [{ rut: supplierARut, source: 'column' }],
        },
        {
          id: 'mov-advance',
          direction: 'outflow',
          amountClp: 150_000,
          postedAt,
          counterpartyRut: supplierBRut,
          counterpartyName: 'Proveedor B Sintetico SpA',
          description: 'Anticipo para despacho futuro',
          ruts: [{ rut: supplierBRut, source: 'column' }],
        },
      ],
    });

    const sem0 = await loadSemaforo(runtimePool, scope);
    const byAmount = (amt: number) =>
      [...sem0.paymentReviews, ...sem0.automaticPayments].find((p) => p.amountClp === amt)!;

    const movExpense = byAmount(85_000);
    const movSplit = byAmount(650_000);
    const movSupplier = byAmount(400_000);
    const movAdvance = byAmount(150_000);
    expect(movExpense && movSplit && movSupplier && movAdvance).toBeTruthy();

    // Mode 1: Non-payable expense + idempotent replay + conflict rejection
    const expKey = crypto.randomUUID();
    const exp1 = await reviewBankPayments(runtimePool, scope, {
      movementIds: [movExpense.id],
      supplierRut: null,
      actorId: 'cfo@unificada.test',
      reason: 'Gasto de arriendo sin factura SII',
      idempotencyKey: expKey,
    });
    expect(exp1).not.toBeNull();
    const expReplay = await reviewBankPayments(runtimePool, scope, {
      movementIds: [movExpense.id],
      supplierRut: null,
      actorId: 'cfo@unificada.test',
      reason: 'Gasto de arriendo sin factura SII',
      idempotencyKey: expKey,
    });
    expect(expReplay?.recordedAt.toISOString()).toBe(exp1!.recordedAt.toISOString());
    const expConflict = await reviewBankPayments(runtimePool, scope, {
      movementIds: [movExpense.id],
      supplierRut: null,
      actorId: 'cfo@unificada.test',
      reason: 'Motivo distinto con la misma llave',
      idempotencyKey: expKey,
    });
    expect(expConflict).toBeNull();

    // Mode 2 & 3: Multi-invoice split with partial remainder requires remainderReason
    const missingRemainder = await reviewBankPayments(runtimePool, scope, {
      movementIds: [movSplit.id],
      supplierRut: null,
      allocations: [
        { movementId: movSplit.id, obligationId: oblA1.obligationId, amountClp: 400_000 },
        { movementId: movSplit.id, obligationId: oblA2.obligationId, amountClp: 200_000 },
      ],
      actorId: 'cfo@unificada.test',
      reason: 'Pago parcial combinado sin motivo de saldo',
      idempotencyKey: crypto.randomUUID(),
    });
    expect(missingRemainder).toBeNull();

    const splitKey = crypto.randomUUID();
    const splitOk = await reviewBankPayments(runtimePool, scope, {
      movementIds: [movSplit.id],
      supplierRut: null,
      allocations: [
        { movementId: movSplit.id, obligationId: oblA1.obligationId, amountClp: 400_000 },
        { movementId: movSplit.id, obligationId: oblA2.obligationId, amountClp: 200_000 },
      ],
      remainderReason: 'Diferencia de 50.000 corresponde a flete sin factura',
      actorId: 'cfo@unificada.test',
      reason: 'Pago factura 9201 completa y abono a 9202',
      idempotencyKey: splitKey,
    });
    expect(splitOk).not.toBeNull();

    // Exact replay of single-movement invoice allocation MUST succeed idempotently!
    const splitReplay = await reviewBankPayments(runtimePool, scope, {
      movementIds: [movSplit.id],
      supplierRut: null,
      allocations: [
        { movementId: movSplit.id, obligationId: oblA1.obligationId, amountClp: 400_000 },
        { movementId: movSplit.id, obligationId: oblA2.obligationId, amountClp: 200_000 },
      ],
      remainderReason: 'Diferencia de 50.000 corresponde a flete sin factura',
      actorId: 'cfo@unificada.test',
      reason: 'Pago factura 9201 completa y abono a 9202',
      idempotencyKey: splitKey,
    });
    expect(splitReplay?.recordedAt.toISOString()).toBe(splitOk!.recordedAt.toISOString());

    // Allocating a payment onto already-approved oblA1 MUST supersede its prior active approval
    const decStatus = await withTenantTx(runtimePool, scope, async (client) => {
      const res = await client.query<{ status: string }>(
        `SELECT de.status
           FROM decisions d
           JOIN decision_events de ON de.decision_id = d.id
          WHERE d.obligation_id = $1
          ORDER BY de.recorded_at DESC, de.id DESC
          LIMIT 1`,
        [oblA1.obligationId],
      );
      return res.rows[0]?.status;
    });
    expect(decStatus).toBe('superseded_by_recheck');

    // Mode 4: Supplier-only hold + dismissal scoped to review_seq + reset on newer review
    const supHold = await reviewBankPayments(runtimePool, scope, {
      movementIds: [movSupplier.id],
      supplierRut: supplierARut,
      actorId: 'cfo@unificada.test',
      reason: 'Es de Proveedor A pero falta confirmar factura',
      idempotencyKey: crypto.randomUUID(),
    });
    expect(supHold).not.toBeNull();

    const dism1 = await dismissBankPayment(runtimePool, scope, {
      obligationId: oblA2.obligationId,
      movementId: movSupplier.id,
      actorId: 'cfo@unificada.test',
      reason: 'No corresponde a la factura 9202',
    });
    expect(dism1).not.toBeNull();

    // Idempotent repeat of dismissal returns the original timestamp
    const dismRepeat = await dismissBankPayment(runtimePool, scope, {
      obligationId: oblA2.obligationId,
      movementId: movSupplier.id,
      actorId: 'cfo@unificada.test',
      reason: 'No corresponde a la factura 9202',
    });
    expect(dismRepeat?.recordedAt.toISOString()).toBe(dism1!.recordedAt.toISOString());

    // Re-reviewing the movement ("Cambiar respuesta") increments seq, invalidating the old dismissal
    const supReReview = await reviewBankPayments(runtimePool, scope, {
      movementIds: [movSupplier.id],
      supplierRut: supplierARut,
      actorId: 'cfo@unificada.test',
      reason: 'Reconfirmado como pago pendiente de Proveedor A',
      idempotencyKey: crypto.randomUUID(),
    });
    expect(supReReview).not.toBeNull();

    // After newer review_seq, oblA2 is held again and can be dismissed at the new seq
    const dismAfterNewReview = await dismissBankPayment(runtimePool, scope, {
      obligationId: oblA2.obligationId,
      movementId: movSupplier.id,
      actorId: 'cfo@unificada.test',
      reason: 'Confirmado nuevamente que no es factura 9202',
    });
    expect(dismAfterNewReview).not.toBeNull();
    expect(dismAfterNewReview!.recordedAt.getTime()).toBeGreaterThanOrEqual(
      supReReview!.recordedAt.getTime(),
    );

    // Mode 5: Supplier advance — refuses company's own RUT, refuses different RUT without confirmDifferentRut, accepts unlisted with confirmation
    const ownRutAdvance = await reviewBankPayments(runtimePool, scope, {
      movementIds: [movAdvance.id],
      supplierRut: null,
      advanceRut: companyRut,
      actorId: 'cfo@unificada.test',
      reason: 'Anticipo invalido al propio RUT de la empresa',
      idempotencyKey: crypto.randomUUID(),
    });
    expect(ownRutAdvance).toBeNull();

    const unconfirmedDiffRut = await reviewBankPayments(runtimePool, scope, {
      movementIds: [movAdvance.id],
      supplierRut: null,
      advanceRut: unlistedRut,
      actorId: 'cfo@unificada.test',
      reason: 'Anticipo a otro proveedor sin confirmar RUT distinto',
      idempotencyKey: crypto.randomUUID(),
    });
    expect(unconfirmedDiffRut).toBeNull();

    const confirmedAdvance = await reviewBankPayments(runtimePool, scope, {
      movementIds: [movAdvance.id],
      supplierRut: null,
      advanceRut: unlistedRut,
      confirmDifferentRut: true,
      actorId: 'cfo@unificada.test',
      reason: 'Anticipo confirmado a proveedor nuevo distinto del RUT en cartola',
      idempotencyKey: crypto.randomUUID(),
    });
    expect(confirmedAdvance).not.toBeNull();

    // Verify reconciliation_runs and resolution_types were persisted onto 019 canonical tables
    const unifiedCounts = await withTenantTx(runtimePool, scope, async (client) => {
      const allocs = await client.query<{ resolution_type: string; cnt: string }>(
        `SELECT resolution_type, count(*)::text AS cnt
           FROM reconciliation_allocations
          WHERE review_seq IS NOT NULL
          GROUP BY resolution_type`,
      );
      const runs = await client.query<{ cnt: string }>(
        `SELECT count(*)::text AS cnt
           FROM reconciliation_runs
          WHERE trigger_kind = 'human_resolution' AND payment_instructions_emitted = 0`,
      );
      return {
        byType: Object.fromEntries(allocs.rows.map((r) => [r.resolution_type, Number(r.cnt)])),
        humanRuns: Number(runs.rows[0]!.cnt),
      };
    });
    expect(unifiedCounts.byType.mark_non_payable_expense).toBe(1);
    expect(unifiedCounts.byType.assign_obligations).toBe(2);
    expect(unifiedCounts.byType.assign_supplier_unidentified).toBe(2);
    expect(unifiedCounts.byType.assign_advance).toBe(1);
    expect(unifiedCounts.humanRuns).toBeGreaterThanOrEqual(4);

    // Supplier B's invoice oblB1 must remain untouched and open after the advance was routed to unlistedRut
    const semAfterReviews = await loadSemaforo(runtimePool, scope);
    const itemB1 = semAfterReviews.items.find((i) => i.obligationId === oblB1.obligationId);
    expect(itemB1).toBeDefined();
    expect(itemB1!.readiness.paidClp).toBe(0);
    expect(itemB1!.readiness.outstandingClp).toBe(250_000);
  });

  it('coalesces grouped multi-allocation movements into one reviewable payment and normalizes unnumbered default account keys for bank coverage', async () => {
    const scope = await seedEntity('Agrupada Sin Cuenta Sintetica SpA', companyRut);
    const now = new Date();
    const issuedAt = new Date(now.getTime() - 10 * 86_400_000);
    const postedAt = new Date(now.getTime() - 2 * 86_400_000);

    const g1 = await ingestObligation(runtimePool, scope, {
      issuerRut: supplierARut,
      folio: '9501',
      documentType: 'dte_33',
      amountClp: 300_000,
      issuedAt,
      effectiveAt: issuedAt,
      siiReceivedAt: issuedAt,
      source: 'sii_rcv',
      rawHash: '7'.repeat(64),
      issuerName: 'Proveedor Agrupado SpA',
    });
    const g2 = await ingestObligation(runtimePool, scope, {
      issuerRut: supplierARut,
      folio: '9502',
      documentType: 'dte_33',
      amountClp: 200_000,
      issuedAt,
      effectiveAt: issuedAt,
      siiReceivedAt: issuedAt,
      source: 'sii_rcv',
      rawHash: '8'.repeat(64),
      issuerName: 'Proveedor Agrupado SpA',
    });

    // Upload an unnumbered bank statement (accountKey: null) covering issuedAt - 7d .. today.
    // Movements are persisted with account_key = 'default'; loadBankStatementsInTx MUST normalize
    // 'default' -> '' so bankCoverage is covered with no phantom 'default' account!
    await ingestBankStatementAndReconcile(runtimePool, scope, {
      status: 'complete',
      effectiveAt: now,
      validUntil: new Date(now.getTime() + 12 * 3_600_000),
      payloadSha256: '9'.repeat(64),
      windowStart: new Date(now.getTime() - 30 * 86_400_000),
      windowEnd: now,
      accountKey: null,
      recordedBy: 'cfo@agrupada.test',
      transactions: [
        {
          id: 'mov-grouped-unnumbered',
          direction: 'outflow',
          amountClp: 500_000,
          postedAt,
          counterpartyRut: supplierARut,
          counterpartyName: 'Proveedor Agrupado SpA',
          description: 'Pago agrupado proveedor sintetico',
          ruts: [{ rut: supplierARut, source: 'column' }],
        },
      ],
    });

    // Persist two active grouped_payment_split allocations for the single movement
    const groupedMovId = await withTenantTx(
      runtimePool,
      scope,
      async (client) => {
        const movRow = await client.query<{ id: string }>(
          `SELECT id FROM bank_statement_movements WHERE fit_id = 'mov-grouped-unnumbered'`,
        );
        const movId = movRow.rows[0]!.id;
        for (const [oblId, amt] of [
          [g1.obligationId, 300_000],
          [g2.obligationId, 200_000],
        ] as const) {
          await client.query(
            `INSERT INTO reconciliation_allocations
              (tenant_id, legal_entity_id, id, movement_id, obligation_id, batch_id,
               allocation_kind, match_rule, allocated_amount_clp, candidate_obligation_ids,
               ambiguity_reason, resolution_type, cause_code, rationale, actor_id,
               supersedes_allocation_id, recorded_at)
             VALUES ($1, $2, $3, $4, $5, NULL, 'grouped_payment_split', 'batch_grouped_split',
                     $6, ARRAY[$5]::uuid[], NULL, NULL, 'GROUPED_PAYMENT_MATCH', NULL, 'system', NULL, $7)`,
            [scope.tenantId, scope.legalEntityId, crypto.randomUUID(), movId, oblId, amt, now],
          );
        }
        return movId;
      },
      { serializeEntityWrites: true },
    );

    const semBefore = await loadSemaforo(runtimePool, scope);
    // Codex P2 regression (#4): unnumbered statement covers bankCoverage with no phantom 'default' account
    expect(semBefore.bankCoverage.covered).toBe(true);
    // Codex P2 regression (#3): grouped movement appears ONCE with full amount (500k) and both split allocations
    const groupedEntries = [...semBefore.paymentReviews, ...semBefore.automaticPayments].filter(
      (p) => p.id === groupedMovId,
    );
    expect(groupedEntries).toHaveLength(1);
    expect(groupedEntries[0]!.amountClp).toBe(500_000);
    expect(groupedEntries[0]!.allocations).toHaveLength(2);

    // Correcting the grouped payment via reviewBankPayments MUST succeed (never BANK_REVIEW_CONFLICT)
    const corrected = await reviewBankPayments(runtimePool, scope, {
      movementIds: [groupedMovId],
      supplierRut: null,
      actorId: 'cfo@agrupada.test',
      reason: 'Correccion de pago agrupado a gasto no facturable',
      idempotencyKey: crypto.randomUUID(),
    });
    expect(corrected).not.toBeNull();

    const semAfter = await loadSemaforo(runtimePool, scope);
    expect(semAfter.items.find((i) => i.obligationId === g1.obligationId)?.readiness.paidClp).toBe(0);
    expect(semAfter.items.find((i) => i.obligationId === g2.obligationId)?.readiness.paidClp).toBe(0);
  });

  it('enforces purchasesHold from rcv_reading on recordDecision and round-trips v1.2 portable export with sequence-safe review_seq remapping', async () => {
    const scopeA = await seedEntity('Exportable Unificada SpA', companyRut);
    const scopeB = await seedEntity('Exportable Unificada SpA', null);

    const now = new Date();
    const issuedAt = new Date(now.getTime() - 10 * 86_400_000);
    const postedAt = new Date(now.getTime() - 2 * 86_400_000);

    const obl = await ingestObligation(runtimePool, scopeA, {
      issuerRut: supplierARut,
      folio: '9401',
      documentType: 'dte_33',
      amountClp: 350_000,
      issuedAt,
      effectiveAt: issuedAt,
      siiReceivedAt: issuedAt,
      source: 'sii_rcv',
      rawHash: 'f'.repeat(64),
      issuerName: 'Proveedor Exportable SpA',
    });

    // Record an SII RCV snapshot with unread rows -> activates purchasesHold
    const unreadReading: RcvReading = {
      filename: 'RCV_COMPRA_REGISTRO_77420001-3_202612.csv',
      contentSha256: '1'.repeat(64),
      scope: { section: 'REGISTRO', month: '202612', documentType: null },
      notReadCount: 2,
      answered: false,
      creditNotes: [],
      documentCount: 5,
      downloadedAt: now.toISOString(),
    };
    await recordSourceSnapshot(runtimePool, scopeA, {
      source: 'sii_rcv',
      status: 'partial',
      effectiveAt: now,
      validUntil: new Date(now.getTime() + 12 * 3_600_000),
      payloadSha256: '1'.repeat(64),
      rcvReading: unreadReading,
    });

    await recordSourceSnapshot(runtimePool, scopeA, {
      source: 'sii_rpetc',
      status: 'complete',
      effectiveAt: now,
      validUntil: new Date(now.getTime() + 12 * 3_600_000),
      payloadSha256: '2'.repeat(64),
      windowStart: new Date(now.getTime() - 30 * 86_400_000),
      windowEnd: now,
    });
    const c1 = await evaluateAndPersistCession(runtimePool, scopeA, obl.obligationId);
    expect(c1.assessment.result).toBe('clean');

    // purchasesHold MUST block approve_for_payment in recordDecision
    const semHeld = await loadSemaforo(runtimePool, scopeA);
    expect(semHeld.purchasesHold).toBeTruthy();
    await expect(
      recordDecision(runtimePool, scopeA, {
        obligationId: obl.obligationId,
        expectedAssessmentId: c1.id,
        actorId: 'cfo@exportable.test',
        action: 'approve_for_payment',
        idempotencyKey: `blocked-by-hold-${obl.obligationId}`,
        rationale: 'Intento bloqueado por compras incompletas',
      }),
    ).rejects.toThrow(/PURCHASES_INCOMPLETE/);

    // Answering that unread rows are not credit notes clears purchasesHold
    await recordSourceSnapshot(runtimePool, scopeA, {
      source: 'sii_rcv',
      status: 'complete',
      effectiveAt: new Date(now.getTime() + 1000),
      validUntil: new Date(now.getTime() + 12 * 3_600_000),
      payloadSha256: '3'.repeat(64),
      rcvReading: {
        ...unreadReading,
        answered: true,
      },
    });
    const semCleared = await loadSemaforo(runtimePool, scopeA);
    expect(semCleared.purchasesHold).toBeNull();

    // Add bank statement, review (supplier hold), and dismissal so v1.2 bundle exercises every new section
    await ingestBankStatementAndReconcile(runtimePool, scopeA, {
      status: 'complete',
      effectiveAt: now,
      validUntil: new Date(now.getTime() + 12 * 3_600_000),
      payloadSha256: '4'.repeat(64),
      windowStart: new Date(now.getTime() - 30 * 86_400_000),
      windowEnd: now,
      accountKey: 'acct-port-v12',
      recordedBy: 'cfo@exportable.test',
      transactions: [
        {
          id: 'mov-port-1',
          direction: 'outflow',
          amountClp: 350_000,
          postedAt,
          counterpartyRut: supplierARut,
          counterpartyName: 'Proveedor Exportable SpA',
          description: 'Pago sin folio para portabilidad v1.2',
          ruts: [{ rut: supplierARut, source: 'column' }],
        },
      ],
    });
    const semWithBank = await loadSemaforo(runtimePool, scopeA);
    const movId = [...semWithBank.paymentReviews, ...semWithBank.automaticPayments][0]!.id;

    await reviewBankPayments(runtimePool, scopeA, {
      movementIds: [movId],
      supplierRut: supplierARut,
      actorId: 'cfo@exportable.test',
      reason: 'Revision portable v1.2 por proveedor',
      idempotencyKey: crypto.randomUUID(),
    });
    await dismissBankPayment(runtimePool, scopeA, {
      obligationId: obl.obligationId,
      movementId: movId,
      actorId: 'cfo@exportable.test',
      reason: 'Descarte portable v1.2 vinculado a review_seq',
    });

    // Export v1.2 bundle from Installation A and restore into isolated Installation B
    const bundleA = await exportPortableEntityBundle(runtimePool, scopeA);
    expect(bundleA.formatVersion).toEqual({
      major: PORTABLE_EXPORT_FORMAT_MAJOR,
      minor: PORTABLE_EXPORT_FORMAT_MINOR,
    });
    expect(bundleA.payload.manifest.counts.bankPaymentReviews).toBe(1);
    expect(bundleA.payload.manifest.counts.bankPaymentDismissals).toBe(1);
    expect(
      bundleA.payload.sections.sourceSnapshots.some((s) => s.rcvReading !== null),
    ).toBe(true);

    const restored = await restorePortableEntityBundle(
      runtimePool,
      scopeB,
      JSON.stringify(bundleA),
    );
    expect(restored.ok).toBe(true);
    if (!restored.ok) throw new Error(restored.message);
    expect(restored.restoredCounts.bankPaymentReviews).toBe(1);
    expect(restored.restoredCounts.bankPaymentDismissals).toBe(1);

    // Cross-installation domain parity MUST pass 100% including rcvReading, bankPaymentReviews, and bankPaymentDismissals
    const snapA = await snapshotInstallationDomainState(runtimePool, scopeA);
    const snapB = await snapshotInstallationDomainState(runtimePool, scopeB);
    const parity = compareInstallationSnapshots(snapA, snapB);
    expect(parity.differences).toEqual([]);
    expect(parity.parityPassed).toBe(true);
    expect(parity.comparedCounts.bankPaymentReviews).toBe(1);
    expect(parity.comparedCounts.bankPaymentDismissals).toBe(1);

    // Verify restored review_seq FK link on reconciliation_allocations & bank_payment_dismissals
    const restoredLinks = await withTenantTx(runtimePool, scopeB, async (client) => {
      const r = await client.query<{ seq: string }>(
        `SELECT r.seq::text
           FROM bank_payment_reviews r
           JOIN reconciliation_allocations a
             ON a.movement_id = r.movement_id AND a.review_seq = r.seq
           JOIN bank_payment_dismissals d
             ON d.movement_id = r.movement_id AND d.review_seq = r.seq`,
      );
      return r.rows.length;
    });
    expect(restoredLinks).toBe(1);
  });

  it('applies payment corrections (A->B move & grouped payment -> expense) to reconciliation dossiers and subsequent statement matching', async () => {
    const scope = await seedEntity('Dossier Correcciones SpA', companyRut);
    const now = new Date();
    const issuedAt = new Date(now.getTime() - 10 * 86_400_000);
    const postedAt = new Date(now.getTime() - 2 * 86_400_000);
    const postedNextAt = new Date(now.getTime() - 1 * 86_400_000);

    const oblA = await ingestObligation(runtimePool, scope, {
      issuerRut: supplierARut,
      folio: '9601',
      documentType: 'dte_33',
      amountClp: 200_000,
      issuedAt,
      effectiveAt: issuedAt,
      siiReceivedAt: issuedAt,
      source: 'sii_rcv',
      rawHash: '1'.repeat(63) + 'a',
      issuerName: 'Proveedor Dossier SpA',
    });
    const oblB = await ingestObligation(runtimePool, scope, {
      issuerRut: supplierARut,
      folio: '9602',
      documentType: 'dte_33',
      amountClp: 200_000,
      issuedAt,
      effectiveAt: issuedAt,
      siiReceivedAt: issuedAt,
      source: 'sii_rcv',
      rawHash: '1'.repeat(63) + 'b',
      issuerName: 'Proveedor Dossier SpA',
    });
    const oblG1 = await ingestObligation(runtimePool, scope, {
      issuerRut: supplierBRut,
      folio: '9603',
      documentType: 'dte_33',
      amountClp: 150_000,
      issuedAt,
      effectiveAt: issuedAt,
      siiReceivedAt: issuedAt,
      source: 'sii_rcv',
      rawHash: '1'.repeat(63) + 'c',
      issuerName: 'Proveedor Agrupado Dos SpA',
    });
    const oblG2 = await ingestObligation(runtimePool, scope, {
      issuerRut: supplierBRut,
      folio: '9604',
      documentType: 'dte_33',
      amountClp: 100_000,
      issuedAt,
      effectiveAt: issuedAt,
      siiReceivedAt: issuedAt,
      source: 'sii_rcv',
      rawHash: '1'.repeat(63) + 'd',
      issuerName: 'Proveedor Agrupado Dos SpA',
    });

    const imp1 = await importStatementForBatchReconciliation(runtimePool, scope, {
      accountKey: 'acct-dossier-fix',
      currency: 'CLP',
      windowStart: new Date(now.getTime() - 30 * 86_400_000),
      windowEnd: now,
      status: 'complete',
      effectiveAt: now,
      validUntil: new Date(now.getTime() + 12 * 3_600_000),
      payloadSha256: '2'.repeat(63) + '1',
      recordedBy: 'cfo@dossier.test',
      transactions: [
        {
          id: 'tx-dos-single',
          fitId: 'FIT-DOS-SINGLE-1',
          direction: 'outflow',
          amountClp: 200_000,
          postedAt,
          counterpartyRut: supplierARut,
          counterpartyName: 'Proveedor Dossier SpA',
          description: 'Pago factura 9601',
          referenceFolio: '9601',
        },
        {
          id: 'tx-dos-grouped',
          fitId: 'FIT-DOS-GROUPED-1',
          direction: 'outflow',
          amountClp: 250_000,
          postedAt,
          counterpartyRut: supplierBRut,
          counterpartyName: 'Proveedor Agrupado Dos SpA',
          description: 'Pago agrupado proveedor dos',
          referenceFolio: null,
        },
      ],
    });
    const dBefore = new Map(imp1.dossiers.map((d) => [d.obligationId, d]));
    expect(dBefore.get(oblA.obligationId)!.status).toBe('paid');
    expect(dBefore.get(oblB.obligationId)!.netPaidClp).toBe(0);
    expect(dBefore.get(oblG1.obligationId)!.status).toBe('paid');
    expect(dBefore.get(oblG2.obligationId)!.status).toBe('paid');

    const movIds = await withTenantTx(
      runtimePool,
      scope,
      async (client) => {
        const res = await client.query<{ id: string; fit_id: string }>(
          `SELECT id, fit_id FROM bank_statement_movements
            WHERE fit_id IN ('FIT-DOS-SINGLE-1', 'FIT-DOS-GROUPED-1')`,
        );
        return new Map(res.rows.map((r) => [r.fit_id, r.id]));
      },
      { readOnly: true },
    );
    const singleMovId = movIds.get('FIT-DOS-SINGLE-1')!;
    const groupedMovId = movIds.get('FIT-DOS-GROUPED-1')!;

    // Correction 1: move single payment from oblA -> oblB
    const moved = await reviewBankPayments(runtimePool, scope, {
      movementIds: [singleMovId],
      supplierRut: null,
      allocations: [{ movementId: singleMovId, obligationId: oblB.obligationId, amountClp: 200_000 }],
      actorId: 'cfo@dossier.test',
      reason: 'Transferencia correspondia a factura 9602, no 9601',
      idempotencyKey: crypto.randomUUID(),
    });
    expect(moved).not.toBeNull();

    const overviewAfterMove = await getBatchReconciliationOverview(runtimePool, scope);
    const dAfterMove = new Map(overviewAfterMove.dossiers.map((d) => [d.obligationId, d]));
    expect(dAfterMove.get(oblA.obligationId)!.netPaidClp).toBe(0);
    expect(dAfterMove.get(oblA.obligationId)!.remainingBalanceClp).toBe(200_000);
    expect(dAfterMove.get(oblA.obligationId)!.status).not.toBe('paid');
    expect(dAfterMove.get(oblB.obligationId)!.netPaidClp).toBe(200_000);
    expect(dAfterMove.get(oblB.obligationId)!.status).toBe('paid');
    expect(overviewAfterMove.controlTotalsByAccount[0]!.allocatedPaymentsClp).toBe(450_000);

    // Correction 2: mark grouped payment (oblG1 + oblG2) as non-payable expense
    const markedExpense = await reviewBankPayments(runtimePool, scope, {
      movementIds: [groupedMovId],
      supplierRut: null,
      actorId: 'cfo@dossier.test',
      reason: 'Pago agrupado correspondia a gasto operacional sin factura',
      idempotencyKey: crypto.randomUUID(),
    });
    expect(markedExpense).not.toBeNull();

    const overviewAfterExpense = await getBatchReconciliationOverview(runtimePool, scope);
    const dAfterExpense = new Map(overviewAfterExpense.dossiers.map((d) => [d.obligationId, d]));
    expect(dAfterExpense.get(oblG1.obligationId)!.netPaidClp).toBe(0);
    expect(dAfterExpense.get(oblG1.obligationId)!.remainingBalanceClp).toBe(150_000);
    expect(dAfterExpense.get(oblG1.obligationId)!.status).not.toBe('paid');
    expect(dAfterExpense.get(oblG2.obligationId)!.netPaidClp).toBe(0);
    expect(dAfterExpense.get(oblG2.obligationId)!.remainingBalanceClp).toBe(100_000);
    expect(dAfterExpense.get(oblG2.obligationId)!.status).not.toBe('paid');
    expect(overviewAfterExpense.controlTotalsByAccount[0]!.allocatedPaymentsClp).toBe(200_000);
    expect(overviewAfterExpense.controlTotalsByAccount[0]!.unallocatedOutflowsClp).toBe(0);

    // Parity with Semáforo
    const sem = await loadSemaforo(runtimePool, scope);
    expect(sem.items.find((i) => i.obligationId === oblA.obligationId)!.readiness.paidClp).toBe(0);
    expect(sem.items.find((i) => i.obligationId === oblB.obligationId)!.readiness.paidClp).toBe(200_000);
    expect(sem.items.find((i) => i.obligationId === oblG1.obligationId)!.readiness.paidClp).toBe(0);
    expect(sem.items.find((i) => i.obligationId === oblG2.obligationId)!.readiness.paidClp).toBe(0);

    // Subsequent statement arrives with real payment for oblA -> matches oblA cleanly!
    const imp2 = await importStatementForBatchReconciliation(runtimePool, scope, {
      accountKey: 'acct-dossier-fix',
      currency: 'CLP',
      windowStart: new Date(now.getTime() - 30 * 86_400_000),
      windowEnd: now,
      status: 'complete',
      effectiveAt: new Date(now.getTime() + 1000),
      validUntil: new Date(now.getTime() + 12 * 3_600_000),
      payloadSha256: '2'.repeat(63) + '2',
      recordedBy: 'cfo@dossier.test',
      transactions: [
        {
          id: 'tx-dos-repay-a',
          fitId: 'FIT-DOS-REPAY-A',
          direction: 'outflow',
          amountClp: 200_000,
          postedAt: postedNextAt,
          counterpartyRut: supplierARut,
          counterpartyName: 'Proveedor Dossier SpA',
          description: 'Pago real factura 9601',
          referenceFolio: '9601',
        },
      ],
    });
    const dAfterRepay = new Map(imp2.dossiers.map((d) => [d.obligationId, d]));
    expect(dAfterRepay.get(oblA.obligationId)!.status).toBe('paid');
    expect(dAfterRepay.get(oblA.obligationId)!.netPaidClp).toBe(200_000);
    expect(dAfterRepay.get(oblB.obligationId)!.status).toBe('paid');
    expect(dAfterRepay.get(oblB.obligationId)!.netPaidClp).toBe(200_000);
    expect(dAfterRepay.get(oblG1.obligationId)!.netPaidClp).toBe(0);
    expect(dAfterRepay.get(oblG2.obligationId)!.netPaidClp).toBe(0);
  });

  it('honors review-scoped dismissals in the legacy ambiguity counter so dismissing a legacy ambiguous outflow releases readiness and recordDecision', async () => {
    const scope = await seedEntity('Descarte Legacy Ambiguo SpA', companyRut);
    const now = new Date();
    const issuedAt = new Date(now.getTime() - 10 * 86_400_000);
    const postedAt = new Date(now.getTime() - 2 * 86_400_000);

    const obl1 = await ingestObligation(runtimePool, scope, {
      issuerRut: supplierARut,
      folio: '9701',
      documentType: 'dte_33',
      amountClp: 400_000,
      issuedAt,
      effectiveAt: issuedAt,
      siiReceivedAt: issuedAt,
      source: 'sii_rcv',
      rawHash: '3'.repeat(63) + '1',
      issuerName: 'Proveedor Ambiguo SpA',
    });
    const obl2 = await ingestObligation(runtimePool, scope, {
      issuerRut: supplierARut,
      folio: '9702',
      documentType: 'dte_33',
      amountClp: 400_000,
      issuedAt,
      effectiveAt: issuedAt,
      siiReceivedAt: issuedAt,
      source: 'sii_rcv',
      rawHash: '3'.repeat(63) + '2',
      issuerName: 'Proveedor Ambiguo SpA',
    });

    await recordSourceSnapshot(runtimePool, scope, {
      source: 'sii_rpetc',
      status: 'complete',
      effectiveAt: now,
      validUntil: new Date(now.getTime() + 12 * 3_600_000),
      payloadSha256: '3'.repeat(63) + '3',
      windowStart: new Date(now.getTime() - 30 * 86_400_000),
      windowEnd: now,
    });
    const c1 = await evaluateAndPersistCession(runtimePool, scope, obl1.obligationId);
    const c2 = await evaluateAndPersistCession(runtimePool, scope, obl2.obligationId);
    expect(c1.assessment.result).toBe('clean');
    expect(c2.assessment.result).toBe('clean');

    // Ingest an ambiguous bank outflow via legacy upload path (`unmatched_bank_outflows` + `bank_statement_movements`)
    await ingestBankStatementAndReconcile(runtimePool, scope, {
      status: 'complete',
      effectiveAt: now,
      validUntil: new Date(now.getTime() + 12 * 3_600_000),
      payloadSha256: '3'.repeat(63) + '4',
      windowStart: new Date(now.getTime() - 30 * 86_400_000),
      windowEnd: now,
      accountKey: 'acct-legacy-amb',
      recordedBy: 'cfo@descarte.test',
      transactions: [
        {
          id: 'tx-legacy-amb',
          fitId: 'FIT-LEGACY-AMB-1',
          direction: 'outflow',
          amountClp: 400_000,
          postedAt,
          counterpartyRut: supplierARut,
          counterpartyName: 'Proveedor Ambiguo SpA',
          description: 'Transferencia sin folio proveedor ambiguo',
          ruts: [{ rut: supplierARut, source: 'column' }],
        },
      ],
    });

    const loadFacts = () =>
      withTenantTx(
        runtimePool,
        scope,
        (client) => loadReadinessFactsInTx(client, scope, { enforceCoverageGates: true }),
        { readOnly: true },
      );

    const factsBefore = await loadFacts();
    const f1Before = factsBefore.items.find((i) => i.obligationId === obl1.obligationId)!;
    const f2Before = factsBefore.items.find((i) => i.obligationId === obl2.obligationId)!;
    expect(f1Before.facts.ambiguousBankPaymentCount).toBe(1);
    expect(f2Before.facts.ambiguousBankPaymentCount).toBe(1);
    expect(f1Before.facts.ambiguousBankPayments).toHaveLength(1);
    const movId = f1Before.facts.ambiguousBankPayments![0]!.id;

    // Before dismissal, approving obl1 MUST fail closed with AMBIGUOUS_BANK_PAYMENT
    await expect(
      recordDecision(runtimePool, scope, {
        obligationId: obl1.obligationId,
        expectedAssessmentId: c1.id,
        actorId: 'cfo@descarte.test',
        action: 'approve_for_payment',
        idempotencyKey: `blocked-amb-${obl1.obligationId}`,
        rationale: 'Intento antes de descartar movimiento ambiguo',
      }),
    ).rejects.toThrow(/AMBIGUOUS_BANK_PAYMENT/);

    // Dismiss the ambiguous legacy movement for obl1 only
    const dismissed = await dismissBankPayment(runtimePool, scope, {
      obligationId: obl1.obligationId,
      movementId: movId,
      actorId: 'cfo@descarte.test',
      reason: 'Confirmado que esta transferencia no corresponde a factura 9701',
    });
    expect(dismissed).not.toBeNull();

    // After dismissal, obl1 MUST have 0 legacy/new ambiguity holds and approve_for_payment MUST succeed,
    // while obl2 MUST remain blocked!
    const factsAfter = await loadFacts();
    const f1After = factsAfter.items.find((i) => i.obligationId === obl1.obligationId)!;
    const f2After = factsAfter.items.find((i) => i.obligationId === obl2.obligationId)!;
    expect(f1After.facts.ambiguousBankPaymentCount).toBe(0);
    expect(f1After.facts.ambiguousBankPayments).toHaveLength(0);
    expect(f2After.facts.ambiguousBankPaymentCount).toBe(1);
    expect(f2After.facts.ambiguousBankPayments).toHaveLength(1);

    const semAfter = await loadSemaforo(runtimePool, scope);
    expect(semAfter.items.find((i) => i.obligationId === obl1.obligationId)!.readiness.state).toBe(
      'por_aprobar',
    );
    expect(
      semAfter.items.find((i) => i.obligationId === obl2.obligationId)!.readiness.blockers,
    ).toContain('AMBIGUOUS_BANK_PAYMENT');

    const approved1 = await recordDecision(runtimePool, scope, {
      obligationId: obl1.obligationId,
      expectedAssessmentId: c1.id,
      actorId: 'cfo@descarte.test',
      action: 'approve_for_payment',
      idempotencyKey: `approved-after-dismiss-${obl1.obligationId}`,
      rationale: 'Aprobada tras descartar pago ambiguo',
    });
    expect(approved1.id).toBeTruthy();

    // Subsequent review (`assign_supplier_unidentified`, review_seq = 1) resets the dismissal set
    // and supersedes the active approval on obl1 cleanly
    const reReviewed = await reviewBankPayments(runtimePool, scope, {
      movementIds: [movId],
      supplierRut: supplierARut,
      actorId: 'cfo@descarte.test',
      reason: 'Confirmado proveedor pero factura aun sin identificar',
      idempotencyKey: crypto.randomUUID(),
    });
    expect(reReviewed).not.toBeNull();

    const factsAfterReview = await loadFacts();
    const f1AfterReview = factsAfterReview.items.find((i) => i.obligationId === obl1.obligationId)!;
    // Reviewed movement is governed by holds (not legacy unmatched_bank_outflows)
    expect(f1AfterReview.facts.ambiguousBankPaymentCount).toBe(0);
    expect(f1AfterReview.facts.ambiguousBankPayments).toHaveLength(1);
    expect(f1AfterReview.facts.latestDecision?.status).toBe('superseded_by_recheck');
  });

  it('P1-1: preserves two payments sharing bank operation fitId=900 across legacy and batch paths and isolates fitId across accounts', async () => {
    const scope: TenantScope = { tenantId: crypto.randomUUID(), legalEntityId: crypto.randomUUID() };
    await adminPool.query(`INSERT INTO tenants (id, name) VALUES ($1, 'Tenant SameFitId')`, [
      scope.tenantId,
    ]);
    await adminPool.query(
      `INSERT INTO legal_entities (id, tenant_id, legal_name, country_code) VALUES ($1, $2, 'SameFitId SpA', 'CL')`,
      [scope.legalEntityId, scope.tenantId],
    );
    await adminPool.query(
      `INSERT INTO tax_identifiers (id, tenant_id, legal_entity_id, scheme, value) VALUES ($1, $2, $3, 'CL_RUT', '76888777-2')`,
      [crypto.randomUUID(), scope.tenantId, scope.legalEntityId],
    );

    const now = new Date();
    const issuedAt = new Date(now.getTime() - 10 * 24 * 60 * 60 * 1000);
    const postedAt = new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000);

    const oblA = await ingestObligation(runtimePool, scope, {
      issuerRut: '76.101.202-3',
      issuerName: 'Proveedor Operacion Compartida A SpA',
      folio: '9001',
      documentType: 'dte_33',
      amountClp: 500_000,
      issuedAt,
      effectiveAt: issuedAt,
      source: 'sii_rcv_csv',
      rawHash: crypto.randomBytes(32).toString('hex'),
    });
    const oblB = await ingestObligation(runtimePool, scope, {
      issuerRut: '76.202.303-K',
      issuerName: 'Proveedor Operacion Compartida B SpA',
      folio: '9002',
      documentType: 'dte_33',
      amountClp: 700_000,
      issuedAt,
      effectiveAt: issuedAt,
      source: 'sii_rcv_csv',
      rawHash: crypto.randomBytes(32).toString('hex'),
    });
    await recordSourceSnapshot(runtimePool, scope, {
      source: 'sii_rpetc',
      status: 'complete',
      effectiveAt: now,
      validUntil: new Date(now.getTime() + 12 * 60 * 60 * 1000),
      windowStart: new Date(issuedAt.getTime() - 2 * 24 * 60 * 60 * 1000),
      windowEnd: new Date(now.getTime() + 2 * 24 * 60 * 60 * 1000),
      payloadSha256: crypto.randomBytes(32).toString('hex'),
    });
    await evaluateAndPersistCession(runtimePool, scope, oblA.obligationId);
    const cB = await evaluateAndPersistCession(runtimePool, scope, oblB.obligationId);

    const sharedTxs = [
      {
        id: '900',
        fitId: '900',
        direction: 'outflow' as const,
        amountClp: 500_000,
        postedAt,
        counterpartyRut: '76101202-3',
        counterpartyName: 'Proveedor Operacion Compartida A SpA',
        description: 'TEF Factura 9001',
        referenceFolio: '9001',
        rawHash: crypto.createHash('sha256').update('shared-op-900-a').digest('hex'),
      },
      {
        id: '900#2',
        fitId: '900',
        direction: 'outflow' as const,
        amountClp: 700_000,
        postedAt,
        counterpartyRut: '76202303-K',
        counterpartyName: 'Proveedor Operacion Compartida B SpA',
        description: 'TEF Factura 9002',
        referenceFolio: '9002',
        rawHash: crypto.createHash('sha256').update('shared-op-900-b').digest('hex'),
      },
    ];

    // 1. Ingest BOTH rows sharing fitId='900' via legacy path (same account `cta-principal`)
    await ingestBankStatementAndReconcile(runtimePool, scope, {
      status: 'complete',
      effectiveAt: now,
      validUntil: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      windowStart: new Date(issuedAt.getTime() - 2 * 24 * 60 * 60 * 1000),
      windowEnd: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      accountKey: 'cta-principal',
      payloadSha256: crypto.randomBytes(32).toString('hex'),
      recordedBy: 'cfo@samefit.test',
      transactions: sharedTxs.map((tx) => ({ ...tx, accountKey: 'cta-principal' })),
    });

    const sem = await loadSemaforo(runtimePool, scope);
    const semA = sem.items.find((i) => i.obligationId === oblA.obligationId)!;
    const semB = sem.items.find((i) => i.obligationId === oblB.obligationId)!;
    expect(semA.readiness.paidClp).toBe(500_000);
    expect(semA.readiness.outstandingClp).toBe(0);
    expect(semA.readiness.state).toBe('pagada');
    expect(semB.readiness.paidClp).toBe(700_000);
    expect(semB.readiness.outstandingClp).toBe(0);
    expect(semB.readiness.state).toBe('pagada');
    expect(semB.readiness.exportable).toBe(false);

    // Invoice B MUST NOT be approvable again (double-payment blocked fail-closed)
    await expect(
      recordDecision(runtimePool, scope, {
        obligationId: oblB.obligationId,
        expectedAssessmentId: cB.id,
        actorId: 'cfo@samefit.test',
        action: 'approve_for_payment',
        idempotencyKey: `double-pay-${oblB.obligationId}`,
        rationale: 'Intento de doble pago sobre factura B',
      }),
    ).rejects.toThrow();

    // 2. Idempotent re-import via batch path MUST preserve exact 2 movements & exact paid totals
    await importStatementForBatchReconciliation(runtimePool, scope, {
      accountKey: 'cta-principal',
      currency: 'CLP',
      effectiveAt: now,
      validUntil: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      windowStart: new Date(issuedAt.getTime() - 2 * 24 * 60 * 60 * 1000),
      windowEnd: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      status: 'complete',
      payloadSha256: crypto.randomBytes(32).toString('hex'),
      recordedBy: 'cfo@samefit.test',
      transactions: sharedTxs,
    });
    const movCount = await withTenantTx(
      runtimePool,
      scope,
      async (client) => {
        const r = await client.query<{ cnt: string }>(
          `SELECT count(*)::text AS cnt FROM bank_statement_movements WHERE account_key = 'cta-principal' AND fit_id = '900'`,
        );
        return Number(r.rows[0]!.cnt);
      },
      { readOnly: true },
    );
    expect(movCount).toBe(2);

    const semAfterReimport = await loadSemaforo(runtimePool, scope);
    expect(
      semAfterReimport.items.find((i) => i.obligationId === oblA.obligationId)!.readiness.paidClp,
    ).toBe(500_000);
    expect(
      semAfterReimport.items.find((i) => i.obligationId === oblB.obligationId)!.readiness.paidClp,
    ).toBe(700_000);

    // 3. Batch-path fresh entity with two rows sharing fitId='900' MUST also keep both rows
    const scopeBatch: TenantScope = {
      tenantId: crypto.randomUUID(),
      legalEntityId: crypto.randomUUID(),
    };
    await adminPool.query(`INSERT INTO tenants (id, name) VALUES ($1, 'Tenant BatchSameFitId')`, [
      scopeBatch.tenantId,
    ]);
    await adminPool.query(
      `INSERT INTO legal_entities (id, tenant_id, legal_name, country_code) VALUES ($1, $2, 'BatchSameFitId SpA', 'CL')`,
      [scopeBatch.legalEntityId, scopeBatch.tenantId],
    );
    const bOblA = await ingestObligation(runtimePool, scopeBatch, {
      issuerRut: '76.101.202-3',
      issuerName: 'Proveedor Operacion Compartida A SpA',
      folio: '9001',
      documentType: 'dte_33',
      amountClp: 500_000,
      issuedAt,
      effectiveAt: issuedAt,
      source: 'sii_rcv_csv',
      rawHash: crypto.randomBytes(32).toString('hex'),
    });
    const bOblB = await ingestObligation(runtimePool, scopeBatch, {
      issuerRut: '76.202.303-K',
      issuerName: 'Proveedor Operacion Compartida B SpA',
      folio: '9002',
      documentType: 'dte_33',
      amountClp: 700_000,
      issuedAt,
      effectiveAt: issuedAt,
      source: 'sii_rcv_csv',
      rawHash: crypto.randomBytes(32).toString('hex'),
    });
    await importStatementForBatchReconciliation(runtimePool, scopeBatch, {
      accountKey: 'cta-batch-1',
      currency: 'CLP',
      effectiveAt: now,
      validUntil: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      windowStart: new Date(issuedAt.getTime() - 2 * 24 * 60 * 60 * 1000),
      windowEnd: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      status: 'complete',
      payloadSha256: crypto.randomBytes(32).toString('hex'),
      recordedBy: 'cfo@samefit.test',
      transactions: sharedTxs,
    });
    const semBatch = await loadSemaforo(runtimePool, scopeBatch);
    expect(semBatch.items.find((i) => i.obligationId === bOblA.obligationId)!.readiness.paidClp).toBe(
      500_000,
    );
    expect(semBatch.items.find((i) => i.obligationId === bOblB.obligationId)!.readiness.paidClp).toBe(
      700_000,
    );

    // 4. Cross-account isolation: reviewing/dismissing fitId='900' in Account 1 MUST NEVER clear a
    // pending fitId='900' movement in Account 2!
    const scopeCross: TenantScope = {
      tenantId: crypto.randomUUID(),
      legalEntityId: crypto.randomUUID(),
    };
    await adminPool.query(`INSERT INTO tenants (id, name) VALUES ($1, 'Tenant CrossAcctFitId')`, [
      scopeCross.tenantId,
    ]);
    await adminPool.query(
      `INSERT INTO legal_entities (id, tenant_id, legal_name, country_code) VALUES ($1, $2, 'CrossAcct SpA', 'CL')`,
      [scopeCross.legalEntityId, scopeCross.tenantId],
    );
    const xObl1 = await ingestObligation(runtimePool, scopeCross, {
      issuerRut: '76.555.444-3',
      issuerName: 'Proveedor CrossAcct SpA',
      folio: '9101',
      documentType: 'dte_33',
      amountClp: 350_000,
      issuedAt,
      effectiveAt: issuedAt,
      source: 'sii_rcv_csv',
      rawHash: crypto.randomBytes(32).toString('hex'),
    });
    const xObl2 = await ingestObligation(runtimePool, scopeCross, {
      issuerRut: '76.555.444-3',
      issuerName: 'Proveedor CrossAcct SpA',
      folio: '9102',
      documentType: 'dte_33',
      amountClp: 350_000,
      issuedAt,
      effectiveAt: issuedAt,
      source: 'sii_rcv_csv',
      rawHash: crypto.randomBytes(32).toString('hex'),
    });
    await ingestBankStatementAndReconcile(runtimePool, scopeCross, {
      status: 'complete',
      effectiveAt: now,
      validUntil: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      accountKey: 'cta-1',
      payloadSha256: crypto.randomBytes(32).toString('hex'),
      recordedBy: 'cfo@samefit.test',
      transactions: [
        {
          id: '900',
          fitId: '900',
          direction: 'outflow',
          amountClp: 350_000,
          postedAt,
          accountKey: 'cta-1',
          counterpartyRut: '76555444-3',
          description: 'Transferencia sin folio cta 1',
          rawHash: crypto.createHash('sha256').update('cross-acct-1-900').digest('hex'),
        },
      ],
    });
    await ingestBankStatementAndReconcile(runtimePool, scopeCross, {
      status: 'complete',
      effectiveAt: now,
      validUntil: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      accountKey: 'cta-2',
      payloadSha256: crypto.randomBytes(32).toString('hex'),
      recordedBy: 'cfo@samefit.test',
      transactions: [
        {
          id: '900',
          fitId: '900',
          direction: 'outflow',
          amountClp: 350_000,
          postedAt,
          accountKey: 'cta-2',
          counterpartyRut: '76555444-3',
          description: 'Transferencia sin folio cta 2',
          rawHash: crypto.createHash('sha256').update('cross-acct-2-900').digest('hex'),
        },
      ],
    });

    const movIdsByAcct = await withTenantTx(
      runtimePool,
      scopeCross,
      async (client) => {
        const r = await client.query<{ id: string; account_key: string }>(
          `SELECT id, account_key FROM bank_statement_movements WHERE fit_id = '900' ORDER BY account_key`,
        );
        return new Map(r.rows.map((row) => [row.account_key, row.id]));
      },
      { readOnly: true },
    );
    const movAcct1 = movIdsByAcct.get('cta-1')!;
    const movAcct2 = movIdsByAcct.get('cta-2')!;
    expect(movAcct1).toBeTruthy();
    expect(movAcct2).toBeTruthy();
    expect(movAcct1).not.toBe(movAcct2);

    // Dismissing cta-1's movement on xObl1 MUST NOT clear cta-2's pending movement on xObl1!
    await dismissBankPayment(runtimePool, scopeCross, {
      obligationId: xObl1.obligationId,
      movementId: movAcct1,
      actorId: 'cfo@samefit.test',
      reason: 'Descarte solo para cta-1',
    });
    const semCrossAfterDismiss = await loadSemaforo(runtimePool, scopeCross);
    const x1Item = semCrossAfterDismiss.items.find((i) => i.obligationId === xObl1.obligationId)!;
    expect(x1Item.readiness.blockers).toContain('AMBIGUOUS_BANK_PAYMENT');
    expect(x1Item.readiness.ambiguousBankPayments.map((p) => p.id)).toContain(movAcct2);
    expect(x1Item.readiness.ambiguousBankPayments.map((p) => p.id)).not.toContain(movAcct1);

    // Reviewing cta-1's movement as non-invoice expense MUST still leave cta-2 pending on xObl1 & xObl2!
    await reviewBankPayments(runtimePool, scopeCross, {
      movementIds: [movAcct1],
      supplierRut: null,
      reason: 'Gasto interno cta-1',
      actorId: 'cfo@samefit.test',
      idempotencyKey: crypto.randomUUID(),
    });
    const semCrossAfterReview = await loadSemaforo(runtimePool, scopeCross);
    for (const oblId of [xObl1.obligationId, xObl2.obligationId]) {
      const item = semCrossAfterReview.items.find((i) => i.obligationId === oblId)!;
      expect(item.readiness.blockers).toContain('AMBIGUOUS_BANK_PAYMENT');
      expect(item.readiness.ambiguousBankPayments.map((p) => p.id)).toContain(movAcct2);
    }
  });

  it('P2-1 & P2-2: surfaces unreviewed no-RUT holds in blockingPaymentCount/readiness and keeps per-month partial RCV holds despite another complete month', async () => {
    const scope: TenantScope = { tenantId: crypto.randomUUID(), legalEntityId: crypto.randomUUID() };
    await adminPool.query(`INSERT INTO tenants (id, name) VALUES ($1, 'Tenant P21 P22')`, [
      scope.tenantId,
    ]);
    await adminPool.query(
      `INSERT INTO legal_entities (id, tenant_id, legal_name, country_code) VALUES ($1, $2, 'P21 P22 SpA', 'CL')`,
      [scope.legalEntityId, scope.tenantId],
    );
    await adminPool.query(
      `INSERT INTO tax_identifiers (id, tenant_id, legal_entity_id, scheme, value) VALUES ($1, $2, $3, 'CL_RUT', '76999888-1')`,
      [crypto.randomUUID(), scope.tenantId, scope.legalEntityId],
    );

    const now = new Date();
    const novDate = new Date('2026-11-10T00:00:00.000Z');
    const decDate = new Date('2026-12-05T00:00:00.000Z');

    // Invoice M1 in November (202611) + partial 202611 RCV snapshot
    const oblNov = await ingestObligation(runtimePool, scope, {
      issuerRut: '76.321.654-0',
      issuerName: 'Proveedor Noviembre SpA',
      folio: '9201',
      documentType: 'dte_33',
      amountClp: 420_000,
      issuedAt: novDate,
      effectiveAt: novDate,
      source: 'sii_rcv_csv',
      rawHash: crypto.randomBytes(32).toString('hex'),
    });
    await recordSourceSnapshot(runtimePool, scope, {
      source: 'sii_rcv',
      status: 'partial',
      effectiveAt: new Date(now.getTime() - 10_000),
      validUntil: new Date(now.getTime() + 12 * 60 * 60 * 1000),
      windowStart: new Date('2026-11-01T00:00:00.000Z'),
      windowEnd: new Date('2026-12-01T00:00:00.000Z'),
      payloadSha256: crypto.randomBytes(32).toString('hex'),
    });

    // Invoice N1 in December (202612) + complete 202612 RCV snapshot uploaded AFTER Nov partial
    const oblDec = await ingestObligation(runtimePool, scope, {
      issuerRut: '76.654.987-2',
      issuerName: 'Proveedor Diciembre SpA',
      folio: '9202',
      documentType: 'dte_33',
      amountClp: 580_000,
      issuedAt: decDate,
      effectiveAt: decDate,
      source: 'sii_rcv_csv',
      rawHash: crypto.randomBytes(32).toString('hex'),
    });
    await recordSourceSnapshot(runtimePool, scope, {
      source: 'sii_rcv',
      status: 'complete',
      effectiveAt: now,
      validUntil: new Date(now.getTime() + 12 * 60 * 60 * 1000),
      windowStart: new Date('2026-12-01T00:00:00.000Z'),
      windowEnd: new Date('2027-01-01T00:00:00.000Z'),
      payloadSha256: crypto.randomBytes(32).toString('hex'),
    });

    await recordSourceSnapshot(runtimePool, scope, {
      source: 'sii_rpetc',
      status: 'complete',
      effectiveAt: now,
      validUntil: new Date(now.getTime() + 12 * 60 * 60 * 1000),
      windowStart: new Date('2026-11-01T00:00:00.000Z'),
      windowEnd: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      payloadSha256: crypto.randomBytes(32).toString('hex'),
    });
    await evaluateAndPersistCession(runtimePool, scope, oblNov.obligationId);
    const cDec = await evaluateAndPersistCession(runtimePool, scope, oblDec.obligationId);

    // P2-2 assertion: November invoice MUST stay held by RCV_SNAPSHOT_PARTIAL even though
    // December's newer RCV is complete; December invoice MUST NOT be held by RCV_SNAPSHOT_PARTIAL.
    const semBeforeBank = await loadSemaforo(runtimePool, scope);
    expect(
      semBeforeBank.items.find((i) => i.obligationId === oblNov.obligationId)!.readiness.blockers,
    ).toContain('RCV_SNAPSHOT_PARTIAL');
    expect(
      semBeforeBank.items.find((i) => i.obligationId === oblDec.obligationId)!.readiness.blockers,
    ).not.toContain('RCV_SNAPSHOT_PARTIAL');

    // P2-1 assertion: Import an unreviewed no-RUT bank transfer matching oblDec's exact $580,000
    await ingestBankStatementAndReconcile(runtimePool, scope, {
      status: 'complete',
      effectiveAt: now,
      validUntil: new Date(now.getTime() + 24 * 60 * 60 * 1000),
      accountKey: 'cta-no-rut',
      payloadSha256: crypto.randomBytes(32).toString('hex'),
      recordedBy: 'cfo@p21.test',
      transactions: [
        {
          id: 'OP-NORUT-580',
          fitId: 'OP-NORUT-580',
          direction: 'outflow',
          amountClp: 580_000,
          postedAt: new Date('2026-12-08T00:00:00.000Z'),
          accountKey: 'cta-no-rut',
          description: 'Transferencia saliente sin RUT',
          rawHash: crypto.createHash('sha256').update('norut-580').digest('hex'),
        },
      ],
    });

    const semWithHold = await loadSemaforo(runtimePool, scope);
    const decItem = semWithHold.items.find((i) => i.obligationId === oblDec.obligationId)!;
    expect(decItem.readiness.blockers).toContain('AMBIGUOUS_BANK_PAYMENT');
    expect(decItem.readiness.ambiguousBankPayments).toHaveLength(1);
    expect(semWithHold.blockingPaymentCount).toBe(1);

    await expect(
      recordDecision(runtimePool, scope, {
        obligationId: oblDec.obligationId,
        expectedAssessmentId: cDec.id,
        actorId: 'cfo@p21.test',
        action: 'approve_for_payment',
        idempotencyKey: `p21-blocked-${oblDec.obligationId}`,
        rationale: 'Debe bloquearse por transferencia sin RUT sin revisar',
      }),
    ).rejects.toThrow(/AMBIGUOUS_BANK_PAYMENT/);
  });
});
