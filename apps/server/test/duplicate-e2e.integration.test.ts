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

describe('Cotejo Control #3 Duplicate Detection E2E + MCP Integration (PG17 + FORCE RLS)', () => {
  let adminPool: pg.Pool;
  let runtimePool: pg.Pool;

  const tenantId = crypto.randomUUID();
  const legalEntityId = crypto.randomUUID();
  const origin = 'http://localhost:5173';
  const secret = 'dup-e2e-signing-secret-32-chars-min!';

  let app: ReturnType<typeof createCotejoApp>;

  beforeAll(async () => {
    adminPool = createPool(ADMIN_URL);
    runtimePool = createPool(RUNTIME_URL);

    await adminPool.query(
      `INSERT INTO tenants (id, name) VALUES ($1, 'Cotejo Dup E2E Corp')`,
      [tenantId],
    );
    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES ($1, $2, 'Cotejo Dup E2E SpA', 'CL')`,
      [tenantId, legalEntityId],
    );

    app = createCotejoApp({
      pool: runtimePool,
      allowedOrigins: [origin],
      webBaseUrl: origin,
      draftSigningSecret: secret,
      resolveSession: async (req) => {
        if (req.headers.get('authorization') !== 'Bearer valid-dup-session') return null;
        return {
          actorId: 'controller@dup-e2e.cl',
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

  it('blocks cross-origin and missing-origin mutations on /api/duplicates/scan with 403 CSRF_BLOCKED', async () => {
    const evilOriginRes = await app.request('/api/duplicates/scan', {
      method: 'POST',
      headers: {
        authorization: 'Bearer valid-dup-session',
        'content-type': 'application/json',
        origin: 'https://evil-attacker.example',
      },
      body: JSON.stringify({ windowDays: 7 }),
    });
    expect(evilOriginRes.status).toBe(403);
    expect(((await evilOriginRes.json()) as { error: string }).error).toBe('CSRF_BLOCKED');

    const missingOriginRes = await app.request('/api/duplicates/scan', {
      method: 'POST',
      headers: {
        authorization: 'Bearer valid-dup-session',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ windowDays: 7 }),
    });
    expect(missingOriginRes.status).toBe(403);
    expect(((await missingOriginRes.json()) as { error: string }).error).toBe('CSRF_BLOCKED');
  });

  it('executes full Control #3 lifecycle: RCV ingest -> economic duplicate pair, idempotent re-import, credit note annulment exemption, /api/duplicates/scan, and MCP check_duplicates + get_duplicate_queue', async () => {
    const authHeaders = {
      authorization: 'Bearer valid-dup-session',
      'content-type': 'application/json',
      origin,
    };
    const readHeaders = {
      authorization: 'Bearer valid-dup-session',
    };
    const mcpHeaders = {
      authorization: 'Bearer valid-dup-session',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };

    // 1. Ingest SII RCV CSV containing:
    //    - Folio 9001: unique invoice (will be re-imported idempotently next)
    //    - Folio 9010 & 9015: economic duplicate pair (same issuer & amount 3.250.000 CLP, 2 days apart)
    //    - Folio 9020, 6920 (dte_61), 9025: re-invoiced pair (same issuer & amount 2.100.000 CLP, 3 days apart)
    const rcvCsv1 = [
      'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total',
      '33;76.086.428-5;Logistica Austral SpA;9001;01/11/2026;4500000',
      '33;77.234.567-6;Servicios Cordillera SpA;9010;05/11/2026;3250000',
      '33;77.234.567-6;Servicios Cordillera SpA;9015;07/11/2026;3250000',
      '33;76.555.444-3;Maestranza Central Ltda;9020;02/11/2026;2100000',
      '61;76.555.444-3;Maestranza Central Ltda;6920;03/11/2026;2100000',
      '33;76.555.444-3;Maestranza Central Ltda;9025;05/11/2026;2100000',
    ].join('\n');

    const rcvRes1 = await app.request('/api/ingest/rcv', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ csv: rcvCsv1 }),
    });
    expect(rcvRes1.status).toBe(200);
    const rcvJson1 = (await rcvRes1.json()) as {
      ingestedCount: number;
      payloadSha256: string;
      results: Array<{
        obligationId: string;
        folio: string;
        isDuplicate: boolean;
        assessmentResult: string;
      }>;
    };
    expect(rcvJson1.ingestedCount).toBe(6);
    expect(rcvJson1.payloadSha256).toHaveLength(64);
    // Backwards-compatible Control #1 assessment result (no RPETC snapshot yet -> missing_evidence)
    expect(rcvJson1.results.find((r) => r.folio === '9001')?.assessmentResult).toBe(
      'missing_evidence',
    );
    const idByFolio = new Map(rcvJson1.results.map((r) => [r.folio, r.obligationId]));

    // 2. Verify GET /api/duplicates immediately reflects fresh sii_rcv snapshot & economic duplicate pair
    const dupInitialRes = await app.request('/api/duplicates', { headers: readHeaders });
    expect(dupInitialRes.status).toBe(200);
    const dupInitial = (await dupInitialRes.json()) as {
      count: number;
      windowDays: number;
      latestRcvSnapshot: { id: string; status: string } | null;
      items: Array<{
        obligationId: string;
        folio: string;
        ingestionCount: number;
        matchedPeerObligationIds: string[];
        minDayDelta: number | null;
        annulledPeerObligationIds: string[];
        latestAssessment: { result: string; reasonCode: string; cleanValidUntil: string | null } | null;
      }>;
    };
    expect(dupInitial.count).toBe(6);
    expect(dupInitial.windowDays).toBe(7);
    expect(dupInitial.latestRcvSnapshot?.status).toBe('complete');

    const byFolioInit = new Map(dupInitial.items.map((i) => [i.folio, i]));
    expect(byFolioInit.get('9010')).toMatchObject({
      matchedPeerObligationIds: [idByFolio.get('9015')],
      minDayDelta: 2,
      latestAssessment: {
        result: 'exception',
        reasonCode: 'ECONOMIC_DUPLICATE_CANDIDATE',
        cleanValidUntil: null,
      },
    });
    expect(byFolioInit.get('9015')).toMatchObject({
      matchedPeerObligationIds: [idByFolio.get('9010')],
      minDayDelta: 2,
      latestAssessment: {
        result: 'exception',
        reasonCode: 'ECONOMIC_DUPLICATE_CANDIDATE',
        cleanValidUntil: null,
      },
    });
    // Before linking credit note 6920, 9020 & 9025 are also flagged as economic duplicates
    expect(byFolioInit.get('9025')?.latestAssessment?.reasonCode).toBe(
      'ECONOMIC_DUPLICATE_CANDIDATE',
    );
    expect(byFolioInit.get('9001')?.latestAssessment?.reasonCode).toBe(
      'NO_DUPLICATE_DETECTED',
    );
    expect(byFolioInit.get('6920')?.latestAssessment?.reasonCode).toBe(
      'NON_INVOICE_DOCUMENT_TYPE',
    );

    // 3. Idempotent re-import of Folio 9001 via POST /api/ingest/rcv
    const rcvReimport = [
      'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Monto Total',
      '33;76.086.428-5;Logistica Austral SpA;9001;01/11/2026;4500000',
    ].join('\n');

    const rcvRes2 = await app.request('/api/ingest/rcv', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ csv: rcvReimport, source: 'sii_rcv_csv_reimport' }),
    });
    expect(rcvRes2.status).toBe(200);
    const rcvJson2 = (await rcvRes2.json()) as {
      results: Array<{ obligationId: string; isDuplicate: boolean }>;
    };
    expect(rcvJson2.results[0]?.obligationId).toBe(idByFolio.get('9001'));
    expect(rcvJson2.results[0]?.isDuplicate).toBe(true);

    const dupAfterReimport = (await (
      await app.request('/api/duplicates', { headers: readHeaders })
    ).json()) as {
      items: Array<{
        folio: string;
        ingestionCount: number;
        latestAssessment: { result: string; reasonCode: string; cleanValidUntil: string | null };
      }>;
    };
    const item9001 = dupAfterReimport.items.find((i) => i.folio === '9001')!;
    expect(item9001.ingestionCount).toBe(2);
    expect(item9001.latestAssessment.result).toBe('clean');
    expect(item9001.latestAssessment.reasonCode).toBe('IDEMPOTENT_REINGESTION_CLEAN');
    expect(item9001.latestAssessment.cleanValidUntil).not.toBeNull();

    // 4. Link full Credit Note 6920 (dte_61) to Folio 9020 and trigger POST /api/duplicates/scan
    const linkRes = await app.request(
      `/api/obligations/${idByFolio.get('9020')}/credit-notes`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ creditNoteObligationId: idByFolio.get('6920') }),
      },
    );
    expect(linkRes.status).toBe(201);

    // Trigger POST /api/duplicates/scan with empty body (defaults to windowDays=7)
    const scanRes = await app.request('/api/duplicates/scan', {
      method: 'POST',
      headers: authHeaders,
    });
    expect(scanRes.status).toBe(200);
    const scanJson = (await scanRes.json()) as {
      scannedCount: number;
      windowDays: number;
      exceptionCount: number;
      cleanCount: number;
      missingEvidenceCount: number;
      notApplicableCount: number;
      results: Array<{
        obligationId: string;
        folio: string;
        result: string;
        reasonCode: string;
        cleanValidUntil: string | null;
      }>;
    };
    expect(scanJson).toMatchObject({
      scannedCount: 6,
      windowDays: 7,
      exceptionCount: 2,
      cleanCount: 3,
      missingEvidenceCount: 0,
      notApplicableCount: 1,
    });
    const scanByFolio = new Map(scanJson.results.map((r) => [r.folio, r]));
    expect(scanByFolio.get('9025')).toMatchObject({
      result: 'clean',
      reasonCode: 'REINVOICED_AFTER_CREDIT_NOTE_ANNULMENT',
    });
    expect(scanByFolio.get('9025')?.cleanValidUntil).not.toBeNull();
    expect(scanByFolio.get('9010')).toMatchObject({
      result: 'exception',
      reasonCode: 'ECONOMIC_DUPLICATE_CANDIDATE',
      cleanValidUntil: null,
    });

    // 5. GET /api/duplicates?results=exception,missing_evidence&windowDays=7&limit=200
    const excRes = await app.request(
      '/api/duplicates?results=exception,missing_evidence&windowDays=7&limit=200',
      { headers: readHeaders },
    );
    expect(excRes.status).toBe(200);
    const excJson = (await excRes.json()) as {
      count: number;
      windowDays: number;
      items: Array<{ folio: string }>;
    };
    expect(excJson.windowDays).toBe(7);
    expect(excJson.count).toBe(2);
    expect(excJson.items.map((i) => i.folio).sort()).toEqual(['9010', '9015']);

    // 6. Custom windowDays scan: with windowDays=1, 2-day-apart pair (9010/9015) is outside window
    const narrowScanRes = await app.request('/api/duplicates/scan', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ windowDays: 1 }),
    });
    expect(narrowScanRes.status).toBe(200);
    const narrowScanJson = (await narrowScanRes.json()) as {
      windowDays: number;
      exceptionCount: number;
      cleanCount: number;
    };
    expect(narrowScanJson.windowDays).toBe(1);
    expect(narrowScanJson.exceptionCount).toBe(0);
    expect(narrowScanJson.cleanCount).toBe(5);

    // Restore default 7-day scan before MCP verification
    const restoreScanRes = await app.request('/api/duplicates/scan', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ windowDays: 7 }),
    });
    expect(restoreScanRes.status).toBe(200);

    // 7. MCP Streamable HTTP: verify 12 tools + check_duplicates + get_duplicate_queue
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

    // check_duplicates on economic duplicate Folio 9015
    const mcpCheckDupRes = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'check_duplicates',
          arguments: { obligationId: idByFolio.get('9015'), windowDays: 7 },
        },
      }),
    });
    expect(mcpCheckDupRes.status).toBe(200);
    const mcpCheckDupJson = (await mcpCheckDupRes.json()) as {
      result: { content: Array<{ text: string }> };
    };
    const checkDupPayload = JSON.parse(mcpCheckDupJson.result.content[0]!.text) as {
      found: boolean;
      windowDays: number;
      latestRcvSnapshot: { status: string } | null;
      matchedPeerObligationIds: string[];
      minDayDelta: number | null;
      latestAssessment: { result: string; reasonCode: string };
    };
    expect(checkDupPayload).toMatchObject({
      found: true,
      windowDays: 7,
      latestRcvSnapshot: { status: 'complete' },
      matchedPeerObligationIds: [idByFolio.get('9010')],
      minDayDelta: 2,
      latestAssessment: {
        result: 'exception',
        reasonCode: 'ECONOMIC_DUPLICATE_CANDIDATE',
      },
    });

    // check_duplicates on credit-note-annulled Folio 9025
    const mcpCheckAnnulRes = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'check_duplicates',
          arguments: { obligationId: idByFolio.get('9025') },
        },
      }),
    });
    expect(mcpCheckAnnulRes.status).toBe(200);
    const checkAnnulPayload = JSON.parse(
      ((await mcpCheckAnnulRes.json()) as { result: { content: Array<{ text: string }> } })
        .result.content[0]!.text,
    ) as {
      found: boolean;
      annulledPeerObligationIds: string[];
      matchedPeerObligationIds: string[];
      latestAssessment: { result: string; reasonCode: string };
    };
    expect(checkAnnulPayload).toMatchObject({
      found: true,
      annulledPeerObligationIds: [idByFolio.get('9020')],
      matchedPeerObligationIds: [],
      latestAssessment: {
        result: 'clean',
        reasonCode: 'REINVOICED_AFTER_CREDIT_NOTE_ANNULMENT',
      },
    });

    // get_duplicate_queue (exception-first default vs includeClean: true)
    const mcpQueueExcRes = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'get_duplicate_queue',
          arguments: { includeClean: false },
        },
      }),
    });
    expect(mcpQueueExcRes.status).toBe(200);
    const queueExcPayload = JSON.parse(
      ((await mcpQueueExcRes.json()) as { result: { content: Array<{ text: string }> } })
        .result.content[0]!.text,
    ) as {
      count: number;
      exceptionFirst: boolean;
      windowDays: number;
      items: Array<{ folio: string }>;
    };
    expect(queueExcPayload.exceptionFirst).toBe(true);
    expect(queueExcPayload.windowDays).toBe(7);
    expect(queueExcPayload.count).toBe(2);
    expect(queueExcPayload.items.map((i) => i.folio).sort()).toEqual(['9010', '9015']);

    const mcpQueueAllRes = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'get_duplicate_queue',
          arguments: { includeClean: true },
        },
      }),
    });
    expect(mcpQueueAllRes.status).toBe(200);
    const queueAllPayload = JSON.parse(
      ((await mcpQueueAllRes.json()) as { result: { content: Array<{ text: string }> } })
        .result.content[0]!.text,
    ) as {
      count: number;
      exceptionFirst: boolean;
    };
    expect(queueAllPayload.exceptionFirst).toBe(false);
    expect(queueAllPayload.count).toBe(6);

    // 8. Verify Control #1 check_cession is NOT polluted by Control #3
    const mcpCessionRes = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'check_cession',
          arguments: { obligationId: idByFolio.get('9001') },
        },
      }),
    });
    expect(mcpCessionRes.status).toBe(200);
    const cessionPayload = JSON.parse(
      ((await mcpCessionRes.json()) as { result: { content: Array<{ text: string }> } })
        .result.content[0]!.text,
    ) as {
      latestAssessment: { controlKey: string; result: string };
    };
    expect(cessionPayload.latestAssessment.controlKey).toBe('cl.sii.rpetc_cession');
    expect(cessionPayload.latestAssessment.result).toBe('missing_evidence');
  }, 45_000);
});
