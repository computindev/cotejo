import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { createPool } from '@cotejo/db';
import { createCotejoApp } from '../src/app.js';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';

describe('Cotejo Control #2 Bank Statement Reconciliation E2E + MCP Integration (PG17 + FORCE RLS)', () => {
  let adminPool: pg.Pool;
  let runtimePool: pg.Pool;

  const tenantId = crypto.randomUUID();
  const legalEntityId = crypto.randomUUID();
  const origin = 'http://localhost:5173';
  const secret = 'recon-e2e-signing-secret-32-chars-min!';

  let app: ReturnType<typeof createCotejoApp>;

  beforeAll(async () => {
    adminPool = createPool(ADMIN_URL);
    runtimePool = createPool(RUNTIME_URL);

    await adminPool.query(
      `INSERT INTO tenants (id, name) VALUES ($1, 'Cotejo Recon E2E Corp')`,
      [tenantId],
    );
    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES ($1, $2, 'Cotejo Recon E2E SpA', 'CL')`,
      [tenantId, legalEntityId],
    );

    app = createCotejoApp({
      pool: runtimePool,
      allowedOrigins: [origin],
      webBaseUrl: origin,
      draftSigningSecret: secret,
      resolveSession: async (req) => {
        if (req.headers.get('authorization') !== 'Bearer valid-recon-session') return null;
        return {
          actorId: 'controller@recon-e2e.cl',
          role: 'controller',
          scope: { tenantId, legalEntityId },
        };
      },
    });
  });

  afterAll(async () => {
    await runtimePool.end();
    await adminPool.end();
  });

  it('blocks cross-origin mutations on /api/ingest/bank-statement and /api/obligations/:id/credit-notes with 403 CSRF_BLOCKED', async () => {
    const bankRes = await app.request('/api/ingest/bank-statement', {
      method: 'POST',
      headers: {
        authorization: 'Bearer valid-recon-session',
        'content-type': 'application/json',
        origin: 'https://evil-attacker.example',
      },
      body: JSON.stringify({ content: 'Fecha;Cargo\n01/11/2026;1000' }),
    });
    expect(bankRes.status).toBe(403);
    expect(((await bankRes.json()) as { error: string }).error).toBe('CSRF_BLOCKED');

    const cnRes = await app.request(
      `/api/obligations/${crypto.randomUUID()}/credit-notes`,
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer valid-recon-session',
          'content-type': 'application/json',
          origin: 'https://evil-attacker.example',
        },
        body: JSON.stringify({ creditNoteObligationId: crypto.randomUUID() }),
      },
    );
    expect(cnRes.status).toBe(403);
    expect(((await cnRes.json()) as { error: string }).error).toBe('CSRF_BLOCKED');
  });

  it('executes full Control #2 lifecycle: CSV + OFX ingest, partial snapshot -> missing_evidence, exact match -> clean, partial CN net match -> clean, gross overpayment -> exception, duplicate payment -> exception, and MCP tools', async () => {
    const authHeaders = {
      authorization: 'Bearer valid-recon-session',
      'content-type': 'application/json',
      origin,
    };
    const readHeaders = {
      authorization: 'Bearer valid-recon-session',
    };
    const mcpHeaders = {
      authorization: 'Bearer valid-recon-session',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };

    // 1. Ingest RCV with 5 DTE 33 payables + 2 DTE 61 credit notes
    const rcvCsv = [
      'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total',
      '33;76.086.428-5;Logistica Austral SpA;8001;01/11/2026;4500000',
      '33;76.555.444-6;Maestranza Central Ltda;8002;01/11/2026;1000000',
      '61;76.555.444-6;Maestranza Central Ltda;6802;02/11/2026;300000',
      '33;77.234.567-4;Servicios Cordillera SpA;8003;01/11/2026;2000000',
      '61;77.234.567-4;Servicios Cordillera SpA;6803;02/11/2026;500000',
      '33;77.890.123-4;Transportes Pacifico S.A.;8004;01/11/2026;1500000',
      '33;76.086.428-5;Logistica Austral SpA;8005;03/11/2026;3200000',
    ].join('\n');

    const rcvRes = await app.request('/api/ingest/rcv', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ csv: rcvCsv }),
    });
    expect(rcvRes.status).toBe(200);
    const rcvJson = (await rcvRes.json()) as {
      results: Array<{ obligationId: string; folio: string }>;
    };
    const idByFolio = new Map(rcvJson.results.map((r) => [r.folio, r.obligationId]));
    expect(idByFolio.size).toBe(7);

    // 2. Link partial credit notes via POST /api/obligations/:id/credit-notes
    const link8002 = await app.request(
      `/api/obligations/${idByFolio.get('8002')}/credit-notes`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ creditNoteObligationId: idByFolio.get('6802') }),
      },
    );
    expect(link8002.status).toBe(201);
    const link8002Json = (await link8002.json()) as {
      linkId: string;
      targetObligationId: string;
      creditNoteObligationId: string;
      assessment: { result: string; netPayableClp: number };
    };
    expect(link8002Json.targetObligationId).toBe(idByFolio.get('8002'));
    expect(link8002Json.creditNoteObligationId).toBe(idByFolio.get('6802'));
    expect(link8002Json.assessment.netPayableClp).toBe(700_000);
    expect(link8002Json.assessment.result).toBe('missing_evidence');

    const link8003 = await app.request(
      `/api/obligations/${idByFolio.get('8003')}/credit-notes`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ creditNoteObligationId: idByFolio.get('6803') }),
      },
    );
    expect(link8003.status).toBe(201);

    // Validation errors: wrong doc type -> 400, missing obligation -> 404
    const badTypeRes = await app.request(
      `/api/obligations/${idByFolio.get('8001')}/credit-notes`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ creditNoteObligationId: idByFolio.get('8002') }),
      },
    );
    expect(badTypeRes.status).toBe(400);

    const missingTargetRes = await app.request(
      `/api/obligations/${crypto.randomUUID()}/credit-notes`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ creditNoteObligationId: idByFolio.get('6802') }),
      },
    );
    expect(missingTargetRes.status).toBe(404);

    // 3. Partial bank statement snapshot -> missing_evidence (NEVER false clean!)
    const partialCsv = [
      'Fecha;Descripcion;Cargo;Abono;RUT;Folio;ID Operacion',
      '04/11/2026;TEF Logistica Austral Folio 8001;4.500.000;;76.086.428-5;8001;OP-8001-EXACT',
    ].join('\n');

    const partialRes = await app.request('/api/ingest/bank-statement', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        format: 'auto',
        content: partialCsv,
        status: 'partial',
        validForHours: 24,
      }),
    });
    expect(partialRes.status).toBe(200);
    const partialJson = (await partialRes.json()) as {
      detectedFormat: string;
      status: string;
      matchedCount: number;
      reevaluated: Array<{
        folio: string;
        result: string;
        reasonCode: string;
        cleanValidUntil: string | null;
      }>;
    };
    expect(partialJson.detectedFormat).toBe('csv');
    expect(partialJson.status).toBe('partial');
    expect(partialJson.matchedCount).toBe(1);
    const partial8001 = partialJson.reevaluated.find((r) => r.folio === '8001')!;
    expect(partial8001.result).toBe('missing_evidence');
    expect(partial8001.reasonCode).toBe('BANK_SNAPSHOT_INCOMPLETE');
    expect(partial8001.cleanValidUntil).toBeNull();

    // 4. Complete CSV bank statement (auto-detected) covering exact, CN net, gross overpay, and duplicate
    const completeCsv = [
      'Fecha;Descripcion;Cargo;Abono;RUT;Folio;ID Operacion',
      '04/11/2026;TEF Logistica Austral Folio 8001;4.500.000;;76.086.428-5;8001;OP-8001-EXACT',
      '04/11/2026;TEF Maestranza Neto Folio 8002;700.000;;76.555.444-6;8002;OP-8002-NET',
      '04/11/2026;TEF Cordillera Bruto Folio 8003;2.000.000;;77.234.567-4;8003;OP-8003-GROSS',
      '04/11/2026;TEF Pacifico Pago 1 Folio 8004;1.500.000;;77.890.123-4;8004;OP-8004-DUP-1',
      '05/11/2026;TEF Pacifico Pago 2 Folio 8004;1.500.000;;77.890.123-4;8004;OP-8004-DUP-2',
    ].join('\n');

    const csvRes = await app.request('/api/ingest/bank-statement', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        format: 'auto',
        content: completeCsv,
        status: 'complete',
        validForHours: 24,
      }),
    });
    expect(csvRes.status).toBe(200);
    const csvJson = (await csvRes.json()) as {
      snapshotId: string;
      detectedFormat: string;
      totalTransactions: number;
      matchedCount: number;
      reevaluated: Array<{
        obligationId: string;
        folio: string;
        result: string;
        reasonCode: string;
        cleanValidUntil: string | null;
      }>;
    };
    expect(csvJson.detectedFormat).toBe('csv');
    expect(csvJson.totalTransactions).toBe(5);
    expect(csvJson.matchedCount).toBe(5);

    const byFolioCsv = new Map(csvJson.reevaluated.map((r) => [r.folio, r]));
    expect(byFolioCsv.get('8001')).toMatchObject({
      result: 'clean',
      reasonCode: 'RECONCILED_EXACT',
    });
    expect(byFolioCsv.get('8001')?.cleanValidUntil).not.toBeNull();

    expect(byFolioCsv.get('8002')).toMatchObject({
      result: 'clean',
      reasonCode: 'RECONCILED_WITH_PARTIAL_CREDIT_NOTE',
    });
    expect(byFolioCsv.get('8002')?.cleanValidUntil).not.toBeNull();

    expect(byFolioCsv.get('8003')).toMatchObject({
      result: 'exception',
      reasonCode: 'OVERPAYMENT_IGNORING_CREDIT_NOTE',
      cleanValidUntil: null,
    });

    expect(byFolioCsv.get('8004')).toMatchObject({
      result: 'exception',
      reasonCode: 'DUPLICATE_PAYMENT_DETECTED',
      cleanValidUntil: null,
    });

    expect(byFolioCsv.get('8005')).toMatchObject({
      result: 'exception',
      reasonCode: 'PAYMENT_NOT_FOUND_IN_STATEMENT',
      cleanValidUntil: null,
    });

    // 5. Complete OFX bank statement settling Folio 8005 (auto-detected 'ofx')
    const ofxContent = `OFXHEADER:100
DATA:OFXSGML
VERSION:102
<OFX>
  <BANKMSGSRSV1>
    <STMTTRNRS>
      <STMTRS>
        <BANKTRANLIST>
          <STMTTRN>
            <TRNTYPE>DEBIT
            <DTPOSTED>20261106120000[-3:CLT]
            <TRNAMT>-3200000
            <FITID>OFX-8005-EXACT
            <NAME>Logistica Austral SpA
            <MEMO>Pago Factura Folio 8005 RUT 76.086.428-5
          </STMTTRN>
        </BANKTRANLIST>
      </STMTRS>
    </STMTTRNRS>
  </BANKMSGSRSV1>
</OFX>`;

    const ofxRes = await app.request('/api/ingest/bank-statement', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        format: 'auto',
        content: ofxContent,
        status: 'complete',
        validForHours: 24,
      }),
    });
    expect(ofxRes.status).toBe(200);
    const ofxJson = (await ofxRes.json()) as {
      detectedFormat: string;
      matchedCount: number;
      reevaluated: Array<{ folio: string; result: string; reasonCode: string }>;
    };
    expect(ofxJson.detectedFormat).toBe('ofx');
    expect(ofxJson.matchedCount).toBe(1);
    expect(ofxJson.reevaluated.find((r) => r.folio === '8005')).toMatchObject({
      result: 'clean',
      reasonCode: 'RECONCILED_EXACT',
    });

    // 6. GET /api/reconciliation (full + filtered exception-first)
    const reconAllRes = await app.request('/api/reconciliation', { headers: readHeaders });
    expect(reconAllRes.status).toBe(200);
    const reconAll = (await reconAllRes.json()) as {
      count: number;
      latestBankSnapshot: { id: string; status: string } | null;
      items: Array<{
        folio: string;
        creditNotesTotalClp: number;
        netPayableClp: number;
        matchedPayments: Array<{ txId: string; amountClp: number }>;
        latestAssessment: { result: string; reasonCode: string } | null;
      }>;
    };
    expect(reconAll.count).toBe(7);
    expect(reconAll.latestBankSnapshot?.status).toBe('complete');

    const reconExcRes = await app.request(
      '/api/reconciliation?results=exception,missing_evidence',
      { headers: readHeaders },
    );
    expect(reconExcRes.status).toBe(200);
    const reconExc = (await reconExcRes.json()) as {
      count: number;
      items: Array<{ folio: string }>;
    };
    expect(reconExc.count).toBe(2);
    expect(reconExc.items.map((i) => i.folio).sort()).toEqual(['8003', '8004']);

    // 7. MCP Streamable HTTP: verify 12 tools + check_reconciliation + get_reconciliation_queue
    const mcpListRes = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(mcpListRes.status).toBe(200);
    const mcpListJson = (await mcpListRes.json()) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(mcpListJson.result.tools.map((t) => t.name).sort()).toEqual([
      'check_cession',
      'check_claim_window',
      'check_duplicates',
      'check_reconciliation',
      'get_audit_pack',
      'get_claim_window_queue',
      'get_duplicate_queue',
      'get_exception_queue',
      'get_reconciliation_queue',
      'get_semaforo',
      'list_policies',
      'propose_decision_draft',
    ]);

    // check_reconciliation on Folio 8002 (partial CN -> clean)
    const mcpCheckRes = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'check_reconciliation',
          arguments: { obligationId: idByFolio.get('8002') },
        },
      }),
    });
    expect(mcpCheckRes.status).toBe(200);
    const mcpCheckJson = (await mcpCheckRes.json()) as {
      result: { content: Array<{ text: string }> };
    };
    const checkPayload = JSON.parse(mcpCheckJson.result.content[0]!.text) as {
      found: boolean;
      latestBankSnapshot: { status: string } | null;
      creditNotesTotalClp: number;
      netPayableClp: number;
      linkedCreditNotes: Array<{ folio: string; amountClp: number }>;
      matchedPayments: Array<{ txId: string; amountClp: number }>;
      latestAssessment: { result: string; reasonCode: string };
    };
    expect(checkPayload.found).toBe(true);
    expect(checkPayload.latestBankSnapshot?.status).toBe('complete');
    expect(checkPayload.creditNotesTotalClp).toBe(300_000);
    expect(checkPayload.netPayableClp).toBe(700_000);
    expect(checkPayload.linkedCreditNotes).toHaveLength(1);
    expect(checkPayload.matchedPayments).toHaveLength(1);
    expect(checkPayload.latestAssessment).toMatchObject({
      result: 'clean',
      reasonCode: 'RECONCILED_WITH_PARTIAL_CREDIT_NOTE',
    });

    // get_reconciliation_queue (exception-first default vs includeClean: true)
    const mcpQueueExcRes = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'get_reconciliation_queue',
          arguments: { includeClean: false },
        },
      }),
    });
    expect(mcpQueueExcRes.status).toBe(200);
    const mcpQueueExcJson = (await mcpQueueExcRes.json()) as {
      result: { content: Array<{ text: string }> };
    };
    const queueExcPayload = JSON.parse(mcpQueueExcJson.result.content[0]!.text) as {
      count: number;
      exceptionFirst: boolean;
      items: Array<{ folio: string }>;
    };
    expect(queueExcPayload.exceptionFirst).toBe(true);
    expect(queueExcPayload.count).toBe(2);
    expect(queueExcPayload.items.map((i) => i.folio).sort()).toEqual(['8003', '8004']);

    const mcpQueueAllRes = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'get_reconciliation_queue',
          arguments: { includeClean: true },
        },
      }),
    });
    expect(mcpQueueAllRes.status).toBe(200);
    const mcpQueueAllJson = (await mcpQueueAllRes.json()) as {
      result: { content: Array<{ text: string }> };
    };
    const queueAllPayload = JSON.parse(mcpQueueAllJson.result.content[0]!.text) as {
      count: number;
      exceptionFirst: boolean;
    };
    expect(queueAllPayload.exceptionFirst).toBe(false);
    expect(queueAllPayload.count).toBe(7);

    // 8. Verify Control #1 MCP check_cession still returns cl.sii.rpetc_cession (not polluted by Control #2!)
    const mcpCessionRes = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'check_cession',
          arguments: { obligationId: idByFolio.get('8001') },
        },
      }),
    });
    expect(mcpCessionRes.status).toBe(200);
    const mcpCessionJson = (await mcpCessionRes.json()) as {
      result: { content: Array<{ text: string }> };
    };
    const cessionPayload = JSON.parse(mcpCessionJson.result.content[0]!.text) as {
      latestAssessment: { controlKey: string; result: string };
    };
    expect(cessionPayload.latestAssessment.controlKey).toBe('cl.sii.rpetc_cession');
    expect(cessionPayload.latestAssessment.result).toBe('missing_evidence');
  }, 45_000);
});
