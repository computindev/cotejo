import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { createPool } from '@cotejo/db';
import { createCotejoApp } from '../src/app.js';
import { BUYER_RUT, siiCessionsTxt } from './sii-fixtures.js';

const ADMIN_URL =
  process.env.DATABASE_ADMIN_URL ??
  'postgres://postgres:postgres_dev_only@127.0.0.1:5439/cotejo_dev';
const RUNTIME_URL =
  process.env.DATABASE_URL ??
  'postgres://app_runtime:app_runtime_dev_only@127.0.0.1:5439/cotejo_dev';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

function formatChileanDateUtc(date: Date): string {
  const dd = String(date.getUTCDate()).padStart(2, '0');
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = String(date.getUTCFullYear());
  return `${dd}/${mm}/${yyyy}`;
}

describe('Cotejo Control #4 Ley 19.983 Claim Window E2E + MCP Integration (PG17 + FORCE RLS)', () => {
  let adminPool: pg.Pool;
  let runtimePool: pg.Pool;

  const tenantId = crypto.randomUUID();
  const legalEntityId = crypto.randomUUID();
  const origin = 'http://localhost:5173';
  const secret = 'claim-window-e2e-signing-secret-32c!';

  let app: ReturnType<typeof createCotejoApp>;

  beforeAll(async () => {
    adminPool = createPool(ADMIN_URL);
    runtimePool = createPool(RUNTIME_URL);

    await adminPool.query(
      `INSERT INTO tenants (id, name) VALUES ($1, 'Cotejo ClaimWin E2E Corp')`,
      [tenantId],
    );
    await adminPool.query(
      `INSERT INTO legal_entities (tenant_id, id, legal_name, country_code)
       VALUES ($1, $2, 'Cotejo ClaimWin E2E SpA', 'CL')`,
      [tenantId, legalEntityId],
    );
    await adminPool.query(
      `INSERT INTO tax_identifiers (tenant_id, legal_entity_id, id, scheme, value)
       VALUES ($1, $2, $3, 'CL_RUT', $4)`,
      [tenantId, legalEntityId, crypto.randomUUID(), BUYER_RUT],
    );

    app = createCotejoApp({
      pool: runtimePool,
      allowedOrigins: [origin],
      webBaseUrl: origin,
      draftSigningSecret: secret,
      resolveSession: async (req) => {
        if (req.headers.get('authorization') !== 'Bearer valid-cw-session') return null;
        return {
          actorId: 'controller@cw-e2e.cl',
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

  it('blocks cross-origin and missing-origin mutations on /api/claim-window/scan with 403 CSRF_BLOCKED', async () => {
    const evilOriginRes = await app.request('/api/claim-window/scan', {
      method: 'POST',
      headers: {
        authorization: 'Bearer valid-cw-session',
        'content-type': 'application/json',
        origin: 'https://evil-attacker.example',
      },
      body: JSON.stringify({ urgentThresholdDays: 2 }),
    });
    expect(evilOriginRes.status).toBe(403);
    expect(((await evilOriginRes.json()) as { error: string }).error).toBe('CSRF_BLOCKED');

    const missingOriginRes = await app.request('/api/claim-window/scan', {
      method: 'POST',
      headers: {
        authorization: 'Bearer valid-cw-session',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ urgentThresholdDays: 2 }),
    });
    expect(missingOriginRes.status).toBe(403);
    expect(((await missingOriginRes.json()) as { error: string }).error).toBe('CSRF_BLOCKED');
  });

  it('executes full Control #4 lifecycle: RCV ingest -> GET /api/claim-window -> RPETC cession + linked DTE 61 -> POST /api/claim-window/scan -> CREDIT_NOTE_INOPONIBLE_LEY_19983, urgent, fresh, not_applicable, and MCP check_claim_window + get_claim_window_queue', async () => {
    const authHeaders = {
      authorization: 'Bearer valid-cw-session',
      'content-type': 'application/json',
      origin,
    };
    const readHeaders = {
      authorization: 'Bearer valid-cw-session',
    };
    const mcpHeaders = {
      authorization: 'Bearer valid-cw-session',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    };

    const nowMs = Date.now();
    const dateFresh = formatChileanDateUtc(new Date(nowMs - 2 * MS_PER_DAY));
    const dateUrgent = formatChileanDateUtc(new Date(nowMs - 7 * MS_PER_DAY));
    const dateOld = formatChileanDateUtc(new Date(nowMs - 15 * MS_PER_DAY));
    const dateCn = formatChileanDateUtc(new Date(nowMs - 12 * MS_PER_DAY));

    // 1. Ingest SII RCV CSV containing:
    //    - Folio 7101 (dte_33, fresh ~2d old -> clean WITHIN_8_DAY_CLAIM_WINDOW)
    //    - Folio 7102 (dte_33, ~7d old -> exception CLAIM_WINDOW_EXPIRING_URGENT)
    //    - Folio 7103 (dte_33, ~15d old -> irrevocably accepted; will be ceded + linked to dte_61 67103)
    //    - Folio 67103 (dte_61 -> not_applicable NON_APPLICABLE_DOCUMENT_TYPE)
    //    - Folio 7104 (dte_34 -> not_applicable NON_APPLICABLE_DOCUMENT_TYPE)
    const rcvCsv = [
      'Tipo Doc;RUT Proveedor;Razon Social;Folio;Fecha Docto;Fecha Recepcion;Monto Total',
      `33;76.086.428-5;Logistica Austral SpA;7101;${dateFresh};${dateFresh};4500000`,
      `33;77.234.567-6;Servicios Cordillera SpA;7102;${dateUrgent};${dateUrgent};3250000`,
      `33;76.555.444-3;Maestranza Central Ltda;7103;${dateOld};${dateOld};18000000`,
      `61;76.555.444-3;Maestranza Central Ltda;67103;${dateCn};${dateCn};1500000`,
      `34;76.086.428-5;Logistica Austral SpA;7104;${dateFresh};${dateFresh};900000`,
    ].join('\n');

    const rcvRes = await app.request('/api/ingest/rcv', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ csv: rcvCsv }),
    });
    expect(rcvRes.status).toBe(200);
    const rcvJson = (await rcvRes.json()) as {
      ingestedCount: number;
      payloadSha256: string;
      results: Array<{
        obligationId: string;
        folio: string;
        isDuplicate: boolean;
        assessmentResult: string;
      }>;
    };
    expect(rcvJson.ingestedCount).toBe(5);
    expect(rcvJson.payloadSha256).toHaveLength(64);
    // Backwards-compatible Control #1 result (no RPETC snapshot yet -> missing_evidence)
    expect(rcvJson.results.find((r) => r.folio === '7101')?.assessmentResult).toBe(
      'missing_evidence',
    );
    const idByFolio = new Map(rcvJson.results.map((r) => [r.folio, r.obligationId]));

    // 2. Verify GET /api/claim-window immediately reflects RCV ingest evaluations
    const cwInitRes = await app.request('/api/claim-window', { headers: readHeaders });
    expect(cwInitRes.status).toBe(200);
    const cwInit = (await cwInitRes.json()) as {
      count: number;
      latestRcvSnapshot: { id: string; status: string } | null;
      items: Array<{
        obligationId: string;
        folio: string;
        documentType: string;
        daysRemaining: number | null;
        irrevocablyAccepted: boolean;
        isCeded: boolean;
        linkedCreditNoteCount: number;
        latestAssessment: {
          id: string;
          result: string;
          reasonCode: string;
          cleanValidUntil: string | null;
        } | null;
      }>;
    };
    expect(cwInit.count).toBe(5);
    expect(cwInit.latestRcvSnapshot?.status).toBe('complete');

    const initByFolio = new Map(cwInit.items.map((i) => [i.folio, i]));
    expect(initByFolio.get('7101')?.latestAssessment).toMatchObject({
      result: 'clean',
      reasonCode: 'WITHIN_8_DAY_CLAIM_WINDOW',
    });
    expect(initByFolio.get('7101')?.latestAssessment?.cleanValidUntil).not.toBeNull();

    expect(initByFolio.get('7102')?.latestAssessment).toMatchObject({
      result: 'exception',
      reasonCode: 'CLAIM_WINDOW_EXPIRING_URGENT',
      cleanValidUntil: null,
    });

    // Before cession + CN link, Folio 7103 is irrevocably accepted with no conflict
    expect(initByFolio.get('7103')?.irrevocablyAccepted).toBe(true);
    expect(initByFolio.get('7103')?.latestAssessment).toMatchObject({
      result: 'clean',
      reasonCode: 'IRREVOCABLY_ACCEPTED_NO_CONFLICT',
    });

    expect(initByFolio.get('67103')?.latestAssessment).toMatchObject({
      result: 'not_applicable',
      reasonCode: 'NON_APPLICABLE_DOCUMENT_TYPE',
      cleanValidUntil: null,
    });
    expect(initByFolio.get('7104')?.latestAssessment).toMatchObject({
      result: 'not_applicable',
      reasonCode: 'NON_APPLICABLE_DOCUMENT_TYPE',
      cleanValidUntil: null,
    });

    // 3. Ingest RPETC cession on Folio 7103 AND link DTE 61 Folio 67103 -> Folio 7103
    const rpetcCsv = siiCessionsTxt([
      { issuerRut: '76555444-3', folio: '7103', cessionaire: 'Factoring Austral S.A.', cededOn: '2026-11-05' },
    ]);
    const rpetcRes = await app.request('/api/ingest/rpetc', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        format: 'csv',
        content: rpetcCsv,
        status: 'complete',
        downloadedAt: new Date().toISOString(),
      }),
    });
    expect(rpetcRes.status).toBe(200);

    const linkRes = await app.request(
      `/api/obligations/${idByFolio.get('7103')}/credit-notes`,
      {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ creditNoteObligationId: idByFolio.get('67103') }),
      },
    );
    expect(linkRes.status).toBe(201);

    // 4. Trigger POST /api/claim-window/scan (empty body -> default urgentThresholdDays=2)
    const scanRes = await app.request('/api/claim-window/scan', {
      method: 'POST',
      headers: authHeaders,
    });
    expect(scanRes.status).toBe(200);
    const scanJson = (await scanRes.json()) as {
      scannedCount: number;
      exceptionCount: number;
      cleanCount: number;
      missingEvidenceCount: number;
      notApplicableCount: number;
      results: Array<{
        obligationId: string;
        folio: string;
        result: string;
        reasonCode: string;
        daysRemaining: number | null;
        irrevocablyAccepted: boolean;
        cleanValidUntil: string | null;
      }>;
    };
    expect(scanJson).toMatchObject({
      scannedCount: 5,
      exceptionCount: 2,
      cleanCount: 1,
      missingEvidenceCount: 0,
      notApplicableCount: 2,
    });

    const scanByFolio = new Map(scanJson.results.map((r) => [r.folio, r]));
    expect(scanByFolio.get('7103')).toMatchObject({
      result: 'exception',
      reasonCode: 'CREDIT_NOTE_INOPONIBLE_LEY_19983',
      irrevocablyAccepted: true,
      cleanValidUntil: null,
    });
    expect(scanByFolio.get('7102')).toMatchObject({
      result: 'exception',
      reasonCode: 'CLAIM_WINDOW_EXPIRING_URGENT',
      irrevocablyAccepted: false,
      cleanValidUntil: null,
    });
    expect(scanByFolio.get('7101')).toMatchObject({
      result: 'clean',
      reasonCode: 'WITHIN_8_DAY_CLAIM_WINDOW',
      irrevocablyAccepted: false,
    });
    expect(scanByFolio.get('7101')?.cleanValidUntil).not.toBeNull();
    expect(scanByFolio.get('67103')).toMatchObject({
      result: 'not_applicable',
      reasonCode: 'NON_APPLICABLE_DOCUMENT_TYPE',
      cleanValidUntil: null,
    });

    // 5. GET /api/claim-window?results=exception,missing_evidence&limit=200
    const excRes = await app.request(
      '/api/claim-window?results=exception,missing_evidence&limit=200',
      { headers: readHeaders },
    );
    expect(excRes.status).toBe(200);
    const excJson = (await excRes.json()) as {
      count: number;
      latestRcvSnapshot: { id: string; status: string } | null;
      items: Array<{ folio: string; isCeded: boolean; linkedCreditNoteCount: number }>;
    };
    expect(excJson.count).toBe(2);
    expect(excJson.latestRcvSnapshot?.status).toBe('complete');
    expect(excJson.items.map((i) => i.folio).sort()).toEqual(['7102', '7103']);
    const exc7103 = excJson.items.find((i) => i.folio === '7103')!;
    expect(exc7103.isCeded).toBe(true);
    expect(exc7103.linkedCreditNoteCount).toBe(1);

    // 6. Custom urgentThresholdDays scan (0 -> 7102 with ~1d left is no longer urgent; restore to 2 after)
    const customScanRes = await app.request('/api/claim-window/scan', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ urgentThresholdDays: 0 }),
    });
    expect(customScanRes.status).toBe(200);
    const customScanJson = (await customScanRes.json()) as {
      exceptionCount: number;
      cleanCount: number;
    };
    expect(customScanJson.exceptionCount).toBe(1);
    expect(customScanJson.cleanCount).toBe(2);

    const restoreScanRes = await app.request('/api/claim-window/scan', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ urgentThresholdDays: 2 }),
    });
    expect(restoreScanRes.status).toBe(200);

    // 7. MCP Streamable HTTP: verify all 11 read-only/draft tools + check_claim_window + get_claim_window_queue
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

    // check_claim_window on ceded + linked CN Folio 7103
    const mcpCheckRes = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'check_claim_window',
          arguments: { obligationId: idByFolio.get('7103') },
        },
      }),
    });
    expect(mcpCheckRes.status).toBe(200);
    const checkPayload = JSON.parse(
      ((await mcpCheckRes.json()) as { result: { content: Array<{ text: string }> } })
        .result.content[0]!.text,
    ) as {
      found: boolean;
      latestRcvSnapshot: { status: string } | null;
      claimDeadlineAt: string | null;
      daysRemaining: number | null;
      irrevocablyAccepted: boolean;
      isCeded: boolean;
      linkedCreditNoteCount: number;
      latestAssessment: { result: string; reasonCode: string };
    };
    expect(checkPayload).toMatchObject({
      found: true,
      latestRcvSnapshot: { status: 'complete' },
      irrevocablyAccepted: true,
      isCeded: true,
      linkedCreditNoteCount: 1,
      latestAssessment: {
        result: 'exception',
        reasonCode: 'CREDIT_NOTE_INOPONIBLE_LEY_19983',
      },
    });
    expect(checkPayload.claimDeadlineAt).not.toBeNull();
    expect(checkPayload.daysRemaining).toBe(0);

    // check_claim_window on dte_61 Folio 67103 -> not_applicable
    const mcpCheckCnRes = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'check_claim_window',
          arguments: { obligationId: idByFolio.get('67103') },
        },
      }),
    });
    expect(mcpCheckCnRes.status).toBe(200);
    const checkCnPayload = JSON.parse(
      ((await mcpCheckCnRes.json()) as { result: { content: Array<{ text: string }> } })
        .result.content[0]!.text,
    ) as {
      found: boolean;
      latestAssessment: { result: string; reasonCode: string };
    };
    expect(checkCnPayload).toMatchObject({
      found: true,
      latestAssessment: {
        result: 'not_applicable',
        reasonCode: 'NON_APPLICABLE_DOCUMENT_TYPE',
      },
    });

    // get_claim_window_queue (exception-first default vs includeClean: true)
    const mcpQueueExcRes = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'get_claim_window_queue',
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
      items: Array<{ folio: string }>;
    };
    expect(queueExcPayload.exceptionFirst).toBe(true);
    expect(queueExcPayload.count).toBe(2);
    expect(queueExcPayload.items.map((i) => i.folio).sort()).toEqual(['7102', '7103']);

    const mcpQueueAllRes = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'get_claim_window_queue',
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
    expect(queueAllPayload.count).toBe(5);

    // 8. Verify Control #1 check_cession is NOT polluted by Control #4
    const mcpCessionRes = await app.request('/mcp', {
      method: 'POST',
      headers: mcpHeaders,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'check_cession',
          arguments: { obligationId: idByFolio.get('7101') },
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
    expect(cessionPayload.latestAssessment.result).toBe('clean');
  }, 45_000);
});
