import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { assertRuntimeRole, createPool, withTenantTx } from '@cotejo/db';
import { createCotejoApp } from '../src/app.js';
import { siiCessionsTxt } from './sii-fixtures.js';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';

// Strictly synthetic Chilean RUTs (valid Modulo-11, never real companies)
const ENTITY_RUT = '11111111-1';
const SUPPLIER_A_RUT = '76111222-8';
const SUPPLIER_B_RUT = '77111222-6';
const SUPPLIER_C_RUT = '55555555-5';
const WRONG_ENTITY_RUT = '22222222-2';

describe('Issue #21: Batch-vs-Bank-Statement Reconciliation E2E (PG17 + FORCE RLS)', () => {
  let adminPool: pg.Pool;
  let runtimePool: pg.Pool;

  const tenantA = crypto.randomUUID();
  const entityA = crypto.randomUUID();
  const tenantB = crypto.randomUUID();
  const entityB = crypto.randomUUID();
  const origin = 'http://localhost:5173';
  const secret = 'issue21-batch-recon-signing-secret-32-chars!!';

  let app: ReturnType<typeof createCotejoApp>;

  const authA = {
    authorization: 'Bearer cfo-a',
    'content-type': 'application/json',
    origin,
  };
  const viewerA = {
    authorization: 'Bearer viewer-a',
    'content-type': 'application/json',
    origin,
  };
  const authB = {
    authorization: 'Bearer cfo-b',
    'content-type': 'application/json',
    origin,
  };

  beforeAll(async () => {
    adminPool = createPool(ADMIN_URL);
    runtimePool = createPool(RUNTIME_URL);
    await assertRuntimeRole(runtimePool);

    await adminPool.query(
      `INSERT INTO tenants (id, name) VALUES ($1, 'Sintetica A Corp'), ($2, 'Sintetica B Corp')`,
      [tenantA, tenantB],
    );
    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES ($1, $2, 'Empresa Sintetica A SpA', 'CL'),
              ($3, $4, 'Empresa Sintetica B SpA', 'CL')`,
      [tenantA, entityA, tenantB, entityB],
    );
    await adminPool.query(
      `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
       VALUES ($1, $2, $5, 'CL_RUT', $6),
              ($3, $4, $7, 'CL_RUT', '33333333-3')`,
      [tenantA, entityA, tenantB, entityB, crypto.randomUUID(), ENTITY_RUT, crypto.randomUUID()],
    );

    app = createCotejoApp({
      pool: runtimePool,
      allowedOrigins: [origin],
      webBaseUrl: origin,
      draftSigningSecret: secret,
      resolveSession: async (req) => {
        const auth = req.headers.get('authorization');
        if (auth === 'Bearer cfo-a') {
          return {
            actorId: 'cfo-a@sintetica.cl',
            role: 'cfo',
            scope: { tenantId: tenantA, legalEntityId: entityA },
          };
        }
        if (auth === 'Bearer viewer-a') {
          return {
            actorId: 'viewer-a@sintetica.cl',
            role: 'viewer',
            scope: { tenantId: tenantA, legalEntityId: entityA },
          };
        }
        if (auth === 'Bearer cfo-b') {
          return {
            actorId: 'cfo-b@sintetica.cl',
            role: 'cfo',
            scope: { tenantId: tenantB, legalEntityId: entityB },
          };
        }
        return null;
      },
    });
  });

  afterAll(async () => {
    await runtimePool.end();
    await adminPool.end();
  });

  async function approveAllReady(obligationIds: string[]) {
    const semRes = await app.request('/api/semaforo', {
      headers: { authorization: 'Bearer cfo-a' },
    });
    expect(semRes.status).toBe(200);
    const sem = (await semRes.json()) as {
      items: Array<{ obligationId: string; cessionAssessmentId: string | null }>;
    };
    const assByObl = new Map(sem.items.map((i) => [i.obligationId, i.cessionAssessmentId]));

    for (const oblId of obligationIds) {
      const expectedAssessmentId = assByObl.get(oblId);
      expect(expectedAssessmentId).toBeTruthy();
      const decRes = await app.request('/api/decisions', {
        method: 'POST',
        headers: authA,
        body: JSON.stringify({
          obligationId: oblId,
          expectedAssessmentId,
          action: 'approve_for_payment',
          idempotencyKey: `approve-${oblId}-${crypto.randomUUID()}`,
          rationale: 'Aprobacion sintetica para pruebas Issue 21',
        }),
      });
      expect(decRes.status).toBe(201);
    }
  }

  it('enforces CSRF, RBAC, wrong-entity rejection (422), append-only privileges (42501 on UPDATE/DELETE), and cross-tenant FORCE RLS isolation', async () => {
    // 1. CSRF check
    const csrfRes = await app.request('/api/reconciliation/statements/import', {
      method: 'POST',
      headers: {
        authorization: 'Bearer cfo-a',
        'content-type': 'application/json',
        origin: 'https://attacker.example',
      },
      body: JSON.stringify({ content: 'Fecha;Cargo\n01/06/2026;1000' }),
    });
    expect(csrfRes.status).toBe(403);
    expect(((await csrfRes.json()) as { error: string }).error).toBe('CSRF_BLOCKED');

    // 2. Viewer RBAC check
    const viewerRes = await app.request('/api/reconciliation/statements/import', {
      method: 'POST',
      headers: viewerA,
      body: JSON.stringify({ content: 'Fecha;Cargo\n01/06/2026;1000' }),
    });
    expect(viewerRes.status).toBe(403);

    // 3. Wrong-entity statement upload fails closed with 422 UPLOAD_WRONG_ENTITY
    const wrongEntityCsv = [
      `RUT Titular;${WRONG_ENTITY_RUT}`,
      'Fecha;Descripcion;Cargo;Abono;Nro Operacion',
      '02/06/2026;TEF Factura 9001;500000;0;OP-WRONG-1',
    ].join('\n');
    const wrongRes = await app.request('/api/reconciliation/statements/import', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        content: wrongEntityCsv,
        accountKey: 'cta-clp-01',
        currency: 'CLP',
        status: 'complete',
      }),
    });
    expect(wrongRes.status).toBe(422);
    expect(((await wrongRes.json()) as { error: string }).error).toBe('UPLOAD_WRONG_ENTITY');

    // 4. PG17 least-privilege immutability check: app_runtime MUST receive 42501 on UPDATE/DELETE
    const tables = [
      'bank_statement_movements',
      'reconciliation_allocations',
      'reconciliation_runs',
    ] as const;

    for (const table of tables) {
      await expect(
        withTenantTx(runtimePool, { tenantId: tenantA, legalEntityId: entityA }, async (client) => {
          await client.query(`DELETE FROM ${table}`);
        }),
      ).rejects.toMatchObject({ code: '42501' });

      await expect(
        withTenantTx(runtimePool, { tenantId: tenantA, legalEntityId: entityA }, async (client) => {
          await client.query(`UPDATE ${table} SET recorded_at = now()`);
        }),
      ).rejects.toMatchObject({ code: '42501' });
    }
  });

  it('proves the complete Issue #21 lifecycle: partial statement -> missing_evidence, complete missing -> unknown, grouped payments, multiple installments + credit notes, re-import idempotency (identical pending balance & 0 payment instructions), confirmed rejection, ambiguity hold -> human resolution, and multi-account/multi-currency control totals', async () => {
    const MS_PER_DAY = 24 * 60 * 60 * 1000;
    const now = new Date();
    const isoDayUtc = (d: Date) => d.toISOString().slice(0, 10);
    const issuedDate = new Date(now.getTime() - 2 * MS_PER_DAY);
    const earlierIssuedDate = new Date(now.getTime() - 18 * MS_PER_DAY);
    const fmtClDate = (d: Date) =>
      `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${d.getUTCFullYear()}`;
    const issueDateStr = fmtClDate(issuedDate);
    const todayDateStr = fmtClDate(now);
    const earlierIssueDateStr = fmtClDate(earlierIssuedDate);
    const windowStart = new Date(now.getTime() - 20 * MS_PER_DAY).toISOString();
    const windowEnd = new Date(now.getTime() + MS_PER_DAY).toISOString();

    // 1. Ingest synthetic RCV (6 payable DTE 33 + 1 DTE 61 credit note)
    //    obl5 & obl6 are 16 days apart (outside 7-day duplicate window) from same supplier with same amount (250k)
    const rcvCsv = [
      'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total',
      `33;${SUPPLIER_A_RUT};Proveedor Alfa Sintetico SpA;9001;${issueDateStr};500000`,
      `33;${SUPPLIER_B_RUT};Proveedor Beta Sintetico Ltda;9002;${issueDateStr};300000`,
      `33;${SUPPLIER_C_RUT};Proveedor Gamma Sintetico S.A.;9003;${issueDateStr};1000000`,
      `61;${SUPPLIER_C_RUT};Proveedor Gamma Sintetico S.A.;6903;${issueDateStr};200000`,
      `33;${SUPPLIER_B_RUT};Proveedor Beta Sintetico Ltda;9004;${issueDateStr};450000`,
      `33;${SUPPLIER_A_RUT};Proveedor Alfa Sintetico SpA;9005;${earlierIssueDateStr};250000`,
      `33;${SUPPLIER_A_RUT};Proveedor Alfa Sintetico SpA;9006;${issueDateStr};250000`,
    ].join('\n');

    const rcvRes = await app.request('/api/ingest/rcv', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({ csv: rcvCsv }),
    });
    expect(rcvRes.status).toBe(200);
    const rcvJson = (await rcvRes.json()) as {
      results: Array<{ obligationId: string; folio: string }>;
    };
    const byFolio = new Map(rcvJson.results.map((r) => [r.folio, r.obligationId]));
    const obl1 = byFolio.get('9001')!;
    const obl2 = byFolio.get('9002')!;
    const obl3 = byFolio.get('9003')!;
    const cn3 = byFolio.get('6903')!;
    const obl4 = byFolio.get('9004')!;
    const obl5 = byFolio.get('9005')!;
    const obl6 = byFolio.get('9006')!;

    // Link DTE 61 credit note (200k) to obl3 (1,000k -> net payable 800k)
    const linkRes = await app.request(`/api/obligations/${obl3}/credit-notes`, {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({ creditNoteObligationId: cn3 }),
    });
    expect(linkRes.status).toBe(201);

    // Ingest fresh complete RPETC covering earlierIssuedDate through today so all 6 payables are clean
    const rpetcCsv = siiCessionsTxt([], {
      rut: ENTITY_RUT,
      from: isoDayUtc(new Date(now.getTime() - 20 * MS_PER_DAY)),
      to: isoDayUtc(new Date(now.getTime() + MS_PER_DAY)),
    });
    const rpetcRes = await app.request('/api/ingest/rpetc', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        format: 'csv',
        content: rpetcCsv,
        status: 'complete',
        validForHours: 24,
        downloadedAt: now.toISOString(),
        attestFreshDownload: true,
      }),
    });
    expect(rpetcRes.status).toBe(200);

    // Approve all 6 payables
    await approveAllReady([obl1, obl2, obl3, obl4, obl5, obl6]);

    // 2. Export Batch #1 (grouped: obl1 500k + obl2 300k = 800k) & Batch #2 (obl4 450k)
    const exp1 = await app.request('/api/export/payment-batch', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({ obligationIds: [obl1, obl2] }),
    });
    expect(exp1.status).toBe(200);

    const exp2 = await app.request('/api/export/payment-batch', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({ obligationIds: [obl4] }),
    });
    expect(exp2.status).toBe(200);

    // 3. Import PARTIAL statement with NO movements -> missing_evidence (NEVER confirmed_rejected!)
    const emptyHeaderCsv = 'Fecha;Descripcion;Cargo;Abono;Nro Operacion\n';
    const partialImport = await app.request('/api/reconciliation/statements/import', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        content: emptyHeaderCsv,
        accountKey: 'cta-clp-01',
        currency: 'CLP',
        windowStart,
        windowEnd,
        status: 'partial',
      }),
    });
    expect(partialImport.status).toBe(200);
    const partialJson = (await partialImport.json()) as {
      dossiers: Array<{ obligationId: string; status: string; reasonCode: string; mayRepeatPayment: boolean }>;
      paymentInstructionsEmitted: number;
    };
    expect(partialJson.paymentInstructionsEmitted).toBe(0);
    const d1Partial = partialJson.dossiers.find((d) => d.obligationId === obl1)!;
    expect(d1Partial.status).toBe('missing_evidence');
    expect(d1Partial.reasonCode).toBe('BANK_STATEMENT_INCOMPLETE');
    expect(d1Partial.mayRepeatPayment).toBe(false);

    // Attempt to re-export obl1 with allowReexport: true while statement is partial -> MUST BLOCK (409)!
    const reexpPartial = await app.request('/api/export/payment-batch', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({ obligationIds: [obl1], allowReexport: true }),
    });
    expect(reexpPartial.status).toBe(409);
    const reexpPartialJson = (await reexpPartial.json()) as {
      error: string;
      blockedItems: Array<{ obligationId: string; reason: string }>;
    };
    expect(reexpPartialJson.error).toBe('PAYMENT_BATCH_BLOCKED');
    expect(reexpPartialJson.blockedItems.some((b) => b.reason.startsWith('UNCERTAIN_BATCH_RECONCILIATION:missing_evidence:'))).toBe(true);

    // 4. Import COMPLETE statement covering batch date with only an unrelated bank fee (no movement for obl1/obl2)
    //    -> exported batch becomes `unknown` (still blocks repeat!)
    const completeUnrelatedCsv = [
      'Fecha;Descripcion;Cargo;Abono;Nro Operacion',
      `${issueDateStr};Comision mantencion mensual cuenta;5000;0;OP-FEE-1`,
    ].join('\n');
    const completeEmptyImport = await app.request('/api/reconciliation/statements/import', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        content: completeUnrelatedCsv,
        accountKey: 'cta-clp-01',
        currency: 'CLP',
        windowStart,
        windowEnd,
        status: 'complete',
      }),
    });
    expect(completeEmptyImport.status).toBe(200);
    const completeEmptyJson = (await completeEmptyImport.json()) as {
      dossiers: Array<{ obligationId: string; status: string; reasonCode: string; mayRepeatPayment: boolean }>;
    };
    const d1Unknown = completeEmptyJson.dossiers.find((d) => d.obligationId === obl1)!;
    expect(d1Unknown.status).toBe('unknown');
    expect(d1Unknown.reasonCode).toBe('EXPORTED_BATCH_OUTCOME_UNCONFIRMED');
    expect(d1Unknown.mayRepeatPayment).toBe(false);

    const reexpUnknown = await app.request('/api/export/payment-batch', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({ obligationIds: [obl1], allowReexport: true }),
    });
    expect(reexpUnknown.status).toBe(409);
    const reexpUnknownJson = (await reexpUnknown.json()) as {
      blockedItems: Array<{ reason: string }>;
    };
    expect(reexpUnknownJson.blockedItems.some((b) => b.reason.startsWith('UNCERTAIN_BATCH_RECONCILIATION:unknown:'))).toBe(true);

    // 5. Import statement with:
    //    - grouped payment 800,000 CLP (matches Batch #1 -> obl1 + obl2 paid)
    //    - installment #1 300,000 CLP + installment #2 500,000 CLP for obl3 (net payable 800k after CN 200k -> paid)
    //    - outflow 450,000 CLP + rejection return 450,000 CLP for obl4 -> confirmed_rejected!
    //    - ambiguous outflow 250,000 CLP for SUPPLIER_A_RUT (no folio -> matches obl5 & obl6 -> ambiguous_hold!)
    const fullStatementCsv = [
      'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
      `${todayDateStr};Pago nomina agrupada lote 1;800000;0;OP-GRP-1;`,
      `${todayDateStr};Abono 1 Factura 9003;300000;0;OP-AB1-9003;${SUPPLIER_C_RUT}`,
      `${todayDateStr};Abono 2 saldo Factura 9003;500000;0;OP-AB2-9003;${SUPPLIER_C_RUT}`,
      `${todayDateStr};TEF Factura 9004;450000;0;OP-PAY-9004;${SUPPLIER_B_RUT}`,
      `${todayDateStr};Devolucion por rechazo cuenta destino cerrada Factura 9004;0;450000;OP-REJ-9004;${SUPPLIER_B_RUT}`,
      `${todayDateStr};Transferencia proveedor sin folio;250000;0;OP-AMB-A;${SUPPLIER_A_RUT}`,
    ].join('\n');

    const batchesBeforeImport = await app.request('/api/payment-batches', {
      headers: { authorization: 'Bearer cfo-a' },
    });
    const batchCountBefore = ((await batchesBeforeImport.json()) as { count: number }).count;

    const import1Res = await app.request('/api/reconciliation/statements/import', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        content: fullStatementCsv,
        accountKey: 'cta-clp-01',
        currency: 'CLP',
        windowStart,
        windowEnd,
        status: 'complete',
      }),
    });
    expect(import1Res.status).toBe(200);
    const import1 = (await import1Res.json()) as {
      insertedMovements: number;
      deduplicatedMovements: number;
      paymentInstructionsEmitted: number;
      dossiers: Array<{
        obligationId: string;
        status: string;
        remainingBalanceClp: number;
        mayRepeatPayment: boolean;
        grossPaidClp: number;
        refundedClp: number;
        linkedPaymentMovementIds: string[];
        confirmedRejectionMovementIds: string[];
        allocationHistory: unknown[];
      }>;
      controlTotalsByAccount: Array<{
        accountKey: string;
        currency: string;
        statementOutflowsTotalClp: number;
        statementRefundsInflowsTotalClp: number;
        netStatementOutflowsTotalClp: number;
        pendingBalanceClp: number;
        unresolvedAmbiguityCount: number;
        paymentInstructionsEmitted: number;
      }>;
      unresolvedAmbiguities: Array<{ id: string; movementId: string; candidateObligationIds: string[] }>;
    };

    expect(import1.insertedMovements).toBe(6);
    expect(import1.deduplicatedMovements).toBe(0);
    expect(import1.paymentInstructionsEmitted).toBe(0);

    const dById = new Map(import1.dossiers.map((d) => [d.obligationId, d]));
    expect(dById.get(obl1)!.status).toBe('paid');
    expect(dById.get(obl1)!.remainingBalanceClp).toBe(0);
    expect(dById.get(obl2)!.status).toBe('paid');
    expect(dById.get(obl2)!.remainingBalanceClp).toBe(0);
    expect(dById.get(obl3)!.status).toBe('paid');
    expect(dById.get(obl3)!.remainingBalanceClp).toBe(0);
    expect(dById.get(obl3)!.linkedPaymentMovementIds).toHaveLength(2);

    // obl4: confirmed_rejected with immutable history preserved (both payment + rejection)
    expect(dById.get(obl4)!.status).toBe('confirmed_rejected');
    expect(dById.get(obl4)!.mayRepeatPayment).toBe(true);
    expect(dById.get(obl4)!.grossPaidClp).toBe(450_000);
    expect(dById.get(obl4)!.refundedClp).toBe(450_000);
    expect(dById.get(obl4)!.remainingBalanceClp).toBe(450_000);
    expect(dById.get(obl4)!.allocationHistory).toHaveLength(2);

    // obl5 & obl6: ambiguous_hold
    expect(import1.unresolvedAmbiguities).toHaveLength(1);
    const ambMovementId = import1.unresolvedAmbiguities[0]!.movementId;
    expect(dById.get(obl5)!.status).toBe('unknown');
    expect(dById.get(obl6)!.status).toBe('unknown');

    // 6. CLOSURE EVIDENCE: re-importing the EXACT SAME statement file produces IDENTICAL
    //    pending balances per obligation and per (accountKey, currency), and ZERO payment instructions!
    const import2Res = await app.request('/api/reconciliation/statements/import', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        content: fullStatementCsv,
        accountKey: 'cta-clp-01',
        currency: 'CLP',
        windowStart,
        windowEnd,
        status: 'complete',
      }),
    });
    expect(import2Res.status).toBe(200);
    const import2 = (await import2Res.json()) as typeof import1;

    expect(import2.insertedMovements).toBe(0);
    expect(import2.deduplicatedMovements).toBe(6);
    expect(import2.paymentInstructionsEmitted).toBe(0);
    expect(import2.dossiers.map((d) => [d.obligationId, d.status, d.remainingBalanceClp])).toEqual(
      import1.dossiers.map((d) => [d.obligationId, d.status, d.remainingBalanceClp]),
    );
    const clp1 = import1.controlTotalsByAccount.find((c) => c.accountKey === 'cta-clp-01' && c.currency === 'CLP')!;
    const clp2 = import2.controlTotalsByAccount.find((c) => c.accountKey === 'cta-clp-01' && c.currency === 'CLP')!;
    expect(clp2.pendingBalanceClp).toBe(clp1.pendingBalanceClp);
    expect(clp2.statementOutflowsTotalClp).toBe(clp1.statementOutflowsTotalClp);
    expect(clp2.netStatementOutflowsTotalClp).toBe(clp1.netStatementOutflowsTotalClp);
    expect(clp2.paymentInstructionsEmitted).toBe(0);

    // Verify ZERO payment batches were emitted automatically by statement imports
    const batchesAfterImport = await app.request('/api/payment-batches', {
      headers: { authorization: 'Bearer cfo-a' },
    });
    expect(((await batchesAfterImport.json()) as { count: number }).count).toBe(batchCountBefore);

    // Cross-endpoint identity regression (Codex P1): importing the SAME statement via the
    // legacy `/api/ingest/bank-statement` endpoint MUST deduplicate against mirrored `bank_tx`
    // evidence and NEVER double-count `paidClp`!
    const legacyIngestRes = await app.request('/api/ingest/bank-statement', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        format: 'csv',
        content: fullStatementCsv,
        status: 'complete',
      }),
    });
    expect(legacyIngestRes.status).toBe(200);
    const semAfterDualImport = (await (
      await app.request('/api/semaforo', { headers: { authorization: 'Bearer cfo-a' } })
    ).json()) as {
      items: Array<{
        obligationId: string;
        readiness: { state: string; paidClp: number; blockers: string[] };
      }>;
    };
    const semObl1 = semAfterDualImport.items.find((i) => i.obligationId === obl1)!;
    const semObl3 = semAfterDualImport.items.find((i) => i.obligationId === obl3)!;
    expect(semObl1.readiness.state).toBe('pagada');
    expect(semObl1.readiness.paidClp).toBe(500_000);
    expect(semObl1.readiness.blockers).not.toContain('DUPLICATE_PAYMENT_DETECTED');
    // Regression (Codex P1): legitimate installments (300k + 500k = 800k net payable) MUST stay
    // `pagada` and NOT be misclassified as `DUPLICATE_PAYMENT_DETECTED` by Control #2!
    expect(semObl3.readiness.state).toBe('pagada');
    expect(semObl3.readiness.paidClp).toBe(800_000); // exact sum of 300k + 500k, never doubled to 1.6M!
    expect(semObl3.readiness.blockers).not.toContain('DUPLICATE_PAYMENT_DETECTED');

    // 7. Ambiguity blocks export of BOTH obl5 and obl6 EVEN WITH allowReexport: true
    const blockedAmbExport = await app.request('/api/export/payment-batch', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({ obligationIds: [obl6], allowReexport: true }),
    });
    expect(blockedAmbExport.status).toBe(409);
    const blockedAmbJson = (await blockedAmbExport.json()) as {
      blockedItems: Array<{ obligationId: string; reason: string }>;
    };
    expect(blockedAmbJson.blockedItems.map((b) => b.reason)).toContain('AMBIGUOUS_BANK_PAYMENT');

    // 8. Cross-tenant isolation: Tenant B CANNOT view Tenant A's dossiers or resolve Tenant A's movement
    const tenantBOverview = await app.request('/api/reconciliation/batches', {
      headers: { authorization: 'Bearer cfo-b' },
    });
    expect(tenantBOverview.status).toBe(200);
    expect(((await tenantBOverview.json()) as { dossiers: unknown[] }).dossiers).toHaveLength(0);

    const tenantBResolve = await app.request('/api/reconciliation/resolutions', {
      method: 'POST',
      headers: authB,
      body: JSON.stringify({
        movementId: ambMovementId,
        resolutionType: 'assign_obligations',
        allocations: [{ obligationId: obl5, amountClp: 250_000 }],
        causeCode: 'CROSS_TENANT_ATTEMPT',
        rationale: 'Intento cruzado que debe fallar por RLS',
      }),
    });
    expect(tenantBResolve.status).toBe(404);

    // 9. Human resolves ambiguity for Tenant A -> assigns movement to obl5 with cause & rationale
    const resolveRes = await app.request('/api/reconciliation/resolutions', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        movementId: ambMovementId,
        resolutionType: 'assign_obligations',
        allocations: [{ obligationId: obl5, amountClp: 250_000 }],
        causeCode: 'SUPPLIER_CONFIRMATION_EMAIL',
        rationale: 'Proveedor confirmo aplicacion de transferencia OP-AMB-A a factura 9005',
      }),
    });
    expect(resolveRes.status).toBe(201);
    const resolved = (await resolveRes.json()) as {
      unresolvedAmbiguities: unknown[];
      reevaluatedObligationIds: string[];
      paymentInstructionsEmitted: number;
      dossiers: Array<{ obligationId: string; status: string; remainingBalanceClp: number }>;
    };
    expect(resolved.paymentInstructionsEmitted).toBe(0);
    expect(resolved.unresolvedAmbiguities).toHaveLength(0);
    expect(resolved.reevaluatedObligationIds).toContain(obl5);
    expect(resolved.reevaluatedObligationIds).toContain(obl6);
    expect(resolved.dossiers.find((d) => d.obligationId === obl5)!.status).toBe('paid');
    expect(resolved.dossiers.find((d) => d.obligationId === obl6)!.remainingBalanceClp).toBe(250_000);

    // Re-resolving the same movement fails closed with 409 MOVEMENT_ALREADY_RESOLVED
    const duplicateResolve = await app.request('/api/reconciliation/resolutions', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        movementId: ambMovementId,
        resolutionType: 'assign_obligations',
        allocations: [{ obligationId: obl6, amountClp: 250_000 }],
        causeCode: 'DUPLICATE_RESOLUTION',
        rationale: 'Segundo intento que debe fallar 409',
      }),
    });
    expect(duplicateResolve.status).toBe(409);

    // Single-obligation dossier endpoint preserves append-only history
    const obl5DossierRes = await app.request(`/api/obligations/${obl5}/reconciliation-dossier`, {
      headers: { authorization: 'Bearer cfo-a' },
    });
    expect(obl5DossierRes.status).toBe(200);
    const obl5Dossier = (await obl5DossierRes.json()) as {
      status: string;
      remainingBalanceClp: number;
      allocationHistory: Array<{ allocationKind: string; causeCode: string }>;
    };
    expect(obl5Dossier.status).toBe('paid');
    expect(obl5Dossier.remainingBalanceClp).toBe(0);
    expect(obl5Dossier.allocationHistory.some((a) => a.allocationKind === 'human_resolution' && a.causeCode === 'SUPPLIER_CONFIRMATION_EMAIL')).toBe(true);

    // After ambiguity is resolved, obl6 IS now exportable, AND obl4 (confirmed_rejected) CAN be explicitly re-exported!
    const exportObl6 = await app.request('/api/export/payment-batch', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({ obligationIds: [obl6] }),
    });
    expect(exportObl6.status).toBe(200);

    // Reverse cross-endpoint dedup regression (Codex P1):
    // Import single-outflow payment for obl6 via legacy `/api/ingest/bank-statement` FIRST,
    // then import the EXACT SAME CSV via `/api/reconciliation/statements/import` SECOND ->
    // MUST stay `pagada` with `paidClp === 250_000` (zero duplicate bank_tx rows, zero DUPLICATE_PAYMENT_DETECTED)!
    const payObl6Csv = [
      'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
      `${issueDateStr};TEF Factura 9006;250000;0;OP-PAY-9006;${SUPPLIER_A_RUT}`,
    ].join('\n');
    const legacyObl6 = await app.request('/api/ingest/bank-statement', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({ format: 'csv', content: payObl6Csv, status: 'complete' }),
    });
    expect(legacyObl6.status).toBe(200);
    const reconObl6 = await app.request('/api/reconciliation/statements/import', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        content: payObl6Csv,
        accountKey: 'cta-clp-01',
        currency: 'CLP',
        windowStart,
        windowEnd,
        status: 'complete',
      }),
    });
    expect(reconObl6.status).toBe(200);
    const semAfterReverseDual = (await (
      await app.request('/api/semaforo', { headers: { authorization: 'Bearer cfo-a' } })
    ).json()) as {
      items: Array<{
        obligationId: string;
        readiness: { state: string; paidClp: number; blockers: string[] };
      }>;
    };
    const semObl6 = semAfterReverseDual.items.find((i) => i.obligationId === obl6)!;
    expect(semObl6.readiness.state).toBe('pagada');
    expect(semObl6.readiness.paidClp).toBe(250_000);
    expect(semObl6.readiness.blockers).not.toContain('DUPLICATE_PAYMENT_DETECTED');

    const reexportConfirmedRejected = await app.request('/api/export/payment-batch', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({ obligationIds: [obl4], allowReexport: true }),
    });
    expect(reexportConfirmedRejected.status).toBe(200);

    // Regression (Codex P1): right after re-exporting obl4 in a NEW batch, the prior rejection
    // belongs to the previous attempt — so a second repeat export WITHOUT new bank outcome MUST be BLOCKED (409)!
    const secondRepeatWithoutNewEvidence = await app.request('/api/export/payment-batch', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({ obligationIds: [obl4], allowReexport: true }),
    });
    expect(secondRepeatWithoutNewEvidence.status).toBe(409);
    const secondRepeatJson = (await secondRepeatWithoutNewEvidence.json()) as {
      error: string;
      blockedItems: Array<{ obligationId: string; reason: string }>;
    };
    expect(secondRepeatJson.error).toBe('PAYMENT_BATCH_BLOCKED');
    expect(
      secondRepeatJson.blockedItems.some((b) =>
        b.reason.startsWith('UNCERTAIN_BATCH_RECONCILIATION:'),
      ),
    ).toBe(true);

    // 10. Multi-account / multi-currency control totals (USD account stays isolated from CLP)
    const usdCsv = [
      'Fecha;Descripcion;Cargo;Abono;Nro Operacion',
      `${issueDateStr};Wire USD servicio internacional;1000;0;OP-USD-1`,
    ].join('\n');
    const usdRes = await app.request('/api/reconciliation/statements/import', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        content: usdCsv,
        accountKey: 'cta-usd-02',
        currency: 'USD',
        windowStart,
        windowEnd,
        status: 'complete',
      }),
    });
    expect(usdRes.status).toBe(200);

    const overviewRes = await app.request('/api/reconciliation/batches', {
      headers: { authorization: 'Bearer cfo-a' },
    });
    expect(overviewRes.status).toBe(200);
    const overview = (await overviewRes.json()) as {
      controlTotalsByAccount: Array<{
        accountKey: string;
        currency: string;
        statementOutflowsTotalClp: number;
        unallocatedOutflowsClp: number;
        paymentInstructionsEmitted: number;
      }>;
      paymentInstructionsEmitted: number;
    };
    expect(overview.paymentInstructionsEmitted).toBe(0);
    expect(overview.controlTotalsByAccount.map((c) => `${c.accountKey}:${c.currency}`)).toEqual([
      'cta-clp-01:CLP',
      'cta-usd-02:USD',
      'default:CLP',
    ]);
    const usdTotals = overview.controlTotalsByAccount.find((c) => c.currency === 'USD')!;
    expect(usdTotals.statementOutflowsTotalClp).toBe(1000);
    expect(usdTotals.unallocatedOutflowsClp).toBe(1000);
    expect(usdTotals.paymentInstructionsEmitted).toBe(0);

    // Query filtering by accountKey & currency
    const filteredRes = await app.request(
      '/api/reconciliation/batches?accountKey=cta-usd-02&currency=USD',
      { headers: { authorization: 'Bearer cfo-a' } },
    );
    expect(filteredRes.status).toBe(200);
    const filtered = (await filteredRes.json()) as { controlTotalsByAccount: Array<{ currency: string }> };
    expect(filtered.controlTotalsByAccount).toHaveLength(1);
    expect(filtered.controlTotalsByAccount[0]!.currency).toBe('USD');

    // Regression (Codex P2 #1): foreign-currency (USD) movement CANNOT be human-allocated to a CLP obligation (400 INVALID_RESOLUTION)
    const usdMovId = await withTenantTx(
      runtimePool,
      { tenantId: tenantA, legalEntityId: entityA },
      async (client) => {
        const res = await client.query<{ id: string }>(
          `SELECT id FROM bank_statement_movements WHERE currency = 'USD' LIMIT 1`,
        );
        return res.rows[0]!.id;
      },
      { readOnly: true },
    );
    const badUsdAssign = await app.request('/api/reconciliation/resolutions', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        movementId: usdMovId,
        resolutionType: 'assign_obligations',
        allocations: [{ obligationId: obl4, amountClp: 1000 }],
        causeCode: 'WRONG_CURRENCY_ASSIGNMENT',
        rationale: 'Intento de asignar cargo USD a factura CLP que debe fallar 400',
      }),
    });
    expect(badUsdAssign.status).toBe(400);
    expect(((await badUsdAssign.json()) as { error: string }).error).toBe('INVALID_RESOLUTION');

    // Regression (Codex P2 #2): statement imported BEFORE invoice exists -> invoice uploaded later ->
    // re-importing the same statement retries previously unallocated movements and matches uniquely!
    const earlyStmtCsv = [
      'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
      `${issueDateStr};TEF Factura 9099;175000;0;OP-EARLY-9099;${SUPPLIER_C_RUT}`,
    ].join('\n');
    const earlyImport1 = await app.request('/api/reconciliation/statements/import', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        content: earlyStmtCsv,
        accountKey: 'cta-clp-01',
        currency: 'CLP',
        windowStart,
        windowEnd,
        status: 'complete',
      }),
    });
    expect(earlyImport1.status).toBe(200);
    expect(((await earlyImport1.json()) as { insertedMovements: number; autoAllocationsCount: number })).toMatchObject({
      insertedMovements: 1,
      autoAllocationsCount: 0,
    });

    // Now invoice 9099 arrives in RCV
    const lateRcvRes = await app.request('/api/ingest/rcv', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        csv: [
          'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total',
          `33;${SUPPLIER_C_RUT};Proveedor Gamma Sintetico S.A.;9099;${issueDateStr};175000`,
        ].join('\n'),
      }),
    });
    expect(lateRcvRes.status).toBe(200);
    const obl9099 = ((await lateRcvRes.json()) as { results: Array<{ obligationId: string }> })
      .results[0]!.obligationId;

    // Immediately upon RCV ingestion (even BEFORE re-importing the statement), the previously
    // unallocated movement is rematched and `obl9099` is already `paid`!
    const dossiersAfterLateRcv = (await (
      await app.request('/api/reconciliation/batches', {
        headers: { authorization: 'Bearer cfo-a' },
      })
    ).json()) as {
      dossiers: Array<{ obligationId: string; status: string; remainingBalanceClp: number }>;
    };
    const d9099Immediate = dossiersAfterLateRcv.dossiers.find((d) => d.obligationId === obl9099)!;
    expect(d9099Immediate.status).toBe('paid');
    expect(d9099Immediate.remainingBalanceClp).toBe(0);

    // Re-importing the exact same statement stays 100% idempotent (0 inserted, 1 deduplicated, 0 duplicate allocations)!
    const earlyImport2 = await app.request('/api/reconciliation/statements/import', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        content: earlyStmtCsv,
        accountKey: 'cta-clp-01',
        currency: 'CLP',
        windowStart,
        windowEnd,
        status: 'complete',
      }),
    });
    expect(earlyImport2.status).toBe(200);
    const earlyImport2Json = (await earlyImport2.json()) as {
      insertedMovements: number;
      deduplicatedMovements: number;
      autoAllocationsCount: number;
      dossiers: Array<{ obligationId: string; status: string; remainingBalanceClp: number }>;
    };
    expect(earlyImport2Json.insertedMovements).toBe(0);
    expect(earlyImport2Json.deduplicatedMovements).toBe(1);
    expect(earlyImport2Json.autoAllocationsCount).toBe(0);
    const d9099 = earlyImport2Json.dossiers.find((d) => d.obligationId === obl9099)!;
    expect(d9099.status).toBe('paid');
    expect(d9099.remainingBalanceClp).toBe(0);

    // Regression (Codex P2 #3): two DISTINCT bank accounts paying installments on the same
    // obligation with the SAME non-synthetic operation ID (`OP-SHARED-1`) MUST both mirror into
    // `bank_tx` evidence so readiness & dossier both reflect the full 200,000 CLP!
    const multiAccRcv = await app.request('/api/ingest/rcv', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        csv: [
          'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total',
          `33;${SUPPLIER_C_RUT};Proveedor Gamma Sintetico S.A.;9100;${issueDateStr};200000`,
        ].join('\n'),
      }),
    });
    expect(multiAccRcv.status).toBe(200);
    const obl9100 = ((await multiAccRcv.json()) as { results: Array<{ obligationId: string }> })
      .results[0]!.obligationId;

    const sharedOpCsv = [
      'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
      `${issueDateStr};Abono Factura 9100;100000;0;OP-SHARED-1;${SUPPLIER_C_RUT}`,
    ].join('\n');
    const acc1Res = await app.request('/api/reconciliation/statements/import', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        content: sharedOpCsv,
        accountKey: 'cta-clp-01',
        currency: 'CLP',
        windowStart,
        windowEnd,
        status: 'complete',
      }),
    });
    expect(acc1Res.status).toBe(200);

    const acc2Res = await app.request('/api/reconciliation/statements/import', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        content: sharedOpCsv,
        accountKey: 'cta-clp-02',
        currency: 'CLP',
        windowStart,
        windowEnd,
        status: 'complete',
      }),
    });
    expect(acc2Res.status).toBe(200);

    const semMultiAcc = (await (
      await app.request('/api/semaforo', { headers: { authorization: 'Bearer cfo-a' } })
    ).json()) as {
      items: Array<{ obligationId: string; readiness: { paidClp: number } }>;
    };
    expect(semMultiAcc.items.find((i) => i.obligationId === obl9100)!.readiness.paidClp).toBe(
      200_000,
    );

    // Regression (Codex P1 #2): after obl4 was refunded/rejected AND successfully retried,
    // a subsequent `/api/ingest/bank-statement` upload MUST honor the refund projection in
    // `reconciliation-repo.ts` and NEVER raise a phantom `DUPLICATE_PAYMENT_DETECTED`!
    const retryPayObl4Csv = [
      'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
      `${issueDateStr};TEF Reintento Factura 9004;450000;0;OP-RETRY-9004;${SUPPLIER_B_RUT}`,
    ].join('\n');
    const retryImportRes = await app.request('/api/reconciliation/statements/import', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        content: retryPayObl4Csv,
        accountKey: 'cta-clp-01',
        currency: 'CLP',
        windowStart,
        windowEnd,
        status: 'complete',
      }),
    });
    expect(retryImportRes.status).toBe(200);

    // Trigger legacy Control #2 evaluation via `/api/ingest/bank-statement`
    const legacyAfterRetry = await app.request('/api/ingest/bank-statement', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        format: 'csv',
        content: retryPayObl4Csv,
        status: 'complete',
      }),
    });
    expect(legacyAfterRetry.status).toBe(200);
    const semAfterRetryLegacy = (await (
      await app.request('/api/semaforo', { headers: { authorization: 'Bearer cfo-a' } })
    ).json()) as {
      items: Array<{
        obligationId: string;
        readiness: { state: string; paidClp: number; blockers: string[] };
      }>;
    };
    const semObl4 = semAfterRetryLegacy.items.find((i) => i.obligationId === obl4)!;
    expect(semObl4.readiness.state).toBe('pagada');
    expect(semObl4.readiness.paidClp).toBe(450_000);
    expect(semObl4.readiness.blockers).not.toContain('DUPLICATE_PAYMENT_DETECTED');

    // Regression (Codex P2 #4): debit imported ONLY through legacy `/api/ingest/bank-statement`,
    // followed by refund imported through `/api/reconciliation/statements/import` MUST reverse
    // the legacy debit in BOTH readiness (`paidClp === 0`) and Control #2!
    const legacyRefundRcv = await app.request('/api/ingest/rcv', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        csv: [
          'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total',
          `33;${SUPPLIER_C_RUT};Proveedor Gamma Sintetico S.A.;9101;${issueDateStr};120000`,
        ].join('\n'),
      }),
    });
    expect(legacyRefundRcv.status).toBe(200);
    const obl9101 = ((await legacyRefundRcv.json()) as { results: Array<{ obligationId: string }> })
      .results[0]!.obligationId;

    // 1) Debit arrives ONLY through legacy `/api/ingest/bank-statement`
    const legacyDebitCsv = [
      'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
      `${issueDateStr};TEF Factura 9101;120000;0;OP-LEG-9101;${SUPPLIER_C_RUT}`,
    ].join('\n');
    const legacyDebitRes = await app.request('/api/ingest/bank-statement', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({ format: 'csv', content: legacyDebitCsv, status: 'complete' }),
    });
    expect(legacyDebitRes.status).toBe(200);

    // Confirm readiness sees 120,000 paid via legacy debit
    const semBeforeLegacyRefund = (await (
      await app.request('/api/semaforo', { headers: { authorization: 'Bearer cfo-a' } })
    ).json()) as { items: Array<{ obligationId: string; readiness: { paidClp: number } }> };
    expect(
      semBeforeLegacyRefund.items.find((i) => i.obligationId === obl9101)!.readiness.paidClp,
    ).toBe(120_000);

    // 2) Return arrives via `/api/reconciliation/statements/import` -> because legacy debits are
    // included in the matcher's opening balances, it auto-reconciles cleanly against `obl9101`!
    const legacyReturnCsv = [
      'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
      `${issueDateStr};Devolucion transferencia Factura 9101;0;120000;OP-RET-9101;${SUPPLIER_C_RUT}`,
    ].join('\n');
    const returnImportRes = await app.request('/api/reconciliation/statements/import', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        content: legacyReturnCsv,
        accountKey: 'cta-clp-01',
        currency: 'CLP',
        windowStart,
        windowEnd,
        status: 'complete',
      }),
    });
    expect(returnImportRes.status).toBe(200);
    const returnImportJson = (await returnImportRes.json()) as { autoAllocationsCount: number };
    expect(returnImportJson.autoAllocationsCount).toBeGreaterThanOrEqual(1);

    // Readiness MUST now show paidClp === 0 (legacy debit cleanly offset by refund!)
    const semAfterLegacyRefund = (await (
      await app.request('/api/semaforo', { headers: { authorization: 'Bearer cfo-a' } })
    ).json()) as {
      items: Array<{ obligationId: string; readiness: { state: string; paidClp: number } }>;
    };
    const sem9101After = semAfterLegacyRefund.items.find((i) => i.obligationId === obl9101)!;
    expect(sem9101After.readiness.paidClp).toBe(0);
    expect(sem9101After.readiness.state).not.toBe('pagada');

    // Regression (Codex P2): Dossier for `obl9101` MUST include the legacy debit so the full
    // return classifies `obl9101` as `confirmed_rejected` with `mayRepeatPayment: true`!
    const dossier9101 = (await (
      await app.request(`/api/obligations/${obl9101}/reconciliation-dossier`, {
        headers: { authorization: 'Bearer cfo-a' },
      })
    ).json()) as {
      status: string;
      grossPaidClp: number;
      refundedClp: number;
      netPaidClp: number;
      mayRepeatPayment: boolean;
    };
    expect(dossier9101.status).toBe('confirmed_rejected');
    expect(dossier9101.grossPaidClp).toBe(120_000);
    expect(dossier9101.refundedClp).toBe(120_000);
    expect(dossier9101.netPaidClp).toBe(0);
    expect(dossier9101.mayRepeatPayment).toBe(true);

    // Regression (Codex P1): `reevaluateAffectedControl2InTx` MUST load `sii_rpetc_cession`
    // evidence so a post-cession `dte_61` credit note raises `CREDIT_NOTE_INOPONIBLE_POST_CESSION`
    // rather than silently deducting the credit note!
    const cessionDay = isoDayUtc(new Date(now.getTime() - 4 * MS_PER_DAY));
    const postCessionCnDateStr = fmtClDate(new Date(now.getTime() - 1 * MS_PER_DAY));
    const cededRcv = await app.request('/api/ingest/rcv', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        csv: [
          'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total',
          `33;${SUPPLIER_C_RUT};Proveedor Gamma Sintetico S.A.;9102;${earlierIssueDateStr};300000`,
          `61;${SUPPLIER_C_RUT};Proveedor Gamma Sintetico S.A.;69102;${postCessionCnDateStr};50000`,
        ].join('\n'),
      }),
    });
    expect(cededRcv.status).toBe(200);
    const cededByFolio = new Map(
      ((await cededRcv.json()) as { results: Array<{ obligationId: string; folio: string }> })
        .results.map((r) => [r.folio, r.obligationId]),
    );
    const obl9102 = cededByFolio.get('9102')!;
    const cn9102 = cededByFolio.get('69102')!;

    // Persist SII RPETC cession on 9102 dated BEFORE the credit note
    const cededRpetc = siiCessionsTxt(
      [{ issuerRut: SUPPLIER_C_RUT, folio: '9102', cededOn: cessionDay }],
      {
        rut: ENTITY_RUT,
        from: isoDayUtc(new Date(now.getTime() - 20 * MS_PER_DAY)),
        to: isoDayUtc(new Date(now.getTime() + MS_PER_DAY)),
      },
    );
    expect(
      (
        await app.request('/api/ingest/rpetc', {
          method: 'POST',
          headers: authA,
          body: JSON.stringify({
            format: 'csv',
            content: cededRpetc,
            status: 'complete',
            validForHours: 24,
            downloadedAt: now.toISOString(),
            attestFreshDownload: true,
          }),
        })
      ).status,
    ).toBe(200);

    // Link post-cession credit note to 9102
    expect(
      (
        await app.request(`/api/obligations/${obl9102}/credit-notes`, {
          method: 'POST',
          headers: authA,
          body: JSON.stringify({ creditNoteObligationId: cn9102 }),
        })
      ).status,
    ).toBe(201);

    // Import a payment for 9102 via `/api/reconciliation/statements/import` -> triggers `reevaluateAffectedControl2InTx`
    const cededPayRes = await app.request('/api/reconciliation/statements/import', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        content: [
          'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
          `${issueDateStr};TEF Factura 9102;250000;0;OP-CED-9102;${SUPPLIER_C_RUT}`,
        ].join('\n'),
        accountKey: 'cta-clp-01',
        currency: 'CLP',
        windowStart,
        windowEnd,
        status: 'complete',
      }),
    });
    expect(cededPayRes.status).toBe(200);

    // Latest Control #2 assessment for 9102 MUST be `exception` with `CREDIT_NOTE_INOPONIBLE_POST_CESSION`!
    const reconList = (await (
      await app.request('/api/reconciliation', { headers: { authorization: 'Bearer cfo-a' } })
    ).json()) as {
      items: Array<{
        obligationId: string;
        latestAssessment: { result: string; reasonCode: string } | null;
      }>;
    };
    const recon9102 = reconList.items.find((i) => i.obligationId === obl9102)!;
    expect(recon9102.latestAssessment?.result).toBe('exception');
    expect(recon9102.latestAssessment?.reasonCode).toBe('CREDIT_NOTE_INOPONIBLE_POST_CESSION');

    // Regression (Codex P1): human-resolved historical rejection (posted BEFORE retry batch)
    // MUST link to the earlier attempt (not the newer retry), keeping `mayRepeatPayment: false`!
    const oblHistId = crypto.randomUUID();
    const batchOldId = crypto.randomUUID();
    const batchNewId = crypto.randomUUID();
    const snapOldId = crypto.randomUUID();
    const movHistId = crypto.randomUUID();
    const tOldBatch = new Date(now.getTime() - 12 * 24 * 60 * 60 * 1000);
    const tHistRej = new Date(now.getTime() - 10 * 24 * 60 * 60 * 1000);
    const tNewBatch = new Date(now.getTime() - 1 * 60 * 60 * 1000);
    await adminPool.query(
      `INSERT INTO obligations (tenant_id, legal_entity_id, id, issuer_rut, folio, document_type, amount_clp, issued_at, effective_at, recorded_at)
       VALUES ($1, $2, $3, $4, '9103', 'dte_33', 150000, $5, $5, $5)`,
      [tenantA, entityA, oblHistId, SUPPLIER_B_RUT, tOldBatch],
    );
    const assHistId = crypto.randomUUID();
    const decHistId = crypto.randomUUID();
    await adminPool.query(
      `INSERT INTO assessments (tenant_id, legal_entity_id, id, obligation_id, control_key, result, reason_code, summary, clean_valid_until, effective_at, recorded_at)
       VALUES ($1, $2, $3, $4, 'cl.sii.rpetc_cession', 'clean', 'NO_CESSION_WITH_COMPLETE_SNAPSHOT', 'ok', $5, $6, $6)`,
      [tenantA, entityA, assHistId, oblHistId, new Date(now.getTime() + 86400000), tOldBatch],
    );
    await adminPool.query(
      `INSERT INTO decisions (tenant_id, legal_entity_id, id, obligation_id, assessment_id, actor_id, action, idempotency_key, rationale, recorded_at)
       VALUES ($1, $2, $3, $4, $5, 'cfo-a@sintetica.cl', 'approve_for_payment', $6, 'ok', $7)`,
      [tenantA, entityA, decHistId, oblHistId, assHistId, `hist-dec-${crypto.randomUUID()}`, tOldBatch],
    );
    await adminPool.query(
      `INSERT INTO payment_batches (tenant_id, legal_entity_id, id, bank_format, row_count, total_amount_clp, csv_sha256, exported_by_user_id, exported_by_email, recorded_at)
       VALUES ($1, $2, $3, 'cl_standard_csv_v1', 1, 150000, $5, 'cfo-a', 'cfo-a@sintetica.cl', $6),
              ($1, $2, $4, 'cl_standard_csv_v1', 1, 150000, $7, 'cfo-a', 'cfo-a@sintetica.cl', $8)`,
      [
        tenantA,
        entityA,
        batchOldId,
        batchNewId,
        crypto.randomBytes(32).toString('hex'),
        tOldBatch,
        crypto.randomBytes(32).toString('hex'),
        tNewBatch,
      ],
    );
    await adminPool.query(
      `INSERT INTO payment_batch_items (tenant_id, legal_entity_id, id, batch_id, obligation_id, assessment_id, decision_id, gross_amount_clp, credit_note_deduction_clp, net_amount_clp, recorded_at)
       VALUES ($1, $2, $3, $4, $6, $7, $8, 150000, 0, 150000, $9),
              ($1, $2, $5, $10, $6, $7, $8, 150000, 0, 150000, $11)`,
      [
        tenantA,
        entityA,
        crypto.randomUUID(),
        batchOldId,
        crypto.randomUUID(),
        oblHistId,
        assHistId,
        decHistId,
        tOldBatch,
        batchNewId,
        tNewBatch,
      ],
    );
    await adminPool.query(
      `INSERT INTO source_snapshots (tenant_id, legal_entity_id, id, source, status, effective_at, recorded_at, valid_until, payload_sha256, account_key)
       VALUES ($1, $2, $3, 'bank_feed', 'complete', $4, $4, $5, $6, 'cta-clp-01')`,
      [tenantA, entityA, snapOldId, now, new Date(now.getTime() + 86400000), crypto.randomBytes(32).toString('hex')],
    );
    await adminPool.query(
      `INSERT INTO bank_statement_movements (tenant_id, legal_entity_id, id, source_snapshot_id, account_key, currency, fit_id, dedup_key, direction, movement_kind, amount_clp, posted_at, counterparty_rut, counterparty_name, description, recorded_at)
       VALUES ($1, $2, $3, $4, 'cta-clp-01', 'CLP', 'OP-HIST-9103', 'fitId:OP-HIST-9103', 'inflow', 'bank_rejection_notice', 150000, $5, $6, 'Proveedor Beta', 'Rechazo historico', $7)`,
      [tenantA, entityA, movHistId, snapOldId, tHistRej, SUPPLIER_B_RUT, now],
    );

    const resolveHistRes = await app.request('/api/reconciliation/resolutions', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        movementId: movHistId,
        resolutionType: 'confirm_rejection',
        allocations: [{ obligationId: oblHistId, amountClp: 150_000 }],
        causeCode: 'HISTORICAL_REJECTION_CONFIRMED',
        rationale: 'Rechazo historico del primer intento confirmado manualmente',
      }),
    });
    expect(resolveHistRes.status).toBe(201);
    const resolveHistJson = (await resolveHistRes.json()) as {
      dossiers: Array<{ obligationId: string; status: string; mayRepeatPayment: boolean; allocationHistory: Array<{ batchId: string | null }> }>;
    };
    const dHist = resolveHistJson.dossiers.find((d) => d.obligationId === oblHistId)!;
    expect(dHist.allocationHistory[0]!.batchId).toBe(batchOldId); // bound to OLD attempt, NEVER batchNewId!
    expect(dHist.status).toBe('unknown'); // newer retry batchNewId still unconfirmed!
    expect(dHist.mayRepeatPayment).toBe(false);

    // Regression (Codex P1): out-of-order import of historical 40k debit + 40k refund AFTER
    // legitimate 80k + 20k installments (all within 7 days) MUST attribute the reversal to the
    // original 40k debit, NOT reduce the 80k installment to 40k -> zero phantom DUPLICATE_PAYMENT_DETECTED!
    const rcv9104 = await app.request('/api/ingest/rcv', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        csv: [
          'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total',
          `33;${SUPPLIER_C_RUT};Proveedor Gamma Sintetico S.A.;9104;${earlierIssueDateStr};100000`,
        ].join('\n'),
      }),
    });
    expect(rcv9104.status).toBe(200);
    const obl9104 = (
      (await rcv9104.json()) as { results: Array<{ obligationId: string; folio: string }> }
    ).results[0]!.obligationId;

    const dMinus5 = fmtClDate(new Date(now.getTime() - 5 * 24 * 60 * 60 * 1000));
    const dMinus4 = fmtClDate(new Date(now.getTime() - 4 * 24 * 60 * 60 * 1000));
    const dMinus2 = fmtClDate(new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000));
    const dMinus1 = fmtClDate(new Date(now.getTime() - 1 * 24 * 60 * 60 * 1000));

    // Step 1: Import legitimate 80k + 20k installments FIRST (earlier recorded_at!)
    const impInstFirst = await app.request('/api/reconciliation/statements/import', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        content: [
          'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
          `${dMinus2};TEF Factura 9104 abono 1;80000;0;OP-9104-INST-80;${SUPPLIER_C_RUT}`,
          `${dMinus1};TEF Factura 9104 abono 2;20000;0;OP-9104-INST-20;${SUPPLIER_C_RUT}`,
        ].join('\n'),
        accountKey: 'cta-clp-01',
        currency: 'CLP',
        windowStart,
        windowEnd,
        status: 'complete',
      }),
    });
    expect(impInstFirst.status).toBe(200);

    // Step 2: Import historical 40k debit (now-5d) + 40k refund (now-4d) LATER (later recorded_at!)
    const impHistLater = await app.request('/api/reconciliation/statements/import', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        content: [
          'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
          `${dMinus5};TEF Factura 9104 intento inicial;40000;0;OP-9104-OLD-40;${SUPPLIER_C_RUT}`,
          `${dMinus4};Devolucion TEF Factura 9104;0;40000;OP-9104-REF-40;${SUPPLIER_C_RUT}`,
        ].join('\n'),
        accountKey: 'cta-clp-01',
        currency: 'CLP',
        windowStart,
        windowEnd,
        status: 'complete',
      }),
    });
    expect(impHistLater.status).toBe(200);

    // Dossier MUST show paid (140k gross - 40k refunded = 100k net, remaining 0)
    const dossier9104Res = await app.request(`/api/obligations/${obl9104}/reconciliation-dossier`, {
      headers: { authorization: 'Bearer cfo-a' },
    });
    expect(dossier9104Res.status).toBe(200);
    const dossier9104 = (await dossier9104Res.json()) as {
      status: string;
      grossPaidClp: number;
      refundedClp: number;
      netPaidClp: number;
      remainingBalanceClp: number;
    };
    expect(dossier9104.status).toBe('paid');
    expect(dossier9104.grossPaidClp).toBe(140_000);
    expect(dossier9104.refundedClp).toBe(40_000);
    expect(dossier9104.netPaidClp).toBe(100_000);
    expect(dossier9104.remainingBalanceClp).toBe(0);

    // Control #2 via batch-reconciliation-repo MUST be `clean` (NOT DUPLICATE_PAYMENT_DETECTED!)
    const reconAfterHist = (await (
      await app.request('/api/reconciliation', { headers: { authorization: 'Bearer cfo-a' } })
    ).json()) as {
      items: Array<{
        obligationId: string;
        latestAssessment: { result: string; reasonCode: string } | null;
      }>;
    };
    const recon9104 = reconAfterHist.items.find((i) => i.obligationId === obl9104)!;
    expect(recon9104.latestAssessment?.result).toBe('clean');
    expect(recon9104.latestAssessment?.reasonCode).not.toBe('DUPLICATE_PAYMENT_DETECTED');

    // Control #2 via `/api/ingest/bank-statement` (`reconciliation-repo.ts` -> `loadReconciliationContextInTx`)
    // MUST ALSO evaluate 9104 as `clean` (not `DUPLICATE_PAYMENT_DETECTED`)!
    const rerunRes = await app.request('/api/ingest/bank-statement', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        content: [
          'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
          `${dMinus1};Comision bancaria menor;100;0;OP-9104-PING;`,
        ].join('\n'),
        status: 'complete',
        validForHours: 48,
      }),
    });
    expect(rerunRes.status).toBe(200);
    const reconAfterRun = (await (
      await app.request('/api/reconciliation', { headers: { authorization: 'Bearer cfo-a' } })
    ).json()) as {
      items: Array<{
        obligationId: string;
        latestAssessment: { result: string; reasonCode: string } | null;
      }>;
    };
    const recon9104Run = reconAfterRun.items.find((i) => i.obligationId === obl9104)!;
    expect(recon9104Run.latestAssessment?.result).toBe('clean');
    expect(recon9104Run.latestAssessment?.reasonCode).not.toBe('DUPLICATE_PAYMENT_DETECTED');

    // Regression (Codex P2): currency isolation across shared `source_snapshots` consumers
    // (`loadReadinessFactsInTx`, `loadReconciliationContextInTx`, `reevaluateAffectedControl2InTx`):
    // (a) Uploading a `partial` USD statement MUST NOT override complete CLP coverage in `/api/semaforo` or `/api/reconciliation`!
    const partialUsdRes = await app.request('/api/reconciliation/statements/import', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        content: [
          'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
          `${dMinus1};USD wire fee;120;0;OP-USD-PARTIAL-01;`,
        ].join('\n'),
        accountKey: 'cta-usd-02',
        currency: 'USD',
        windowStart,
        windowEnd,
        status: 'partial',
      }),
    });
    expect(partialUsdRes.status).toBe(200);

    const semAfterPartialUsd = (await (
      await app.request('/api/semaforo', { headers: { authorization: 'Bearer cfo-a' } })
    ).json()) as {
      coverage: { bank_feed: { status: string } | null };
    };
    expect(semAfterPartialUsd.coverage.bank_feed?.status).toBe('complete');

    const reconAfterPartialUsd = (await (
      await app.request('/api/reconciliation', { headers: { authorization: 'Bearer cfo-a' } })
    ).json()) as {
      latestBankSnapshot: { status: string } | null;
    };
    expect(reconAfterPartialUsd.latestBankSnapshot?.status).toBe('complete');

    // (b) Conversely, when CLP has a `partial` statement, uploading a `complete` USD statement
    // MUST NOT clear the CLP partial-statement hold in `/api/semaforo` or `/api/reconciliation`!
    const partialClpRes = await app.request('/api/reconciliation/statements/import', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        content: [
          'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
          `${dMinus1};Comision CLP parcial;50;0;OP-CLP-PARTIAL-01;`,
        ].join('\n'),
        accountKey: 'cta-clp-01',
        currency: 'CLP',
        windowStart,
        windowEnd,
        status: 'partial',
      }),
    });
    expect(partialClpRes.status).toBe(200);

    const completeUsdRes = await app.request('/api/reconciliation/statements/import', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        content: [
          'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
          `${dMinus1};USD wire complete;200;0;OP-USD-COMPLETE-01;`,
        ].join('\n'),
        accountKey: 'cta-usd-02',
        currency: 'USD',
        windowStart,
        windowEnd,
        status: 'complete',
      }),
    });
    expect(completeUsdRes.status).toBe(200);

    const semAfterCompleteUsd = (await (
      await app.request('/api/semaforo', { headers: { authorization: 'Bearer cfo-a' } })
    ).json()) as {
      coverage: { bank_feed: { status: string } | null };
    };
    expect(semAfterCompleteUsd.coverage.bank_feed?.status).toBe('partial');

    const reconAfterCompleteUsd = (await (
      await app.request('/api/reconciliation', { headers: { authorization: 'Bearer cfo-a' } })
    ).json()) as {
      latestBankSnapshot: { status: string } | null;
    };
    expect(reconAfterCompleteUsd.latestBankSnapshot?.status).toBe('partial');

    // Regression (Codex P1): legacy-only `bank_tx` evidence (from `/api/ingest/bank-statement`)
    // MUST be included in the matcher's opening effective balances!
    // Supplier Gamma has Invoice A = 100k (with legacy 60k payment -> 40k remaining) and Invoice B = 60k.
    // A new 100k outflow without folio MUST be held as `ambiguous_hold` (`[A, B]`), NOT auto-assigned to A!
    const SUPPLIER_D_RUT = '79444555-9';
    const rcvLegacyOpen = await app.request('/api/ingest/rcv', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        csv: [
          'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total',
          `33;${SUPPLIER_D_RUT};Proveedor Delta Sintetico S.A.;9105;${issueDateStr};100000`,
          `33;${SUPPLIER_D_RUT};Proveedor Delta Sintetico S.A.;9106;${issueDateStr};60000`,
        ].join('\n'),
      }),
    });
    expect(rcvLegacyOpen.status).toBe(200);
    const deltaByFolio = new Map(
      ((await rcvLegacyOpen.json()) as { results: Array<{ obligationId: string; folio: string }> })
        .results.map((r) => [r.folio, r.obligationId]),
    );
    const obl9105 = deltaByFolio.get('9105')!;
    const obl9106 = deltaByFolio.get('9106')!;

    // Legacy 60k partial payment on 9105 via `/api/ingest/bank-statement`
    const leg60Res = await app.request('/api/ingest/bank-statement', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        format: 'csv',
        content: [
          'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
          `${issueDateStr};TEF Factura 9105 abono legacy;60000;0;OP-LEG-9105-60;${SUPPLIER_D_RUT}`,
        ].join('\n'),
        status: 'complete',
      }),
    });
    expect(leg60Res.status).toBe(200);

    // New 100k outflow without folio via `/api/reconciliation/statements/import` -> MUST hold as `ambiguous_hold`!
    const impCompeting100 = await app.request('/api/reconciliation/statements/import', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        content: [
          'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
          `${issueDateStr};Transferencia proveedor sin folio;100000;0;OP-DELTA-100;${SUPPLIER_D_RUT}`,
        ].join('\n'),
        accountKey: 'cta-clp-01',
        currency: 'CLP',
        windowStart,
        windowEnd,
        status: 'complete',
      }),
    });
    expect(impCompeting100.status).toBe(200);
    const impCompetingJson = (await impCompeting100.json()) as {
      unresolvedAmbiguities: Array<{ candidateObligationIds: string[]; ambiguityReason: string | null }>;
    };
    const deltaHold = impCompetingJson.unresolvedAmbiguities.find(
      (a) =>
        a.candidateObligationIds.includes(obl9105) &&
        a.candidateObligationIds.includes(obl9106),
    );
    expect(deltaHold).toBeDefined();
    expect(deltaHold!.ambiguityReason).toBe('MULTIPLE_SUPPLIER_SUBSETS_MATCH_GROUPED_AMOUNT');

    // Regression (PR Lens): invalid currency format (violating SQL CHECK `^[A-Z]{2,5}$`)
    // MUST be rejected at validation time with HTTP 400 (never 500)!
    for (const badCurrency of ['USD-1', 'CL123', 'TOOLONG', 'X']) {
      const badCurRes = await app.request('/api/reconciliation/statements/import', {
        method: 'POST',
        headers: authA,
        body: JSON.stringify({
          content: 'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte\n01/06/2026;Test;100;0;OP-BAD-CUR;',
          accountKey: 'cta-clp-01',
          currency: badCurrency,
          status: 'complete',
        }),
      });
      expect(badCurRes.status).toBe(400);
    }

    // Regression (Codex P2): installments split across BOTH importers (40k via legacy
    // `/api/ingest/bank-statement` + 60k via `/api/reconciliation/statements/import` on a 100k invoice)
    // MUST be recognized as installment-backed so Control #2 evaluates `clean` (no phantom duplicate)!
    const rcvSplitImporters = await app.request('/api/ingest/rcv', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        csv: [
          'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total',
          `33;${SUPPLIER_D_RUT};Proveedor Delta Sintetico S.A.;9107;${earlierIssueDateStr};100000`,
        ].join('\n'),
      }),
    });
    expect(rcvSplitImporters.status).toBe(200);
    const obl9107 = (
      (await rcvSplitImporters.json()) as { results: Array<{ obligationId: string }> }
    ).results[0]!.obligationId;

    // 40k via legacy `/api/ingest/bank-statement`
    expect(
      (
        await app.request('/api/ingest/bank-statement', {
          method: 'POST',
          headers: authA,
          body: JSON.stringify({
            format: 'csv',
            content: [
              'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
              `${dMinus2};TEF Factura 9107 abono legacy;40000;0;OP-9107-LEG-40;${SUPPLIER_D_RUT}`,
            ].join('\n'),
            status: 'complete',
          }),
        })
      ).status,
    ).toBe(200);

    // 60k via new `/api/reconciliation/statements/import`
    expect(
      (
        await app.request('/api/reconciliation/statements/import', {
          method: 'POST',
          headers: authA,
          body: JSON.stringify({
            content: [
              'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
              `${dMinus1};TEF Factura 9107 abono nuevo;60000;0;OP-9107-NEW-60;${SUPPLIER_D_RUT}`,
            ].join('\n'),
            accountKey: 'cta-clp-01',
            currency: 'CLP',
            windowStart,
            windowEnd,
            status: 'complete',
          }),
        })
      ).status,
    ).toBe(200);

    const recon9107AfterNew = (await (
      await app.request('/api/reconciliation', { headers: { authorization: 'Bearer cfo-a' } })
    ).json()) as {
      items: Array<{
        obligationId: string;
        latestAssessment: { result: string; reasonCode: string } | null;
      }>;
    };
    const r9107 = recon9107AfterNew.items.find((i) => i.obligationId === obl9107)!;
    expect(r9107.latestAssessment?.result).toBe('clean');
    expect(r9107.latestAssessment?.reasonCode).not.toBe('DUPLICATE_PAYMENT_DETECTED');

    // Regression (Codex P2): reverse mixed-importer order (40k via NEW endpoint FIRST, then
    // 60k via LEGACY `/api/ingest/bank-statement` SECOND) MUST also evaluate `clean`!
    const rcvReverseSplit = await app.request('/api/ingest/rcv', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        csv: [
          'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total',
          `33;${SUPPLIER_D_RUT};Proveedor Delta Sintetico S.A.;9108;${earlierIssueDateStr};100000`,
        ].join('\n'),
      }),
    });
    expect(rcvReverseSplit.status).toBe(200);
    const obl9108 = (
      (await rcvReverseSplit.json()) as { results: Array<{ obligationId: string }> }
    ).results[0]!.obligationId;

    // 40k FIRST via new `/api/reconciliation/statements/import`
    expect(
      (
        await app.request('/api/reconciliation/statements/import', {
          method: 'POST',
          headers: authA,
          body: JSON.stringify({
            content: [
              'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
              `${dMinus2};TEF Factura 9108 abono nuevo;40000;0;OP-9108-NEW-40;${SUPPLIER_D_RUT}`,
            ].join('\n'),
            accountKey: 'cta-clp-01',
            currency: 'CLP',
            windowStart,
            windowEnd,
            status: 'complete',
          }),
        })
      ).status,
    ).toBe(200);

    // 60k SECOND via legacy `/api/ingest/bank-statement`
    expect(
      (
        await app.request('/api/ingest/bank-statement', {
          method: 'POST',
          headers: authA,
          body: JSON.stringify({
            format: 'csv',
            content: [
              'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
              `${dMinus1};TEF Factura 9108 abono legacy;60000;0;OP-9108-LEG-60;${SUPPLIER_D_RUT}`,
            ].join('\n'),
            status: 'complete',
          }),
        })
      ).status,
    ).toBe(200);

    const recon9108AfterLeg = (await (
      await app.request('/api/reconciliation', { headers: { authorization: 'Bearer cfo-a' } })
    ).json()) as {
      items: Array<{
        obligationId: string;
        latestAssessment: { result: string; reasonCode: string } | null;
      }>;
    };
    const r9108 = recon9108AfterLeg.items.find((i) => i.obligationId === obl9108)!;
    expect(r9108.latestAssessment?.result).toBe('clean');
    expect(r9108.latestAssessment?.reasonCode).not.toBe('DUPLICATE_PAYMENT_DETECTED');

    // Regression (Codex P2): duplicate obligationId entries in `POST /api/reconciliation/resolutions`
    // MUST be rejected with HTTP 400 (never silently deduplicated on bank_tx mirroring)!
    const dupOblRes = await app.request('/api/reconciliation/resolutions', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        movementId: crypto.randomUUID(),
        resolutionType: 'assign_obligations',
        allocations: [
          { obligationId: obl9108, amountClp: 50_000 },
          { obligationId: obl9108, amountClp: 50_000 },
        ],
        causeCode: 'DUPLICATE_OBLIGATION_ID_TEST',
        rationale: 'Intento invalido con obligationId duplicado',
      }),
    });
    expect(dupOblRes.status).toBe(400);

    // Regression (Codex P1): replaying a legacy-ingested 60k debit ALONGSIDE a new folio-less
    // 100k outflow in `/api/reconciliation/statements/import` MUST NOT double-count the 60k debit
    // (making A's paid balance 120k instead of 60k) — it must hold [A, B] as `ambiguous_hold`!
    const SUPPLIER_E_RUT = '79555666-4';
    const rcvReplayLeg = await app.request('/api/ingest/rcv', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        csv: [
          'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total',
          `33;${SUPPLIER_E_RUT};Proveedor Epsilon Sintetico S.A.;9109;${issueDateStr};100000`,
          `33;${SUPPLIER_E_RUT};Proveedor Epsilon Sintetico S.A.;9110;${issueDateStr};60000`,
        ].join('\n'),
      }),
    });
    expect(rcvReplayLeg.status).toBe(200);
    const epsByFolio = new Map(
      ((await rcvReplayLeg.json()) as { results: Array<{ obligationId: string; folio: string }> })
        .results.map((r) => [r.folio, r.obligationId]),
    );
    const obl9109 = epsByFolio.get('9109')!;
    const obl9110 = epsByFolio.get('9110')!;

    // 1) Legacy 60k payment on 9109 via `/api/ingest/bank-statement`
    expect(
      (
        await app.request('/api/ingest/bank-statement', {
          method: 'POST',
          headers: authA,
          body: JSON.stringify({
            format: 'csv',
            content: [
              'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
              `${issueDateStr};TEF Factura 9109 abono legacy;60000;0;OP-EPS-60;${SUPPLIER_E_RUT}`,
            ].join('\n'),
            status: 'complete',
          }),
        })
      ).status,
    ).toBe(200);

    // 2) Import statement via new endpoint containing BOTH replayed `OP-EPS-60` AND new folio-less `OP-EPS-100`
    const impReplayRes = await app.request('/api/reconciliation/statements/import', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        content: [
          'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
          `${issueDateStr};TEF Factura 9109 abono legacy;60000;0;OP-EPS-60;${SUPPLIER_E_RUT}`,
          `${todayDateStr};Transferencia proveedor sin referencia;100000;0;OP-EPS-100;${SUPPLIER_E_RUT}`,
        ].join('\n'),
        accountKey: 'cta-clp-01',
        currency: 'CLP',
        windowStart,
        windowEnd,
        status: 'complete',
      }),
    });
    expect(impReplayRes.status).toBe(200);
    const impReplayJson = (await impReplayRes.json()) as {
      unresolvedAmbiguities: Array<{ candidateObligationIds: string[]; ambiguityReason: string | null }>;
    };
    const epsHold = impReplayJson.unresolvedAmbiguities.find(
      (a) =>
        a.candidateObligationIds.includes(obl9109) &&
        a.candidateObligationIds.includes(obl9110),
    );
    expect(epsHold).toBeDefined();
    expect(epsHold!.ambiguityReason).toBe('MULTIPLE_SUPPLIER_SUBSETS_MATCH_GROUPED_AMOUNT');

    // Regression (Codex P2): 100k invoice gets 40k installment via batch reconciliation, then
    // folio-less 60k installment via legacy `/api/ingest/bank-statement` (lands in pending outflows),
    // and human assigns it via `/api/reconciliation/pending-outflows/:id/assign` -> Control #2
    // MUST reproject and coalesce installments cleanly (no phantom `DUPLICATE_PAYMENT_DETECTED`)!
    const SUPPLIER_F_RUT = '76888999-6';
    const rcvAssignInst = await app.request('/api/ingest/rcv', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        csv: [
          'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total',
          `33;${SUPPLIER_F_RUT};Proveedor Zeta Sintetico S.A.;9111;${issueDateStr};100000`,
        ].join('\n'),
      }),
    });
    expect(rcvAssignInst.status).toBe(200);
    const obl9111 = (
      (await rcvAssignInst.json()) as { results: Array<{ obligationId: string; folio: string }> }
    ).results.find((r) => r.folio === '9111')!.obligationId;

    // 1) 40k installment via batch reconciliation
    expect(
      (
        await app.request('/api/reconciliation/statements/import', {
          method: 'POST',
          headers: authA,
          body: JSON.stringify({
            content: [
              'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
              `${dMinus2};TEF Factura 9111 abono uno;40000;0;OP-9111-BATCH-40;${SUPPLIER_F_RUT}`,
            ].join('\n'),
            accountKey: 'cta-clp-01',
            currency: 'CLP',
            windowStart,
            windowEnd,
            status: 'complete',
          }),
        })
      ).status,
    ).toBe(200);

    // 2) Folio-less 60k installment via legacy `/api/ingest/bank-statement` -> pending outflow
    expect(
      (
        await app.request('/api/ingest/bank-statement', {
          method: 'POST',
          headers: authA,
          body: JSON.stringify({
            format: 'csv',
            content: [
              'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
              `${dMinus1};Transferencia saldo proveedor sin referencia;60000;0;OP-9111-PEND-60;${SUPPLIER_F_RUT}`,
            ].join('\n'),
            status: 'complete',
          }),
        })
      ).status,
    ).toBe(200);

    const pendingOutflowsJson = (await (
      await app.request('/api/reconciliation/pending-outflows', {
        headers: { authorization: 'Bearer cfo-a' },
      })
    ).json()) as { items: Array<{ id: string; fitId: string }> };
    const pend60 = pendingOutflowsJson.items.find((p) => p.fitId === 'OP-9111-PEND-60')!;
    expect(pend60).toBeDefined();

    // 3) Human assigns the pending 60k outflow -> MUST evaluate `clean` (not `DUPLICATE_PAYMENT_DETECTED`)
    const assignPendRes = await app.request(
      `/api/reconciliation/pending-outflows/${pend60.id}/assign`,
      {
        method: 'POST',
        headers: authA,
        body: JSON.stringify({ obligationId: obl9111 }),
      },
    );
    expect(assignPendRes.status).toBe(201);
    const assignPendJson = (await assignPendRes.json()) as {
      assessment: { result: string; reasonCode: string };
    };
    expect(assignPendJson.assessment.result).toBe('clean');
    expect(assignPendJson.assessment.reasonCode).not.toBe('DUPLICATE_PAYMENT_DETECTED');

    // Regression (Codex P2): With TWO CLP accounts (`cta-clp-01` partial + `cta-clp-02` complete),
    // uploading a `complete` statement for account B MUST NOT clear account A's `partial` blocker
    // in `/api/semaforo` or `/api/reconciliation`!
    expect(
      (
        await app.request('/api/reconciliation/statements/import', {
          method: 'POST',
          headers: authA,
          body: JSON.stringify({
            content: [
              'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
              `${dMinus1};Comision cuenta CLP A parcial;100;0;OP-CLPA-PART-1;`,
            ].join('\n'),
            accountKey: 'cta-clp-01',
            currency: 'CLP',
            windowStart,
            windowEnd,
            status: 'partial',
          }),
        })
      ).status,
    ).toBe(200);

    expect(
      (
        await app.request('/api/reconciliation/statements/import', {
          method: 'POST',
          headers: authA,
          body: JSON.stringify({
            content: [
              'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
              `${dMinus1};Comision cuenta CLP B completa;100;0;OP-CLPB-COMP-1;`,
            ].join('\n'),
            accountKey: 'cta-clp-02',
            currency: 'CLP',
            windowStart,
            windowEnd,
            status: 'complete',
          }),
        })
      ).status,
    ).toBe(200);

    const semAfterClpB = (await (
      await app.request('/api/semaforo', { headers: { authorization: 'Bearer cfo-a' } })
    ).json()) as {
      coverage: { bank_feed: { status: string; fresh: boolean } | null };
    };
    expect(semAfterClpB.coverage.bank_feed?.status).toBe('partial');
    expect(semAfterClpB.coverage.bank_feed?.fresh).toBe(false);

    const reconAfterClpB = (await (
      await app.request('/api/reconciliation', { headers: { authorization: 'Bearer cfo-a' } })
    ).json()) as {
      latestBankSnapshot: { status: string } | null;
    };
    expect(reconAfterClpB.latestBankSnapshot?.status).toBe('partial');

    // Completing `cta-clp-01` restores aggregated CLP coverage to `complete`
    expect(
      (
        await app.request('/api/reconciliation/statements/import', {
          method: 'POST',
          headers: authA,
          body: JSON.stringify({
            content: [
              'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
              `${dMinus1};Comision cuenta CLP A completa;100;0;OP-CLPA-COMP-2;`,
            ].join('\n'),
            accountKey: 'cta-clp-01',
            currency: 'CLP',
            windowStart,
            windowEnd,
            status: 'complete',
          }),
        })
      ).status,
    ).toBe(200);

    const semAfterBothClpComplete = (await (
      await app.request('/api/semaforo', { headers: { authorization: 'Bearer cfo-a' } })
    ).json()) as {
      coverage: { bank_feed: { status: string; fresh: boolean } | null };
    };
    expect(semAfterBothClpComplete.coverage.bank_feed?.status).toBe('complete');
    expect(semAfterBothClpComplete.coverage.bank_feed?.fresh).toBe(true);

    // Regression (Codex P1): When a 100k supplier outflow is held against [A, B], and a new
    // same-supplier 100k invoice C (issued before the outflow) is ingested via RCV afterward:
    //  1. Even BEFORE reimporting the statement, `/api/semaforo` and `/api/reconciliation/dossiers`
    //     MUST immediately block C (AMBIGUOUS_BANK_PAYMENT / unknown, mayRepeatPayment = false).
    //  2. Reimporting the statement persists a superseding `ambiguous_hold` covering [A, B, C].
    //  3. Resolving the movement via `/api/reconciliation/resolutions` supersedes the active hold
    //     cleanly and leaves ZERO dangling holds on C.
    const SUPPLIER_G_RUT = '76999111-5';
    const etaDateA = fmtClDate(new Date(now.getTime() - 25 * 24 * 60 * 60 * 1000));
    const etaDateB = fmtClDate(new Date(now.getTime() - 15 * 24 * 60 * 60 * 1000));
    const etaDateC = fmtClDate(new Date(now.getTime() - 5 * 24 * 60 * 60 * 1000));
    const rcvHoldInit = await app.request('/api/ingest/rcv', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        csv: [
          'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total',
          `33;${SUPPLIER_G_RUT};Proveedor Eta Sintetico S.A.;9201;${etaDateA};100000`,
          `33;${SUPPLIER_G_RUT};Proveedor Eta Sintetico S.A.;9202;${etaDateB};100000`,
        ].join('\n'),
      }),
    });
    expect(rcvHoldInit.status).toBe(200);
    const etaByFolio = new Map(
      ((await rcvHoldInit.json()) as { results: Array<{ obligationId: string; folio: string }> })
        .results.map((r) => [r.folio, r.obligationId]),
    );
    const obl9201 = etaByFolio.get('9201')!;
    const obl9202 = etaByFolio.get('9202')!;

    const holdStmtCsv = [
      'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
      `${todayDateStr};Transferencia proveedor sin folio;100000;0;OP-ETA-HOLD-100;${SUPPLIER_G_RUT}`,
    ].join('\n');
    const holdImp1 = await app.request('/api/reconciliation/statements/import', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        content: holdStmtCsv,
        accountKey: 'cta-clp-01',
        currency: 'CLP',
        windowStart,
        windowEnd,
        status: 'complete',
      }),
    });
    expect(holdImp1.status).toBe(200);
    const holdImp1Json = (await holdImp1.json()) as {
      unresolvedAmbiguities: Array<{ movementId: string; candidateObligationIds: string[] }>;
    };
    const etaHold1 = holdImp1Json.unresolvedAmbiguities.find(
      (a) =>
        a.candidateObligationIds.includes(obl9201) &&
        a.candidateObligationIds.includes(obl9202),
    )!;
    expect(etaHold1).toBeDefined();

    // Ingest new eligible invoice C (9203) WITHOUT re-importing statement yet
    const rcvHoldNewC = await app.request('/api/ingest/rcv', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        csv: [
          'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total',
          `33;${SUPPLIER_G_RUT};Proveedor Eta Sintetico S.A.;9203;${etaDateC};100000`,
        ].join('\n'),
      }),
    });
    expect(rcvHoldNewC.status).toBe(200);
    const obl9203 = (
      (await rcvHoldNewC.json()) as { results: Array<{ obligationId: string; folio: string }> }
    ).results.find((r) => r.folio === '9203')!.obligationId;

    // 1. Live readiness (`/api/semaforo`) & dossiers immediately block C even before reimport!
    const semBeforeReimport = (await (
      await app.request('/api/semaforo?limit=200', { headers: { authorization: 'Bearer cfo-a' } })
    ).json()) as {
      items: Array<{ obligationId: string; readiness: { blockers: string[]; exportable: boolean } }>;
    };
    const semC = semBeforeReimport.items.find((i) => i.obligationId === obl9203)!;
    expect(semC.readiness.blockers).toContain('AMBIGUOUS_BANK_PAYMENT');
    expect(semC.readiness.exportable).toBe(false);

    // 2. Reimporting statement persists the superseding hold covering [A, B, C]
    const holdImp2 = await app.request('/api/reconciliation/statements/import', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        content: holdStmtCsv,
        accountKey: 'cta-clp-01',
        currency: 'CLP',
        windowStart,
        windowEnd,
        status: 'complete',
      }),
    });
    expect(holdImp2.status).toBe(200);
    const holdImp2Json = (await holdImp2.json()) as {
      unresolvedAmbiguities: Array<{ movementId: string; candidateObligationIds: string[] }>;
    };
    const etaHold2 = holdImp2Json.unresolvedAmbiguities.find(
      (a) => a.movementId === etaHold1.movementId,
    )!;
    expect(etaHold2.candidateObligationIds).toEqual([obl9201, obl9202, obl9203].sort());

    // 3. Human resolution supersedes the active hold cleanly and unblocks C
    const resolveEta = await app.request('/api/reconciliation/resolutions', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        movementId: etaHold1.movementId,
        resolutionType: 'assign_obligations',
        allocations: [{ obligationId: obl9201, amountClp: 100_000 }],
        causeCode: 'HUMAN_ASSIGNED_REFRESHED_HOLD',
        rationale: 'Corresponde a Factura 9201 tras revision humana',
      }),
    });
    expect(resolveEta.status).toBe(201);
    const semAfterResolve = (await (
      await app.request('/api/semaforo?limit=200', { headers: { authorization: 'Bearer cfo-a' } })
    ).json()) as {
      items: Array<{ obligationId: string; readiness: { blockers: string[] } }>;
    };
    const semCAfter = semAfterResolve.items.find((i) => i.obligationId === obl9203)!;
    expect(semCAfter.readiness.blockers).not.toContain('AMBIGUOUS_BANK_PAYMENT');

    // Regression (Codex P1): Statement imported BEFORE supplier's invoices exist (entirely
    // unallocated movements in `bank_statement_movements`), followed by RCV ingestion WITHOUT
    // any subsequent statement re-import -> MUST immediately persist payment matches AND holds
    // so readiness blocks export right away!
    const SUPPLIER_H_RUT = '76444333-0';
    const preStmtRes = await app.request('/api/reconciliation/statements/import', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        content: [
          'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
          `${todayDateStr};TEF Factura 9301 pago anticipado;100000;0;OP-PRE-INV-9301;${SUPPLIER_H_RUT}`,
          `${todayDateStr};Transferencia proveedor sin folio;100000;0;OP-PRE-AMB-9302;${SUPPLIER_H_RUT}`,
        ].join('\n'),
        accountKey: 'cta-clp-01',
        currency: 'CLP',
        windowStart,
        windowEnd,
        status: 'complete',
      }),
    });
    expect(preStmtRes.status).toBe(200);

    // Ingest invoices AFTER statement import WITHOUT re-importing any statement
    const rcvAfterStmt = await app.request('/api/ingest/rcv', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        csv: [
          'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total',
          `33;${SUPPLIER_H_RUT};Proveedor Theta Sintetico S.A.;9301;${etaDateA};100000`,
          `33;${SUPPLIER_H_RUT};Proveedor Theta Sintetico S.A.;9302;${etaDateB};100000`,
          `33;${SUPPLIER_H_RUT};Proveedor Theta Sintetico S.A.;9303;${etaDateC};100000`,
        ].join('\n'),
      }),
    });
    expect(rcvAfterStmt.status).toBe(200);
    const thetaByFolio = new Map(
      ((await rcvAfterStmt.json()) as { results: Array<{ obligationId: string; folio: string }> })
        .results.map((r) => [r.folio, r.obligationId]),
    );
    const obl9301 = thetaByFolio.get('9301')!;
    const obl9302 = thetaByFolio.get('9302')!;
    const obl9303 = thetaByFolio.get('9303')!;

    const semAfterPreStmtRcv = (await (
      await app.request('/api/semaforo?limit=200', { headers: { authorization: 'Bearer cfo-a' } })
    ).json()) as {
      items: Array<{
        obligationId: string;
        readiness: { light: string; state: string; blockers: string[]; exportable: boolean };
      }>;
    };
    const sem9301 = semAfterPreStmtRcv.items.find((i) => i.obligationId === obl9301)!;
    expect(sem9301.readiness.light).toBe('gris');
    expect(sem9301.readiness.state).toBe('pagada');
    expect(sem9301.readiness.exportable).toBe(false);

    for (const ambOblId of [obl9302, obl9303]) {
      const semAmb = semAfterPreStmtRcv.items.find((i) => i.obligationId === ambOblId)!;
      expect(semAmb.readiness.blockers).toContain('AMBIGUOUS_BANK_PAYMENT');
      expect(semAmb.readiness.exportable).toBe(false);
    }

    // Regression (Codex P2): A foreign-currency (USD) debit sharing the same FITID as a legacy
    // CLP payment MUST NEVER link to the CLP obligation or override its payment chronology!
    const rcvFxFit = await app.request('/api/ingest/rcv', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        csv: [
          'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total',
          `33;${SUPPLIER_H_RUT};Proveedor Theta Sintetico S.A.;9304;${etaDateA};100000`,
        ].join('\n'),
      }),
    });
    expect(rcvFxFit.status).toBe(200);
    const obl9304 = (
      (await rcvFxFit.json()) as { results: Array<{ obligationId: string; folio: string }> }
    ).results.find((r) => r.folio === '9304')!.obligationId;

    // 1. Legacy CLP payment on 9304 dated `etaDateB` with FITID `OP-SHARED-FX-CLP`
    expect(
      (
        await app.request('/api/ingest/bank-statement', {
          method: 'POST',
          headers: authA,
          body: JSON.stringify({
            format: 'csv',
            content: [
              'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
              `${etaDateB};TEF Factura 9304 pago legacy;100000;0;OP-SHARED-FX-CLP;${SUPPLIER_H_RUT}`,
            ].join('\n'),
            status: 'complete',
          }),
        })
      ).status,
    ).toBe(200);

    // 2. CLP refund on 9304 dated `etaDateC` (reverses the `etaDateB` legacy payment!)
    expect(
      (
        await app.request('/api/reconciliation/statements/import', {
          method: 'POST',
          headers: authA,
          body: JSON.stringify({
            content: [
              'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
              `${etaDateC};Devolucion Factura 9304;0;100000;OP-REF-9304;${SUPPLIER_H_RUT}`,
            ].join('\n'),
            accountKey: 'cta-clp-01',
            currency: 'CLP',
            windowStart,
            windowEnd,
            status: 'complete',
          }),
        })
      ).status,
    ).toBe(200);

    // 3. Later USD debit dated `todayDateStr` sharing FITID `OP-SHARED-FX-CLP` -> MUST NOT link!
    const usdSameFitRes = await app.request('/api/reconciliation/statements/import', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        content: [
          'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
          `${todayDateStr};USD wire unrelated same fitId;100000;0;OP-SHARED-FX-CLP;`,
        ].join('\n'),
        accountKey: 'cta-usd-02',
        currency: 'USD',
        windowStart,
        windowEnd,
        status: 'complete',
      }),
    });
    expect(usdSameFitRes.status).toBe(200);
    const usdSameFitJson = (await usdSameFitRes.json()) as {
      autoAllocationsCount: number;
      dossiers: Array<{ obligationId: string; status: string; netPaidClp: number }>;
    };
    expect(usdSameFitJson.autoAllocationsCount).toBe(0);
    const d9304 = usdSameFitJson.dossiers.find((d) => d.obligationId === obl9304)!;
    expect(d9304.netPaidClp).toBe(0);
    expect(d9304.status).not.toBe('paid');
  });

  it('proves cross-path parity between legacy /api/ingest/bank-statement and batch /api/reconciliation/statements/import: split installments are order-invariant, same-FITID dedups across paths without colliding with USD, pending outflow assignment updates both readiness and dossiers, and batch Control #2 honors per-account CLP partial coverage', async () => {
    const MS_PER_DAY = 24 * 60 * 60 * 1000;
    const now = new Date();
    const dMinus10 = fmtClDate(new Date(now.getTime() - 10 * MS_PER_DAY));
    const dMinus4 = fmtClDate(new Date(now.getTime() - 4 * MS_PER_DAY));
    const dMinus2 = fmtClDate(new Date(now.getTime() - 2 * MS_PER_DAY));
    const dMinus1 = fmtClDate(new Date(now.getTime() - 1 * MS_PER_DAY));
    const windowStart = new Date(now.getTime() - 15 * MS_PER_DAY).toISOString();
    const windowEnd = new Date(now.getTime() + MS_PER_DAY).toISOString();

    function fmtClDate(d: Date) {
      return `${String(d.getUTCDate()).padStart(2, '0')}/${String(d.getUTCMonth() + 1).padStart(2, '0')}/${d.getUTCFullYear()}`;
    }

    const SUP_ORDER_1 = '76311111-3';
    const SUP_ORDER_2 = '76322222-5';
    const SUP_DEDUP = '76333333-7';
    const SUP_ASSIGN = '76344444-9';

    const rcvRes = await app.request('/api/ingest/rcv', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        csv: [
          'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total',
          `33;${SUP_ORDER_1};Proveedor Parity Uno SpA;9501;${dMinus10};100000`,
          `33;${SUP_ORDER_2};Proveedor Parity Dos SpA;9502;${dMinus10};100000`,
          `33;${SUP_DEDUP};Proveedor Parity Dedup SpA;9503;${dMinus10};100000`,
          `33;${SUP_ASSIGN};Proveedor Parity Assign SpA;9504;${dMinus10};100000`,
        ].join('\n'),
      }),
    });
    expect(rcvRes.status).toBe(200);
    const byFolio = new Map(
      ((await rcvRes.json()) as { results: Array<{ obligationId: string; folio: string }> }).results.map(
        (r) => [r.folio, r.obligationId],
      ),
    );
    const oblOrder1 = byFolio.get('9501')!;
    const oblOrder2 = byFolio.get('9502')!;
    const oblDedup = byFolio.get('9503')!;
    const oblAssign = byFolio.get('9504')!;

    // 1. Order 1: Legacy 40k -> Batch 60k on oblOrder1 (9501)
    expect(
      (
        await app.request('/api/ingest/bank-statement', {
          method: 'POST',
          headers: authA,
          body: JSON.stringify({
            format: 'csv',
            content: [
              'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
              `${dMinus4};TEF Factura 9501 cuota 1 legacy;40000;0;OP-PARITY-9501-40;${SUP_ORDER_1}`,
            ].join('\n'),
            status: 'complete',
          }),
        })
      ).status,
    ).toBe(200);

    expect(
      (
        await app.request('/api/reconciliation/statements/import', {
          method: 'POST',
          headers: authA,
          body: JSON.stringify({
            content: [
              'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
              `${dMinus1};TEF Factura 9501 cuota 2 batch;60000;0;OP-PARITY-9501-60;${SUP_ORDER_1}`,
            ].join('\n'),
            accountKey: 'cta-parity-1',
            currency: 'CLP',
            windowStart,
            windowEnd,
            status: 'complete',
          }),
        })
      ).status,
    ).toBe(200);

    // 2. Order 2: Batch 60k -> Legacy 40k on oblOrder2 (9502)
    expect(
      (
        await app.request('/api/reconciliation/statements/import', {
          method: 'POST',
          headers: authA,
          body: JSON.stringify({
            content: [
              'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
              `${dMinus4};TEF Factura 9502 cuota 1 batch;60000;0;OP-PARITY-9502-60;${SUP_ORDER_2}`,
            ].join('\n'),
            accountKey: 'cta-parity-1',
            currency: 'CLP',
            windowStart,
            windowEnd,
            status: 'complete',
          }),
        })
      ).status,
    ).toBe(200);

    expect(
      (
        await app.request('/api/ingest/bank-statement', {
          method: 'POST',
          headers: authA,
          body: JSON.stringify({
            format: 'csv',
            content: [
              'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
              `${dMinus1};TEF Factura 9502 cuota 2 legacy;40000;0;OP-PARITY-9502-40;${SUP_ORDER_2}`,
            ].join('\n'),
            status: 'complete',
          }),
        })
      ).status,
    ).toBe(200);

    // 3. Same-FITID cross-path dedup (CLP legacy + CLP batch) + non-collision with USD FITID
    expect(
      (
        await app.request('/api/ingest/bank-statement', {
          method: 'POST',
          headers: authA,
          body: JSON.stringify({
            format: 'csv',
            content: [
              'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
              `${dMinus2};TEF Factura 9503 pago unico;100000;0;OP-PARITY-DUP-1;${SUP_DEDUP}`,
            ].join('\n'),
            status: 'complete',
          }),
        })
      ).status,
    ).toBe(200);

    const dedupBatchRes = await app.request('/api/reconciliation/statements/import', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        content: [
          'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
          `${dMinus2};TEF Factura 9503 pago unico;100000;0;OP-PARITY-DUP-1;${SUP_DEDUP}`,
        ].join('\n'),
        accountKey: 'cta-parity-1',
        currency: 'CLP',
        windowStart,
        windowEnd,
        status: 'complete',
      }),
    });
    expect(dedupBatchRes.status).toBe(200);

    const usdRes = await app.request('/api/reconciliation/statements/import', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        content: [
          'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
          `${dMinus1};USD wire same FITID unrelated;100000;0;OP-PARITY-DUP-1;`,
        ].join('\n'),
        accountKey: 'cta-parity-usd',
        currency: 'USD',
        windowStart,
        windowEnd,
        status: 'complete',
      }),
    });
    expect(usdRes.status).toBe(200);
    expect(((await usdRes.json()) as { autoAllocationsCount: number }).autoAllocationsCount).toBe(0);

    // 4. Pending legacy outflow assignment re-projects both readiness and batch dossiers
    expect(
      (
        await app.request('/api/reconciliation/statements/import', {
          method: 'POST',
          headers: authA,
          body: JSON.stringify({
            content: [
              'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
              `${dMinus4};TEF Factura 9504 cuota 1;40000;0;OP-PARITY-9504-40;${SUP_ASSIGN}`,
            ].join('\n'),
            accountKey: 'cta-parity-1',
            currency: 'CLP',
            windowStart,
            windowEnd,
            status: 'complete',
          }),
        })
      ).status,
    ).toBe(200);

    expect(
      (
        await app.request('/api/ingest/bank-statement', {
          method: 'POST',
          headers: authA,
          body: JSON.stringify({
            format: 'csv',
            content: [
              'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
              `${dMinus1};Transferencia sin folio;60000;0;OP-PARITY-9504-PEND-60;${SUP_ASSIGN}`,
            ].join('\n'),
            status: 'complete',
          }),
        })
      ).status,
    ).toBe(200);

    const pendingJson = (await (
      await app.request('/api/reconciliation/pending-outflows', {
        headers: { authorization: 'Bearer cfo-a' },
      })
    ).json()) as { items: Array<{ id: string; fitId: string }> };
    const pend9504 = pendingJson.items.find((p) => p.fitId === 'OP-PARITY-9504-PEND-60')!;
    expect(pend9504).toBeDefined();

    const assignRes = await app.request(
      `/api/reconciliation/pending-outflows/${pend9504.id}/assign`,
      {
        method: 'POST',
        headers: authA,
        body: JSON.stringify({ obligationId: oblAssign }),
      },
    );
    expect(assignRes.status).toBe(201);
    const assignJson = (await assignRes.json()) as {
      assessment: { result: string; reasonCode: string; totalPaidClp: number; remainingBalanceClp: number };
    };
    expect(assignJson.assessment.result).toBe('clean');
    expect(assignJson.assessment.totalPaidClp).toBe(100_000);
    expect(assignJson.assessment.remainingBalanceClp).toBe(0);

    // Assert cross-path parity across /api/reconciliation, /api/reconciliation/batches, and /api/semaforo
    const [reconRes, batchesRes, semRes] = await Promise.all([
      app.request('/api/reconciliation?limit=500', { headers: { authorization: 'Bearer cfo-a' } }),
      app.request('/api/reconciliation/batches', { headers: { authorization: 'Bearer cfo-a' } }),
      app.request('/api/semaforo?limit=500', { headers: { authorization: 'Bearer cfo-a' } }),
    ]);
    const reconItems = new Map(
      ((await reconRes.json()) as {
        items: Array<{
          obligationId: string;
          latestAssessment: { result: string; reasonCode: string } | null;
        }>;
      }).items.map((i) => [i.obligationId, i]),
    );
    const dossiers = new Map(
      ((await batchesRes.json()) as {
        dossiers: Array<{
          obligationId: string;
          status: string;
          netPaidClp: number;
          remainingBalanceClp: number;
        }>;
      }).dossiers.map((d) => [d.obligationId, d]),
    );
    const semItems = new Map(
      ((await semRes.json()) as {
        items: Array<{
          obligationId: string;
          readiness: { light: string; state: string; exportable: boolean };
        }>;
      }).items.map((i) => [i.obligationId, i]),
    );

    for (const oblId of [oblOrder1, oblOrder2, oblDedup, oblAssign]) {
      expect(reconItems.get(oblId)?.latestAssessment?.result).toBe('clean');
      expect(reconItems.get(oblId)?.latestAssessment?.reasonCode).toBe('RECONCILED_EXACT');
      expect(dossiers.get(oblId)?.status).toBe('paid');
      expect(dossiers.get(oblId)?.netPaidClp).toBe(100_000);
      expect(dossiers.get(oblId)?.remainingBalanceClp).toBe(0);
      expect(semItems.get(oblId)?.readiness.light).toBe('gris');
      expect(semItems.get(oblId)?.readiness.state).toBe('pagada');
      expect(semItems.get(oblId)?.readiness.exportable).toBe(false);
    }

    // 5. Batch Control #2 re-evaluation MUST honor per-account CLP partial completeness
    //    (account A partial + account B complete -> Control #2 MUST be missing_evidence, NEVER clean!)
    expect(
      (
        await app.request('/api/reconciliation/statements/import', {
          method: 'POST',
          headers: authA,
          body: JSON.stringify({
            content: [
              'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
              `${dMinus1};Comision cuenta parity A parcial;50;0;OP-PARITY-PART-A;`,
            ].join('\n'),
            accountKey: 'cta-parity-a',
            currency: 'CLP',
            windowStart,
            windowEnd,
            status: 'partial',
          }),
        })
      ).status,
    ).toBe(200);

    // Import complete statement for account B touching oblOrder1 via re-evaluation
    expect(
      (
        await app.request('/api/reconciliation/statements/import', {
          method: 'POST',
          headers: authA,
          body: JSON.stringify({
            content: [
              'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
              `${dMinus1};Comision cuenta parity B completa;50;0;OP-PARITY-COMP-B;`,
            ].join('\n'),
            accountKey: 'cta-parity-b',
            currency: 'CLP',
            windowStart,
            windowEnd,
            status: 'complete',
          }),
        })
      ).status,
    ).toBe(200);

    // Import a fresh movement touching oblOrder1 via batch to force Control #2 re-evaluation on it
    const reevalPartialRes = await app.request('/api/reconciliation/statements/import', {
      method: 'POST',
      headers: authA,
      body: JSON.stringify({
        content: [
          'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
          `${dMinus1};TEF Factura 9501 cuota 2 batch;60000;0;OP-PARITY-9501-60;${SUP_ORDER_1}`,
        ].join('\n'),
        accountKey: 'cta-parity-1',
        currency: 'CLP',
        windowStart,
        windowEnd,
        status: 'complete',
      }),
    });
    expect(reevalPartialRes.status).toBe(200);
    const reconAfterPartial = (await (
      await app.request('/api/reconciliation?limit=500', { headers: { authorization: 'Bearer cfo-a' } })
    ).json()) as {
      latestBankSnapshot: { status: string } | null;
      items: Array<{
        obligationId: string;
        latestAssessment: { result: string; reasonCode: string } | null;
      }>;
    };
    expect(reconAfterPartial.latestBankSnapshot?.status).toBe('partial');

    // Verify batch re-evaluation on an affected obligation NEVER returns false clean while cta-parity-a is partial
    const oblPartialCheck = (
      (await (
        await app.request('/api/ingest/rcv', {
          method: 'POST',
          headers: authA,
          body: JSON.stringify({
            csv: [
              'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total',
              `33;${SUP_ORDER_1};Proveedor Parity Uno SpA;9505;${dMinus10};75000`,
            ].join('\n'),
          }),
        })
      ).json()) as { results: Array<{ obligationId: string; folio: string }> }
    ).results.find((r) => r.folio === '9505')!.obligationId;

    expect(
      (
        await app.request('/api/reconciliation/statements/import', {
          method: 'POST',
          headers: authA,
          body: JSON.stringify({
            content: [
              'Fecha;Descripcion;Cargo;Abono;Nro Operacion;RUT Contraparte',
              `${dMinus1};TEF Factura 9505 pago completo en cta B;75000;0;OP-PARITY-9505-75;${SUP_ORDER_1}`,
            ].join('\n'),
            accountKey: 'cta-parity-b',
            currency: 'CLP',
            windowStart,
            windowEnd,
            status: 'complete',
          }),
        })
      ).status,
    ).toBe(200);

    const recon9505 = (
      (await (
        await app.request('/api/reconciliation?limit=500', {
          headers: { authorization: 'Bearer cfo-a' },
        })
      ).json()) as {
        items: Array<{
          obligationId: string;
          latestAssessment: { result: string; reasonCode: string } | null;
        }>;
      }
    ).items.find((i) => i.obligationId === oblPartialCheck)!;
    expect(recon9505.latestAssessment?.result).toBe('missing_evidence');
    expect(recon9505.latestAssessment?.reasonCode).toBe('BANK_SNAPSHOT_INCOMPLETE');
  });
});
