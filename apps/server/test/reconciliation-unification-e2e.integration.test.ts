import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  assertRuntimeRole,
  createPool,
  listBankAccounts,
  recordSourceSnapshot,
  withTenantTx,
} from '@cotejo/db';
import { createCotejoMcpServer } from '@cotejo/mcp';
import { createCotejoApp } from '../src/app.js';
import { siiCessionsTxt } from './sii-fixtures.js';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';

const ORIGIN = 'http://localhost:5173';
const SECRET = 'track-c-unification-test-secret-32chars!!';

const RCV_HEADER =
  'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Fecha Recepcion;Monto Total';
const BANK_HEADER = 'Fecha;Descripcion;Cargo;Abono;RUT;Folio;ID Operacion';

type Json = Record<string, any>;

describe('Track C E2E: Unified Bank Payment Reviews, Empty-Month Purchases, Uploads Contract & MCP Filtering (PG17 + FORCE RLS)', () => {
  let adminPool: pg.Pool;
  let runtimePool: pg.Pool;

  beforeAll(async () => {
    adminPool = createPool(ADMIN_URL);
    runtimePool = createPool(RUNTIME_URL);
    await assertRuntimeRole(runtimePool, 'app_runtime');
  });

  afterAll(async () => {
    await runtimePool?.end();
    await adminPool?.end();
  });

  async function setupCompany() {
    const tenantId = crypto.randomUUID();
    const legalEntityId = crypto.randomUUID();
    await adminPool.query(`INSERT INTO tenants (id, name) VALUES ($1, 'TrackC Org')`, [tenantId]);
    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES ($1, $2, 'TrackC Compradora Sintetica SpA', 'CL')`,
      [tenantId, legalEntityId],
    );
    await adminPool.query(
      `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
       VALUES ($1, $2, $3, 'CL_RUT', '76111222-8')`,
      [tenantId, legalEntityId, crypto.randomUUID()],
    );

    const app = createCotejoApp({
      pool: runtimePool,
      allowedOrigins: [ORIGIN],
      webBaseUrl: ORIGIN,
      draftSigningSecret: SECRET,
      resolveSession: async (req) => ({
        actorId: 'cfo@trackc.test',
        ...(req.headers.get('x-no-userid') === '1' ? {} : { userId: 'user-trackc' }),
        role: req.headers.get('x-test-role') ?? 'cfo',
        scope: { tenantId, legalEntityId },
      }),
    });

    const post = async (path: string, body: unknown, headers: Record<string, string> = {}) => {
      const res = await app.request(path, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: ORIGIN,
          ...headers,
        },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      const isJson = res.headers.get('content-type')?.includes('json');
      return { status: res.status, text, json: (isJson ? JSON.parse(text) : {}) as Json };
    };

    const get = async (path: string) => {
      const res = await app.request(path);
      const text = await res.text();
      const isJson = res.headers.get('content-type')?.includes('json');
      return { status: res.status, text, json: (isJson ? JSON.parse(text) : {}) as Json };
    };

    const makeFile = (filename: string, lines: string[]) => ({
      filename,
      contentBase64: Buffer.from(lines.join('\n'), 'utf8').toString('base64'),
    });

    const commitFile = async (
      filePayload: { filename: string; contentBase64: string },
      extra: Record<string, unknown> = {},
    ) => {
      const preview = await post('/api/uploads/preview', filePayload);
      const commit = await post('/api/uploads/commit', {
        ...filePayload,
        expectedSha256: preview.json.file.payloadSha256,
        expectedKind: preview.json.file.kind,
        expectedTenantId: tenantId,
        expectedLegalEntityId: legalEntityId,
        ...extra,
      });
      return { preview, commit };
    };

    return {
      tenantId,
      legalEntityId,
      scope: { tenantId, legalEntityId },
      app,
      post,
      get,
      makeFile,
      commitFile,
    };
  }

  it('previews and commits bank & purchases files with confirmation checks, enforces empty-month declarations, and exposes ui-v1 semaforo/connections fields', async () => {
    const { tenantId, legalEntityId, post, get, makeFile, commitFile } = await setupCompany();

    // 1. Preview & commit RCV purchases file for 2026-11
    const rcvFile = makeFile('RCV_COMPRA_REGISTRO_76111222-8_202611.csv', [
      RCV_HEADER,
      '33;76.086.428-5;Logistica Austral SpA;7001;10/11/2026;10/11/2026;500000',
    ]);
    const { preview: rcvPreview, commit: rcvCommit } = await commitFile(rcvFile, {
      downloadedAt: new Date().toISOString(),
    });
    expect(rcvPreview.status).toBe(200);
    expect(rcvPreview.json.file.kind).toBe('sii_rcv_csv');
    expect(rcvPreview.json.purchases).toBeTruthy();
    expect(rcvCommit.status).toBe(200);
    expect(rcvCommit.json.recordCount).toBe(1);

    // 2. Empty-month declaration: blocked on 202611 (has invoice), allowed on 202610 (empty)
    const blockedMonth = await post('/api/purchases-months/none', {
      month: '202611',
      expectedTenantId: tenantId,
      expectedLegalEntityId: legalEntityId,
    });
    expect(blockedMonth.status).toBe(409);
    expect(blockedMonth.json.error).toBe('PURCHASES_MONTH_NOT_EMPTY');

    const companyChanged = await post('/api/purchases-months/none', {
      month: '202610',
      expectedTenantId: tenantId,
      expectedLegalEntityId: crypto.randomUUID(),
    });
    expect(companyChanged.status).toBe(409);
    expect(companyChanged.json.error).toBe('UPLOAD_COMPANY_CHANGED');

    // RBAC (viewer -> 403), missing CSRF origin (-> 403), non-human/no-userId (-> 401)
    expect(
      (
        await post(
          '/api/purchases-months/none',
          { month: '202610', expectedTenantId: tenantId, expectedLegalEntityId: legalEntityId },
          { 'x-test-role': 'viewer' },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await post(
          '/api/purchases-months/none',
          { month: '202610', expectedTenantId: tenantId, expectedLegalEntityId: legalEntityId },
          { origin: 'https://evil.example' },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await post(
          '/api/purchases-months/none',
          { month: '202610', expectedTenantId: tenantId, expectedLegalEntityId: legalEntityId },
          { 'x-no-userid': '1' },
        )
      ).status,
    ).toBe(401);

    const okMonth = await post('/api/purchases-months/none', {
      month: '202610',
      expectedTenantId: tenantId,
      expectedLegalEntityId: legalEntityId,
    });
    expect(okMonth.status).toBe(200);
    expect('validUntil' in okMonth.json).toBe(true);

    // 3. Bank preview & commit with confirmedReading guard + unmatchedTransactions returned
    const bankFile = makeFile('cartola-nov-2026.csv', [
      BANK_HEADER,
      '15/11/2026;Transferencia proveedor sin folio;500000;0;76.086.428-5;;OP-7001',
      '16/11/2026;Gasto oficina sintetico;95000;0;;;OP-7002',
    ]);
    const bankPreview = await post('/api/uploads/preview', bankFile);
    expect(bankPreview.status).toBe(200);
    expect(bankPreview.json.bank).toBeTruthy();
    expect(bankPreview.json.bank.reading).toBeTruthy();
    const bankCommitBase = {
      ...bankFile,
      expectedSha256: bankPreview.json.file.payloadSha256,
      expectedKind: bankPreview.json.file.kind,
      expectedTenantId: tenantId,
      expectedLegalEntityId: legalEntityId,
    };

    // Tampered confirmedReading MUST fail closed with 409 BANK_READING_CHANGED
    const tamperedReading = await post('/api/uploads/commit', {
      ...bankCommitBase,
      confirmedReading: {
        ...bankPreview.json.bank.reading,
        outflowCount: bankPreview.json.bank.reading.outflowCount + 5,
      },
    });
    expect(tamperedReading.status).toBe(409);
    expect(tamperedReading.json.error).toBe('BANK_READING_CHANGED');

    // Invalid period (periodFrom > periodTo) MUST fail closed with 400
    const badPeriod = await post('/api/uploads/commit', {
      ...bankCommitBase,
      periodFrom: '2026-11-30',
      periodTo: '2026-11-01',
    });
    expect(badPeriod.status).toBe(400);

    // Valid bank commit succeeds and returns unmatchedTransactions with canonical UUIDs
    const bankCommit = await post('/api/uploads/commit', {
      ...bankCommitBase,
      periodFrom: '2026-11-01',
      periodTo: '2026-11-30',
      account: { number: '0011223344', isNew: true },
      confirmedReading: bankPreview.json.bank.reading,
    });
    expect(bankCommit.status).toBe(200);
    expect(Array.isArray(bankCommit.json.unmatchedTransactions)).toBe(true);

    // 4. Verify GET /api/semaforo and GET /api/connections expose all ui-v1 fields
    const semaforo = await get('/api/semaforo');
    expect(semaforo.status).toBe(200);
    expect(semaforo.json.companyRut).toBe('76111222-8');
    expect(semaforo.json.coverage.purchases).toBeTruthy();
    expect(semaforo.json.bankCoverage).toBeTruthy();
    expect(semaforo.json.purchasesHold).toBeNull();
    expect(typeof semaforo.json.blockingPaymentCount).toBe('number');
    expect(Array.isArray(semaforo.json.paymentReviews)).toBe(true);
    expect(Array.isArray(semaforo.json.automaticPayments)).toBe(true);
    expect(Array.isArray(semaforo.json.suppliers)).toBe(true);
    expect(Array.isArray(semaforo.json.paymentTargets)).toBe(true);

    const connections = await get('/api/connections');
    expect(connections.status).toBe(200);
    expect(connections.json.tenantId).toBe(tenantId);
    expect(connections.json.legalEntityId).toBe(legalEntityId);
    expect(connections.json.coverage.purchases).toBeTruthy();
    expect(connections.json.bankCoverage).toBeTruthy();
    expect(connections.json.purchasesHold).toBeNull();

    // 5. Exercise /api/bank-payment-reviews & /api/bank-payment-dismissals + RBAC/CSRF/human-only guards
    const allPayments = [...semaforo.json.paymentReviews, ...semaforo.json.automaticPayments];
    const expenseMov = allPayments.find((p: Json) => p.amountClp === 95_000);
    const supplierMov = allPayments.find((p: Json) => p.amountClp === 500_000);
    expect(expenseMov && supplierMov).toBeTruthy();

    expect(
      (
        await post(
          '/api/bank-payment-reviews',
          {
            movementIds: [expenseMov.id],
            supplierRut: null,
            reason: 'Viewer no puede revisar',
            idempotencyKey: crypto.randomUUID(),
          },
          { 'x-test-role': 'viewer' },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await post(
          '/api/bank-payment-reviews',
          {
            movementIds: [expenseMov.id],
            supplierRut: null,
            reason: 'API key sin userId no puede revisar',
            idempotencyKey: crypto.randomUUID(),
          },
          { 'x-no-userid': '1' },
        )
      ).status,
    ).toBe(401);

    const reviewExpense = await post('/api/bank-payment-reviews', {
      movementIds: [expenseMov.id],
      supplierRut: null,
      reason: 'Gasto operativo de oficina',
      idempotencyKey: crypto.randomUUID(),
    });
    expect(reviewExpense.status).toBe(200);
    expect(reviewExpense.json.recordedAt).toBeTruthy();

    const reviewSup = await post('/api/bank-payment-reviews', {
      movementIds: [supplierMov.id],
      supplierRut: '76086428-5',
      reason: 'Pago del proveedor pendiente de identificar factura',
      idempotencyKey: crypto.randomUUID(),
    });
    expect(reviewSup.status).toBe(200);

    const oblId = semaforo.json.items[0].obligationId;
    expect(
      (
        await post(
          '/api/bank-payment-dismissals',
          { obligationId: oblId, movementId: supplierMov.id, reason: 'Viewer bloqueado' },
          { 'x-test-role': 'viewer' },
        )
      ).status,
    ).toBe(403);

    const dismissOk = await post('/api/bank-payment-dismissals', {
      obligationId: oblId,
      movementId: supplierMov.id,
      reason: 'No corresponde a factura 7001',
    });
    expect(dismissOk.status).toBe(200);
    expect(dismissOk.json.recordedAt).toBeTruthy();
  });

  it('enforces PG17 FORCE RLS, enforces purchases/bank coverage gates across approval, MCP drafts, and CSV export, blocks on PURCHASES_INCOMPLETE, and strips UI-only fields on MCP get_semaforo', async () => {
    const { tenantId, legalEntityId, scope, post, get, makeFile, commitFile } = await setupCompany();

    // Hard Invariant #3: verify PostgreSQL 17, active tenant/entity GUCs, and effective FORCE RLS inside withTenantTx
    const rlsCheck = await withTenantTx(runtimePool, scope, async (client) => {
      const envRes = await client.query<{
        ver_num: string;
        tenant_guc: string;
        entity_guc: string;
        usr: string;
      }>(
        `SELECT current_setting('server_version_num') AS ver_num,
                current_setting('app.tenant_id', true) AS tenant_guc,
                current_setting('app.legal_entity_id', true) AS entity_guc,
                current_user AS usr`,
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
    expect(Number(rlsCheck.env.ver_num)).toBeGreaterThanOrEqual(170000);
    expect(Number(rlsCheck.env.ver_num)).toBeLessThan(180000);
    expect(rlsCheck.env.usr).toBe('app_runtime');
    expect(rlsCheck.env.tenant_guc).toBe(tenantId);
    expect(rlsCheck.env.entity_guc).toBe(legalEntityId);
    expect(rlsCheck.tables).toHaveLength(5);
    for (const tbl of rlsCheck.tables) {
      expect(tbl.relrowsecurity).toBe(true);
      expect(tbl.relforcerowsecurity).toBe(true);
    }

    // Upload valid RCV for 202611 (missing current month 202612) + fresh RPETC
    const rcvClean = makeFile('RCV_COMPRA_REGISTRO_76111222-8_202611.csv', [
      RCV_HEADER,
      '33;76.086.428-5;Logistica Austral SpA;8101;01/11/2026;01/11/2026;600000',
    ]);
    expect((await commitFile(rcvClean, { downloadedAt: new Date().toISOString() })).commit.status).toBe(200);

    const rpetc = makeFile('rpetc-2026-11.txt', [
      siiCessionsTxt([], { from: '2026-11-01', to: '2026-12-31', rut: '76111222-8' }),
    ]);
    expect(
      (
        await commitFile(rpetc, {
          downloadedAt: new Date().toISOString(),
          attestComplete: true,
        })
      ).commit.status,
    ).toBe(200);

    // Codex P1 regression: with rcv_reading present for 202611 and missing 202612,
    // invoice MUST be blocked across Semáforo, /api/decisions, MCP propose_decision_draft, and batch export!
    const semMissingPurchases = await get('/api/semaforo');
    const itemMissingPurchases = semMissingPurchases.json.items[0];
    expect(itemMissingPurchases.cessionAssessmentId).toBeTruthy();
    expect(itemMissingPurchases.readiness.state).toBe('sin_verificar');
    expect(itemMissingPurchases.readiness.exportable).toBe(false);
    expect(itemMissingPurchases.readiness.purchasesCoverage?.covered).toBe(false);

    const blockedApprovalByPurchases = await post('/api/decisions', {
      obligationId: itemMissingPurchases.obligationId,
      expectedAssessmentId: itemMissingPurchases.cessionAssessmentId,
      action: 'approve_for_payment',
      idempotencyKey: `blocked-purchases-${crypto.randomUUID()}`,
      rationale: 'Debe rechazarse mientras falte el mes actual de compras',
    });
    expect(blockedApprovalByPurchases.status).toBe(409);
    expect(blockedApprovalByPurchases.json.error).toBe('APPROVAL_REQUIRES_PURCHASES');

    // Declare 202612 empty -> purchases coverage becomes covered, invoice becomes por_aprobar, approval succeeds!
    const declareDecEmpty = await post('/api/purchases-months/none', {
      month: '202612',
      expectedTenantId: tenantId,
      expectedLegalEntityId: legalEntityId,
    });
    expect(declareDecEmpty.status).toBe(200);

    const semBeforeHold = await get('/api/semaforo');
    const item = semBeforeHold.json.items[0];
    expect(item.readiness.state).toBe('por_aprobar');
    expect(item.readiness.purchasesCoverage?.covered).toBe(true);

    const dec = await post('/api/decisions', {
      obligationId: item.obligationId,
      expectedAssessmentId: item.cessionAssessmentId,
      action: 'approve_for_payment',
      idempotencyKey: `approve-8101-${crypto.randomUUID()}`,
      rationale: 'Aprobada con evidencia completa',
    });
    expect(dec.status).toBe(201);

    // Codex P1 regression: once a period-scoped bank statement exists and has EXPIRED,
    // invoice MUST NOT stay lista/exportable and batch export MUST return 409 (0 bytes)!
    const expiredAt = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await recordSourceSnapshot(runtimePool, scope, {
      source: 'bank_feed',
      status: 'complete',
      effectiveAt: new Date(Date.now() - 26 * 60 * 60 * 1000),
      validUntil: expiredAt,
      payloadSha256: 'e'.repeat(64),
      windowStart: new Date('2026-10-20T00:00:00Z'),
      windowEnd: new Date('2026-12-28T00:00:00Z'),
      accountKey: '',
    });
    const semExpiredBank = await get('/api/semaforo');
    expect(semExpiredBank.json.items[0].readiness.state).toBe('sin_verificar');
    expect(semExpiredBank.json.items[0].readiness.exportable).toBe(false);
    expect(semExpiredBank.json.items[0].readiness.bankCoverage?.covered).toBe(false);

    const blockedExportByExpiredBank = await post('/api/export/payment-batch', {
      obligationIds: [item.obligationId],
      bankFormat: 'bci_cl',
      idempotencyKey: `batch-expired-bank-${crypto.randomUUID()}`,
    });
    expect(blockedExportByExpiredBank.status).toBe(409);

    // Now upload a purchases file with an unread/corrupted row WITHOUT answering notReadAreNotCreditNotes
    const rcvWithUnread = makeFile('RCV_COMPRA_REGISTRO_76111222-8_202612.csv', [
      RCV_HEADER,
      '33;76.086.428-5;Logistica Austral SpA;8102;05/12/2026;05/12/2026;150000',
      'FILA_ROTA_SIN_COLUMNAS_VALIDAS',
    ]);
    const { commit: unreadCommit } = await commitFile(rcvWithUnread, {
      downloadedAt: new Date().toISOString(),
    });
    expect(unreadCommit.status).toBe(200);

    // Verify purchasesHold is active and blocks payment batch creation (0 bytes exported!)
    const semHeld = await get('/api/semaforo');
    expect(semHeld.json.purchasesHold).toBeTruthy();

    const batchAttempt = await post('/api/export/payment-batch', {
      obligationIds: [item.obligationId],
      bankFormat: 'bci_cl',
      idempotencyKey: `batch-blocked-${crypto.randomUUID()}`,
    });
    expect(batchAttempt.status).toBe(409);

    // Verify MCP get_semaforo exposes purchasesHold/coverage.purchases/bankCoverage while stripping UI-only fields
    const mcpServer = createCotejoMcpServer({
      pool: runtimePool,
      scope,
      webBaseUrl: ORIGIN,
      draftSigningSecret: SECRET,
      scopes: ['mcp:read', 'mcp:draft'],
    });
    const client = new Client({ name: 'track-c-mcp-test', version: '0.0.1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([mcpServer.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const mcpRes = await client.callTool({ name: 'get_semaforo', arguments: {} });
      const textPart = (mcpRes.content as Array<{ type: string; text: string }>)[0]!;
      const payload = JSON.parse(textPart.text) as Record<string, unknown>;
      expect(payload.purchasesHold).toBeTruthy();
      expect((payload.coverage as Record<string, unknown>).purchases).toBeTruthy();
      expect(payload.bankCoverage).toBeTruthy();
      expect(typeof payload.blockingPaymentCount).toBe('number');
      // UI-only fields MUST be stripped from MCP output
      expect(payload.paymentReviews).toBeUndefined();
      expect(payload.automaticPayments).toBeUndefined();
      expect(payload.companyRut).toBeUndefined();
      expect(payload.suppliers).toBeUndefined();
      expect(payload.paymentTargets).toBeUndefined();

      // MCP propose_decision_draft MUST refuse approve_for_payment while coverage/hold blocks readiness
      const draftRes = await client.callTool({
        name: 'propose_decision_draft',
        arguments: {
          obligationId: item.obligationId,
          expectedAssessmentId: item.cessionAssessmentId,
          proposedAction: 'approve_for_payment',
          rationale: 'Debe fallar mientras existan bloqueos de cobertura o compras incompletas',
        },
      });
      expect(draftRes.isError).toBe(true);

      // check_claim_window includes live status
      const cwRes = await client.callTool({
        name: 'check_claim_window',
        arguments: { obligationId: item.obligationId },
      });
      const cwPayload = JSON.parse(
        (cwRes.content as Array<{ type: string; text: string }>)[0]!.text,
      ) as Record<string, unknown>;
      expect(cwPayload.found).toBe(true);
      expect(cwPayload.live).toBeTruthy();
    } finally {
      await client.close();
      await mcpServer.close();
    }
  });

  it('allows the first explicitly unnumbered bank account upload while still enforcing new-vs-existing checks for numbered accounts', async () => {
    const { scope, makeFile, commitFile } = await setupCompany();
    const nowIso = new Date().toISOString();

    const bankCsv1 = makeFile('cartola-sin-numero-1.csv', [
      BANK_HEADER,
      '2026-12-01;TEF Pago Proveedor Sin Numero;120000;0;76.086.428-5;7101;OP-UNNUM-1',
    ]);
    const first = await commitFile(bankCsv1, {
      downloadedAt: nowIso,
      periodFrom: '2026-11-25',
      periodTo: '2026-12-10',
      account: { unnumbered: true },
    });
    expect(first.preview.status).toBe(200);
    expect(first.preview.json.bank.accountMissing).toBe(true);
    expect(first.preview.json.bank.hasUnnumberedAccount).toBe(false);
    expect(first.commit.status).toBe(200);
    expect(await listBankAccounts(runtimePool, scope)).toContain('');

    // Subsequent preview reports hasUnnumberedAccount = true and second unnumbered upload succeeds
    const bankCsv2 = makeFile('cartola-sin-numero-2.csv', [
      BANK_HEADER,
      '2026-12-12;TEF Pago Proveedor Sin Numero 2;180000;0;76.086.428-5;7102;OP-UNNUM-2',
    ]);
    const second = await commitFile(bankCsv2, {
      downloadedAt: nowIso,
      periodFrom: '2026-12-11',
      periodTo: '2026-12-20',
      account: { unnumbered: true },
    });
    expect(second.preview.status).toBe(200);
    expect(second.preview.json.bank.hasUnnumberedAccount).toBe(true);
    expect(second.commit.status).toBe(200);

    // Numbered accounts MUST still enforce new-vs-existing validation fail-closed
    const unknownNumbered = await commitFile(bankCsv2, {
      downloadedAt: nowIso,
      periodFrom: '2026-12-11',
      periodTo: '2026-12-20',
      account: { number: '99887766', isNew: false },
    });
    expect(unknownNumbered.commit.status).toBe(400);
    expect(unknownNumbered.commit.json.error).toBe('BANK_ACCOUNT_UNKNOWN');

    const newNumbered = await commitFile(bankCsv2, {
      downloadedAt: nowIso,
      periodFrom: '2026-12-11',
      periodTo: '2026-12-20',
      account: { number: '99887766', isNew: true },
    });
    expect(newNumbered.commit.status).toBe(200);

    const dupNewNumbered = await commitFile(bankCsv2, {
      downloadedAt: nowIso,
      periodFrom: '2026-12-11',
      periodTo: '2026-12-20',
      account: { number: '99887766', isNew: true },
    });
    expect(dupNewNumbered.commit.status).toBe(400);
    expect(dupNewNumbered.commit.json.error).toBe('BANK_ACCOUNT_KNOWN');
  });

  it('P1-1, P2-3 & P2-4: preserves two CSV payments sharing operation 900, covers back-to-back Nov/Dec bank statements without a Nov 30 gap, and releases partial status when unread rows are validly answered', async () => {
    const { scope, get, post, makeFile, commitFile } = await setupCompany();
    const now = new Date();
    const nowIso = now.toISOString();
    const todayIso = nowIso.slice(0, 10);

    // P2-4 (RCV): unread non-credit-note row + valid `notReadAreNotCreditNotes` answer -> complete!
    const rcvNov = makeFile('RCV_COMPRA_REGISTRO_76111222-8_202611.csv', [
      RCV_HEADER,
      '33;76.101.202-9;Proveedor Op Compartida A SpA;9001;10/11/2026;10/11/2026;500000',
      '33;76.202.303-2;Proveedor Op Compartida B SpA;9002;10/11/2026;10/11/2026;700000',
      '33;76.303.404-6;Proveedor Pendiente C SpA;9003;15/11/2026;15/11/2026;250000',
      'FILA_INFORMATIVA_NO_LEIDA',
    ]);
    const rcvPreview = await post('/api/uploads/preview', rcvNov);
    expect(rcvPreview.status).toBe(200);
    expect(rcvPreview.json.purchases.reading.notReadCount).toBe(1);
    const rcvCommit = await commitFile(rcvNov, {
      downloadedAt: nowIso,
      notReadAreNotCreditNotes: rcvPreview.json.purchases.reading,
    });
    expect(rcvCommit.preview.status).toBe(200);
    expect(rcvCommit.commit.status).toBe(200);
    expect(rcvCommit.commit.json.status).toBe('complete');

    // Fresh RPETC covering Nov 1 through today
    const rpetcCsv = makeFile('rpetc-nov-dec.txt', [
      siiCessionsTxt([], { from: '2026-11-01', to: todayIso, rut: '76111222-8' }),
    ]);
    const rpetcCommit = await commitFile(rpetcCsv, {
      downloadedAt: nowIso,
      attestComplete: true,
    });
    expect(rpetcCommit.commit.status).toBe(200);

    // P1-1 + P2-3 + P2-4 (Bank):
    // 1) Nov 1–30 statement containing TWO rows sharing operation `900` ($500k for 9001 and $700k for 9002)
    //    plus an unread non-payment row validly answered via `notReadAreNotPayments: true`
    const bankNov = makeFile('cartola-nov-2026.csv', [
      BANK_HEADER,
      '2026-11-20;TEF Factura 9001;500000;0;76.101.202-9;9001;900',
      '2026-11-20;TEF Factura 9002;700000;0;76.202.303-2;9002;900',
      'RESUMEN_INFORMATIVO_SIN_FECHA',
    ]);
    const bankNovCommit = await commitFile(bankNov, {
      downloadedAt: nowIso,
      periodFrom: '2026-11-01',
      periodTo: '2026-11-30',
      account: { number: '55443322', isNew: true },
      notReadAreNotPayments: true,
    });
    expect(bankNovCommit.commit.status).toBe(200);
    expect(bankNovCommit.commit.json.status).toBe('complete');

    // 2) Back-to-back Dec 1–today statement (same account `55443322`)
    const bankDec = makeFile('cartola-dec-2026.csv', [
      BANK_HEADER,
      '2026-12-05;Comision mantencion cuenta;5000;0;;;OP-DEC-FEE',
    ]);
    const bankDecCommit = await commitFile(bankDec, {
      downloadedAt: nowIso,
      periodFrom: '2026-12-01',
      periodTo: todayIso,
      account: { number: '55443322', isNew: false },
    });
    expect(bankDecCommit.commit.status).toBe(200);
    expect(bankDecCommit.commit.json.status).toBe('complete');

    // Verify stored windowEnd on Nov bank snapshot is exact half-open next-midnight (2026-12-01T00:00:00.000Z)
    const novWindowEnd = await withTenantTx(
      runtimePool,
      scope,
      async (client) => {
        const r = await client.query<{ window_end: Date }>(
          `SELECT window_end FROM source_snapshots
            WHERE source = 'bank_feed'
              AND window_start = '2026-11-01T00:00:00.000Z'::timestamptz
            ORDER BY recorded_at DESC
            LIMIT 1`,
        );
        return r.rows[0]?.window_end?.toISOString() ?? null;
      },
      { readOnly: true },
    );
    expect(novWindowEnd).toBe('2026-12-01T00:00:00.000Z');

    // Verify semaforo:
    // - 9001 & 9002 are BOTH paid (P1-1: neither collapsed under shared operation `900`)
    // - 9003 (unpaid Nov invoice) has ZERO RCV_SNAPSHOT_PARTIAL (P2-4), ZERO BANK_STATEMENT_PARTIAL (P2-4),
    //   and ZERO BANK_PERIOD_NOT_COVERED gap on Nov 30 (P2-3)!
    const sem = await get('/api/semaforo');
    expect(sem.status).toBe(200);
    const items = sem.json.items as Array<{
      obligationId: string;
      folio: string;
      readiness: {
        state: string;
        paidClp: number;
        outstandingClp: number;
        exportable: boolean;
        blockers: string[];
      };
    }>;
    const item9001 = items.find((i) => i.folio === '9001')!;
    const item9002 = items.find((i) => i.folio === '9002')!;
    const item9003 = items.find((i) => i.folio === '9003')!;

    expect(item9001.readiness).toMatchObject({
      state: 'pagada',
      paidClp: 500_000,
      outstandingClp: 0,
      exportable: false,
    });
    expect(item9002.readiness).toMatchObject({
      state: 'pagada',
      paidClp: 700_000,
      outstandingClp: 0,
      exportable: false,
    });
    expect(item9003.readiness.blockers).not.toContain('RCV_SNAPSHOT_PARTIAL');
    expect(item9003.readiness.blockers).not.toContain('BANK_STATEMENT_PARTIAL');
    expect(item9003.readiness.blockers).not.toContain('BANK_PERIOD_NOT_COVERED');
    expect(sem.json.bankCoverage).toMatchObject({ covered: true });

    // Double-payment export on paid invoice B (9002) MUST fail closed with 409!
    const doubleExport = await post('/api/export/payment-batch', {
      obligationIds: [item9002.obligationId],
      bankFormat: 'bci_cl',
      idempotencyKey: `double-export-9002-${crypto.randomUUID()}`,
    });
    expect(doubleExport.status).toBe(409);
  });
});
